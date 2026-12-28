import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { expect, it, vi } from 'vitest';
import type { PluginManifestInput, TrainingWorkloadStartOptions } from '@stelaxis/plugin-sdk';
import {
  CoreCapabilityRegistry, EventBus, StelaxisDatabase, PluginManager, RunOrchestrator,
} from '../../../packages/core/src/index.js';
import { WorkflowQueueStore } from '../src/queueStore.js';
import { WORKFLOW_PLUGIN_ID } from '../src/types.js';

const workloadId = 'test.p20-workflow-trainer';
const engineId = 'test.p20-workflow-engine';
const providerId = 'test.p20-workflow-compute';
const datasetProviderId = 'test.p20-workflow-datasets';
const datasetId = 'p20-approved-dataset';
const accountId = 'p20-approved-account';
const runId = 'p20-committed-workflow-run';
const budgetCu = 4;
const estimatedCu = 2.25;
const spentCu = 1.75;
const workflowSource = fileURLToPath(new URL('../', import.meta.url));

function fixtureDir(root: string, manifest: PluginManifestInput): string {
  const dir = path.join(root, 'builtin', manifest.id);
  fs.mkdirSync(path.join(dir, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'stelaxis.plugin.json'), JSON.stringify(manifest), 'utf8');
  return dir;
}

async function stageWorkflowServer(root: string): Promise<void> {
  const manifest = JSON.parse(fs.readFileSync(path.join(workflowSource, 'stelaxis.plugin.json'), 'utf8')) as PluginManifestInput;
  const dir = fixtureDir(root, manifest);
  fs.writeFileSync(path.join(dir, 'dist', 'client.mjs'), 'export default {};', 'utf8');
  await build({
    absWorkingDir: workflowSource,
    entryPoints: ['src/server.ts'],
    outfile: path.join(dir, 'dist', 'server.mjs'),
    bundle: true, format: 'esm', platform: 'node', target: 'node24', external: ['node:*'],
  });
}

