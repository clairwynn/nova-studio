import type { Disposable, ResourceReference, ResourceRefProvider } from '@stelaxis/plugin-sdk';

const KINDS = new Set<ResourceReference['resourceType']>([
  'dataset', 'model_source', 'model_pack', 'artifact', 'checkpoint',
]);
const validText = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';

export class ReferenceLookupError extends Error {
  readonly code = 'RESOURCE_CHECK_UNAVAILABLE';
  constructor() {
    super('暂时无法确认资源是否仍在使用，请稍后重试');
  }
}

function normalize(item: unknown): ResourceReference {
  if (!item || typeof item !== 'object') throw new ReferenceLookupError();
  const { resourceType, resourceId, refLabel } = item as Partial<ResourceReference>;
  if (!resourceType || !KINDS.has(resourceType) || !validText(resourceId) || !validText(refLabel)) {
    throw new ReferenceLookupError();
  }
  return { resourceType, resourceId, refLabel };
}

async function snapshot(provider: ResourceRefProvider): Promise<ResourceReference[]> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const refs: unknown = await Promise.race([
      Promise.resolve().then(provider),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new ReferenceLookupError()), 5000);
      }),
    ]);
    if (!Array.isArray(refs)) throw new ReferenceLookupError();
    return Array.from(refs, normalize);
  } catch {
    // A broken provider must never turn an unknown usage state into permission to delete.
    throw new ReferenceLookupError();
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export class ResourceReferenceRegistry {
  private readonly providers = new Map<symbol, ResourceRefProvider>();
  private generation = 0;

  registerResourceRefProvider(provider: ResourceRefProvider): Disposable {
    if (typeof provider !== 'function') throw new TypeError('资源引用提供器无效');
    const key = Symbol();
    this.providers.set(key, provider);
    this.generation++;
    return { dispose: () => {
      if (this.providers.delete(key)) this.generation++;
    } };
  }

  async listResourceRefs(resourceType: ResourceReference['resourceType'], resourceId: string): Promise<ResourceReference[]> {
    if (!KINDS.has(resourceType) || !validText(resourceId)) throw new ReferenceLookupError();
    const generation = this.generation;
    const results = await Promise.all(Array.from(this.providers.values(), snapshot));
    if (this.generation !== generation) throw new ReferenceLookupError();
    const byLabel = new Map<string, ResourceReference>();
    for (const group of results) {
      for (const ref of group) {
        if (ref.resourceType === resourceType && ref.resourceId === resourceId) byLabel.set(ref.refLabel, ref);
      }
    }
    return Array.from(byLabel.values());
  }
}
