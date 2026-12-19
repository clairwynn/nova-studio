import type { ComputeAccount, ComputeSession, PortForwardInfo } from '@nova/plugin-sdk';

export interface CtlResponse<T = unknown> {
  ok: boolean;
  data?: T;
  error?: { code: string; message: string };
}

const ERROR_ZH: Record<string, string> = {
  not_running: 'Colab Playground 未启动，请先启动客户端',
  connection_failed: '无法连接到 Colab Playground 本地 IPC',
  timeout: '等待 Colab Playground 响应超时',
  auth_required: 'Google 账号登录已过期，请在 Colab Playground 重新登录',
  no_active_account: '当前未激活 Google 账号，请在 Colab Playground 登录',
  capacity_refused: 'Google Colab 当前所选显卡暂无空闲算力',
  allocation_timeout: '云端分配 GPU 超时',
  start_under_way: '已有另一项开卡操作正在进行中',
  code_limit_reached: '云端并发执行槽位已满（上限 4），将自动退避重试',
  no_such_runtime: '找不到对应的云端会话（可能已被释放）',
  session_gone: '云端会话已断开或过期',
  already_refreshing: 'Colab 正在自动刷新会话列表',
  changes_not_allowed: 'Colab Playground 设置中尚未开启「允许命令行修改」权限',
  control_not_allowed: 'Colab Playground 设置中尚未开启「允许命令行控制」权限',
};

export const TRANSIENT_CTL_CODES = new Set([
  'timeout',
  'connection_failed',
  'exec_failed',
  'bad_response',
  'code_limit_reached',
  'already_refreshing',
]);

export const BENIGN_CAN_MUTATE_CODES = new Set([
  'already_refreshing',
  'not_ready',
  'account_changing',
]);

export function translateCtlError(code: string, raw?: string): { code: string; message: string } {
  return { code, message: ERROR_ZH[code] ?? raw ?? `Colab IPC 错误（${code}）` };
}

export function isCanMutateProbeAllowed(probe: CtlResponse<unknown>): boolean {
  if (probe.ok) return true;
  const code = probe.error?.code ?? '';
  return BENIGN_CAN_MUTATE_CODES.has(code);
}

export function parseCtlStdout<T = unknown>(rawText: string): CtlResponse<T> | null {
  const text = rawText.trim();
  if (!text) return null;
  try {
    const parsed = JSON.parse(text) as {
      ok?: boolean;
      data?: T;
      error?: { code?: string; kind?: string; message?: string };
    };
    if (parsed.ok === false) {
      return {
        ok: false,
        error: translateCtlError(
          parsed.error?.code || parsed.error?.kind || 'ctl_error',
          parsed.error?.message,
        ),
      };
    }
    return { ok: true, data: parsed.data !== undefined ? parsed.data : (parsed as unknown as T) };
  } catch {
    return null;
  }
}

export function parseAccountsAndUsage(
  accData?: Record<string, unknown>,
  usageData?: Record<string, unknown>,
): { accounts: ComputeAccount[]; activeAccount?: ComputeAccount } {
  const usageMap = new Map<string, number | null>();
  const rawUsage = Array.isArray(usageData?.accounts)
    ? (usageData.accounts as Record<string, unknown>[])
    : [];
  for (const u of rawUsage) {
    const id = String(u.id ?? u.account_id ?? '');
    if (!id) continue;
    const snap = (u.snapshot ?? u.usage ?? u) as Record<string, unknown>;
    if (typeof snap.balance_cu === 'number') {
      usageMap.set(id, snap.balance_cu);
    } else if (typeof snap.balance === 'number') {
      usageMap.set(id, snap.balance);
    }
  }

  const topActiveId = typeof accData?.active === 'string' ? accData.active : undefined;
  const rawAccounts = Array.isArray(accData?.accounts)
    ? (accData.accounts as Record<string, unknown>[])
    : [];

  const accounts: ComputeAccount[] = rawAccounts.map((a) => {
    const id = String(a.id ?? a.account_id ?? '');
    const nestedUsage = (a.usage ?? {}) as Record<string, unknown>;
    const balanceFromUsage = usageMap.get(id);
    const balanceCu =
      balanceFromUsage !== undefined
        ? balanceFromUsage
        : typeof nestedUsage.balance_cu === 'number'
          ? nestedUsage.balance_cu
          : typeof a.balance_cu === 'number'
            ? a.balance_cu
            : typeof a.balance === 'number'
              ? a.balance
              : null;
    const active = topActiveId ? id === topActiveId : Boolean(a.active);
    return {
      id,
      label: String(a.label ?? a.email ?? id),
      email: typeof a.email === 'string' ? a.email : undefined,
      active,
      balanceCu,
      tier: typeof a.tier === 'string' ? a.tier : undefined,
    };
  });

  const activeAccount = accounts.find((a) => a.active);
  return { accounts, activeAccount };
}

