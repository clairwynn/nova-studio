import type { ParsedProxyEndpoint, ProxyResolution } from './proxyDisplay.js';
import {
  defaultSleepAbortable,
  detectWindowsSystemProxy,
  isWindowsTcpReachable,
  probeGoogleFromWsl,
  runBoundedSelfHealLoop,
  runProxyResolveStrategy,
  type WslProxyBridgeDeps,
} from './proxyProbe.js';
import { spawnProxyBridgeChild, type ActiveProxyChild } from './proxySubprocess.js';

export {
  BRIDGE_MAGIC, BridgeFrameDecoder, encodeBridgeFrame, formatProxyEndpointForDisplay,
  formatProxyUrlForDisplay, FRAME_CLOSE, FRAME_DATA, FRAME_OPEN, FRAME_READY,
  parseProxyEndpoint, parseWindowsProxyServer,
  type DecodedBridgeFrame, type ParsedProxyEndpoint, type ProxyMode, type ProxyResolution,
} from './proxyDisplay.js';
export { detectWindowsSystemProxy, isWindowsTcpReachable, type WslProxyBridgeDeps } from './proxyProbe.js';

const DEFAULT_RECONNECT_BACKOFF_MS: readonly number[] = [1_000, 2_000, 4_000];
const DEFAULT_MAX_HEAL_WINDOW_MS = 10_000;
const DEFAULT_UPSTREAM_FAILURE_THRESHOLD = 3;

interface ResolveContext {
  distro: string;
  pluginRootDir: string;
  configuredProxyUrl: string;
}

export class WslProxyBridge {
  private activeChild: ActiveProxyChild | null = null;
  private customBridgeAlive = false;
  private lastBridgeFailure = '';
  private cache: { ts: number; sig: string; data: ProxyResolution } | null = null;
  private inflight: { sig: string; epoch: number; forced: boolean; promise: Promise<ProxyResolution> } | null = null;
  private healingPromise: Promise<ProxyResolution | null> | null = null;
  private healingSig = '';
  private healAbort: AbortController | null = null;
  private lastContext: ResolveContext | null = null;
  private epoch = 0;
  private readonly hasCustomBridge: boolean;
  private readonly probeGoogle: (distro: string, proxyUrl?: string) => Promise<boolean>;
  private readonly checkWindowsTcp: (host: string, port: number, timeoutMs?: number) => Promise<boolean>;
  private readonly detectSystemProxy: () => Promise<string | null>;
  private readonly customEnsureBridge?: (d: string, root: string, up: ParsedProxyEndpoint) => Promise<string | null>;
  private readonly customAliveCheck?: () => boolean;
  private readonly reconnectBackoffMs: readonly number[];
  private readonly maxHealWindowMs: number;
  private readonly upstreamFailureThreshold: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly onStateChanged?: (resolution: ProxyResolution) => void;

  constructor(deps?: WslProxyBridgeDeps) {
    this.hasCustomBridge = Boolean(deps?.ensureBridge);
    this.probeGoogle = deps?.probeGoogleFromWsl ?? probeGoogleFromWsl;
    this.checkWindowsTcp = deps?.isWindowsTcpReachable ?? isWindowsTcpReachable;
    this.detectSystemProxy = deps?.detectWindowsSystemProxy ?? detectWindowsSystemProxy;
    this.customEnsureBridge = deps?.ensureBridge;
    this.customAliveCheck = deps?.isBridgeAlive;
    this.reconnectBackoffMs = deps?.reconnectBackoffMs ?? DEFAULT_RECONNECT_BACKOFF_MS;
    this.maxHealWindowMs = deps?.maxHealWindowMs ?? DEFAULT_MAX_HEAL_WINDOW_MS;
    this.upstreamFailureThreshold = Math.max(1, deps?.upstreamFailureThreshold ?? DEFAULT_UPSTREAM_FAILURE_THRESHOLD);
    this.now = deps?.now ?? (() => Date.now());
    this.sleep = deps?.sleep ?? defaultSleepAbortable;
    this.onStateChanged = deps?.onStateChanged;
  }

