import type { Disposable, StelaxisEvent, ScopedEventBus } from '@stelaxis/plugin-sdk';

type Listener = (event: StelaxisEvent) => void;

export class EventBus {
  private readonly allListeners = new Set<Listener>();
  private readonly typedListeners = new Map<StelaxisEvent['type'], Set<Listener>>();

  emit(event: StelaxisEvent): void {
    for (const fn of this.allListeners) {
      try {
        fn(event);
      } catch {
        // isolate subscriber errors
      }
    }
    const bucket = this.typedListeners.get(event.type);
    if (bucket) {
      for (const fn of bucket) {
        try {
          fn(event);
        } catch {
          // isolate subscriber errors
        }
      }
    }
  }

  subscribeAll(listener: Listener): Disposable {
    this.allListeners.add(listener);
    return {
      dispose: () => {
        this.allListeners.delete(listener);
      },
    };
  }

  on<T extends StelaxisEvent['type']>(
    type: T,
    handler: (event: Extract<StelaxisEvent, { type: T }>) => void,
  ): Disposable {
    let bucket = this.typedListeners.get(type);
    if (!bucket) {
      bucket = new Set();
      this.typedListeners.set(type, bucket);
    }
    const wrapped = handler as Listener;
    bucket.add(wrapped);
    return {
      dispose: () => {
        bucket?.delete(wrapped);
        if (bucket?.size === 0 && this.typedListeners.get(type) === bucket) this.typedListeners.delete(type);
      },
    };
  }

  listenerCounts(): { listeners: number; channels: number } {
    let listeners = this.allListeners.size;
    for (const bucket of this.typedListeners.values()) listeners += bucket.size;
    return { listeners, channels: this.typedListeners.size };
  }

  createScoped(subscriptions: Disposable[]): ScopedEventBus {
    return {
      emit: (event) => this.emit(event),
      on: (type, handler) => {
        const d = this.on(type, handler);
        subscriptions.push(d);
        return d;
      },
    };
  }
}
