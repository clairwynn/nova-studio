import type { AcquireGpuRequest, ComputeSession, ProvisionEvent } from '@nova/plugin-sdk';
import { parseProvisionProgressEvent, type ColabCtlClient } from './ctlClient.js';

export interface GrabTimeoutContext {
  elapsedMs: number;
  idleMs: number;
  hasAllocated: boolean;
  allocatedAtElapsedMs: number | null;
  seenCapacityQueue: boolean;
  lastStage: string;
}

/**
 * Dynamic timeout policy for GPU provisioning:
 * - Once GPU is allocated, grant a full 10-minute (600s) window measured from allocation.
 * - While waiting in capacity queue, cap cleanly at 34 minutes (2,040,000 ms) so it never hangs forever.
 * - Normal unqueued allocation cap is 7 minutes (420,000 ms).
 */
export function computeGrabDynamicTimeoutMs(ctx: GrabTimeoutContext): number {
  if (ctx.hasAllocated) {
    const base = ctx.allocatedAtElapsedMs ?? ctx.elapsedMs;
    return Math.max(960_000, base + 600_000);
  }
  const inQueue =
    ctx.seenCapacityQueue ||
    ctx.lastStage === 'waiting_for_capacity' ||
    ctx.lastStage === 'retrying';
  if (inQueue && ctx.idleMs < 360_000) {
    return Math.min(2_040_000, Math.max(420_000, ctx.elapsedMs + 300_000));
  }
  return 420_000;
}