function stageTrainingFixture(root: string): void {
  const dir = fixtureDir(root, {
    id: workloadId, name: 'Offline training fixture', version: '1.0.0', apiVersion: '2', category: 'workload',
    entry: { server: './dist/server.mjs' },
    contributes: { group: 'training' },
  });
  const params = {
    workloadId, engineId, providerId, datasetProviderId, datasetId, accountId, runId, workflowId: WORKFLOW_PLUGIN_ID,
    dbPath: path.join(root, 'stelaxis.db'), launchJournal: path.join(root, 'fixture-launches.jsonl'),
    mutationJournal: path.join(root, 'fixture-compute-mutations.jsonl'),
  };
  const source = [
    'import fs from "node:fs";',
    'import { DatabaseSync } from "node:sqlite";',
    'const fixture = ' + JSON.stringify(params) + ';',
    'const append = (file, value) => fs.appendFileSync(file, JSON.stringify(value) + "\\n", "utf8");',
    'const forbidden = (action) => async () => {',
    '  append(fixture.mutationJournal, action); throw new Error("Offline fixture forbids compute mutation");',
    '};',
    'const storedActivation = () => {',
    '  const database = new DatabaseSync(fixture.dbPath, { readOnly: true });',
    '  try { return database.prepare("select enabled, status from plugins where id = ?").get(fixture.workflowId); }',
    '  finally { database.close(); }',
    '};',
    'export default { activate(ctx) {',
    '  ctx.registry.registerTrainingEngine({',
    '    id: fixture.engineId, displayName: "Offline engine", description: "Fixture",',
    '    async getVersionInfo() { return { pinnedRef: "fixture", mode: "custom" }; },',
    '    async listRecipes() { return []; }, async importRecipe(recipe) { return recipe; },',
    '    buildInstallScript() { return ""; }, buildJobFiles() { return []; },',
    '    buildLaunchScript() { return ""; }, parseLogLine() { return null; }',
    '  });',
    '  const dataset = { id: fixture.datasetId, name: "Offline dataset", fileCount: 2, totalBytes: 80 };',
    '  ctx.registry.registerDatasetProvider({',
    '    id: fixture.datasetProviderId, displayName: "Offline datasets",',
    '    async listDatasets() { return [dataset]; },',
    '    async getDataset(id) { return id === fixture.datasetId ? dataset : null; },',
    '  });',
    '  ctx.registry.registerComputeProvider({',
    '    id: fixture.providerId, displayName: "Offline compute", supportsAccountBoundAcquire: true,',
    '    async getOverview() { return {',
    '      providerId: fixture.providerId, connected: true, canMutate: true, sessionsFresh: true,',
    '      activeAccountId: fixture.accountId, totalBalanceCu: 20,',
    '      accounts: [{ id: fixture.accountId, label: "Offline account", active: true, balanceCu: 20 }],',
    '      sessions: [], forwards: [],',
    '    }; },',
    '    acquire: forbidden("acquire"), release: forbidden("release"),',
    '    switchAccount: forbidden("switchAccount"), openPortForward: forbidden("openPortForward"),',
    '  });',
    '  const findRun = (key) => ctx.runs.listRuns({ kind: "train" }).find((run) => run.config._idempotencyKey === key) ?? null;',
    '  ctx.runs.registerReattachHandler(ctx.pluginId, async () => {});',
    '  ctx.registry.registerTrainingWorkload({',
    '    id: fixture.workloadId,',
    '    async startTraining(payload, options) {',
    '      append(fixture.launchJournal, { payload, options, workflowState: storedActivation() });',
    '      const existing = findRun(options?.idempotencyKey);',
    '      if (existing) return { accepted: true, runId: existing.id, deduplicated: true };',
    '      const run = ctx.runs.createRun({',
    '        id: fixture.runId, pluginId: ctx.pluginId, kind: "train", title: payload.jobName,',
    '        status: "running", providerId: fixture.providerId, session: null, autoStop: false, metrics: {},',
    '        config: { _idempotencyKey: options.idempotencyKey, engineId: payload.engineId, datasetId: payload.datasetId },',
    '      });',
    '      return { accepted: true, runId: run.id };',
    '    },',
    '    async cancelTraining() { return { accepted: false }; },',
    '    findRunByIdempotencyKey: findRun,',
    '  });',
    '} };',
  ].join('\n');
  fs.writeFileSync(path.join(dir, 'dist', 'server.mjs'), source, 'utf8');
}

function openRuntime(root: string) {
  const db = new StelaxisDatabase(path.join(root, 'stelaxis.db'));
  const events = new EventBus();
  const registry = new CoreCapabilityRegistry();
  const runs = new RunOrchestrator(db, events);
  const manager = new PluginManager({
    builtinPluginsDir: path.join(root, 'builtin'),
    userPluginsDir: path.join(root, 'user'),
    appDataRoot: root,
  }, db, events, registry, runs);
  let closed = false;
  return { db, events, registry, runs, manager, async close() {
    if (closed) return;
    closed = true;
    try { await manager.shutdownAll(); }
    finally { db.close(); }
  } };
}

type Runtime = ReturnType<typeof openRuntime>;
type LaunchReceipt = { payload: Record<string, unknown>; options: TrainingWorkloadStartOptions; workflowState: unknown };

function launches(root: string): LaunchReceipt[] {
  const file = path.join(root, 'fixture-launches.jsonl');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line)) : [];
}

function publishRepeatedCatalog(runtime: Runtime): void {
  const plugins = runtime.manager.listPlugins();
  for (let i = 0; i < 3; i += 1) runtime.events.emit({ type: 'plugin.changed', plugins });
}

async function drainScheduler(): Promise<void> {
  for (let i = 0; i < 3; i += 1) await new Promise<void>((resolve) => setImmediate(resolve));
}

