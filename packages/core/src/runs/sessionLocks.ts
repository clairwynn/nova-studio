import type { Disposable, SessionLockOwner } from '@stelaxis/plugin-sdk';
import { assertLiveRun } from './legacyIdentity.js';

/** Owns only the local binding. Releasing a binding never calls a compute provider. */
export class SessionLocks {
  private static readonly hosts = new WeakMap<object, SessionLocks>();
  private readonly owners = new Map<string, SessionLockOwner>();

  static forHost(storage: object): SessionLocks {
    const current = this.hosts.get(storage);
    if (current) return current;
    const locks = new SessionLocks();
    this.hosts.set(storage, locks);
    return locks;
  }

  acquire(sessionKey: string, ownerRunId: string, label: string): Disposable | null {
    assertLiveRun(ownerRunId);
    const key = sessionKey.trim();
    if (!key || !ownerRunId.trim() || !label.trim() || this.owners.has(key)) return null;
    const owner = { ownerRunId, label: label.trim() };
    this.owners.set(key, owner);
    return {
      dispose: () => {
        // Identity also distinguishes a later binding by the same run.
        if (this.owners.get(key) === owner) this.owners.delete(key);
      },
    };
  }

  owner(sessionKey: string): SessionLockOwner | null {
    const current = this.owners.get(sessionKey.trim());
    return current ? { ...current } : null;
  }

  releaseOwner(ownerRunId: string): void {
    for (const [key, owner] of this.owners) {
      if (owner.ownerRunId === ownerRunId) this.owners.delete(key);
    }
  }
}
