import type { ComputeProvider, ComputeSession } from '@nova/plugin-sdk';
import { shouldAutoStopAfterFinish } from './policy.js';

const G4_HARDWARE_TOKEN_RE = /(?:^|[^a-z0-9])g4(?:$|[^a-z0-9])/i;
const RTX_PRO_6000_RE = /(?:^|[^a-z0-9])rtx[\s_-]*pro[\s_-]*6000(?:$|[^a-z0-9])/i;

export type G4ProtectionReasonKind = 'failure' | 'finish' | 'cancel';

export interface SessionHardwareContext {
  session?: Pick<ComputeSession, 'hardware' | 'gpuName'> | null;
  fallbackSession?: Pick<ComputeSession, 'hardware' | 'gpuName'> | null;
  requestedHardware?: unknown;
}

export interface CatchReleaseDecisionInput {
  session: ComputeSession | null;
  requestedHardware?: unknown;
  foreignOrUnverifiedSession: boolean;
  cancelledByUser: boolean;
  stopSessionOnCancel: boolean;
  autoStop: boolean;
  trainingLaunched: boolean;
}

export interface CatchReleaseDecision {
  shouldRelease: boolean;
  blockedByG4Guard: boolean;
  protectedHardwareLabel: string | null;
}

export function normalizeHardwareTag(raw: unknown): string {
  return typeof raw === 'string' ? raw.trim().replace(/\s+/g, ' ') : '';
}

export function isProtectedG4Hardware(raw: unknown): boolean {
  const normalized = normalizeHardwareTag(raw);
  if (!normalized) return false;
  return G4_HARDWARE_TOKEN_RE.test(normalized) || RTX_PRO_6000_RE.test(normalized);
}

export function detectProtectedG4Hardware(context: SessionHardwareContext): string | null {
  const candidates: unknown[] = [
    context.session?.hardware,
    context.session?.gpuName,
    context.fallbackSession?.hardware,
    context.fallbackSession?.gpuName,
    context.requestedHardware,
  ];
  for (const candidate of candidates) {
    const normalized = normalizeHardwareTag(candidate);
    if (normalized && isProtectedG4Hardware(normalized)) {
      return normalized;
    }
  }
  return null;
}

export function isProtectedG4Session(context: SessionHardwareContext): boolean {
  return detectProtectedG4Hardware(context) !== null;
}

export function evaluateCatchSessionRelease(input: CatchReleaseDecisionInput): CatchReleaseDecision {
  if (!input.session || input.foreignOrUnverifiedSession) {
    return {
      shouldRelease: false,
      blockedByG4Guard: false,
      protectedHardwareLabel: null,
    };
  }

  const baseShouldRelease = input.cancelledByUser
    ? shouldAutoStopAfterFinish({
        autoStop: input.autoStop,
        reused: Boolean(input.session.reused),
        downloadedLocal: false,
        syncedDrive: false,
        cancelledByUser: true,
        stopSessionOnCancel: input.stopSessionOnCancel,
      })
    : Boolean(!input.session.reused && !input.trainingLaunched && input.autoStop);

  const protectedHardwareLabel = detectProtectedG4Hardware({
    session: input.session,
    requestedHardware: input.requestedHardware,
  });

  if (protectedHardwareLabel) {
    return {
      shouldRelease: false,
      blockedByG4Guard: baseShouldRelease,
      protectedHardwareLabel,
    };
  }

  return {
    shouldRelease: baseShouldRelease,
    blockedByG4Guard: false,
    protectedHardwareLabel: null,
  };
}

export function formatG4ProtectionLog(
  sessionName: string,
  hardwareLabel: string,
  kind: G4ProtectionReasonKind,
): string {
  if (kind === 'finish') {
    return `[保护] 检测到受保护 G4 会话 ${sessionName}（${hardwareLabel}），训练完成后已按 G4 保护策略保留会话、未自动释放（如需停卡请前往云端算力页手动停止）`;
  }
  if (kind === 'cancel') {
    return `[保护] 检测到受保护 G4 会话 ${sessionName}（${hardwareLabel}），取消训练仅停止训练进程并保留会话、未自动释放（如需停卡请前往云端算力页手动停止）`;
  }
  return `[保护] 检测到受保护 G4 会话 ${sessionName}（${hardwareLabel}），任务失败后已按 G4 保护策略保留会话、未自动释放（即使已开启自动停卡）`;
}

export function formatG4RetainedRunMessage(baseMessage: string, sessionName: string): string {
  if (baseMessage.includes('G4 保护')) return baseMessage;
  return `${baseMessage}（已触发 G4 保护：保留会话 ${sessionName}，未自动释放）`;
}

export function createG4GuardedProvider(
  provider: ComputeProvider,
  context: SessionHardwareContext,
  onBlockedRelease?: (session: ComputeSession, hardwareLabel: string) => void,
): ComputeProvider {
  return new Proxy(provider, {
    get(target, prop, receiver) {
      if (prop === 'release') {
        return async (targetSession: ComputeSession): Promise<void> => {
          const protectedLabel = detectProtectedG4Hardware({
            session: targetSession,
            fallbackSession: context.session ?? context.fallbackSession,
            requestedHardware: context.requestedHardware,
          });
          if (protectedLabel) {
            onBlockedRelease?.(targetSession, protectedLabel);
            throw new Error(
              `已触发 G4 保护：拒绝自动释放受保护 G4 会话 ${targetSession.name}（${protectedLabel}）`,
            );
          }
          return target.release(targetSession);
        };
      }
      const value: unknown = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}
