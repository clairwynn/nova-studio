import { installColabCliInWsl, type CliInstallMethod } from './wslHost.js';
import type { WslProxyBridge } from './wslProxyBridge.js';

export interface CliInstallState {
  running: boolean;
  method: CliInstallMethod | null;
  logs: string[];
  logSeq: number;
  ok: boolean | null;
  error?: string;
}

export interface CliInstallControllerOpts {
  pluginRootDir: string;
  getDistro: () => string;
  getProxyUrl?: () => string;
  proxyBridge: WslProxyBridge;
  onChanged: () => void;
  onFinished: (installed: boolean) => Promise<void>;
}

export class CliInstallController {
  private abort: AbortController | null = null;
  private emitTimer: ReturnType<typeof setTimeout> | null = null;
  private state: CliInstallState = { running: false, method: null, logs: [], logSeq: 0, ok: null };

  constructor(private readonly opts: CliInstallControllerOpts) {}

  getState(): CliInstallState {
    return { ...this.state, logs: [...this.state.logs] };
  }

  private scheduleEmit(): void {
    if (this.emitTimer) return;
    this.emitTimer = setTimeout(() => {
      this.emitTimer = null;
      this.opts.onChanged();
    }, 250);
  }

  async start(method: CliInstallMethod): Promise<CliInstallState> {
    if (this.state.running) return this.getState();
    const abort = new AbortController();
    this.abort = abort;
    this.state = {
      running: true,
      method,
      logs: [`[*] 开始通过 ${method} 安装 google-colab-cli...`],
      logSeq: 1,
      ok: null,
    };
    this.opts.onChanged();

    await this.opts.proxyBridge
      .resolveEffectiveProxy({
        distro: this.opts.getDistro(),
        pluginRootDir: this.opts.pluginRootDir,
        configuredProxyUrl: this.opts.getProxyUrl?.(),
      })
      .catch(() => {});

    void installColabCliInWsl({
      distro: this.opts.getDistro(),
      method,
      proxyUrl: this.opts.proxyBridge.getCachedEffectiveProxyUrl(this.opts.getProxyUrl?.()),
      signal: abort.signal,
      onLog: (line) => {
        this.state.logs = [...this.state.logs.slice(-199), line];
        this.state.logSeq += 1;
        this.scheduleEmit();
      },
    }).then(async (res) => {
      if (this.emitTimer) {
        clearTimeout(this.emitTimer);
        this.emitTimer = null;
      }
      this.state.running = false;
      this.state.ok = res.ok;
      this.state.error = res.error;
      await this.opts.onFinished(res.ok);
    });

    return this.getState();
  }

  cancel(): void {
    this.abort?.abort();
  }

  dispose(): void {
    if (this.emitTimer) {
      clearTimeout(this.emitTimer);
      this.emitTimer = null;
    }
    this.abort?.abort();
  }
}
