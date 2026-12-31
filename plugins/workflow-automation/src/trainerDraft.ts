import type { PluginClientHost } from '@stelaxis/plugin-sdk';

export interface DatasetOption { id: string; name: string; fileCount?: number; totalBytes?: number; providerId?: string }
type TrainerConfig = Record<string, unknown> & {
  datasetId: string; datasetProviderId: string; engineId: string; jobName: string;
  learningRate: number; loraRank: number; steps: number;
};
export interface TrainerDraft {
  mode: 'queue' | 'grid' | 'pipeline'; draft: TrainerConfig; estimatedCu: number | null;
  rateSource?: 'session' | 'reference'; autoRelayOnDisconnect: boolean; engineLabel?: string; profileLabel?: string;
}

const hasText = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
const positive = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0;
const credentialKey = /^(?:__proto__|constructor|prototype|hf[_-]?token|civitai[_-]?token|token|api[_-]?key|access[_-]?token|authorization|password|cookies?)$/i;
const credentialText = /(?:\bhf_[A-Za-z0-9_-]{6,}|\bBearer\s+[A-Za-z0-9._~+/=-]{6,}|[?&](?:token|api[_-]?key|access[_-]?token|signature|x-amz-signature)=|https?:\/\/[^\s/@]+:[^\s/@]+@)/i;

function isTransferable(value: unknown, depth = 0): boolean {
  if (depth > 12) return false;
  if (value === null || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value === 'string') return !credentialText.test(value);
  if (Array.isArray(value)) return value.every((item) => isTransferable(item, depth + 1));
  if (!value || typeof value !== 'object') return false;
  return Object.entries(value).every(([key, item]) => !credentialKey.test(key) && isTransferable(item, depth + 1));
}

export function readTrainerDraft(handoff?: PluginClientHost['handoff']): TrainerDraft | null {
  if (handoff?.kind !== 'trainer.workflow-draft') return null;
  const { draft: raw, mode, estimatedCu, autoRelayOnDisconnect, engineLabel, profileLabel } = handoff.payload;
  if ((mode !== 'queue' && mode !== 'grid' && mode!=='pipeline') || !raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const draft = raw as Record<string, unknown>;
  if (!hasText(draft.datasetId) || !hasText(draft.datasetProviderId) || !hasText(draft.engineId) || !hasText(draft.jobName)
      || !(hasText(draft.profileId) || hasText(draft.recipeId)) || draft.localDatasetPath
      || !positive(draft.learningRate) || !positive(draft.loraRank) || !Number.isInteger(draft.loraRank)
      || !positive(draft.steps) || !Number.isInteger(draft.steps) || !isTransferable(draft)) return null;
  if ((draft.storageFavorite !== undefined || draft.storageFavoriteIdentity !== undefined)
      && (!hasText(draft.storageFavorite) || !hasText(draft.storageFavoriteIdentity) || !/^[a-f0-9]{64}$/.test(draft.storageFavoriteIdentity))) return null;
  const label = (value: unknown): string | undefined => hasText(value) && value.length <= 120 && !credentialText.test(value) ? value.trim() : undefined;
  const rate = handoff.payload.rateSource ?? draft.cuRateSource;
  const amount = typeof estimatedCu === 'number' && Number.isFinite(estimatedCu) && estimatedCu >= 0 ? estimatedCu : null;
  const rateSource = amount !== null && (rate === 'session' || rate === 'reference') ? rate : undefined;
  const inherited = rateSource ? { ...draft, cuRateSource: rateSource } : draft;
  return { mode, draft: inherited as TrainerConfig, estimatedCu: amount,
    ...(rateSource ? { rateSource } : {}),
    autoRelayOnDisconnect: autoRelayOnDisconnect === true, engineLabel: label(engineLabel), profileLabel: label(profileLabel) };
}

export function datasetSelectionKey(dataset: DatasetOption): string { return JSON.stringify([dataset.providerId ?? '', dataset.id]); }

export function makeTrainingPayload(
  inherited: TrainerDraft | null, dataset: DatasetOption, engineId: string, values: Record<string, unknown>,
): Record<string, unknown> {
  return { ...inherited?.draft, ...values, datasetId: dataset.id, ...(dataset.providerId ? { datasetProviderId: dataset.providerId } : {}), ...(engineId ? { engineId } : {}) };
}
