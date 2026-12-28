import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ComputeProvider, ComputeSession, PluginContext, PluginHttpRequest, PluginRouteDefinition, RunRecord, TrainingEngine } from '@stelaxis/plugin-sdk';
import { afterEach, describe, expect, it } from 'vitest';
import { parseTelemetryLine as parseCustomTelemetry } from '../../../plugins/training-engine/tests/compatibility/custom/src/protocol.js';
import { analyzeTrainingDiagnostic } from '../../../plugins/training-engine/tests/compatibility/headless/src/diagnostics.js';
import { BUILTIN_PROFILES } from '../../../plugins/training-engine/tests/compatibility/headless/src/profileStore.js';
import { parseHeadlessTelemetryLine } from '../../../plugins/training-engine/tests/compatibility/headless/src/telemetryParser.js';
import { registerDiagnosticFixRoute } from '../../../plugins/trainer-studio/src/diagnosticFixRoute.js';
import { monitorRemoteAndFinish, type ActiveRunControl } from '../../../plugins/trainer-studio/src/monitor.js';
import { createReattachHandler } from '../../../plugins/trainer-studio/src/trainReattach.js';

const tempDirs: string[] = [];
const injectedSecret = 'test_only_credential_1401';
const selectedProfile = BUILTIN_PROFILES.find((profile) => profile.id === 'anima')!;
const engine: TrainingEngine = {
  id: 'stelaxis.engine-headless-lora', displayName: 'Test registered parser', description: '',
  getVersionInfo: async () => ({ pinnedRef: 'test', mode: 'pinned' }),
  listRecipes: async () => [], importRecipe: async (recipe) => recipe,
  listModelProfiles: async () => [selectedProfile],
  buildInstallScript: () => '', buildJobFiles: () => [], buildLaunchScript: () => '', parseLogLine: () => null,
  parseTelemetryLine: parseHeadlessTelemetryLine, analyzeTrainingDiagnostic,
};

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function createRig() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p16-diagnosis-'));
  tempDirs.push(dir);
  const session: ComputeSession = {
    id: 'mock-id', name: 'mock-l4', providerId: 'test-provider', accountId: 'same-account', hardware: 'L4', vramMib: 23040, status: 'running',
  };
  const metricsWrites: RunRecord['metrics'][] = [];
  const logs: string[] = [];
  const routes = new Map<string, PluginRouteDefinition>();
  let run: RunRecord = {
    id: 'diag-100', kind: 'train', pluginId: 'stelaxis.trainer-studio', title: '诊断测试', engineId: engine.id, providerId: session.providerId,
    status: 'running', session, remoteRunDir: '/run', logOffset: 0,
    config: {
      ...selectedProfile.defaults, profileId: selectedProfile.id, datasetId: 'same-dataset',
      enableSmokeTest: false, autoRetry: false, expectedAccountId: 'same-account',
      resumeCheckpointPath: '/prior/source.safetensors', steps: 500, seed: 0, minVramMib: 22133,
      extraConfig: { guidanceScale: 1.5, nested: { refinement: 2 }, optimizer: selectedProfile.defaults.optimizer },
    },
    metrics: {}, autoStop: false, startedAt: 1, updatedAt: 1, finishedAt: null,
  };
  let reattachProvider: ComputeProvider | undefined;
  const context = {
    pluginId: run.pluginId,
    settings: { getCore: (key: string, fallback: unknown) => key === 'hfToken' ? injectedSecret : fallback },
    registry: {
      getTrainingEngine: (id: string) => id === engine.id ? engine : null,
      getComputeProvider: (id: string) => id === session.providerId ? reattachProvider : null,
      getWorkflowPort: () => null,
    },
    runs: {
      getRun: (id: string) => id === run.id ? structuredClone(run) : null,
      updateRun: (_id: string, patch: Partial<RunRecord>) => {
        run = JSON.parse(JSON.stringify({ ...run, ...patch, updatedAt: run.updatedAt + 1, metrics: { ...run.metrics, ...patch.metrics } })) as RunRecord;
        if (patch.metrics) metricsWrites.push(structuredClone(patch.metrics));
        return run;
      },
      appendLog: (_id: string, _level: string, message: string) => { logs.push(message); },
      listLogs: () => logs.map((message) => ({ message })),
    },
    events: { emit: () => {} },
    registerRoute: (route: PluginRouteDefinition) => { routes.set(route.path, route); },
  } as unknown as PluginContext;
  let releaseCount = 0;
  async function monitor(parts: readonly string[], finish = false) {
    const control: ActiveRunControl = { runId: run.id, cancelled: false, abort: new AbortController(), stopSessionRequested: false };
    let polls = 0;
    let offset = run.logOffset;
    const provider = {
      extend: async () => ({ ok: true }),
      release: async () => { releaseCount++; },
      exec: async (_session: ComputeSession, command: string) => {
        if (!command.includes('STELAXIS_POLL:')) throw new Error('unexpected service operation');
        const chunk = parts[polls++];
        if (chunk === undefined) {
          control.pluginDisposing = true;
          return { ok: false, exitCode: 1, stdout: '', stderr: '' };
        }
        offset += Buffer.byteLength(chunk);
        const terminal = finish && polls === parts.length;
        return { ok: true, exitCode: 0, stdout: 'STELAXIS_POLL:' + JSON.stringify({
          offset, size: offset, alive: !terminal, rc: terminal ? 1 : null, chunk,
        }), stderr: '' };
      },
    } as unknown as ComputeProvider;
    await monitorRemoteAndFinish({
      ctx: context, run, ctrl: control, provider, engine, session, remoteRunDir: '/run', remoteOutputDir: '/run/output',
      localOutputDir: dir, pollIntervalMs: 1, useDrive: false, requireVerifiedRecovery: true,
    });
  }
  async function reattachTerminal(exitCode: number) {
    const controls = new Map<string, ActiveRunControl>();
    let finish!: () => void;
    const done = new Promise<void>((resolve) => { finish = resolve; });
    reattachProvider = {
      getOverview: async () => ({ sessions: [session], activeAccountId: session.accountId }),
      extend: async () => ({ ok: true }),
      release: async () => { releaseCount++; },
      exec: async (_session: ComputeSession, command: string) => {
        if (command.includes('STELAXIS_POLL:')) {
          return { ok: true, exitCode: 0, stdout: 'STELAXIS_POLL:' + JSON.stringify({
            offset: 0, size: 0, alive: false, rc: exitCode, chunk: '',
          }), stderr: '' };
        }
        expect(command).toContain('/run/train.pid');
        return { ok: true, exitCode: 0, stdout: '', stderr: '' };
      },
    } as unknown as ComputeProvider;
    await createReattachHandler(context, controls, (id) => { controls.delete(id); finish(); }, () => dir)(run);
    await done;
    expect(controls.size).toBe(0);
  }

  async function callFix(body?: unknown) {
    const request: PluginHttpRequest = {
      method: 'POST', path: '/runs/:id/diagnostic-fix', body, params: { id: run.id },
      query: {}, headers: {}, signal: new AbortController().signal,
    };
    return await routes.get('/runs/:id/diagnostic-fix')!.handler(request);
  }
  registerDiagnosticFixRoute(context);
  return {
    context, monitor, reattachTerminal, callFix, metricsWrites, logs, getRun: () => run,
    getReleaseCount: () => releaseCount,
  };
}

