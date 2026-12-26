export interface DeliverySelection {
  runId: string;
  index?: number;
}

export interface ComfyLinkedSelection {
  deliverySelection?: DeliverySelection;
  storageFavorite?: string;
  storageFavoriteIdentity?: string;
}

export interface ComfySelectionPreview {
  ok: boolean;
  delivery?: { label: string; fileName: string };
  storage?: { label: string; category: string; identity: string };
  error?: string;
}

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,119}$/;

export function parseDeliverySelection(value: unknown): DeliverySelection | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (Object.keys(record).some((key) => key !== 'runId' && key !== 'index')) return null;
  if (typeof record.runId !== 'string' || !SAFE_ID.test(record.runId) || record.runId.includes('..')) return null;
  const index = record.index;
  if (index !== undefined && (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0 || index > 4095)) return null;
  return index === undefined ? { runId: record.runId } : { runId: record.runId, index };
}

