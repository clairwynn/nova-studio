import fs from 'node:fs';
import path from 'node:path';
import type { PluginDescriptor, PluginGroupSummary, PluginManifest, PluginRouteDefinition, SidebarNavItem } from '@stelaxis/plugin-sdk';
import { PluginLifecycle } from './pluginLifecycle.js';
import { matchPathTemplate, resolveContainedRealFile, type LoadedPluginEntry, type RetiredActivation, type PluginManagerOptions } from './pluginEntry.js';
import { validatePluginDir } from './pluginInstaller.js';
import { recoverPendingUpgrades } from './pluginUpgradeFiles.js';
import type { StelaxisDatabase } from '../db/database.js';
import type { EventBus } from '../events/eventBus.js';
import type { CoreCapabilityRegistry } from '../registry/capabilityRegistry.js';
import type { RunOrchestrator } from '../runs/runOrchestrator.js';
import { buildPluginGroupsView, buildSidebarNavigation } from './pluginGrouping.js';

export class PluginInUseError extends Error {
  readonly code = 'PLUGIN_IN_USE';
  constructor(
    readonly pluginId: string,
    readonly activeRuns: { id: string; title: string; status: string; pluginId: string }[],
  ) {
    const names = activeRuns.map((r) => `${r.title} (${r.status})`).join('、');
    super(`插件「${pluginId}」正被 ${activeRuns.length} 个活跃任务使用（${names}），为防云卡失管已拦截操作`);
    this.name = 'PluginInUseError';
  }
}

export class PluginCatalog {
  protected readonly entries = new Map<string, LoadedPluginEntry>();
  private readonly retired = new Map<string, RetiredActivation[]>();
  private mutationQueue: Promise<unknown> = Promise.resolve();
  private catalogRevision = 0;

  protected readonly lifecycle: PluginLifecycle;

  constructor(
    protected readonly opts: PluginManagerOptions,
    protected readonly storage: StelaxisDatabase,
    protected readonly events: EventBus,
    protected readonly registry: CoreCapabilityRegistry,
    protected readonly runs: RunOrchestrator,
  ) {
    this.lifecycle = new PluginLifecycle(this.entries, this.retired, opts, storage, events, registry, runs);
  }