export function parseSessionsAndForwards(
  sessData: Record<string, unknown> | undefined,
  accounts: ComputeAccount[],
  activeAcc?: ComputeAccount,
): { sessions: ComputeSession[]; forwards: PortForwardInfo[] } {
  const rawRuntimes = Array.isArray(sessData?.runtimes)
    ? (sessData.runtimes as Record<string, unknown>[])
    : [];
  const forwards: PortForwardInfo[] = [];

  const sessions: ComputeSession[] = rawRuntimes.map((r) => {
    const idObj = (typeof r.id === 'object' && r.id !== null ? r.id : {}) as Record<string, unknown>;
    const name = String(idObj.name ?? r.name ?? '');
    const endpoint =
      typeof idObj.endpoint === 'string'
        ? idObj.endpoint
        : typeof r.endpoint === 'string'
          ? r.endpoint
          : undefined;
    const accountId =
      typeof idObj.account === 'string'
        ? idObj.account
        : typeof r.account === 'string'
          ? r.account
          : activeAcc?.id;
    const matchedAcc = accounts.find((a) => a.id === accountId);
    const gpuName =
      typeof r.gpu === 'string'
        ? r.gpu
        : typeof r.gpu_name === 'string'
          ? r.gpu_name
          : undefined;

    if (Array.isArray(r.tunnels)) {
      for (const rawTunnel of r.tunnels as Record<string, unknown>[]) {
        const spec = (rawTunnel.spec ?? rawTunnel) as Record<string, unknown>;
        const localPort = Number(spec.local_port ?? spec.localPort ?? 0);
        const remotePort = Number(spec.remote_port ?? spec.remotePort ?? 0);
        if (localPort > 0) {
          forwards.push({
            localPort,
            remotePort,
            sessionName: String(spec.session ?? name),
            url: `http://127.0.0.1:${localPort}`,
          });
        }
      }
    }

    return {
      id: name || endpoint || '',
      name,
      providerId: 'nova.provider-colab',
      accountId,
      accountEmail: matchedAcc?.email ?? activeAcc?.email,
      hardware: String(r.hardware ?? r.accelerator ?? gpuName ?? 'GPU'),
      gpuName,
      vramMib: typeof r.vram_mib === 'number' ? r.vram_mib : undefined,
      status: r.stopping ? 'stopping' : 'running',
      endpoint,
      startedAt: typeof r.started_at === 'string' ? r.started_at : undefined,
      estimatedRateCuPerHour:
        typeof r.estimated_rate_cu_per_hour === 'number' ? r.estimated_rate_cu_per_hour : null,
    };
  });

  return { sessions, forwards };
}

export function parseProvisionProgressEvent(ev: Record<string, unknown>): {
  event: string;
  gpuName?: string;
  vramMib?: number;
} {
  return {
    event: String(ev.event ?? ev.kind ?? ev.stage ?? ''),
    gpuName:
      typeof ev.gpu === 'string'
        ? ev.gpu
        : typeof ev.gpu_name === 'string'
          ? ev.gpu_name
          : undefined,
    vramMib: typeof ev.vram_mib === 'number' ? ev.vram_mib : undefined,
  };
}

export function parseExecOperationData(
  op: Record<string, unknown> | undefined,
  ok: boolean,
): { exitCode: number; stdout: string; stderr: string } {
  const src =
    op && typeof op.result === 'object' && op.result !== null
      ? (op.result as Record<string, unknown>)
      : (op ?? {});
  const stdout = String(src.output ?? src.stdout ?? '');
  const stderr = String(src.stderr ?? '');
  const exitCode = typeof src.exit_code === 'number' ? src.exit_code : ok ? 0 : 1;
  return { exitCode, stdout, stderr };
}
