import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { PluginManifestInput } from '@stelaxis/plugin-sdk';
import { describe, expect, it } from 'vitest';
import {
  CoreCapabilityRegistry, EventBus, StelaxisDatabase, PluginManager, RunOrchestrator,
} from '../src/index.js';

const pluginId = 'test.state-rollback';
const engineId = 'test.state-engine';
const pulseScope = 'test.state-rollback-pulse';
const candidateScope = 'test.state-rollback-candidate';
const candidateSetting = 'probeMode';
const originalVersion = '1.0.0';
const candidateVersion = '1.1.0';

function openRuntime(root: string) {
  const db = new StelaxisDatabase(path.join(root, 'stelaxis.db'));
  const events = new EventBus();
  const registry = new CoreCapabilityRegistry();
  const manager = new PluginManager({
    builtinPluginsDir: path.join(root, 'builtin'),
    userPluginsDir: path.join(root, 'user'),
    appDataRoot: root,
  }, db, events, registry, new RunOrchestrator(db, events));
  const catalog: { enabled: boolean; status: string; version: string }[] = [];
  const subscription = events.on('plugin.changed', (event) => {
    const plugin = event.plugins.find((candidate) => candidate.manifest.id === pluginId);
    if (plugin) catalog.push({ enabled: plugin.enabled, status: plugin.status, version: plugin.manifest.version });
  });
  let closed = false;

  return { db, events, registry, manager, catalog, async close() {
    if (closed) return;
    closed = true;
    try { await manager.shutdownAll(); }
    finally {
      subscription.dispose();
      db.close();
    }
  } };
}
type Runtime = ReturnType<typeof openRuntime>;

const journalRows = (file: string): string[] =>
  fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean) : [];

const clientSource = (generation: string): string => 'export default ' + JSON.stringify(generation) + ';\n';

function createFixture(sourceType: 'builtin' | 'user') {
  const parent = fs.realpathSync(os.tmpdir());
  const root = fs.mkdtempSync(path.join(parent, 'stelaxis-p20-state-'));
  const pluginDir = path.join(root, sourceType, pluginId);
  const dist = path.join(pluginDir, 'dist');
  const clientPath = path.join(dist, 'client.mjs');
  const journal = path.join(root, 'probe-events.log');
  const imports = path.join(root, 'helper-imports.log');
  const activationAttempts = path.join(root, 'candidate-activations.log');
  const opened: Runtime[] = [];
  fs.mkdirSync(dist, { recursive: true });

  function writePlugin(version: string, generation: string) {
    const external = sourceType === 'user';
    const isCandidate = external && generation === 'replacement';
    const serverFile = external ? 'server.mjs' : 'server-' + version + '.mjs';
    const manifest: PluginManifestInput = {
      id: pluginId,
      name: 'SQLite rollback fixture',
      version,
      apiVersion: '1',
      category: 'training-engine',
      entry: { server: './dist/' + serverFile, ...(external && { client: './dist/client.mjs' }) },
    };
    fs.writeFileSync(path.join(pluginDir, 'stelaxis.plugin.json'), JSON.stringify(manifest), 'utf8');

    const externalRoute = '    ctx.registerRoute({ method: "GET", path: "/lazy", async handler() {\n' +
      '      const helper = await import("./helper.mjs");\n' +
      '      return { body: { generation: helper.default } };\n' +
      '    } });\n';
    const candidateEffects =
      '    ctx.settings.set(' + JSON.stringify(candidateSetting) + ', "candidate-only");\n' +
      '    ctx.events.emit({ type: "settings.changed", scope: ' + JSON.stringify(candidateScope) + ' });\n' +
      '    fs.appendFileSync(' + JSON.stringify(activationAttempts) + ', generation + "\\n", "utf8");\n';
    const moduleSource = 'import fs from "node:fs";\n' +
      'const generation = ' + JSON.stringify(generation) + ';\n' +
      'const engineId = ' + JSON.stringify(engineId) + ';\n' +
      'const journal = ' + JSON.stringify(journal) + ';\n' +
      'const pulse = ' + JSON.stringify(pulseScope) + ';\n' +
      'export default {\n' +
      '  activate(ctx) {\n' +
      '    ctx.registerRoute({ method: "GET", path: "/probe", handler: () => ({ body: { generation } }) });\n' +
      (external ? externalRoute : '') + (isCandidate ? candidateEffects : '') +
      '    ctx.registry.registerTrainingEngine({\n' +
      '      id: engineId, displayName: "SQLite rollback fixture", description: "Offline",\n' +
      '      async getVersionInfo() { return { pinnedRef: generation, mode: "custom" }; },\n' +
      '      async listRecipes() { return []; }, async importRecipe(recipe) { return recipe; },\n' +
      '      buildInstallScript() { return ""; }, buildJobFiles() { return []; },\n' +
      '      buildLaunchScript() { return ""; }, parseLogLine() { return null; }\n' +
      '    });\n' +
      '    ctx.events.on("settings.changed", (event) => {\n' +
      '      if (event.scope === pulse) fs.appendFileSync(journal, generation + "\\n", "utf8");\n' +
      '    });\n' +
      '  },\n' +
      '};\n';
    fs.writeFileSync(path.join(dist, serverFile), moduleSource, 'utf8');
    if (external) {
      fs.writeFileSync(clientPath, clientSource(generation), 'utf8');
      fs.writeFileSync(path.join(dist, 'helper.mjs'), 'import fs from "node:fs";\n'
        + 'fs.appendFileSync(' + JSON.stringify(imports) + ', ' + JSON.stringify(generation + '\n') + ', "utf8");\n'
        + clientSource(generation), 'utf8');
    }
  }

  writePlugin(originalVersion, 'original');
  return {
    pluginDir, clientPath, imports, activationAttempts, writePlugin,
    open() {
      const runtime = openRuntime(root);
      opened.push(runtime);
      return runtime;
    },
    pulse(runtime: Runtime, expected: string[]) {
      const before = journalRows(journal).length;
      runtime.events.emit({ type: 'settings.changed', scope: pulseScope });
      expect(journalRows(journal).slice(before)).toEqual(expected);
    },
    async dispose() {
      try {
        for (const runtime of opened.reverse()) await runtime.close();
      } finally {
        const resolved = fs.realpathSync(root);
        if (path.dirname(resolved) === parent && path.basename(resolved).startsWith('stelaxis-p20-state-')) {
          fs.rmSync(resolved, { recursive: true, force: true });
        }
      }
    },
  };
}

