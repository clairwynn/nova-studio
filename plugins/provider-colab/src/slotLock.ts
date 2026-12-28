/**
 * Fair RW lock serializing CLI slot switches/logins against concurrent read/exec calls.
 * Synchronously reserves the lock inside drain() so newly arriving callers cannot jump ahead
 * of a woken waiter in the microtask gap.
 */
export class SlotLock {
  private readers = 0;
  private writing = false;
  private queue: { kind: 'read' | 'write'; resolve: () => void }[] = [];

  async acquireRead<T>(fn: () => Promise<T>): Promise<T> {
    if (this.writing || this.queue.some((q) => q.kind === 'write')) {
      await new Promise<void>((resolve) => this.queue.push({ kind: 'read', resolve }));
    } else {
      this.readers++;
    }
    try {
      return await fn();
    } finally {
      this.readers--;
      this.drain();
    }
  }

  async acquireWrite<T>(fn: () => Promise<T>, timeoutMs = 8_000): Promise<T> {
    if (this.writing || this.readers > 0 || this.queue.length > 0) {
      await new Promise<void>((resolve, reject) => {
        const entry = { kind: 'write' as const, resolve };
        const timer = setTimeout(() => {
          this.queue = this.queue.filter((q) => q !== entry);
          this.drain();
          reject(new Error('等待账号槽位锁超时，请稍后再试'));
        }, timeoutMs);
        entry.resolve = () => {
          clearTimeout(timer);
          resolve();
        };
        this.queue.push(entry);
      });
    } else {
      this.writing = true;
    }
    try {
      return await fn();
    } finally {
      this.writing = false;
      this.drain();
    }
  }

  private drain(): void {
    if (this.writing) return;
    if (this.queue.length === 0) return;
    if (this.queue[0]!.kind === 'write') {
      if (this.readers === 0) {
        const next = this.queue.shift()!;
        this.writing = true;
        next.resolve();
      }
      return;
    }
    while (this.queue.length > 0 && this.queue[0]!.kind === 'read') {
      const next = this.queue.shift()!;
      this.readers++;
      next.resolve();
    }
  }
}
