import crypto from 'node:crypto';
import type { AcquireGpuRequest, ComputeSession, GpuTier, ProvisionEvent } from '@nova/plugin-sdk';
import type { AccountStore } from './accountStore.js';
import type { ColabExecRunner } from './execRunner.js';
import type { ColabLedgerStore, ManagedSessionRecord } from './ledger.js';
import { extractRegionFromProxyHost, type RemoteAssignment } from './usageTracker.js';
import { buildAccountStatePathExpr, buildColabResolveSnippet, runPatchScript, type WslHostKeepalive } from './wslHost.js';
import { runWslScript, shellQuote, stripAnsi } from './wslTransport.js';

const SESSION_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;
const HIGH_MEM_ALLOWED = new Set<GpuTier>(['CPU', 'T4', 'A100']);

export function validateSessionName(name: string): boolean {
  return SESSION_NAME_RE.test(name);
}

export function buildColabNewArgs(req: { sessionName: string; hardware: GpuTier; highMem?: boolean }): string[] {
  const args = ['new', '-s', req.sessionName];
  if (req.hardware === 'V5E1') {
    args.push('--tpu', 'v5e1');
  } else if (req.hardware === 'V6E1') {
    args.push('--tpu', 'v6e1');
  } else if (req.hardware !== 'CPU') {
    args.push('--gpu', req.hardware);
  }
  if (req.highMem && HIGH_MEM_ALLOWED.has(req.hardware)) {
    args.push('--high-mem');
  }
  return args;
}

export function diffNewEndpoints(before: RemoteAssignment[], after: RemoteAssignment[]): RemoteAssignment[] {
  const oldSet = new Set(before.map((a) => a.endpoint));
  return after.filter((a) => !oldSet.has(a.endpoint));
}

export interface ActiveProvisionTask {
  id: string;
  sessionName: string;
  hardware: GpuTier;
  accountId: string;
  stage: ProvisionEvent['stage'];
  message: string;
  attempt: number;
  maxAttempts: number;
  startedAt: number;
  abort: AbortController;
}

export interface ProvisionerDeps {
  providerId: string;
  pluginRootDir: string;
  getDistro: () => string;
  getColabPath: () => string;
  getPythonPath: () => string;
  keepalive: WslHostKeepalive;
  accounts: AccountStore;
  ledger: ColabLedgerStore;
  execRunner: ColabExecRunner;
  onStopSession: (target: Pick<ComputeSession, 'name' | 'endpoint' | 'accountId'>) => Promise<void>;
  onChange: () => void;
}

export class ColabProvisioner {
  private allocationChain: Promise<unknown> = Promise.resolve();
  private readonly activeTasks = new Map<string, ActiveProvisionTask>();
  private lastPatchOkAt = 0;

  constructor(private readonly deps: ProvisionerDeps) {}

  listActiveTasks(): Omit<ActiveProvisionTask, 'abort'>[] {
    return Array.from(this.activeTasks.values()).map(({ abort: _a, ...rest }) => rest);
  }

  cancelTask(taskId: string): boolean {
    const task = this.activeTasks.get(taskId);
    if (!task) return false;
    task.abort.abort();
    return true;
  }

