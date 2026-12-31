import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { parseTrainConfig } from '../../src/config/index.js';
import { ExecutionApprovals, executionReview } from '../../src/hooks/executionApprovals.js';
import { localHookPort, testHook } from '../../src/hooks/hookTest.js';
import { localPython } from '../../src/runtime/localPython.js';

it('executes only the approved hook in a disposable Windows profile and drops its approval on revocation', async () => {
  const python = await localPython();
  if (!python) throw new Error('A local Python is required for hook validation');
  const port = localHookPort(python);
  const signal = new AbortController().signal;
  const outer = fs.mkdtempSync(path.join(os.tmpdir(), 'stelaxis-hook-host-'));
  const sentinel = path.join(outer, 'private-fixture.txt');
  fs.writeFileSync(sentinel, 'not part of the scratch tree');
  const script = [
    'import json, os, sys',
    'with open(os.environ["STELAXIS_HOOK_EVENT_FILE"], encoding="utf-8") as f: event=json.load(f)',
    'assert event["stage"] == "on_step" and event["step"] == 20',
    'assert event["loss"] == 0.25 and event["runId"] == "isolated-hook-test"',
    'assert os.getcwd() == os.environ["STELAXIS_RUN_DIR"]',
    'with open("fixture.txt", "w") as f: f.write("allowed")',
    'try:',
    '    with open(' + JSON.stringify(sentinel) + ', "r") as f: f.read(1)',
    'except (PermissionError, FileNotFoundError): pass',
    'else: raise RuntimeError("fixture should be inaccessible")',
    'print("verified event", event["step"])',
    'print("api_key", "fixture_redaction", sep="=", file=sys.stderr)',
  ].join('\n');
  const config = parseTrainConfig({ mode:'script', scriptMode:{launchCommand:'python demo.py'},
    datasets:[{id:'fixture'}], hooks:[{stage:'on_step',language:'python',script,everyNSteps:10,timeoutSec:12}] });
  const { sha256 } = executionReview(config);
  const request = {config,sha256,hookIndex:0,mode:'sandbox'};
  const ledger = new ExecutionApprovals();
  try {
    if (process.platform !== 'win32') {
      await expect(testHook(request, ledger, port, signal)).rejects.toThrow('只提供语法');
      return;
    }
    await expect(testHook(request, ledger, port, signal)).rejects.toThrow('尚未确认');
    ledger.confirm(config,sha256);
    const reply = await testHook(request, ledger, port, signal);
    expect(reply, JSON.stringify(reply)).toMatchObject({mode:'sandbox',ok:true,exitCode:0,stdout:'verified event 20'});
    expect(reply.stderr).toContain('__REDACTED__');
    expect(reply.stderr).not.toContain('fixture_redaction');
    expect(reply.elapsedMs).toBeGreaterThan(0);
    expect(ledger.revoke(sha256)).toBe(true);
    await expect(testHook(request, ledger, port, signal)).rejects.toThrow('尚未确认');
    expect(fs.readFileSync(sentinel,'utf8')).toBe('not part of the scratch tree');
  } finally {
    ledger.close();
    fs.unlinkSync(sentinel);
    fs.rmdirSync(outer);
  }
}, 150_000);
