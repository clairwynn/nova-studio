import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const token = 'a'.repeat(64);
const launchId = 'b'.repeat(32);
const project = fileURLToPath(new URL('../../..', import.meta.url));

async function loopback(handler: (request: IncomingMessage, reply: ServerResponse) => void) {
  const server = createServer(handler);
  await new Promise<void>((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing fixture port');
  return {
    port: address.port,
    close: () => new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
      server.closeAllConnections();
    }),
  };
}

async function runClient(dataDir: string, script: string, args: string[], input = '') {
  return new Promise<{ status: number | null; stdout: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(project, 'scripts', script), ...args], {
      env: { ...process.env, STELAXIS_DATA_DIR: dataDir },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    child.on('error', reject);
    child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
    child.stderr.resume();
    const watchdog = setTimeout(() => { child.kill(); reject(new Error('Control fixture did not exit')); }, 7000);
    child.once('close', (status) => { clearTimeout(watchdog); resolve({ status, stdout }); });
    child.stdin.end(input);
  });
}

function setOwner(dataDir: string, port: number) {
  fs.writeFileSync(path.join(dataDir, 'control-token.json'), JSON.stringify({ token, launchId, pid: process.pid, port }));
}

it('sends no Bearer or mutation to a service reusing the token port', async () => {
  const observed: Array<{ url: string | undefined; method: string | undefined; auth: string | undefined }> = [];
  const service = await loopback((request, reply) => {
    observed.push({ url: request.url, method: request.method, auth: request.headers.authorization });
    reply.setHeader('Content-Type', 'application/json');
    reply.end(JSON.stringify({ ok: true, instance: { protocol: 1, pid: process.pid, launchId: 'c'.repeat(32) } }));
  });
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stelaxis-p20-control-'));
  try {
    setOwner(dataDir, service.port);
    const cli = await runClient(dataDir, 'stelaxis-ctl.mjs', ['refresh']);
    expect(cli.status).toBe(1);
    expect(JSON.parse(cli.stdout).error.code).toBe('target_unverified');
    expect(cli.stdout).not.toContain(token);
    const requests = [
      { jsonrpc: '2.0', id: 0, method: 'initialize' },
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'stelaxis_refresh' } },
    ].map((request) => JSON.stringify(request)).join('\n') + '\n';
    const mcp = await runClient(dataDir, 'stelaxis-mcp.mjs', [], requests);
    expect(mcp.status).toBe(0);
    const responses = mcp.stdout.trim().split(/\r?\n/).map((line) => JSON.parse(line));
    expect(responses[0]).toMatchObject({ jsonrpc: '2.0', id: 0, result: { serverInfo: { version: '3.1.1' } } });
    expect(responses[1]).toMatchObject({ jsonrpc: '2.0', id: 1, result: { isError: true } });
    expect(JSON.parse(responses[1].result.content[0].text).error.code).toBe('target_unverified');
    expect(mcp.stdout).not.toContain(token);
    expect(observed).toEqual(Array(2).fill({ url: '/api/core/health', method: 'GET', auth: undefined }));
  } finally {
    await service.close();
    fs.rmSync(path.join(dataDir, 'control-token.json'));
    fs.rmdirSync(dataDir);
  }
});

it('refuses redirects on both identity and control requests, while preserving a direct verified request', async () => {
  const observed: Array<{ url: string | undefined; method: string | undefined; auth: string | undefined }> = [];
  const destination = await loopback((request, reply) => {
    observed.push({ url: request.url, method: request.method, auth: request.headers.authorization });
    reply.end();
  });
  let mode = 'health';
  const seen: Array<{ method: string | undefined; auth: string | undefined }> = [];
  const service = await loopback((request, reply) => {
    seen.push({ method: request.method, auth: request.headers.authorization });
    const health = request.url === '/api/core/health';
    if ((health && mode === 'health') || (!health && mode === 'control')) {
      reply.writeHead(307, { Location: 'http://127.0.0.1:' + destination.port + '/unexpected' }).end();
      return;
    }
    reply.setHeader('Content-Type', 'application/json');
    const instance = { protocol: 1, pid: process.pid, launchId };
    reply.end(JSON.stringify(health ? { ok: true, instance } : { ok: true, accepted: request.method }));
  });
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stelaxis-p20-control-'));
  try {
    setOwner(dataDir, service.port);
    const healthRedirect = await runClient(dataDir, 'stelaxis-ctl.mjs', ['refresh']);
    expect(JSON.parse(healthRedirect.stdout).error.code).toBe('target_unverified');
    mode = 'control';
    const controlRedirect = await runClient(dataDir, 'stelaxis-ctl.mjs', ['refresh']);
    expect(JSON.parse(controlRedirect.stdout).error.code).toBe('connection_failed');
    mode = 'direct';
    const direct = await runClient(dataDir, 'stelaxis-ctl.mjs', ['refresh']);
    expect(direct.status).toBe(0);
    expect(JSON.parse(direct.stdout)).toEqual({ ok: true, accepted: 'POST' });
    expect(observed).toEqual([]);
    expect(seen).toEqual([
      { method: 'GET', auth: undefined },
      { method: 'GET', auth: undefined }, { method: 'POST', auth: 'Bearer ' + token },
      { method: 'GET', auth: undefined }, { method: 'POST', auth: 'Bearer ' + token },
    ]);
  } finally {
    await Promise.all([service.close(), destination.close()]);
    fs.rmSync(path.join(dataDir, 'control-token.json'));
    fs.rmdirSync(dataDir);
  }
});
