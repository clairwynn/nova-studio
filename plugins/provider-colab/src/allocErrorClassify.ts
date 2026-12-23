/**
 * Pure classification of `colab new` allocation failure outputs.
 *
 * Fail-closed contract:
 * - Only explicit server-side rejections (HTTP 400/401/403/412/429/503 with explicit HTTP/status
 *   context or standard reason phrases, quota/limit exhaustion, no available GPU/backend, explicit
 *   auth/account rejection) are treated as definite rejections.
 * - Bare numbers in stack traces / PIDs / process exits (`line 503`, `line 412`, `pid: 403`,
 *   `exit status 400`) and any transport / timeout / socket / proxy / gateway / process-interrupt /
 *   unknown error are NEVER classified as definitely rejected, because the remote backend may have
 *   accepted the allocation while its appearance in `list_assignments()` is delayed.
 */

const HTTP_STATUS_PREFIX =
  '(?:http(?:error|\\/[0-9](?:\\.[0-9])?)?[\\s:/-]+(?:error\\s+|status\\s+)?|(?<!\\bexit[\\s_-]+)(?:status[\\s_-]*code[\\s:=]+|status\\s*[:=]\\s*))';

const INDETERMINATE_TRANSPORT_RE = new RegExp(
  `\\b(?:ETIMEDOUT|ESOCKETTIMEDOUT|ECONNRESET|ECONNABORTED|ECONNREFUSED|EPIPE|ENETUNREACH|EHOSTUNREACH|EAI_AGAIN|ENOTFOUND|ReadTimeout|ConnectTimeout|TimeoutError|ProxyError|ConnectionError|RemoteDisconnected|TransportError|BrokenPipeError|SSLError|SIGTERM|SIGKILL|SIGINT)\\b|timed?\\s*out|deadline\\s+exceeded|socket\\s+hang\\s+up|connection\\s+(?:reset|closed|aborted|dropped|refused)|broken\\s+pipe|unexpected\\s+eof|network\\s+(?:unreachable|unavailable|error|down|disconnected)|proxy\\s+(?:unavailable|error)|keyring[_\\s-]+unavailable|wsl[_\\s-]+unavailable|dns\\s+(?:unavailable|error)|${HTTP_STATUS_PREFIX}(?:408|500|502|504)\\b|gateway\\s+timeout|bad\\s+gateway|internal\\s+server\\s+error|\\bkilled\\b|网络断开|连接重置|连接中断|连接超时|请求超时|进程中断`,
  'i',
);

const HTTP_412_RE = new RegExp(
  `TooManyAssignmentsError|too many active sessions|precondition failed|${HTTP_STATUS_PREFIX}412\\b|^\\s*412\\s*$|\\b412\\s+(?:precondition\\s+failed|client\\s+error)\\b`,
  'i',
);

const CAPACITY_503_RE = new RegExp(
  `${HTTP_STATUS_PREFIX}503\\b|^\\s*503\\s*$|\\b503\\s+(?:service\\s+unavailable|server\\s+error|unavailable)\\b|service[\\s_-]*unavailable|backend[\\s_-]*unavailable|gpu[\\s_-]*unavailable|runtime[\\s_-]*unavailable|(?:gpu|backend|runtime|server|temporary|insufficient|at|no|out\\s+of)\\s+capacity|\\bcapacity\\s+(?:limit|exhausted|unavailable)\\b|cannot connect to gpu|no backend|no available gpu|no gpu available|无可用\\s*gpu`,
  'i',
);

const AUTH_OR_ACCOUNT_REJECT_RE = new RegExp(
  `${HTTP_STATUS_PREFIX}(?:401|403)\\b|^\\s*(?:401|403)\\s*$|\\b401\\s+(?:unauthorized|unauthenticated|client\\s+error)\\b|\\b403\\s+(?:forbidden|access\\s+denied|client\\s+error)\\b|unauthorized|unauthenticated|forbidden|invalid_grant|RefreshError|auth_required|access\\s+denied|account\\s+(?:suspended|rejected|disabled|banned|blocked)|not\\s+eligible|账号被拒|账号受限|账号禁用`,
  'i',
);

const OTHER_DEFINITE_REJECT_RE = new RegExp(
  `${HTTP_STATUS_PREFIX}(?:400|429)\\b|^\\s*(?:400|429)\\s*$|\\b400\\s+(?:bad\\s+request|client\\s+error)\\b|\\b429\\s+(?:too\\s+many\\s+requests|client\\s+error)\\b|bad\\s+request|invalid_request|invalid\\s+argument|unsupported\\s+(?:gpu|accelerator|hardware|variant|runtime)|too\\s+many\\s+requests|rate[\\s_-]*limit(?:ed|s|\\s+exceeded)?|quota[\\s_-]*exceeded|insufficient[\\s_-]*(?:quota|compute\\s+units|balance|credits)|out\\s+of\\s+compute\\s+units|not\\s+enough\\s+compute\\s+units|usage\\s+limit|resource_exhausted|配额不足|额度不足|算力不足`,
  'i',
);

const EXPLICIT_NON_G4_HW_RE = /^(?:CPU|NONE|T4|L4|A100|H100|V5E1|V6E1)$/i;
const EXPLICIT_NON_G4_GPU_RE = /\b(?:T4|L4|A100|H100|V5E1|V6E1|CPU)\b/i;

export function isIndeterminateTransportError(combinedOutput: string): boolean {
  return INDETERMINATE_TRANSPORT_RE.test(combinedOutput);
}

export function isHttp412LimitError(combinedOutput: string): boolean {
  if (isIndeterminateTransportError(combinedOutput)) return false;
  return HTTP_412_RE.test(combinedOutput);
}

export function isNonRetryableAllocationError(combinedOutput: string): boolean {
  if (isIndeterminateTransportError(combinedOutput)) return false;
  return (
    HTTP_412_RE.test(combinedOutput) ||
    AUTH_OR_ACCOUNT_REJECT_RE.test(combinedOutput) ||
    OTHER_DEFINITE_REJECT_RE.test(combinedOutput)
  );
}

/**
 * Distinguishes transient Google Colab capacity/503 queueing from hard HTTP 412/auth/quota
 * rejections and indeterminate transport/timeout failures.
 */
export function isCapacityQueueError(combinedOutput: string): boolean {
  if (isIndeterminateTransportError(combinedOutput)) return false;
  if (isHttp412LimitError(combinedOutput) || isNonRetryableAllocationError(combinedOutput)) {
    return false;
  }
  return CAPACITY_503_RE.test(combinedOutput);
}

/**
 * True ONLY when the command output proves an explicit server-side rejection (400/401/403/412/429/503,
 * quota/auth/account/no-GPU rejection) with no transport/timeout ambiguity.
 */
export function isDefiniteAllocationRejection(combinedOutput: string): boolean {
  if (isIndeterminateTransportError(combinedOutput)) return false;
  return (
    isHttp412LimitError(combinedOutput) ||
    isCapacityQueueError(combinedOutput) ||
    isNonRetryableAllocationError(combinedOutput)
  );
}

export function isExplicitNonG4Hardware(hardware?: string, gpuName?: string): boolean {
  const hw = (hardware ?? '').trim();
  if (hw && EXPLICIT_NON_G4_HW_RE.test(hw)) return true;
  const gpu = (gpuName ?? '').trim();
  return Boolean(gpu && EXPLICIT_NON_G4_GPU_RE.test(gpu));
}