  private isCurrentBridgeAlive(): boolean {
    if (this.customAliveCheck) return this.customAliveCheck();
    if (this.hasCustomBridge) return this.customBridgeAlive;
    return Boolean(this.activeChild?.isAlive());
  }

  getCachedEffectiveProxyUrl(configuredProxyUrl?: string): string {
    if (this.activeChild?.isAlive()) {
      return `${this.activeChild.scheme}://127.0.0.1:${this.activeChild.port}`;
    }
    if (
      this.cache?.data.effectiveProxyUrl &&
      (this.cache.data.mode !== 'windows_bridge' || this.isCurrentBridgeAlive())
    ) {
      return this.cache.data.effectiveProxyUrl;
    }
    return configuredProxyUrl?.trim() ?? '';
  }

  invalidate(): void {
    this.cache = null;
  }

  private teardownChild(): void {
    this.customBridgeAlive = false;
    if (this.activeChild) {
      const target = this.activeChild;
      this.activeChild = null;
      target.kill();
    }
  }

  stop(): void {
    this.epoch += 1;
    if (this.healAbort) {
      this.healAbort.abort();
      this.healAbort = null;
    }
    this.healingPromise = null;
    this.healingSig = '';
    this.inflight = null;
    this.cache = null;
    this.lastBridgeFailure = '';
    this.teardownChild();
  }

  private notifyStateChanged(res: ProxyResolution): void {
    try {
      this.onStateChanged?.(res);
    } catch {
      // ignore listener errors
    }
  }

  async resolveEffectiveProxy(opts: {
    distro: string;
    pluginRootDir: string;
    configuredProxyUrl?: string;
    forceProbe?: boolean;
  }): Promise<ProxyResolution> {
    const rawCfg = opts.configuredProxyUrl?.trim() ?? '';
    const sig = `${opts.distro}|${rawCfg}`;
    this.lastContext = { distro: opts.distro, pluginRootDir: opts.pluginRootDir, configuredProxyUrl: rawCfg };

    if (!opts.forceProbe && this.cache && this.cache.sig === sig && this.now() - this.cache.ts < 60_000) {
      if (this.cache.data.mode !== 'windows_bridge' || this.isCurrentBridgeAlive()) {
        return this.cache.data;
      }
    }
    if (this.healingPromise && this.healingSig === sig) {
      const healed = await this.healingPromise;
      if (healed && !opts.forceProbe) return healed;
    }
    if (this.inflight?.sig === sig) {
      if (!opts.forceProbe || this.inflight.forced) return this.inflight.promise;
      const waitEpoch = this.epoch;
      await this.inflight.promise.catch(() => {});
      if (this.epoch !== waitEpoch || this.lastContext?.distro !== opts.distro || this.lastContext.configuredProxyUrl !== rawCfg) {
        return { effectiveProxyUrl: '', mode: 'unreachable', networkOk: false, detail: '代理配置已变更' };
      }
      return this.resolveEffectiveProxy(opts);
    }
    if (this.inflight && this.inflight.sig !== sig) {
      this.epoch += 1;
      this.teardownChild();
    }

    const myEpoch = this.epoch;
    const prev = this.cache?.data;
    const task = this.resolveImpl(opts.distro, opts.pluginRootDir, rawCfg, myEpoch)
      .then((data) => {
        if (!data.networkOk && this.lastBridgeFailure && myEpoch === this.epoch) {
          data = { ...data, detail: data.detail + '。代理桥日志：' + this.lastBridgeFailure };
        } else if (data.networkOk) this.lastBridgeFailure = '';
        if (this.epoch === myEpoch) {
          this.cache = { ts: this.now(), sig, data };
          if (prev && (prev.mode !== data.mode || prev.networkOk !== data.networkOk || prev.effectiveProxyUrl !== data.effectiveProxyUrl)) {
            this.notifyStateChanged(data);
          }
        }
        return data;
      })
      .finally(() => {
        if (this.inflight?.promise === task) this.inflight = null;
      });
    this.inflight = { sig, epoch: myEpoch, forced: opts.forceProbe === true, promise: task };
    return task;
  }

