import type { CoreCapabilityRegistry } from '@stelaxis/core';
import type { ComputeOverview } from '@stelaxis/plugin-sdk';

const DASHBOARD_READ_TIMEOUT_MS = 3000;
type Metric = 'balanceCu' | 'cachedBytes' | 'queuedCount';
const unavailable = Symbol('dashboard read did not finish');
const cache = new WeakMap<CoreCapabilityRegistry, Map<Metric, { value: number; providers: readonly object[]; at: number }>>();
const BALANCE_MAX_AGE_MS = 5 * 60_000;

function nonnegative(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function readBalance(overview: ComputeOverview): number | null {
  const now = Date.now();
  if (!overview.connected || overview.error || !overview.accounts.length || overview.accounts.some((account) =>
    nonnegative(account.balanceCu) === null || account.usageStale === true
      || (account.usageUpdatedAt !== undefined && (account.usageUpdatedAt === null
        || !Number.isFinite(account.usageUpdatedAt) || account.usageUpdatedAt <= 0
        || account.usageUpdatedAt > now || now - account.usageUpdatedAt > BALANCE_MAX_AGE_MS)))) return null;
  return nonnegative(overview.totalBalanceCu);
}

async function total<T>(
  providers: readonly T[], read: (provider: T) => Promise<number | null>,
): Promise<number | null | undefined | typeof unavailable> {
  if (providers.length === 0) return undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      Promise.allSettled(providers.map(async (provider) => read(provider))),
      new Promise<typeof unavailable>((resolve) => { deadline = setTimeout(() => resolve(unavailable), DASHBOARD_READ_TIMEOUT_MS); }),
    ]);
    if (result === unavailable) return unavailable;
    let sum = 0;
    for (const item of result) {
      if (item.status !== 'fulfilled') return unavailable;
      if (item.value === null) return null;
      sum += item.value;
    }
    return nonnegative(sum);
  } finally { if (deadline !== undefined) clearTimeout(deadline); }
}

function sameProviders<T>(before: readonly T[], after: readonly T[]): boolean {
  return before.length === after.length && before.every((provider) => after.includes(provider));
}

export async function getDashboardBusiness(registry: CoreCapabilityRegistry) {
  const compute = registry.listComputeProviders();
  const storage = registry.listStorageProviders();
  const automation = registry.listWorkflowPorts();
  const [balanceCu, cachedBytes, queuedCount] = await Promise.all([
    total(compute, async (provider) =>
      readBalance(await provider.getOverview())),
    total(storage, async (provider) => {
      const assets = await provider.listCachedModels();
      let bytes = 0;
      for (const asset of assets) {
        const size = nonnegative(asset.sizeBytes);
        if (size === null) return null;
        bytes += size;
      }
      return nonnegative(bytes);
    }),
    total(automation, async (port) =>
      (await port.listQueue()).filter((item) => item.status === 'queued').length),
  ]);
  const snapshot = cache.get(registry) ?? new Map();
  cache.set(registry, snapshot);
  const stale: Metric[] = [];
  const read = (
    key: Metric, value: number | null | undefined | typeof unavailable,
    before: readonly object[], after: readonly object[],
  ): number | null | undefined => {
    if (!sameProviders(before, after) || value === undefined) { snapshot.delete(key); return undefined; }
    if (value === null) { snapshot.delete(key); return null; }
    if (value !== unavailable) {
      snapshot.set(key, { value, providers: before, at: Date.now() });
      return value;
    }
    const previous = snapshot.get(key);
    if (!previous || !sameProviders(previous.providers, after) || Date.now() - previous.at > BALANCE_MAX_AGE_MS) return null;
    stale.push(key);
    return previous.value;
  };
  const result = {
    balanceCu: read('balanceCu', balanceCu, compute, registry.listComputeProviders()),
    cachedBytes: read('cachedBytes', cachedBytes, storage, registry.listStorageProviders()),
    queuedCount: read('queuedCount', queuedCount, automation, registry.listWorkflowPorts()),
  };
  return stale.length ? { ...result, stale } : result;
}