async function withFixture(run: (fixture: ReturnType<typeof createFixture>) => Promise<void>, sourceType: 'builtin' | 'user' = 'builtin') {
  const fixture = createFixture(sourceType);
  try { await run(fixture); }
  finally { await fixture.dispose(); }
}

async function callRoute(runtime: Runtime, route: string, generation: string) {
  const match = runtime.manager.matchRoute(pluginId, 'GET', route);
  expect(match).not.toBeNull();
  expect(match!.signal.aborted).toBe(false);
  const response = await match!.route.handler({
    method: 'GET', path: route, query: {}, params: match!.params, body: undefined, headers: {}, signal: match!.signal,
  });
  expect(response.body).toEqual({ generation });
  return match!;
}

async function expectActive(runtime: Runtime, version: string, generation: string) {
  expect(runtime.manager.getPlugin(pluginId)).toMatchObject({
    enabled: true, status: 'active', manifest: { version },
  });
  const matched = await callRoute(runtime, '/probe', generation);
  expect(await runtime.registry.getTrainingEngine(engineId)?.getVersionInfo()).toEqual({ pinnedRef: generation, mode: 'custom' });
  return matched;
}

function expectUnavailable(runtime: Runtime) {
  expect(runtime.manager.matchRoute(pluginId, 'GET', '/probe')).toBeNull();
  expect(runtime.registry.getTrainingEngine(engineId)).toBeNull();
}

function rejectReloadWrites(runtime: Runtime) {
  runtime.db.db.exec(
    "CREATE TRIGGER reject_reload BEFORE UPDATE ON plugins " +
    "WHEN NEW.id = '" + pluginId + "' AND NEW.enabled = 1 BEGIN SELECT RAISE(ABORT, 'fixture reload write rejected'); END;",
  );
}

function activeVersion(runtime: Runtime): number {
  const version = runtime.manager.getPlugin(pluginId)?.loadedAt;
  expect(typeof version).toBe('number');
  return version!;
}

async function expectRestored(runtime: Runtime, previous: Awaited<ReturnType<typeof expectActive>>, version: number) {
  const restored = await expectActive(runtime, originalVersion, 'original');
  const restoredVersion = activeVersion(runtime);
  expect(restoredVersion).not.toBe(version);
  expect(previous.signal.aborted).toBe(true);
  expect(restored.signal).not.toBe(previous.signal);
  expect(runtime.manager.isRetiredRoute(pluginId, version, 'GET', '/probe')).toBe(true);
  expect(runtime.manager.isRetiredRoute(pluginId, restoredVersion, 'GET', '/probe')).toBe(false);
  expect(runtime.catalog).toEqual([{ enabled: true, status: 'active', version: originalVersion }]);
}

