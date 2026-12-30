import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  parseStelaxisTelemetryLine, type ComputeProvider, type ComputeSession, type ExecResult, type GpuTier, type TrainingEngine,
  type TrainingPlanV3,
} from '@stelaxis/plugin-sdk';

export const nativeId = 'stelaxis.training-engine';
export const digest = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
const ok = (stdout = ''): ExecResult => ({ exitCode: 0, ok: true, stdout, stderr: '' });

function tensor(step: number) {
  const head = JSON.stringify({ 'adapter.weight': { dtype: 'F32', shape: [1], data_offsets: [0, 4] } });
  const json = Buffer.from(head.padEnd(Math.ceil(head.length / 8) * 8));
  const size = Buffer.alloc(8);
  size.writeBigUInt64LE(BigInt(json.length));
  return Buffer.concat([size, json, Buffer.from([step, 0, 0, 0])]);
}

export function fixtureEngine(root: string): TrainingEngine {
  const file = path.join(root, 'tiny.safetensors');
  fs.writeFileSync(file, tensor(0));
  const sha256 = digest(tensor(0));
  return {
    id: nativeId, displayName: '离线回执夹具', description: 'host protocol fixture',
    prepareTraining(v) {
      const c = v as Record<string, unknown>;
      return { config: c, jobName: 'fixture', mode: 'engine', modelPackId: c.modelPackId, datasets: c.datasets,
        triggerWord: '', steps: Number(c.steps), epochs: 1, horizonMode: 'steps', learningRate: 0.0001, loraRank: 8, batchSize: 1,
        gradAccum: 1, saveEvery: 3, saveState: true, disableSampling: true, cacheTextEmbeddings: false,
        initWeightsPath: c.initWeightsPath ?? '', resumeStatePath: c.resumeStatePath ?? '', risks: [],
        estimate: { estimatedGb: 3, headroomGb: 5, estimatedSteps: 6, estimatedSeconds: null, worldSize: 1,
          effectiveBatchSize: 1, precision: 'estimate', uncalibrated: [] } } as TrainingPlanV3;
    },
    async verifiedModel(proof, modelPackId) {
      if (proof !== 'fake-proof') throw new Error('missing proof');
      return { modelPackId, family: modelPackId, variant: 'base', derivative: 'finetune', artifactSha256: sha256,
        packSha256: sha256, roots: { transformer: 'transformer/tiny.safetensors' },
        files: [{ relative: 'transformer/tiny.safetensors', localPath: file, sha256, bytes: tensor(0).length }] };
    },
    async getVersionInfo() { return { mode: 'pinned', pinnedRef: '3.0.0-fixture' }; },
    async listRecipes() { return []; },
    async importRecipe() { throw new Error('not available'); },
    buildInstallScript: () => 'test-install',
    buildJobFiles: (spec, remote) => [{ remotePath: remote.remoteRunDir + '/config.json', content: JSON.stringify(spec) }],
    buildLaunchScript: () => 'test-launch',
    buildControlCommandScript: (_remote, cmd) => 'test-control ' + JSON.stringify(cmd),
    parseTelemetryLine: parseStelaxisTelemetryLine,
    parseLogLine: () => null,
  };
}

