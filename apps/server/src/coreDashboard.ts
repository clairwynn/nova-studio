import type { CoreCapabilityRegistry } from '@stelaxis/core';
import type { ComputeOverview } from '@stelaxis/plugin-sdk';

const DASHBOARD_READ_TIMEOUT_MS = 800;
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
): Promise<number | null | undefined> {
  if (providers.length === 0) return undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      Promise.allSettled(providers.map(async (provider) => read(provider))),
      new Promise<null>((resolve) => { deadline = setTimeout(() => resolve(null), DASHBOARD_READ_TIMEOUT_MS); }),
    ]);
    if (!result) return null;
    let sum = 0;
    for (const item of result) {
      if (item.status !== 'fulfilled' || item.value === null) return null;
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
  return {
    balanceCu: sameProviders(compute, registry.listComputeProviders()) ? balanceCu : undefined,
    cachedBytes: sameProviders(storage, registry.listStorageProviders()) ? cachedBytes : undefined,
    queuedCount: sameProviders(automation, registry.listWorkflowPorts()) ? queuedCount : undefined,
  };
}