  private runInAllocationGate<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.allocationChain.then(fn, fn);
    this.allocationChain = next.catch(() => {});
    return next;
  }

  private async ensurePatched(): Promise<{ ok: boolean; summary: string }> {
    if (Date.now() - this.lastPatchOkAt < 120_000) {
      return { ok: true, summary: 'WSL 3 项热修复补丁已验证' };
    }
    const res = await runPatchScript(
      this.deps.getDistro(),
      this.deps.pluginRootDir,
      this.deps.getColabPath(),
      this.deps.getPythonPath(),
    );
    if (res.ok) this.lastPatchOkAt = Date.now();
    return res;
  }

  private async fetchAssignments(accountId: string): Promise<RemoteAssignment[]> {
    const res = await this.deps.accounts.callHelper<{
      accounts?: {
        id: string;
        ok: boolean;
        assignments?: { endpoint: string; accelerator: string; variant: string; shape: string; proxy_host: string | null }[];
      }[];
    }>('assignments', [accountId], undefined, 25_000);
    const list = res.data?.accounts?.find((a) => a.id === accountId)?.assignments ?? [];
    return list.map((a) => ({
      endpoint: a.endpoint,
      accelerator: a.accelerator,
      variant: a.variant,
      shape: a.shape,
      proxyHost: a.proxy_host,
    }));
  }

  async acquire(
    req: AcquireGpuRequest,
    onEvent: (e: ProvisionEvent) => void,
    externalSignal?: AbortSignal,
  ): Promise<ComputeSession> {
    const defaults = this.deps.ledger.getDefaults();
    const activeId = this.deps.accounts.getActiveAccountId();
    const activeAcc = this.deps.accounts.listSaved().find((a) => a.id === activeId);
    if (!activeId || !activeAcc) {
      throw new Error('当前未登录或未激活 Google 账号，请先前往「云端算力 → 账号与额度」登录');
    }

    // 1. Reuse existing session if requested
    if (req.reuseSession?.trim()) {
      const targetName = req.reuseSession.trim();
      const managed = this.deps.ledger.getManaged(targetName, activeId);
      if (!managed) throw new Error(`当前活跃账号下找不到可复用的会话：${targetName}`);
      onEvent({
        stage: 'ready',
        gpuName: managed.gpuName,
        vramMib: managed.vramMib,
        message: `已复用云端会话 ${managed.name}（${managed.gpuName || managed.hardware}）`,
      });
      return {
        id: managed.name,
        name: managed.name,
        providerId: this.deps.providerId,
        accountId: managed.accountId,
        accountEmail: activeAcc.email,
        hardware: managed.hardware,
        gpuName: managed.gpuName,
        vramMib: managed.vramMib,
        region: managed.region,
        highMem: managed.highMem,
        status: 'running',
        endpoint: managed.endpoint,
        reused: true,
        startedAt: new Date(managed.startedAtMs).toISOString(),
        autoStopAt: managed.autoStopAtMs,
        watchdogArmed: managed.watchdogArmed,
      };
    }

    // 2. Validate session name & concurrency cap
    const baseName =
      req.sessionName?.trim() ||
      `${req.labelPrefix || 'nova'}-${req.hardware.toLowerCase()}-${crypto.randomBytes(2).toString('hex')}`;
    if (!validateSessionName(baseName)) {
      throw new Error('会话名仅允许 1-63 位字母、数字、点、下划线或连字符，且须以字母或数字开头');
    }
    const currentLive = this.deps.ledger.listManaged().filter((m) => m.accountId === activeId).length;
    if (currentLive + this.activeTasks.size >= defaults.maxConcurrentSessions) {
      throw new Error(
        `已达最大并发会话上限（${defaults.maxConcurrentSessions}），请先停卡或调整「计费守卫策略」中的上限`,
      );
    }

    const taskAbort = new AbortController();
    const onExtAbort = () => taskAbort.abort();
    externalSignal?.addEventListener('abort', onExtAbort, { once: true });

    const maxAttempts = req.autoRetry === false ? 1 : Math.max(1, Math.min(8, req.maxAttempts ?? defaults.maxAttempts));
    const retryDelaySec = Math.max(5, Math.min(300, req.retryIntervalSec ?? defaults.retryDelaySec));
    const maxWaitMs = Math.max(60, req.maxWaitSec ?? defaults.maxWaitSec) * 1000;
    const minVramMib = req.minVramMib ?? defaults.minVramMib;
    const onExhausted = req.onExhausted ?? defaults.onExhausted;

    const taskId = `prov-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`;
    const task: ActiveProvisionTask = {
      id: taskId,
      sessionName: baseName,
      hardware: req.hardware,
      accountId: activeId,
      stage: 'patching',
      message: '正在核验 WSL google-colab-cli 环境与补丁...',
      attempt: 1,
      maxAttempts,
      startedAt: Date.now(),
      abort: taskAbort,
    };
    this.activeTasks.set(taskId, task);
    this.deps.onChange();

    const emit = (ev: ProvisionEvent) => {
      task.stage = ev.stage;
      task.message = ev.message;
      if (ev.attempt) task.attempt = ev.attempt;
      onEvent(ev);
      this.deps.onChange();
    };

    try {
      emit({ stage: 'patching', message: '正在核验 WSL google-colab-cli 3 项热修复补丁...' });
      const patchRes = await this.ensurePatched();
      emit({ stage: patchRes.ok ? 'info' : 'warning', message: patchRes.summary });

      const deadline = Date.now() + maxWaitMs;
      let attempt = 1;

      while (attempt <= maxAttempts) {
        if (taskAbort.signal.aborted) throw new Error('开卡已取消');
        const sessionName = attempt === 1 ? baseName : `${baseName.slice(0, 56)}-r${attempt}`;
        task.sessionName = sessionName;
        emit({
          stage: 'allocating',
          attempt,
          maxAttempts,
          message: `第 ${attempt}/${maxAttempts} 次申请 ${req.hardware}${req.highMem ? ' (High-RAM)' : ''} 云卡（${sessionName}）...`,
        });

        const allocRes = await this.runInAllocationGate(async () => {
          const before = await this.fetchAssignments(activeId);
          const stateExpr = buildAccountStatePathExpr(activeId);
          const cliArgs = buildColabNewArgs({ sessionName, hardware: req.hardware, highMem: req.highMem });
          const cmd = `set -euo pipefail
${buildColabResolveSnippet(this.deps.getColabPath(), this.deps.getPythonPath())}
STATE=${stateExpr}
mkdir -p "$(dirname "$STATE")"
export COLAB_CLI_ASSIGN_RETRIES=0
"$NOVA_COLAB" --config "$STATE" ${cliArgs.map(shellQuote).join(' ')}`;

          const res = await this.deps.accounts.slotLock.acquireRead(() =>
            runWslScript(this.deps.getDistro(), cmd, { timeoutMs: 900_000, signal: taskAbort.signal }),
          );

          if (!res.ok) {
            const combined = stripAnsi(`${res.stdout}\n${res.stderr}`);
            const is503 = /503|unavailable|capacity|cannot connect to gpu|no backend/i.test(combined);
            if (!is503) {
              // Kill-settle 10s & reap any leaked orphan endpoints not present in baseline
              await sleep(10_000);
              const after = await this.fetchAssignments(activeId).catch(() => []);
              for (const orphan of diffNewEndpoints(before, after)) {
                await this.deps.accounts.callHelper('unassign', [activeId, orphan.endpoint]).catch(() => {});
              }
            }
            return { ok: false as const, is503, error: combined.slice(-300) || 'colab new 执行失败' };
          }

          const after = await this.fetchAssignments(activeId);
          const newly = diffNewEndpoints(before, after)[0] ?? after[after.length - 1];
          if (!newly) {
            return { ok: false as const, is503: false, error: '开卡返回成功但未在分配列表中找到新端点' };
          }
          return { ok: true as const, assignment: newly };
        });

        if (!allocRes.ok) {
          if (taskAbort.signal.aborted) throw new Error('开卡已取消');
          if (allocRes.is503) {
            if (Date.now() >= deadline) {
              throw new Error(`排队等待 ${req.hardware} 算力超过最大等待时间（${Math.round(maxWaitMs / 60_000)} 分钟）`);
            }
            emit({ stage: 'queued', attempt, maxAttempts, message: `Google Colab ${req.hardware} 暂无空闲，${retryDelaySec}s 后自动重排队...` });
            await sleepAbortable(retryDelaySec * 1000, taskAbort.signal);
            continue; // Capacity queue does NOT consume an attempt!
          }
          if (attempt < maxAttempts) {
            emit({ stage: 'retrying', attempt, maxAttempts, message: `开卡失败，${retryDelaySec}s 后重试：${allocRes.error}` });
            attempt++;
            await sleepAbortable(retryDelaySec * 1000, taskAbort.signal);
            continue;
          }
          throw new Error(allocRes.error);
        }

        // Probe real GPU name & VRAM via nvidia-smi
        emit({ stage: 'allocated', message: '已分配云端 VM，正在探测 GPU 型号与显存...' });
        let gpuName: string | undefined;
        let vramMib: number | undefined;
        if (req.hardware !== 'CPU' && req.hardware !== 'V5E1' && req.hardware !== 'V6E1') {
          const probe = await this.deps.execRunner.runDirectPython(
            sessionName,
            activeId,
            `import subprocess
try:
    out = subprocess.check_output(["nvidia-smi", "--query-gpu=name,memory.total", "--format=csv,noheader,nounits"], text=True, timeout=20).strip()
    print("NOVA_GPU:" + out.splitlines()[0])
except Exception as e:
    print("NOVA_GPU_ERR:" + str(e))`,
            { timeoutSec: 45, signal: taskAbort.signal },
          );
          const gm = probe.stdout.match(/NOVA_GPU:([^,\n]+),\s*(\d+)/);
          if (gm) {
            gpuName = gm[1]!.trim();
            vramMib = Number(gm[2]);
          }
        }
        emit({
          stage: 'probing',
          gpuName,
          vramMib,
          message: gpuName ? `实测 GPU：${gpuName}（${vramMib ? `${(vramMib / 1024).toFixed(1)} GB` : '?'}）` : `硬件就绪：${req.hardware}`,
        });

        // VRAM hunter check
        if (minVramMib > 0 && vramMib !== undefined && vramMib < minVramMib) {
          const isLast = attempt >= maxAttempts;
          if (!isLast || onExhausted === 'stop_and_fail') {
            emit({
              stage: 'warning',
              message: `实得显存 ${(vramMib / 1024).toFixed(1)} GB 低于门槛 ${(minVramMib / 1024).toFixed(1)} GB，正在立即释放...`,
            });
            await this.deps.onStopSession({ name: sessionName, endpoint: allocRes.assignment.endpoint, accountId: activeId });
            if (!isLast) {
              attempt++;
              await sleepAbortable(retryDelaySec * 1000, taskAbort.signal);
              continue;
            }
            throw new Error(`连续 ${maxAttempts} 次显存均低于 ${(minVramMib / 1024).toFixed(1)} GB，已全部释放`);
          }
          emit({ stage: 'warning', message: '显存未达门槛但策略为「保留末次」，已保留当前云卡' });
        }

        // Deploy Layer-1 VM Watchdog if maxRuntimeSec or idleTimeoutSec is configured
        const maxRuntimeSec = req.maxRuntimeSec !== undefined ? req.maxRuntimeSec : defaults.maxRuntimeSec;
        const idleTimeoutSec = req.idleTimeoutSec !== undefined ? req.idleTimeoutSec : defaults.idleTimeoutSec;
        const maxSpendCu = req.maxSpendCu !== undefined ? req.maxSpendCu : defaults.maxSpendCu;
        const minBalanceCu = req.minBalanceCu !== undefined ? req.minBalanceCu : defaults.minBalanceCu;
        const now = Date.now();
        const autoStopAtMs = maxRuntimeSec ? now + maxRuntimeSec * 1000 : null;

        let watchdogArmed = false;
        if (autoStopAtMs !== null || idleTimeoutSec !== null) {
          watchdogArmed = await this.deps.execRunner.deployWatchdog(sessionName, activeId, this.deps.pluginRootDir, {
            deadlineEpoch: autoStopAtMs ? autoStopAtMs / 1000 : null,
            idleTimeoutSec,
            graceSec: defaults.winddownGraceSec,
          });
        }

        const region = extractRegionFromProxyHost(allocRes.assignment.proxyHost);
        const managedRec: ManagedSessionRecord = {
          name: sessionName,
          accountId: activeId,
          endpoint: allocRes.assignment.endpoint,
          hardware: req.hardware,
          gpuName: gpuName ?? req.hardware,
          vramMib,
          region,
          highMem: Boolean(req.highMem && HIGH_MEM_ALLOWED.has(req.hardware)),
          startedAtMs: now,
          policy: {
            maxRuntimeSec,
            idleTimeoutSec,
            maxSpendCu,
            minBalanceCu,
            winddownGraceSec: defaults.winddownGraceSec,
          },
          autoStopAtMs,
          watchdogArmed,
          driveMounted: false,
          estimatedSpendCu: 0,
          lastSpendTickMs: now,
          guardWarnings: [],
        };
        this.deps.ledger.upsertManaged(managedRec);

        emit({
          stage: 'ready',
          gpuName: managedRec.gpuName,
          vramMib,
          message: `云卡就绪：${sessionName}（${managedRec.gpuName}${watchdogArmed ? ' · VM 看门狗已武装' : ''}）`,
        });

        return {
          id: sessionName,
          name: sessionName,
          providerId: this.deps.providerId,
          accountId: activeId,
          accountEmail: activeAcc.email,
          hardware: req.hardware,
          gpuName: managedRec.gpuName,
          vramMib,
          region,
          highMem: managedRec.highMem,
          status: 'running',
          endpoint: allocRes.assignment.endpoint,
          reused: false,
          startedAt: new Date(now).toISOString(),
          autoStopAt: autoStopAtMs,
          watchdogArmed,
        };
      }

      throw new Error('开卡流程意外结束');
    } finally {
      externalSignal?.removeEventListener('abort', onExtAbort);
      this.activeTasks.delete(taskId);
      this.deps.onChange();
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new Error('操作已取消'));
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('操作已取消'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}