  protected enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const task = this.mutationQueue.then(fn, fn);
    this.mutationQueue = task.catch(() => {});
    return task;
  }

  protected getBuiltinIdSet(): Set<string> {
    const ids = new Set<string>();
    for (const [id, entry] of this.entries.entries()) {
      if (entry.descriptor.sourceType === 'builtin') ids.add(id);
    }
    if (fs.existsSync(this.opts.builtinPluginsDir)) {
      for (const dirent of fs.readdirSync(this.opts.builtinPluginsDir, { withFileTypes: true })) {
        if (!dirent.isDirectory() || dirent.name.startsWith('.')) continue;
        try {
          const m = validatePluginDir(path.join(this.opts.builtinPluginsDir, dirent.name));
          ids.add(m.id);
        } catch {
          // ignore invalid dir
        }
      }
    }
    return ids;
  }

  runtimeCounts(): { active: number; routes: number; disposables: number } {
    let active = 0, routes = 0, disposables = 0;
    for (const entry of this.entries.values()) {
      if (entry.descriptor.status === 'active') active++;
      routes += entry.routes.length;
      disposables += entry.subscriptions.length;
    }
    return { active, routes, disposables };
  }

  listPlugins(): PluginDescriptor[] {
    return Array.from(this.entries.values())
      .map((e) => e.descriptor)
      .sort((a, b) => a.manifest.id.localeCompare(b.manifest.id));
  }

  getPlugin(pluginId: string): PluginDescriptor | null {
    return this.entries.get(pluginId)?.descriptor ?? null;
  }

  listPluginGroups(): PluginGroupSummary[] {
    return buildPluginGroupsView(this.listPlugins());
  }

  listSidebarNavigation(): SidebarNavItem[] {
    return buildSidebarNavigation(this.listPlugins());
  }

  getClientBundlePath(pluginId: string): string | null {
    const entry = this.entries.get(pluginId);
    if (!entry || entry.transitioning || entry.descriptor.status !== 'active' || !entry.descriptor.manifest.entry.client) {
      return null;
    }
    return resolveContainedRealFile(entry.snapshot?.root ?? entry.descriptor.sourcePath, entry.descriptor.manifest.entry.client);
  }

  isRetiredRoute(pluginId: string, version: number | undefined, method: string, subPath: string): boolean {
    const activations = this.retired.get(pluginId);
    const retired = version === undefined
      ? (this.entries.get(pluginId)?.transitioning ? activations?.at(-1) : undefined)
      : activations?.find((activation) => activation.version === version);
    return retired?.routes.some((route) => route.method === method.toUpperCase()
      && matchPathTemplate(route.path, subPath) !== null) ?? false;
  }

  isRetiredClient(pluginId: string, version: number): boolean {
    return this.retired.get(pluginId)?.some((activation) => activation.version === version && activation.hasClient) ?? false;
  }

  matchRoute(
    pluginId: string,
    method: string,
    subPath: string,
  ): { route: PluginRouteDefinition; params: Record<string, string>; signal: AbortSignal } | null {
    const entry = this.entries.get(pluginId);
    if (!entry || entry.descriptor.status !== 'active' || !entry.routeScope || entry.transitioning) return null;

    const cleanSub = subPath.startsWith('/') ? subPath : `/${subPath}`;
    for (const route of entry.routes) {
      if (route.method !== method.toUpperCase()) continue;
      const params = matchPathTemplate(route.path, cleanSub);
      if (params !== null) {
        return { route, params, signal: entry.routeScope.signal };
      }
    }
    return null;
  }

  discoverAndLoadAll(trace?: (phase: string) => void): Promise<PluginDescriptor[]> {
    return this.enqueue(async () => {
      const blocked = recoverPendingUpgrades(this.opts.userPluginsDir, this.opts.appDataRoot, this.storage);
      const found = this.scanDirectories().filter((item) => !blocked.has(item.manifest.id));
      trace?.('plugins.scanned');
      const foundIds = new Set(found.map((f) => f.manifest.id));
      for (const [id, entry] of this.entries) {
        if (!foundIds.has(id) && entry.descriptor.status === 'active') this.assertNotInUse(id);
      }
      for (const [id, entry] of this.entries) {
        if (!foundIds.has(id)) {
          if (entry.descriptor.status === 'active') {
            await this.lifecycle.deactivateEntry(entry);
          }
          this.entries.delete(id);
        }
      }
      for (const item of found) {
        const saved = this.storage.getPluginState(item.manifest.id);
        const enabled = saved ? saved.enabled === 1 : true;
        const existing = this.entries.get(item.manifest.id);
        if (existing && existing.descriptor.status === 'active') {
          continue;
        }
        this.entries.set(item.manifest.id, {
          descriptor: {
            manifest: item.manifest,
            sourceType: item.sourceType,
            sourcePath: item.sourcePath,
            enabled,
            status: 'disabled',
            lastError: null,
            loadedAt: null,
          },
          module: null,
          subscriptions: [],
          routes: [],
        });
      }

      const priority: Record<PluginManifest['category'], number> = {
        'compute-provider': 10,
        storage: 15,
        dataset: 20,
        'training-engine': 30,
        workload: 40,
        automation: 45,
        utility: 50,
      };
      const ordered = Array.from(this.entries.values()).sort(
        (a, b) => priority[a.descriptor.manifest.category] - priority[b.descriptor.manifest.category],
      );

      for (const item of ordered) {
        if (item.descriptor.enabled && item.descriptor.status !== 'active') {
          const traceEntry = trace ? (phase: string) => trace(item.descriptor.manifest.id + '.' + phase) : undefined;
          await this.lifecycle.activateEntry(item, undefined, false, traceEntry);
        } else if (!item.descriptor.enabled) {
          this.lifecycle.persistState(item.descriptor);
        }
      }

      this.broadcastChange();
      return this.listPlugins();
    });
  }

  isPluginDisabled(pluginId: string): boolean {
    const entry = this.entries.get(pluginId);
    return Boolean(entry && (!entry.descriptor.enabled || entry.descriptor.status !== 'active'));
  }

  protected assertNotInUse(pluginId: string, force?: boolean): void {
    if (force) return;
    const active = this.runs.listActiveRunsForPlugin(pluginId, [
      ...this.storage.getPluginRunCapabilities(pluginId),
      ...this.registry.referencesForRunDependency(pluginId),
    ]);
    if (active.length > 0) {
      throw new PluginInUseError(
        pluginId,
        active.map((r) => ({ id: r.id, title: r.title, status: r.status, pluginId: r.pluginId })),
      );
    }
  }

  protected reconcileIfActive(entry: LoadedPluginEntry): void {
    if (entry.descriptor.status === 'active') {
      void this.runs
        .reconcileActiveRuns({
          pluginId: entry.descriptor.manifest.id,
          isPluginDisabled: (id) => this.isPluginDisabled(id),
        })
        .catch(() => {});
    }
  }

  private scanDirectories(): { manifest: PluginManifest; sourceType: 'builtin' | 'user'; sourcePath: string }[] {
    const out: { manifest: PluginManifest; sourceType: 'builtin' | 'user'; sourcePath: string }[] = [];
    const seen = new Set<string>();
    const roots: { dir: string; type: 'builtin' | 'user' }[] = [
      { dir: this.opts.builtinPluginsDir, type: 'builtin' },
      { dir: this.opts.userPluginsDir, type: 'user' },
    ];
    for (const root of roots) {
      if (!fs.existsSync(root.dir)) continue;
      for (const dirent of fs.readdirSync(root.dir, { withFileTypes: true })) {
        if (!dirent.isDirectory() || dirent.name.startsWith('.')) continue;
        const full = path.join(root.dir, dirent.name);
        if (!fs.existsSync(path.join(full, 'stelaxis.plugin.json'))) continue;
        try {
          const manifest = validatePluginDir(full);
          if (seen.has(manifest.id)) {
            console.warn(
              `[PluginManager] 检测到重复插件 ID「${manifest.id}」，已跳过后扫描目录：${full}`,
            );
            continue;
          }
          seen.add(manifest.id);
          out.push({ manifest, sourceType: root.type, sourcePath: full });
        } catch (err) {
          console.warn(`[PluginManager] 跳过无效插件目录 ${full}:`, err instanceof Error ? err.message : err);
        }
      }
    }
    return out;
  }

  protected broadcastChange(): void {
    this.events.emit({ type: 'plugin.changed', plugins: this.listPlugins().map((plugin) => ({ ...plugin })), revision: ++this.catalogRevision });
  }
}