export async function grabColabRuntime(
  ctl: ColabCtlClient,
  ensurePatched: () => Promise<{ ok: boolean; summary: string }>,
  req: AcquireGpuRequest,
  onEvent: (e: ProvisionEvent) => void,
  signal: AbortSignal,
): Promise<ComputeSession> {
  onEvent({ stage: 'patching', message: '正在核验 WSL google-colab-cli 3 项热修复补丁...' });
  const patchRes = await ensurePatched();
  onEvent({ stage: patchRes.ok ? 'info' : 'warning', message: patchRes.summary });

  // 1. Reuse existing session if specified
  if (req.reuseSession) {
    const ov = await ctl.getOverview(true);
    const found = ov.sessions.find((s) => s.name === req.reuseSession);
    if (!found) {
      throw new Error(`找不到要复用的云端会话：${req.reuseSession}`);
    }
    if (found.status === 'stopping') {
      throw new Error(`会话 ${req.reuseSession} 正在停止中，无法复用`);
    }
    onEvent({
      stage: 'ready',
      message: `已复用云端会话 ${found.name}（${found.gpuName || found.hardware}）`,
      gpuName: found.gpuName,
      vramMib: found.vramMib,
    });
    return { ...found, reused: true };
  }

  // 2. Provision new session with retry loop
  const maxAttempts = req.autoRetry === false ? 1 : Math.max(1, Math.min(500, req.maxAttempts ?? 20));
  const retrySec = Math.max(5, Math.min(600, req.retryIntervalSec ?? 15));

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (signal.aborted) throw new Error('抢卡已取消');
    const sessionName = `${req.labelPrefix || 'nova'}-${req.hardware.toLowerCase()}-${Date.now().toString(36).slice(-4)}`;
    onEvent({
      stage: 'allocating',
      attempt,
      maxAttempts,
      message: `第 ${attempt}/${maxAttempts} 次申请 ${req.hardware} 云卡（会话 ${sessionName}）...`,
    });

    const startRes = await ctl.runCtl<{ id?: string; operation_id?: string }>(
      ['start', '--hardware', req.hardware, '--name', sessionName, '--yes'],
      25_000,
    );
    if (!startRes.ok) {
      onEvent({ stage: 'retrying', attempt, maxAttempts, message: startRes.error?.message || '开卡请求失败' });
      if (attempt < maxAttempts) {
        await sleepAbortable(retrySec * 1000, signal);
        continue;
      }
      throw new Error(startRes.error?.message || '抢卡失败');
    }

    const opId = String(startRes.data?.id ?? startRes.data?.operation_id ?? '');
    let hasAllocated = false;
    let allocatedAtElapsedMs: number | null = null;
    let seenCapacityQueue = false;
    let lastStage = 'allocating';
    const startTs = Date.now();

    const waitRes = await ctl.waitOperation(opId, {
      signal,
      cancelSettleMs: 120_000,
      getTimeoutMs: ({ elapsedMs, idleMs }) =>
        computeGrabDynamicTimeoutMs({
          elapsedMs,
          idleMs,
          hasAllocated,
          allocatedAtElapsedMs,
          seenCapacityQueue,
          lastStage,
        }),
      onProgress: (ev) => {
        const parsed = parseProvisionProgressEvent(ev);
        const kind = parsed.event;
        lastStage = kind;
        if (kind === 'waiting_for_capacity' || kind === 'retrying') {
          seenCapacityQueue = true;
          onEvent({ stage: 'queued', attempt, maxAttempts, message: `排队等待 ${req.hardware} 算力释放...` });
        } else if (kind === 'allocated' || kind === 'probed') {
          if (!hasAllocated) {
            hasAllocated = true;
            allocatedAtElapsedMs = Date.now() - startTs;
          }
          onEvent({
            stage: kind === 'probed' ? 'probing' : 'allocated',
            gpuName: parsed.gpuName,
            vramMib: parsed.vramMib,
            message:
              kind === 'probed'
                ? `已探测到 GPU：${parsed.gpuName ?? req.hardware}`
                : '已分配云端 VM，正在初始化环境...',
          });
        }
      },
    });

    if (!waitRes.ok) {
      // If start succeeded right as we cancelled/timed out, reclaim the newly allocated VM!
      if (waitRes.lateSucceeded || hasAllocated) {
        onEvent({ stage: 'warning', message: `检测到取消/超时期间已分配会话 ${sessionName}，正在回收避免计费...` });
        await ctl.stopRuntimeAndWait(sessionName).catch(() => {});
      }
      if (signal.aborted) throw new Error('抢卡已取消');
      onEvent({ stage: 'retrying', attempt, maxAttempts, message: waitRes.error?.message || '本次抢卡未成功' });
      if (attempt < maxAttempts) {
        await sleepAbortable(retrySec * 1000, signal);
        continue;
      }
      throw new Error(waitRes.error?.message || '已达最大抢卡次数仍未分配到可用显卡');
    }

    // Wait until listed in sessions; if aborted/timed out here, clean up the allocated session
    let session: ComputeSession;
    try {
      session = await waitUntilListed(ctl, sessionName, 45_000, signal);
    } catch (err) {
      onEvent({ stage: 'warning', message: `等待会话 ${sessionName} 上线中断，正在尝试回收...` });
      await ctl.stopRuntimeAndWait(sessionName).catch(() => {});
      throw err;
    }

    if (req.minVramMib && req.minVramMib > 0 && session.vramMib && session.vramMib < req.minVramMib) {
      onEvent({
        stage: 'warning',
        message: `实得显存 ${(session.vramMib / 1024).toFixed(1)} GB 低于阈值 ${(req.minVramMib / 1024).toFixed(1)} GB，正在立即释放...`,
      });
      await ctl.stopRuntimeAndWait(session.name, session.accountId);
      if (attempt < maxAttempts) {
        await sleepAbortable(retrySec * 1000, signal);
        continue;
      }
      throw new Error('实得显存持续不达标，已释放会话并中止');
    }

    onEvent({
      stage: 'ready',
      gpuName: session.gpuName,
      vramMib: session.vramMib,
      message: `云卡就绪：${session.name}（${session.gpuName || session.hardware}）`,
    });
    return { ...session, reused: false };
  }

  throw new Error('抢卡流程意外结束');
}

async function waitUntilListed(
  ctl: ColabCtlClient,
  sessionName: string,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<ComputeSession> {
  const deadline = Date.now() + timeoutMs;
  let refreshed = false;
  while (Date.now() < deadline) {
    if (signal.aborted) throw new Error('操作已取消');
    const ov = await ctl.getOverview(true);
    const found = ov.sessions.find((s) => s.name === sessionName);
    if (found) return found;
    if (!refreshed && deadline - Date.now() < timeoutMs - 5_000) {
      refreshed = true;
      await ctl.runCtl(['refresh', '--yes'], 10_000);
    }
    await sleepAbortable(1500, signal);
  }
  throw new Error(`会话 ${sessionName} 已分配但在 ${Math.round(timeoutMs / 1000)}s 内未出现在会话列表`);
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error('操作已取消'));
      return;
    }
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