describe('P20 plugin lifecycle after SQLite write failures', () => {
  it('rolls back failed capability persistence on enable, then retries and reopens active', async () => withFixture(async (fixture) => {
    const runtime = fixture.open();
    runtime.db.upsertPluginState({
      id: pluginId, enabled: 0, source_type: 'builtin', source_path: fixture.pluginDir,
      version: originalVersion, status: 'disabled', last_error: null,
    });
    await runtime.manager.discoverAndLoadAll();
    const before = runtime.db.getPluginState(pluginId);
    expect(before).toMatchObject({ enabled: 0, status: 'disabled' });
    expect(runtime.db.getPluginRunCapabilities(pluginId)).toEqual([]);
    runtime.catalog.length = 0;

    runtime.db.db.exec(
      "CREATE TRIGGER reject_capability BEFORE INSERT ON plugin_run_capabilities " +
      "WHEN NEW.plugin_id = '" + pluginId + "' BEGIN SELECT RAISE(ABORT, 'fixture capability write rejected'); END;",
    );
    await expect(runtime.manager.enablePlugin(pluginId)).rejects.toThrow();
    expect(runtime.db.getPluginState(pluginId)).toEqual(before);
    expect(runtime.db.getPluginRunCapabilities(pluginId)).toEqual([]);
    expect(runtime.manager.getPlugin(pluginId)).toMatchObject({ enabled: false, status: 'disabled' });
    expectUnavailable(runtime);
    fixture.pulse(runtime, []);
    expect(runtime.catalog).toEqual([]);

    runtime.db.db.exec('DROP TRIGGER reject_capability');
    await runtime.manager.enablePlugin(pluginId);
    await expectActive(runtime, originalVersion, 'original');
    expect(runtime.db.getPluginState(pluginId)).toMatchObject({ enabled: 1, status: 'active' });
    expect(runtime.db.getPluginRunCapabilities(pluginId)).toEqual([{ kind: 'engine', id: engineId }]);
    expect(runtime.catalog).toEqual([{ enabled: true, status: 'active', version: originalVersion }]);
    fixture.pulse(runtime, ['original']);
    await runtime.close();

    const reopened = fixture.open();
    expect(reopened.db.getPluginState(pluginId)).toMatchObject({ enabled: 1, status: 'active' });
    expect(reopened.db.getPluginRunCapabilities(pluginId)).toEqual([{ kind: 'engine', id: engineId }]);
    await reopened.manager.discoverAndLoadAll();
    await expectActive(reopened, originalVersion, 'original');
    fixture.pulse(reopened, ['original']);
  }));

  it('keeps the existing route, engine and subscription when writing disabled fails', async () => withFixture(async (fixture) => {
    const runtime = fixture.open();
    await runtime.manager.discoverAndLoadAll();
    const previousRoute = await expectActive(runtime, originalVersion, 'original');
    const previousState = runtime.db.getPluginState(pluginId);
    const previousCapabilities = runtime.db.getPluginRunCapabilities(pluginId);
    runtime.catalog.length = 0;

    runtime.db.db.exec(
      "CREATE TRIGGER reject_disable BEFORE UPDATE ON plugins " +
      "WHEN NEW.id = '" + pluginId + "' AND NEW.enabled = 0 BEGIN SELECT RAISE(ABORT, 'fixture disable write rejected'); END;",
    );
    await expect(runtime.manager.disablePlugin(pluginId)).rejects.toThrow();
    expect(runtime.db.getPluginState(pluginId)).toEqual(previousState);
    expect(runtime.db.getPluginRunCapabilities(pluginId)).toEqual(previousCapabilities);
    expect(previousRoute.signal.aborted).toBe(false);
    await expectActive(runtime, originalVersion, 'original');
    fixture.pulse(runtime, ['original']);
    expect(runtime.catalog).toEqual([]);

    runtime.db.db.exec('DROP TRIGGER reject_disable');
    await runtime.manager.disablePlugin(pluginId);
    expect(runtime.manager.getPlugin(pluginId)).toMatchObject({ enabled: false, status: 'disabled' });
    expect(runtime.db.getPluginState(pluginId)).toMatchObject({ enabled: 0, status: 'disabled' });
    expectUnavailable(runtime);
    expect(previousRoute.signal.aborted).toBe(true);
    fixture.pulse(runtime, []);
    expect(runtime.catalog).toEqual([{ enabled: false, status: 'disabled', version: originalVersion }]);
  }));

  it('restores the original activation when the reload write fails, then retries and reopens the replacement', async () => withFixture(async (fixture) => {
    const runtime = fixture.open();
    await runtime.manager.discoverAndLoadAll();
    const previousRoute = await expectActive(runtime, originalVersion, 'original');
    const previousVersion = activeVersion(runtime);
    const before = runtime.db.getPluginState(pluginId);
    fixture.writePlugin(candidateVersion, 'replacement');
    runtime.catalog.length = 0;

    rejectReloadWrites(runtime);
    await expect(runtime.manager.reloadPlugin(pluginId)).rejects.toThrow();
    expect(runtime.db.getPluginState(pluginId)).toEqual(before);
    await expectRestored(runtime, previousRoute, previousVersion);
    fixture.pulse(runtime, ['original']);

    runtime.catalog.length = 0;
    runtime.db.db.exec('DROP TRIGGER reject_reload');
    await runtime.manager.reloadPlugin(pluginId);
    await expectActive(runtime, candidateVersion, 'replacement');
    expect(runtime.db.getPluginState(pluginId)).toMatchObject({ enabled: 1, status: 'active', version: candidateVersion });
    expect(runtime.catalog).toEqual([{ enabled: true, status: 'active', version: candidateVersion }]);
    fixture.pulse(runtime, ['replacement']);
    await runtime.close();

    const reopened = fixture.open();
    expect(reopened.db.getPluginState(pluginId)).toMatchObject({ enabled: 1, status: 'active', version: candidateVersion });
    await reopened.manager.discoverAndLoadAll();
    await expectActive(reopened, candidateVersion, 'replacement');
    fixture.pulse(reopened, ['replacement']);
  }));

  it('restores external client and never-imported helper bytes while hiding candidate settings and events', async () => withFixture(async (fixture) => {
    const runtime = fixture.open();
    runtime.db.setSetting(pluginId, candidateSetting, 'committed-original');
    await runtime.manager.discoverAndLoadAll();
    const previousRoute = await expectActive(runtime, originalVersion, 'original');
    const previousVersion = activeVersion(runtime);
    const previousClient = runtime.manager.getClientBundlePath(pluginId);
    expect(previousClient).not.toBeNull();
    expect(fs.readFileSync(previousClient!, 'utf8')).toBe(clientSource('original'));
    expect(runtime.manager.matchRoute(pluginId, 'GET', '/lazy')).not.toBeNull();
    expect(journalRows(fixture.imports)).toEqual([]);
    const settingsEvents: string[] = [];
    const listener = runtime.events.on('settings.changed', (event) => {
      if (event.scope === pluginId || event.scope === candidateScope) settingsEvents.push(event.scope);
    });
    runtime.catalog.length = 0;

    try {
      fixture.writePlugin(candidateVersion, 'replacement');
      expect(fs.readFileSync(fixture.clientPath, 'utf8')).toBe(clientSource('replacement'));
      rejectReloadWrites(runtime);
      await expect(runtime.manager.reloadPlugin(pluginId)).rejects.toThrow();
      expect(journalRows(fixture.activationAttempts)).toEqual(['replacement']);
      await expectRestored(runtime, previousRoute, previousVersion);
      expect(runtime.manager.isRetiredClient(pluginId, previousVersion)).toBe(true);
      expect(runtime.manager.isRetiredClient(pluginId, activeVersion(runtime))).toBe(false);
      expect(runtime.manager.isRetiredRoute(pluginId, previousVersion, 'GET', '/lazy')).toBe(true);
      expect(runtime.db.getSetting(pluginId, candidateSetting, '')).toBe('committed-original');
      expect(settingsEvents).toEqual([]);
      const restoredClient = runtime.manager.getClientBundlePath(pluginId);
      expect(restoredClient).not.toBeNull();
      expect(restoredClient).not.toBe(fixture.clientPath);
      expect(fs.readFileSync(restoredClient!, 'utf8')).toBe(clientSource('original'));
      expect(journalRows(fixture.imports)).toEqual([]);
      await callRoute(runtime, '/lazy', 'original');
      expect(journalRows(fixture.imports)).toEqual(['original']);
      fixture.pulse(runtime, ['original']);

      runtime.catalog.length = 0;
      runtime.db.db.exec('DROP TRIGGER reject_reload');
      await runtime.manager.reloadPlugin(pluginId);
      await expectActive(runtime, candidateVersion, 'replacement');
      await callRoute(runtime, '/lazy', 'replacement');
      expect(journalRows(fixture.imports)).toEqual(['original', 'replacement']);
      expect(runtime.db.getSetting(pluginId, candidateSetting, '')).toBe('candidate-only');
      expect(runtime.catalog).toEqual([{ enabled: true, status: 'active', version: candidateVersion }]);
      const upgradedClient = runtime.manager.getClientBundlePath(pluginId);
      expect(upgradedClient).not.toBeNull();
      expect(fs.readFileSync(upgradedClient!, 'utf8')).toBe(clientSource('replacement'));
    } finally {
      listener.dispose();
    }
  }, 'user'));
});