  reportNetworkFailure(ctx?: {
    distro?: string;
    pluginRootDir?: string;
    configuredProxyUrl?: string;
  }): Promise<ProxyResolution | null> {
    if (ctx?.distro && ctx?.pluginRootDir) {
      this.lastContext = {
        distro: ctx.distro,
        pluginRootDir: ctx.pluginRootDir,
        configuredProxyUrl: ctx.configuredProxyUrl?.trim() ?? '',
      };
    }
    return this.triggerSelfHeal();
  }

  private triggerSelfHeal(): Promise<ProxyResolution | null> {
    if (this.healingPromise) return this.healingPromise;
    if (!this.lastContext) return Promise.resolve(null);

    const ctx = { ...this.lastContext };
    const sig = `${ctx.distro}|${ctx.configuredProxyUrl}`;
    const myEpoch = this.epoch;
    const abort = new AbortController();
    this.healAbort = abort;
    this.healingSig = sig;
    this.cache = null;
    this.teardownChild();

    const run = runBoundedSelfHealLoop({
      backoffMs: this.reconnectBackoffMs,
      maxWindowMs: this.maxHealWindowMs,
      now: this.now,
      sleep: this.sleep,
      signal: abort.signal,
      isStale: () => this.epoch !== myEpoch,
      inflight: this.inflight?.sig === sig ? this.inflight.promise : undefined,
      probeOnce: () => this.resolveImpl(ctx.distro, ctx.pluginRootDir, ctx.configuredProxyUrl, myEpoch),
    })
      .then((res) => {
        if (res && this.epoch === myEpoch && !abort.signal.aborted) {
          this.cache = { ts: this.now(), sig, data: res };
          this.notifyStateChanged(res);
        }
        return res;
      })
      .finally(() => {
        if (this.healingPromise === run) {
          this.healingPromise = null;
          this.healingSig = '';
        }
        if (this.healAbort === abort) this.healAbort = null;
      });

    this.healingPromise = run;
    return run;
  }

  private async ensureBridge(
    distro: string,
    pluginRootDir: string,
    upstream: ParsedProxyEndpoint,
    expectedEpoch: number,
  ): Promise<string | null> {
    if (this.epoch !== expectedEpoch) return null;
    if (this.customEnsureBridge) return this.customEnsureBridge(distro, pluginRootDir, upstream);
    const sig = `${distro}|${upstream.scheme}://${upstream.host}:${upstream.port}`;
    if (this.activeChild?.isAlive() && this.activeChild.signature === sig) {
      return `${this.activeChild.scheme}://127.0.0.1:${this.activeChild.port}`;
    }
    this.teardownChild();
    const spawned = await spawnProxyBridgeChild({
      distro,
      pluginRootDir,
      upstream,
      upstreamFailureThreshold: this.upstreamFailureThreshold,
      isEpochCurrent: () => this.epoch === expectedEpoch,
      onUpstreamFailuresReached: () => {
        if (this.epoch === expectedEpoch) { this.cache = null; void this.triggerSelfHeal(); }
      },
      onFailureDetail: (detail) => { this.lastBridgeFailure = detail; },
      onUnexpectedExit: () => {
        if (this.activeChild === spawned) {
          this.activeChild = null;
          this.cache = null;
          if (this.epoch === expectedEpoch) void this.triggerSelfHeal();
        }
      },
    });
    if (!spawned || this.epoch !== expectedEpoch) {
      spawned?.kill();
      return null;
    }
    this.activeChild = spawned;
    return `${spawned.scheme}://127.0.0.1:${spawned.port}`;
  }

  private resolveImpl(distro: string, pluginRootDir: string, rawCfg: string, expectedEpoch: number): Promise<ProxyResolution> {
    return runProxyResolveStrategy({
      distro,
      pluginRootDir,
      rawCfg,
      isStale: () => this.epoch !== expectedEpoch,
      probeGoogle: this.probeGoogle,
      checkWindowsTcp: this.checkWindowsTcp,
      detectSystemProxy: this.detectSystemProxy,
      ensureBridge: (upstream) => this.ensureBridge(distro, pluginRootDir, upstream, expectedEpoch),
      teardownChild: () => this.teardownChild(),
      markCustomBridgeAlive: () => { if (this.hasCustomBridge) this.customBridgeAlive = true; },
    });
  }
}
