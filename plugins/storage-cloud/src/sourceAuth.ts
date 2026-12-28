import type { ResolvedSourcePlan, SourceCredentials } from './types.js';
import { SourceValidationError } from './urlGuard.js';

const origins = {
  hf: ['https://huggingface.co'],
  modelscope: ['https://modelscope.cn'],
  civitai: ['https://civitai.com', 'https://www.civitai.com'],
  none: [],
} as const;

export function authorizedSource(plan: Pick<ResolvedSourcePlan,'authKind'|'probeUrl'>) {
  const origin = new URL(plan.probeUrl).origin;
  return origins[plan.authKind].some(official => official === origin);
}

export function buildSourceAuthHeaders(
  plan: Pick<ResolvedSourcePlan, 'authKind'> & {probeUrl?: string},
  creds: SourceCredentials = {},
): Record<string, string> {
  const tokenMap: Record<ResolvedSourcePlan['authKind'], string | undefined> = {
    hf: creds.hfToken,
    modelscope: creds.modelscopeToken,
    civitai: creds.civitaiToken,
    none: undefined,
  };
  const tok = tokenMap[plan.authKind]?.trim() ?? '';
  if (!tok) return {};
  if (/[\r\n\0]/.test(tok)) {
    throw new SourceValidationError('鉴权 Token 包含非法控制字符');
  }
  if (plan.probeUrl && !authorizedSource({authKind:plan.authKind,probeUrl:plan.probeUrl})) {
    throw new SourceValidationError('鉴权信息仅限对应的官方源站');
  }
  return { Authorization: `Bearer ${tok}` };
}