describe('P16 trainer runtime diagnosis from actual engine telemetry', () => {
  it('tracks distinct consecutive steps across polls and JSON reattach, then resets on finite recovery', async () => {
    const rig = createRig();
    await rig.monitor([
      'step=1 loss: nan\nstep=1 loss: Inf\n',
      'step=2 train_loss=-Infinity\n',
    ]);
    expect(rig.metricsWrites).toHaveLength(2);
    expect(rig.getRun().metrics).toMatchObject({ trainingLossState: { step: 2, kind: 'inf', consecutiveNonFinite: 2 } });
    expect(rig.getRun().metrics.trainingDiagnostic).toBeUndefined();

    await expect(rig.monitor([
      '3/500 [loss: nan]\nAuthorization: Bearer test_only_credential_1401\n',
      'step=3 loss: 0.21\n',
      'step=4 loss: Inf\nstep=4 loss: nan\n',
      'step=5 loss: nan\n',
      'step=6 loss: nan\n',
    ], true)).rejects.toThrow('退出码 1');

    expect(rig.metricsWrites).toHaveLength(7);
    expect(rig.metricsWrites[2]?.trainingDiagnostic).toMatchObject({ code: 'NAN_LOSS', signal: 'nonfinite_loss' });
    expect(rig.metricsWrites[3]?.trainingDiagnostic).toBeNull();
    expect(rig.metricsWrites[4]?.trainingLossState?.consecutiveNonFinite).toBe(1);
    expect(rig.metricsWrites[5]?.trainingDiagnostic).toBeUndefined();
    expect(rig.getRun().metrics).toMatchObject({
      trainingLossState: { step: 6, kind: 'nan', consecutiveNonFinite: 3 },
      trainingDiagnostic: { code: 'NAN_LOSS', autoFixPatch: { learningRate: selectedProfile.defaults.learningRate / 2 } },
      failureKind: 'other', relayEligible: false,
    });
    expect(rig.logs.some((line) => line.includes(injectedSecret))).toBe(false);
    expect(rig.logs.some((line) => line.includes('[REDACTED]'))).toBe(true);
    expect(JSON.stringify(rig.getRun().metrics).includes(injectedSecret)).toBe(false);
    expect(rig.getReleaseCount()).toBe(0);
  });

  it.each([false, true])('keeps brief three-step anomaly evidence without a live warning (split polls: %s)', async (split) => {
    const rig = createRig();
    const earlier = 'step=1 loss: nan\nstep=2 loss: inf\n';
    const later = 'step=3 loss: nan\nstep=3 loss: inf\nstep=4 loss: 0.12\n';
    await rig.monitor(split ? [earlier, later] : [earlier + later]);

    expect(rig.metricsWrites).toHaveLength(split ? 2 : 1);
    const expected = { code: 'NAN_LOSS', firstStep: 1, lastStep: 3, recoveredAtStep: 4 };
    expect(rig.getRun().metrics).toMatchObject({
      trainingLossState: { step: 4, kind: 'finite', consecutiveNonFinite: 0, lastAnomaly: expected },
    });
    expect(rig.getRun().metrics.trainingDiagnostic ?? null).toBeNull();

    // Start a new tracker reading the same JSON-restored run, and verify history does not become current again.
    await rig.monitor(['step=5 loss: 0.11\n']);
    expect(rig.getRun().metrics.trainingLossState).toMatchObject({
      step: 5, kind: 'finite', consecutiveNonFinite: 0, lastAnomaly: expected,
    });
    expect(rig.getRun().metrics.trainingDiagnostic ?? null).toBeNull();
    expect(rig.getReleaseCount()).toBe(0);
  });

  it('does not pair unrelated step and NaN lines into a three-step anomaly', async () => {
    const rig = createRig();
    await rig.monitor([
      'step=1\nloss: nan\nstep=2\nloss: inf\nstep=3\nloss: nan\n',
      'step=4 loss: 0.12\n',
    ]);
    expect(rig.metricsWrites).toHaveLength(2);
    expect(rig.getRun().metrics.trainingLossState).toEqual({ step: 4, kind: 'finite', consecutiveNonFinite: 0 });
    expect(rig.getRun().metrics.trainingDiagnostic ?? null).toBeNull();
  });

  it('retains the same CUDA OOM diagnosis after the registered reattach handler sees exit 137 without logs', async () => {
    const rig = createRig();
    await rig.reattachTerminal(137);
    expect(rig.metricsWrites).toHaveLength(2);
    expect(rig.metricsWrites[0]?.trainingDiagnostic?.code).toBe('CUDA_OOM');
    expect(rig.getRun()).toMatchObject({
      status: 'failed',
      metrics: { oomDetected: true, failureKind: 'oom', relayEligible: false, trainingDiagnostic: { code: 'CUDA_OOM' } },
    });
    expect(rig.getReleaseCount()).toBe(0);
  });

  it('reports explicit CUDA OOM in the same run write without permitting disconnect relay', async () => {
    const rig = createRig();
    await expect(rig.monitor(['RuntimeError: CUDA out of memory. 4.00 GiB is reserved but unallocated.\n'], true)).rejects.toThrow('退出码 1');
    expect(rig.metricsWrites).toHaveLength(1);
    expect(rig.getRun().metrics).toMatchObject({
      trainingDiagnostic: { code: 'CUDA_OOM', signal: 'vram_fragmentation' },
      failureKind: 'oom', relayEligible: false,
    });
    expect(rig.getReleaseCount()).toBe(0);
  });

  it('accepts explicit non-finite values from JSON emitters and preserves unrelated telemetry', () => {
    expect(parseCustomTelemetry('__STELAXIS_TELEMETRY__ {"step":9,"loss":Infinity,"total":200}'))
      .toEqual({ step: 9, lossIssue: 'inf', totalSteps: 200 });
    expect(parseCustomTelemetry('__STELAXIS_TELEMETRY__ {"step":10,"lossIssue":"nan","speedText":"NaN monitor"}'))
      .toEqual({ step: 10, lossIssue: 'nan', speedText: 'NaN monitor' });
    expect(parseHeadlessTelemetryLine('step=11 validation loss: 0.75')).toEqual({ step: 11, validationLoss: 0.75 });
  });

  it('rechecks the current model at the fix route and restores the unmodified input safely', async () => {
    const rig = createRig();
    await expect(rig.monitor(['step=1 loss:nan\nstep=2 loss:nan\nstep=3 loss:inf'], true)).rejects.toThrow('退出码 1');
    expect((await rig.callFix()).status).toBe(409);
    rig.context.runs.updateRun(rig.getRun().id, { status: 'failed' });
    const valid = await rig.callFix();
    expect(valid).toMatchObject({
      status: 200, body: {
        ok: true, wizardPatch: {
          datasetId: 'same-dataset', steps: 500, seed: 0, resumeCheckpointPath: '/prior/source.safetensors',
          enableSmokeTest: false, autoRetry: false, expectedAccountId: 'same-account',
          minVramGb: 22133 / 1024, autoStopOnFinish: false, extraConfig: { guidanceScale: 1.5 },
        },
        autoFixPatch: { learningRate: selectedProfile.defaults.learningRate / 2 },
      },
    });
    expect(JSON.stringify(valid).includes(injectedSecret)).toBe(false);
    expect((await rig.callFix({ learningRate: 1 })).status).toBe(400);
    const current = rig.getRun().metrics.trainingDiagnostic!;
    rig.context.runs.updateRun(rig.getRun().id, { metrics: { trainingDiagnostic: { ...current, autoFixPatch: { learningRate: selectedProfile.defaults.learningRate } } } });
    expect((await rig.callFix()).status).toBe(409);
    for (const autoFixPatch of [{ optimizer: 'made_up_optim' }, { scheduler: 'made_up_schedule' }, { optimizer: 'hf_test_secret_4444' }]) {
      rig.context.runs.updateRun(rig.getRun().id, { metrics: { trainingDiagnostic: { ...current, autoFixPatch } } });
      const rejected = await rig.callFix();
      expect(rejected.status).toBe(409);
      expect(JSON.stringify(rejected).includes('hf_test_secret_4444')).toBe(false);
    }
    const originalConfig = rig.getRun().config;
    for (const sensitiveConfig of [
      { modelNameOrPath: 'https://model.invalid/public?token=' + injectedSecret },
      { extraConfig: { nested: { apiKey: injectedSecret } } },
    ]) {
      rig.context.runs.updateRun(rig.getRun().id, {
        config: { ...originalConfig, ...sensitiveConfig }, metrics: { trainingDiagnostic: current },
      });
      const rejected = await rig.callFix();
      expect(rejected.status).toBe(409);
      expect(JSON.stringify(rejected).includes(injectedSecret)).toBe(false);
    }
    expect(rig.getReleaseCount()).toBe(0);
  });
});
