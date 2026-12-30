import type { ComputeOverview } from '@stelaxis/plugin-sdk';
import type { WslColabDriverOpts } from './driverTypes.js';
import { accountState } from './balances.js';
import { probeWslEnvironment, runPatchScript, type EnvironmentReport } from './wslHost.js';
import type { WslProxyBridge } from './wslProxyBridge.js';

export function canReuseOverview(cache: { ts: number; data: ComputeOverview }, now = Date.now()): boolean {
  return now >= cache.ts && now - cache.ts < 2_000 && cache.data.accounts.every((account) =>
    account.balanceCu == null || accountState(account, now) === 'known');
}

export class DriverEnvironment {
  private envCache: { ts: number; sig: string; data: EnvironmentReport } | null = null;
  private patchMutation: Promise<unknown> | null = null;
  private inflightEnv: Promise<EnvironmentReport> | null = null;
  constructor(private readonly opts: WslColabDriverOpts, private readonly proxyBridge: WslProxyBridge) {}

  clear(): void {
    this.envCache = null;
    this.inflightEnv = null;
  }

  async get(force = false): Promise<EnvironmentReport> {
    const sig = `${this.opts.getDistro()}|${this.opts.getColabPath()}|${this.opts.getPythonPath()}|${this.opts.getProxyUrl?.() ?? ''}`;
    if (!force && this.envCache && this.envCache.sig === sig && Date.now() - this.envCache.ts < 30_000) return this.envCache.data;
    if (!force && this.inflightEnv) return this.inflightEnv;
    const task = probeWslEnvironment({
      distro: this.opts.getDistro(), pluginRootDir: this.opts.pluginRootDir, colabPath: this.opts.getColabPath(),
      pythonPath: this.opts.getPythonPath(), configuredProxyUrl: this.opts.getProxyUrl?.(),
      proxyBridge: this.proxyBridge, forceNetworkProbe: force,
    }).then((data) => { if (this.inflightEnv === task) this.envCache = { ts: Date.now(), sig, data }; return data; })
      .finally(() => { if (this.inflightEnv === task) this.inflightEnv = null; });
    this.inflightEnv = task;
    return task;
  }
  async reapplyPatches(action: 'apply' | 'rollback' = 'apply') {
    if (this.patchMutation) return { ok: false, degraded: false, summary: '已有 CLI 补丁操作正在运行' };
    const job = runPatchScript(this.opts.getDistro(), this.opts.pluginRootDir, this.opts.getColabPath(), this.opts.getPythonPath(), action);
    this.patchMutation = job;
    const res = await job.finally(() => { if (this.patchMutation === job) this.patchMutation = null; });
    this.clear();
    await this.get(true).catch(() => {});
    this.opts.onChanged();
    return res;
  }
}
