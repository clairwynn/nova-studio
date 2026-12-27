export type RunCapabilityKind = 'compute' | 'engine' | 'dataset' | 'storage';
export interface RunCapabilityReference { kind: RunCapabilityKind; id: string; }

export class RunCapabilityOwnership {
  private readonly owners = new Map<RunCapabilityKind, Map<string, string>>();

  claim(kind: RunCapabilityKind, id: string, owner: string): () => void {
    let bucket = this.owners.get(kind);
    if (!bucket) {
      bucket = new Map();
      this.owners.set(kind, bucket);
    }
    bucket.set(id, owner);
    return () => {
      if (bucket.get(id) === owner) bucket.delete(id);
    };
  }

  references(owner: string): RunCapabilityReference[] {
    return Array.from(this.owners).flatMap(([kind, bucket]) =>
      Array.from(bucket).flatMap(([id, plugin]) => plugin === owner ? [{ kind, id }] : []));
  }
}
