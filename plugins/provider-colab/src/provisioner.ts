import crypto from 'node:crypto';
import type { AcquireGpuRequest, ComputeSession, GpuTier, ProvisionEvent } from '@nova/plugin-sdk';
import type { AccountStore } from './accountStore.js';
import type { ColabExecRunner } from './execRunner.js';
import type { ColabLedgerStore, ManagedSessionRecord } from './ledger.js';
import { extractRegionFromProxyHost, type RemoteAssignment } from './usageTracker.js';
import { isValidSessionName } from './validators.js';
import { buildAccountStatePathExpr, buildColabResolveSnippet, runPatchScript, type WslHostKeepalive } from './wslHost.js';
import { runWslScript, shellQuote, stripAnsi } from './wslTransport.js';

const HIGH_MEM_ALLOWED = new Set<GpuTier>(['CPU', 'T4', 'A100']);

export function validateSessionName(name: string): boolean {
  return isValidSessionName(name);
}

export function buildColabNewArgs(req: { sessionName: string; hardware: GpuTier; highMem?: boolean }): string[] {
  const args = ['new', '-s', req.sessionName];
  if (req.hardware === 'V5E1') {
    args.push('--tpu', 'V5E1');
  } else if (req.hardware === 'V6E1') {
    args.push('--tpu', 'V6E1');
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

/**
 * Distinguishes transient Google Colab capacity/503 queueing from hard HTTP 412 quota/limit errors
 * (`TooManyAssignmentsError: too many active sessions...`).
 */
export function isCapacityQueueError(combinedOutput: string): boolean {
  if (/TooManyAssignmentsError|too many active sessions|precondition failed|\b412\b/i.test(combinedOutput)) {
    return false;
  }
  return /\b503\b|unavailable|capacity|cannot connect to gpu|no backend/i.test(combinedOutput);
}

export function isNonRetryableAllocationError(combinedOutput: string): boolean {
  return /TooManyAssignmentsError|too many active sessions|precondition failed|\b412\b|\b401\b|\b403\b|unauthorized|invalid_grant|RefreshError|auth_required/i.test(
    combinedOutput,
  );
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
  getProxyUrl?: () => string;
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
  private lastPatchSig = '';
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

  async validateStartPreconditions(req: AcquireGpuRequest): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
    if (!this.deps.accounts.getActiveAccountId() && this.deps.accounts.listSaved().length > 0) {
      await this.deps.accounts.syncSlotStatus().catch(() => {});
    }
    const activeId = this.deps.accounts.getActiveAccountId();
    const activeAcc = this.deps.accounts.listSaved().find((a) => a.id === activeId);
    if (!activeId || !activeAcc) {
      return { ok: false, status: 400, error: '当前未登录或未激活 Google 账号，请先前往「云端算力 → 账号与额度」登录' };
    }
    if (req.reuseSession?.trim()) {
      const managed = this.deps.ledger.getManaged(req.reuseSession.trim(), activeId);
      if (!managed) return { ok: false, status: 404, error: `当前活跃账号下找不到可复用的会话：${req.reuseSession.trim()}` };
      return { ok: true };
    }
    if (req.sessionName?.trim() && !validateSessionName(req.sessionName.trim())) {
      return {
        ok: false,
        status: 400,
        error: '会话名仅允许 1-63 位字母、数字、点、下划线或连字符，且须以字母或数字开头',
      };
    }
    const defaults = this.deps.ledger.getDefaults();
    const currentLive = this.deps.ledger.listManaged().filter((m) => m.accountId === activeId).length;
    const activeForAcc = Array.from(this.activeTasks.values()).filter((t) => t.accountId === activeId).length;
    if (currentLive + activeForAcc >= defaults.maxConcurrentSessions) {
      return {
        ok: false,
        status: 409,
        error: `已达最大并发会话上限（${defaults.maxConcurrentSessions}），请先停卡或调整「计费守卫策略」中的上限`,
      };
    }
    return { ok: true };
  }

  private runInAllocationGate<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.allocationChain.then(fn, fn);
    this.allocationChain = next.catch(() => {});
    return next;
  }

  private async ensurePatched(): Promise<{ ok: boolean; summary: string }> {
    const sig = `${this.deps.getDistro()}|${this.deps.getColabPath()}|${this.deps.getPythonPath()}`;
    if (this.lastPatchSig === sig && Date.now() - this.lastPatchOkAt < 120_000) {
      return { ok: true, summary: 'WSL 3 项热修复补丁已验证' };
    }
    const res = await runPatchScript(
      this.deps.getDistro(),
      this.deps.pluginRootDir,
      this.deps.getColabPath(),
      this.deps.getPythonPath(),
    );
    if (res.ok) {
      this.lastPatchSig = sig;
      this.lastPatchOkAt = Date.now();
    }
    return res;
  }

  private async fetchAssignments(accountId: string): Promise<{ ok: boolean; list: RemoteAssignment[] }> {
    const res = await this.deps.accounts.callHelper<{
      accounts?: {
        id: string;
        ok: boolean;
        assignments?: { endpoint: string; accelerator: string; variant: string; shape: string; proxy_host: string | null }[];
      }[];
    }>('assignments', [accountId], undefined, 25_000);
    const acc = res.data?.accounts?.find((a) => a.id === accountId);
    if (!res.ok || !acc?.ok || !Array.isArray(acc.assignments)) {
      return { ok: false, list: [] };
    }
    return {
      ok: true,
      list: acc.assignments.map((a) => ({
        endpoint: a.endpoint,
        accelerator: a.accelerator,
        variant: a.variant,
        shape: a.shape,
        proxyHost: a.proxy_host,
      })),
    };
  }

  private async lookupEndpointInStateFile(accountId: string, sessionName: string): Promise<string | null> {
    const stateExpr = buildAccountStatePathExpr(accountId);
    const r = await runWslScript(
      this.deps.getDistro(),
      `STATE=${stateExpr}
if [ ! -f "$STATE" ]; then exit 0; fi
python3 -c 'import json,sys
try:
    d = json.load(open(sys.argv[1], encoding="utf-8"))
    if isinstance(d, dict):
        s = d.get(sys.argv[2])
        if not isinstance(s, dict) and isinstance(d.get("sessions"), dict):
            s = d["sessions"].get(sys.argv[2])
        ep = s.get("endpoint") if isinstance(s, dict) else ""
        if isinstance(ep, str) and ep:
            print("NOVA_STATE_EP:" + ep)
except Exception:
    pass' "$STATE" ${shellQuote(sessionName)}`,
      { timeoutMs: 10_000 },
    );
    const m = r.stdout.match(/NOVA_STATE_EP:(\S+)/);
    return m?.[1] ?? null;
  }

  async acquire(
    req: AcquireGpuRequest,
    onEvent: (e: ProvisionEvent) => void,
    externalSignal?: AbortSignal,
  ): Promise<ComputeSession> {
    const defaults = this.deps.ledger.getDefaults();
    if (!this.deps.accounts.getActiveAccountId() && this.deps.accounts.listSaved().length > 0) {
      await this.deps.accounts.syncSlotStatus().catch(() => {});
    }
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
    const activeForAcc = Array.from(this.activeTasks.values()).filter((t) => t.accountId === activeId).length;
    if (currentLive + activeForAcc >= defaults.maxConcurrentSessions) {
      throw new Error(
        `已达最大并发会话上限（${defaults.maxConcurrentSessions}），请先停卡或调整「计费守卫策略」中的上限`,
      );
    }

    const taskAbort = new AbortController();
    const onExtAbort = () => taskAbort.abort();
    if (externalSignal?.aborted) taskAbort.abort();
    else externalSignal?.addEventListener('abort', onExtAbort, { once: true });

    const maxAttempts = req.autoRetry === false ? 1 : Math.max(1, Math.min(20, req.maxAttempts ?? defaults.maxAttempts));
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
${buildColabResolveSnippet(this.deps.getColabPath(), this.deps.getPythonPath(), this.deps.getProxyUrl?.())}
STATE=${stateExpr}
mkdir -p "$(dirname "$STATE")"
export COLAB_CLI_ASSIGN_RETRIES=0
"$NOVA_COLAB" --config "$STATE" ${cliArgs.map(shellQuote).join(' ')}`;

          const res = await this.deps.accounts.slotLock.acquireRead(async () => {
            if (this.deps.accounts.getActiveAccountId() !== activeId) {
              return { ok: false, exitCode: -1, stdout: '', stderr: '开卡期间活跃 Google 账号已切换，已安全中止本次申请' };
            }
            return runWslScript(this.deps.getDistro(), cmd, { timeoutMs: 900_000, signal: taskAbort.signal });
          });

          if (!res.ok) {
            const combined = stripAnsi(`${res.stdout}\n${res.stderr}`);
            const is503 = isCapacityQueueError(combined);
            const fatalNoRetry = isNonRetryableAllocationError(combined);
            // Only reap orphans when we have a trustworthy baseline (`before.ok`)!
            if (!is503 && before.ok) {
              emit({ stage: 'warning', attempt, maxAttempts, message: '开卡未完成，正在核查并清理残留云端实例（约 10s）...' });
              await sleep(10_000);
              const after = await this.fetchAssignments(activeId).catch(() => ({ ok: false, list: [] as RemoteAssignment[] }));
              if (after.ok) {
                for (const orphan of diffNewEndpoints(before.list, after.list)) {
                  await this.deps.accounts.callHelper('unassign', [activeId, orphan.endpoint]).catch(() => {});
                }
              }
            }
            return { ok: false as const, is503, fatalNoRetry, error: combined.slice(-300) || 'colab new 执行失败' };
          }

          const after = await this.fetchAssignments(activeId);
          let newly: RemoteAssignment | undefined = before.ok && after.ok ? diffNewEndpoints(before.list, after.list)[0] : undefined;
          if (!newly) {
            const stateEp = await this.lookupEndpointInStateFile(activeId, sessionName);
            if (stateEp) {
              newly =
                after.list.find((a) => a.endpoint === stateEp) ?? {
                  endpoint: stateEp,
                  accelerator: req.hardware,
                  variant: req.hardware === 'V5E1' || req.hardware === 'V6E1' ? 'TPU' : 'GPU',
                  shape: req.highMem ? 'HIGH' : 'STD',
                  proxyHost: null,
                };
            }
          }
          if (!newly) {
            return {
              ok: false as const,
              is503: false,
              fatalNoRetry: true as const,
              error: '开卡返回成功但无法确认新分配的实例端点，已停止重试以防重复开卡；请点击「刷新额度与会话」核对',
            };
          }
          return { ok: true as const, assignment: newly };
        });

        if (!allocRes.ok) {
          if (taskAbort.signal.aborted) throw new Error('开卡已取消');
          if ('fatalNoRetry' in allocRes && allocRes.fatalNoRetry) {
            throw new Error(allocRes.error);
          }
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

        // Post-allocation phase: if aborted or errored before ledger commit, release the VM so it never leaks billing!
        let committedToLedger = false;
        let releasedEarly = false;
        try {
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
          if (taskAbort.signal.aborted) throw new Error('开卡已取消');

          emit({
            stage: 'probing',
            gpuName,
            vramMib,
            message: gpuName ? `实测 GPU：${gpuName}（${vramMib ? `${(vramMib / 1024).toFixed(1)} GB` : '?'}）` : `硬件就绪：${req.hardware}`,
          });

          // VRAM hunter check (also rejects unverified GPU when minVramMib > 0)
          const vramInsufficient =
            minVramMib > 0 &&
            req.hardware !== 'CPU' &&
            req.hardware !== 'V5E1' &&
            req.hardware !== 'V6E1' &&
            (vramMib === undefined || vramMib < minVramMib);

          if (vramInsufficient) {
            const isLast = attempt >= maxAttempts;
            if (!isLast || onExhausted === 'stop_and_fail') {
              const reasonText =
                vramMib === undefined
                  ? `无法探测显存大小（门槛 ${(minVramMib / 1024).toFixed(1)} GB）`
                  : `实得显存 ${(vramMib / 1024).toFixed(1)} GB 低于门槛 ${(minVramMib / 1024).toFixed(1)} GB`;
              emit({ stage: 'warning', message: `${reasonText}，正在立即释放...` });
              await this.deps.onStopSession({ name: sessionName, endpoint: allocRes.assignment.endpoint, accountId: activeId });
              releasedEarly = true;
              if (!isLast) {
                attempt++;
                await sleepAbortable(retryDelaySec * 1000, taskAbort.signal);
                continue;
              }
              throw new Error(`连续 ${maxAttempts} 次未满足显存门槛 ${(minVramMib / 1024).toFixed(1)} GB，已全部释放`);
            }
            emit({ stage: 'warning', message: '显存未达门槛但策略为「保留末次」，已保留当前云卡' });
          }

          // Deploy Layer-1 VM Watchdog if maxRuntimeSec or idleTimeoutSec is configured
          const maxRuntimeSec = req.maxRuntimeSec !== undefined ? req.maxRuntimeSec : defaults.maxRuntimeSec;
          const isGpuTier = req.hardware !== 'CPU' && req.hardware !== 'V5E1' && req.hardware !== 'V6E1';
          const rawIdle = req.idleTimeoutSec !== undefined ? req.idleTimeoutSec : defaults.idleTimeoutSec;
          const idleTimeoutSec = isGpuTier ? rawIdle : null;
          const maxSpendCu = req.maxSpendCu !== undefined ? req.maxSpendCu : defaults.maxSpendCu;
          const minBalanceCu = req.minBalanceCu !== undefined ? req.minBalanceCu : defaults.minBalanceCu;
          const now = Date.now();
          const autoStopAtMs = maxRuntimeSec ? now + maxRuntimeSec * 1000 : null;

          let watchdogArmed = false;
          if (autoStopAtMs !== null || idleTimeoutSec !== null) {
            watchdogArmed = await this.deps.execRunner.deployWatchdog(
              sessionName,
              activeId,
              this.deps.pluginRootDir,
              {
                deadlineEpoch: autoStopAtMs ? autoStopAtMs / 1000 : null,
                idleTimeoutSec,
                graceSec: defaults.winddownGraceSec,
              },
              taskAbort.signal,
            );
          }
          if (taskAbort.signal.aborted) throw new Error('开卡已取消');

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
          committedToLedger = true;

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
        } catch (err) {
          if (!committedToLedger && !releasedEarly) {
            await this.deps
              .onStopSession({ name: sessionName, endpoint: allocRes.assignment.endpoint, accountId: activeId })
              .catch(() => {});
          }
          throw err;
        }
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