export function fakeCompute() {
  const files = new Map<string, Buffer>();
  const commands: Array<{ requestId: string; kind: string; ignoreCancel: boolean }> = [];
  let reader: ((r: ExecResult) => void) | undefined;
  let directory = '', offset = 0, currentWeight = '';
  const state = {
    uploadedAlbums: 0, uploadedModels: 0, installIssue: '', loseLaunchReceipt: false,
    releases: 0, wrongRelease: 0, launches: 0, acquired: 0, balance: 50 as number | null, stale: false, corrupt: '',
    session: null as ComputeSession | null, account: 'test-account', locked: false,
  };
  function live(hardware: GpuTier, i: number) {
    const id = 'session-' + i;
    return { id, providerId: 'fixture.compute', accountId: state.account, name: id, hardware, gpuName: hardware,
      endpoint: 'fixture-' + i, startedAt: String(i), vramMib: 40 * 1024, status: 'running' as const, reused: false };
  }
  const provider: ComputeProvider = {
    id: 'fixture.compute', displayName: '隔离算力', supportsAccountBoundAcquire: true,
    async getOverview() {
      return { connected: true, canMutate: true, providerId: provider.id, sessionsFresh: true, activeAccountId: state.account,
        accounts: [{ id: state.account, active: true, label: 'offline', balanceCu: state.balance, stale: state.stale }],
        forwards: [], sessions: state.session ? [{ ...state.session,
          lockOwner: state.locked ? { ownerRunId: 'other', label: '占用中' } : undefined }] : [] };
    },
    async acquire(req) {
      if (req.expectedAccountId !== state.account) throw new Error('account mismatch');
      state.acquired++;
      state.session = req.reuseSession ? { ...state.session!, reused: true } : live(req.hardware, state.acquired);
      return { ...state.session };
    },
    async extend() { return { ok: true }; },
    async release() { state.wrongRelease++; throw new Error('unconfirmed release'); },
    async releaseConfirmedSession(req) {
      if (req.session.id !== state.session?.id || req.deadlineMs < Date.now() || req.signal.aborted) throw new Error('wrong identity');
      state.releases++;
    },
    async openPortForward() { throw new Error('no network'); },
    async closePortForward() {},
    async uploadFile(_session, source, target) {
      if (target.includes('/models/')) state.uploadedModels++;
      files.set(target, fs.readFileSync(source));
    },
    async packAndUploadDir(_s, _dir, _target, opts) {
      if (!opts?.datasetOnly || opts.captionExt !== 'txt') throw new Error('unfiltered upload');
      state.uploadedAlbums++;
      return { archiveBytes: 400, fileCount: 2 };
    },
    async downloadFile(_s, source, dest) {
      const file = files.get(source);
      if (!file) throw new Error('missing file: ' + source);
      fs.writeFileSync(dest, state.corrupt === 'manifest' && source.endsWith('state_manifest.json') ? '{}' : file);
    },
    async exec(_s, script, opts) {
      if (script === 'test-install' && state.installIssue) {
        return { ...ok('STELAXIS_ENV_ISSUE:' + state.installIssue + '\n'), ok: false, exitCode: 2 };
      }
      if (script.includes('STELAXIS_POLL:')) {
        return new Promise<ExecResult>((resolve, reject) => {
          const abort = () => { reader = undefined; reject(new Error('aborted')); };
          opts?.signal?.addEventListener('abort', abort, { once: true });
          reader = r => { opts?.signal?.removeEventListener('abort', abort); reader = undefined; resolve(r); };
        });
      }
      if (script.startsWith('test-control ')) {
        const cmd = JSON.parse(script.slice(13)) as { requestId: string; kind: string };
        commands.push({ ...cmd, ignoreCancel: !!opts?.ignoreCancel });
        return ok('__STELAXIS_CONTROL__ ' + JSON.stringify({ requestId: cmd.requestId, delivery: 'queued' }));
      }
      if (script.includes('STELAXIS_DELIVERY_INVENTORY:BEGIN')) {
        const head = 'STELAXIS_DELIVERY_INVENTORY:';
        const log = Buffer.from('synthetic host log');
        const file = files.get(directory + '/output/' + currentWeight)!;
        const name = state.corrupt === 'terminal' ? 'other_step6.safetensors' : currentWeight;
        files.set(directory + '/output/' + name, file);
        files.set(directory + '/train.log', log);
        return ok([head + 'BEGIN', head + 'LOG:' + log.length + ':' + digest(log) + ':' + directory + '/train.log',
          head + 'FILE:weight:' + file.length + ':' + digest(file) + ':' + name, head + 'END'].join('\n'));
      }
      if (script.includes('STELAXIS_VERIFIED:')) {
        const f = [...files.keys()].find(k => script.includes("'" + k + "'"));
        if (!f) throw new Error('unrecognized upload');
        return ok('STELAXIS_VERIFIED:' + digest(files.get(f)!));
      }
      if (script.includes('setsid bash')) {
        directory = script.match(/(\/content\/runs\/[a-z0-9-]+)\/_run_train\.sh/)?.[1] ?? '';
        if (!directory || !files.has(directory + '/_run_train.sh') || !script.includes('mkdir -- .launch-claimed') ||
            !script.includes('test -s train.pid') || !script.trimEnd().endsWith('STELAXIS_LAUNCH_FOUND')) {
          throw new Error('invalid detached launch');
        }
        if (files.has(directory + '/train.pid')) throw new Error('duplicate detached launch');
        files.set(directory + '/train.pid', Buffer.from('1234'));
        offset = 0;
        state.launches++;
        return ok(state.loseLaunchReceipt ? '' : 'STELAXIS_LAUNCH_FOUND\n');
      }
      if (script.includes('for f in train.pid train.exit') && script.includes('STELAXIS_LAUNCH_FOUND')) {
        if (!directory || !script.includes(directory) || !files.has(directory + '/train.pid')) return { ...ok(), ok:false, exitCode:1 };
        return ok('STELAXIS_LAUNCH_FOUND\n');
      }
      if (script.includes('df ')) return ok('disk 300000000000 1000000000 299000000000 1% /content');
      return ok();
    },
  };

  function end(status: 'completed' | 'paused' | 'stopped', step = 6, rc = status === 'paused' ? 75 : 0, savedOnly = false) {
    const prefix = directory + '/output/';
    currentWeight = 'fixture_step' + step + '_abc123.safetensors';
    const data = tensor(step + 10 * state.launches);
    files.set(prefix + currentWeight, data);
    const folder = prefix + 'state/state_step_' + step + '_abc123';
    const entries: Record<string, unknown> = {};
    for (const [file, bytes] of [['training.safetensors', tensor(step + 1)], ['state.json', Buffer.from('{}')]] as const) {
      files.set(folder + '/' + file, bytes);
      entries[file] = { sha256: digest(bytes), size: bytes.length };
    }
    const manifest = Buffer.from(JSON.stringify({ schemaVersion: 3, step, binding: digest('binding'),
      reason: status === 'paused' ? 'pause' : status === 'stopped' ? 'graceful_stop' : status, files: entries,
      checkpoint: { name: currentWeight, sha256: digest(data) } }));
    files.set(folder + '/state_manifest.json', manifest);
    const totalSteps = status === 'completed' ? step : 6;
    const saved = { step, totalSteps, checkpointPath: prefix + currentWeight, checkpointSha256: digest(data),
      statePath: folder, stateManifestSha256: digest(manifest) };
    const chunk = [{ step, totalSteps, loss: 1 / step, gradNorm: 0.1 }, saved, { ...saved, status, paused: status === 'paused' }]
      .slice(0, savedOnly ? 2 : 3).map(e => '__STELAXIS_TELEMETRY__ ' + JSON.stringify(e) + '\n').join('');
    offset += Buffer.byteLength(chunk);
    if (!reader) throw new Error('not watching');
    const deliver = reader;
    reader = undefined;
    deliver(ok('STELAXIS_POLL:' + JSON.stringify({ offset, size: offset, chunk, alive: savedOnly, rc: savedOnly ? null : rc })));
  }
  return { provider, state, commands, files, live, end, watching: () => !!reader };
}