it('does not dispatch a persisted confirmed workflow until plugin enable commits, and dispatches only once after retry and restart', async () => {
  const tmp = fs.realpathSync(os.tmpdir());
  const root = fs.mkdtempSync(path.join(tmp, 'stelaxis-p20-workflow-'));
  const queueDir = path.join(root, 'plugin-data', WORKFLOW_PLUGIN_ID);
  const network = vi.fn(async () => { throw new Error('Offline workflow fixture forbids fetch'); });
  vi.stubGlobal('fetch', network);
  let runtime: Runtime | undefined;

  try {
    await stageWorkflowServer(root);
    stageTrainingFixture(root);
    runtime = openRuntime(root);
    runtime.db.setSetting(WORKFLOW_PLUGIN_ID, 'maxTotalCuBudget', budgetCu);
    await runtime.manager.discoverAndLoadAll();
    expect(runtime.registry.getTrainingWorkload(workloadId)).not.toBeNull();
    expect(runtime.manager.getPlugin(WORKFLOW_PLUGIN_ID)?.status).toBe('active');
    await runtime.manager.disablePlugin(WORKFLOW_PLUGIN_ID);
    expect(runtime.db.getPluginState(WORKFLOW_PLUGIN_ID)).toMatchObject({ enabled: 0, status: 'disabled' });

    const initial = new WorkflowQueueStore(queueDir);
    const approved = initial.enqueueItem({
      kind: 'train_single', title: 'P20 confirmed local fixture', scheduleAt: null, estimatedCu,
      notifyOnFinish: false, autoRelayOnDisconnect: false, autoSwitchAccountOnLowCu: false,
      payload: {
        workloadId, engineId, datasetId, datasetProviderId, providerId, profileId: 'offline-profile',
        expectedAccountId: accountId, hardware: 'L4', steps: 120,
      },
    }, false);
    const preFaultBytes = fs.readFileSync(initial.filePath);
    const dispatchKey = approved.id + ':r0';
    expect(initial.getState()).toMatchObject({ paused: false, pauseReason: null, totalSpentCu: 0 });
    expect(approved).toMatchObject({ status: 'queued', pendingDispatchKey: null, activeRunId: null });

    const queueEvents = vi.fn();
    const queueListener = runtime.events.on('workflow.queue.updated', queueEvents);
    try {
      runtime.db.db.exec(
        "CREATE TRIGGER reject_workflow_enable BEFORE UPDATE ON plugins " +
        "WHEN NEW.id = '" + WORKFLOW_PLUGIN_ID + "' AND NEW.enabled = 1 " +
        "BEGIN SELECT RAISE(ABORT, 'fixture workflow enable rejected'); END;",
      );
      await expect(runtime.manager.enablePlugin(WORKFLOW_PLUGIN_ID)).rejects.toThrow();
      publishRepeatedCatalog(runtime);
      await drainScheduler();
      expect(launches(root)).toEqual([]);
      expect(runtime.runs.listRuns({ kind: 'train' })).toEqual([]);
      expect(runtime.registry.getWorkflowPort(WORKFLOW_PLUGIN_ID)).toBeNull();
      expect(runtime.manager.getPlugin(WORKFLOW_PLUGIN_ID)).toMatchObject({ enabled: false, status: 'disabled' });
      expect(runtime.db.getPluginState(WORKFLOW_PLUGIN_ID)).toMatchObject({ enabled: 0, status: 'disabled' });
      expect(runtime.db.getSetting(WORKFLOW_PLUGIN_ID, 'maxTotalCuBudget', 0)).toBe(budgetCu);
      expect(queueEvents).not.toHaveBeenCalled();
      expect(fs.readFileSync(initial.filePath)).toEqual(preFaultBytes);
      expect(new WorkflowQueueStore(queueDir).getItem(approved.id)).toEqual(approved);
    } finally { queueListener.dispose(); }

    runtime.db.db.exec('DROP TRIGGER reject_workflow_enable');
    await runtime.manager.enablePlugin(WORKFLOW_PLUGIN_ID);
    await vi.waitFor(() => {
      expect(new WorkflowQueueStore(queueDir).getItem(approved.id)).toMatchObject({
        status: 'running', activeRunId: runId, activeDispatchKey: dispatchKey, pendingDispatchKey: null, runHistoryIds: [runId],
      });
    }, { timeout: 2_500, interval: 25 });
    expect(launches(root)).toHaveLength(1);
    expect(launches(root)[0]).toMatchObject({
      payload: { queueId: approved.id, providerId, accountId, expectedAccountId: accountId, datasetId, steps: 120, hardware: 'L4' },
      options: { idempotencyKey: dispatchKey, expectedAccountId: accountId },
      workflowState: { enabled: 1, status: 'active' },
    });
    expect(runtime.runs.getRun(runId)?.config._idempotencyKey).toBe(dispatchKey);
    publishRepeatedCatalog(runtime);
    await drainScheduler();
    expect(launches(root)).toHaveLength(1);

    await runtime.close();
    runtime = openRuntime(root);
    await runtime.manager.discoverAndLoadAll();
    expect(runtime.runs.getRun(runId)?.status).toBe('running');
    expect(runtime.db.getPluginState(WORKFLOW_PLUGIN_ID)).toMatchObject({ enabled: 1, status: 'active' });
    publishRepeatedCatalog(runtime);
    await drainScheduler();
    expect(launches(root)).toHaveLength(1);
    runtime.runs.updateRun(runId, {
      status: 'completed',
      session: {
        id: 'p20-offline-session', name: 'Offline training session', providerId, accountId,
        hardware: 'L4', status: 'stopped', estimatedSpendCu: spentCu,
      },
    });
    await vi.waitFor(() => {
      expect(new WorkflowQueueStore(queueDir).getItem(approved.id)).toMatchObject({
        status: 'completed', estimatedCu, spentCu, settledRunIds: [runId],
      });
    }, { timeout: 2_500, interval: 25 });
    const completed = runtime.runs.getRun(runId);
    expect(completed?.session?.estimatedSpendCu).toBe(spentCu);
    runtime.events.emit({ type: 'run.updated', run: completed! });
    publishRepeatedCatalog(runtime);
    await drainScheduler();
    expect(new WorkflowQueueStore(queueDir).getState()).toMatchObject({
      paused: false, totalSpentCu: spentCu,
      items: [{ id: approved.id, estimatedCu, spentCu, runHistoryIds: [runId], settledRunIds: [runId] }],
    });
    expect(launches(root)).toHaveLength(1);
    expect(runtime.runs.listRuns({ kind: 'train' }).map((run) => run.id)).toEqual([runId]);
    expect(network).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(root, 'fixture-compute-mutations.jsonl'))).toBe(false);
  } finally {
    try { await runtime?.close(); }
    finally {
      vi.unstubAllGlobals();
      const resolved = fs.realpathSync(root);
      if (path.dirname(resolved) === tmp && path.basename(resolved).startsWith('stelaxis-p20-workflow-')) {
        fs.rmSync(resolved, { recursive: true, force: true });
      }
    }
  }
});

