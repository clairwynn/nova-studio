import type { Disposable, StelaxisEvent } from '@stelaxis/plugin-sdk';
import { StelaxisDatabase, type PluginStateRow } from '../db/database.js';
import type { EventBus } from '../events/eventBus.js';
import { CoreCapabilityRegistry } from '../registry/capabilityRegistry.js';
import type { RunCapabilityReference } from '../registry/runCapabilityOwnership.js';
import { PluginLifecycleKernelError } from './lifecycleError.js';
import { SettingsMigrationConflictError } from './settingsMigration.js';

/**
 * Migration and activation run against a private SQLite settings snapshot until
 * both the process and the on-disk plugin can be committed. Live writes remain
 * permitted and a CAS observes them before replacing the scope.
 */
export class PluginUpgradeActivation {
  private shadow: StelaxisDatabase | null;
  private registrations: Array<() => void> = [];
  private startedRegistrations: Array<() => void | Promise<void>> = [];
  private buffered: StelaxisEvent[] = [];
  private settingsChanged = false;
  private publishing = false;
  readonly registry = new CoreCapabilityRegistry();
  readonly preservedSecretKeys: ReadonlySet<string>;
  readonly migrationEvents = { emit: (event: StelaxisEvent) => this.emit(event) };

  constructor(private readonly live: StelaxisDatabase, private readonly scope: string, private readonly bus: EventBus) {
    const baseline = live.getScopeSettingsBaseline(scope);
    this.baseline = baseline;
    this.preservedSecretKeys = new Set(baseline.entries.filter((row) => row.isSecret === 1).map((row) => row.key));
    const shadow = new StelaxisDatabase(':memory:');
    try {
      shadow.seedUpgradeSettings(scope, baseline);
    } catch (err) {
      shadow.close();
      throw err;
    }
    this.shadow = shadow;
  }

  private readonly baseline: ReturnType<StelaxisDatabase['getScopeSettingsBaseline']>;

  get pending(): boolean {
    return this.shadow !== null;
  }

  get settings(): StelaxisDatabase {
    return this.shadow ?? this.live;
  }

  emit(event: StelaxisEvent): void {
    if (!this.pending && !this.publishing) this.bus.emit(event);
    else if (event.type === 'settings.changed' && event.scope === this.scope) this.settingsChanged = true;
    else this.buffered.push(event);
  }

  register(start: () => Disposable): Disposable {
    if (!this.pending) return start();
    let cancelled = false;
    let live: Disposable | undefined;
    const dispose = () => {
      cancelled = true;
      const resource = live;
      live = undefined;
      return resource?.dispose();
    };
    this.registrations.push(() => {
      if (cancelled) return;
      live = start();
      this.startedRegistrations.push(dispose);
    });
    return { dispose };
  }

  startRegistrations(): void {
    for (const start of this.registrations.splice(0)) start();
  }

  revokeRegistrations(): void {
    for (const dispose of this.startedRegistrations.splice(0).reverse()) {
      try { void Promise.resolve(dispose()).catch(() => {}); }
      catch { /* continue revoking the other host resources */ }
    }
  }

  protectRunWrites(): void {
    if (this.pending) {
      throw new PluginLifecycleKernelError('UPGRADE_ACTIVATION_RUN_WRITE', '插件升级提交前不能改写任务数据');
    }
  }

  commit(row: Omit<PluginStateRow, 'updated_at'>, references: readonly RunCapabilityReference[]): void {
    const next = this.settings.getScopeSettingsBaseline(this.scope);
    if (!this.live.commitPluginUpgrade(row, this.baseline, next, references)) {
      const reason = this.live.getScopeSchemaVersion(this.scope) === this.baseline.version ? 'settings_changed' : 'version_changed';
      throw new SettingsMigrationConflictError(this.scope, reason);
    }
  }

  release(publish: boolean, publishRuntime?: () => void): void {
    this.shadow?.close();
    this.shadow = null;
    this.registrations.length = 0;
    this.startedRegistrations.length = 0;
    if (publish) {
      this.publishing = true;
      try { publishRuntime?.(); } finally { this.publishing = false; }
    }
    const buffered = this.buffered.splice(0);
    const settingsChanged = this.settingsChanged;
    this.settingsChanged = false;
    if (!publish) return;
    if (settingsChanged) this.bus.emit({ type: 'settings.changed', scope: this.scope });
    for (const event of buffered) this.bus.emit(event);
  }
}