it.each(['overview', 'profile'] as const)(
  'stops the old workflow before dispatch when it is disabled during the %s lookup',
  async (gate) => {
    const tmp = fs.realpathSync(os.tmpdir());
    const root = fs.mkdtempSync(path.join(tmp, 'stelaxis-p20-workflow-'));
    const queueDir = path.join(root, 'plugin-data', WORKFLOW_PLUGIN_ID);
    const network = vi.fn(async () => { throw new Error('Offline workflow fixture forbids fetch'); });
    vi.stubGlobal('fetch', network);
    let entered = false;
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const checkpoint = async () => { entered = true; await blocked; };
    let runtime: Runtime | undefined;
    let oldRequest: Promise<unknown> | undefined;

    try {
      await stageWorkflowServer(root);
      stageTrainingFixture(root);
      runtime = openRuntime(root);
      runtime.db.setSetting(WORKFLOW_PLUGIN_ID, 'maxTotalCuBudget', budgetCu);
      await runtime.manager.discoverAndLoadAll();
      await drainScheduler();
      expect(runtime.manager.getPlugin(WORKFLOW_PLUGIN_ID)?.status).toBe('active');

      const provider = runtime.registry.getComputeProvider(providerId);
      const engine = runtime.registry.getTrainingEngine(engineId);
      const workload = runtime.registry.getTrainingWorkload(workloadId);
      const workflow = runtime.registry.getWorkflowPort(WORKFLOW_PLUGIN_ID);
      expect(provider).not.toBeNull();
      expect(engine).not.toBeNull();
      expect(workload).not.toBeNull();
      expect(workflow).not.toBeNull();
      const lookup = vi.spyOn(workload!, 'findRunByIdempotencyKey');
      if (gate === 'overview') {
        const realOverview = provider!.getOverview.bind(provider);
        provider!.getOverview = async (opts) => {
          expect(opts?.bypassCache).toBe(true);
          await checkpoint();
          return realOverview(opts);
        };
      } else {
        engine!.listModelProfiles = async () => {
          await checkpoint();
          return [];
        };
      }

      oldRequest = workflow!.enqueue({
        kind: 'train_single', title: 'P20 confirmed lifecycle race', scheduleAt: null,
        notifyOnFinish: false, autoRelayOnDisconnect: false, autoSwitchAccountOnLowCu: false,
        payload: {
          workloadId, engineId, datasetId, datasetProviderId, providerId, expectedAccountId: accountId,
          hardware: 'L4', steps: 120, ...(gate === 'overview' && { profileId: 'offline-profile' }),
        },
      }).catch((error: unknown) => error);
      await vi.waitFor(() => expect(entered).toBe(true), { timeout: 2_500, interval: 25 });
      const store = new WorkflowQueueStore(queueDir);
      const [item] = store.listItems();
      expect(item).toBeDefined();
      const key = item!.id + ':r0';
      expect(item).toMatchObject(gate === 'overview'
        ? { status: 'queued', pendingDispatchKey: null, activeRunId: null }
        : { status: 'dispatching', pendingDispatchKey: key, activeRunId: null });
      const bytesAtDisable = fs.readFileSync(store.filePath);

      await runtime.manager.disablePlugin(WORKFLOW_PLUGIN_ID);
      expect(runtime.manager.getPlugin(WORKFLOW_PLUGIN_ID)).toMatchObject({ enabled: false, status: 'disabled' });
      expect(runtime.db.getPluginState(WORKFLOW_PLUGIN_ID)).toMatchObject({ enabled: 0, status: 'disabled' });
      expect(runtime.registry.getWorkflowPort(WORKFLOW_PLUGIN_ID)).toBeNull();
      release();
      await oldRequest;
      await drainScheduler();
      expect(launches(root)).toEqual([]);
      expect(runtime.runs.listRuns({ kind: 'train' })).toEqual([]);
      expect(new WorkflowQueueStore(queueDir).getState()).toMatchObject({ totalSpentCu: 0 });

      if (gate === 'overview') {
        expect(fs.readFileSync(store.filePath)).toEqual(bytesAtDisable);
        expect(new WorkflowQueueStore(queueDir).getItem(item!.id)).toEqual(item);
      } else {
        expect(new WorkflowQueueStore(queueDir).getItem(item!.id)).toMatchObject({
          pendingDispatchKey: key, activeRunId: null, runHistoryIds: [],
        });
        lookup.mockClear();
        await runtime.manager.enablePlugin(WORKFLOW_PLUGIN_ID);
        await vi.waitFor(() => {
          expect(lookup).toHaveBeenCalledWith(key);
          expect(new WorkflowQueueStore(queueDir).getItem(item!.id)).toMatchObject({
            status: 'paused', pendingDispatchKey: key, activeRunId: null, runHistoryIds: [],
          });
        }, { timeout: 2_500, interval: 25 });
        publishRepeatedCatalog(runtime);
        await drainScheduler();
        expect(launches(root)).toEqual([]);
      }
      expect(network).not.toHaveBeenCalled();
      expect(fs.existsSync(path.join(root, 'fixture-compute-mutations.jsonl'))).toBe(false);
    } finally {
      release();
      try {
        await oldRequest;
        await runtime?.close();
      } finally {
        vi.unstubAllGlobals();
        const resolved = fs.realpathSync(root);
        if (path.dirname(resolved) === tmp && path.basename(resolved).startsWith('stelaxis-p20-workflow-')) {
          fs.rmSync(resolved, { recursive: true, force: true });
        }
      }
    }
  },
);
