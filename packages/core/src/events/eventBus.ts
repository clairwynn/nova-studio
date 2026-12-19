import type { Disposable, NovaEvent, ScopedEventBus } from '@nova/plugin-sdk';

type Listener = (event: NovaEvent) => void;

export class EventBus {
  private readonly allListeners = new Set<Listener>();
  private readonly typedListeners = new Map<NovaEvent['type'], Set<Listener>>();

  emit(event: NovaEvent): void {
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

  on<T extends NovaEvent['type']>(
    type: T,
    handler: (event: Extract<NovaEvent, { type: T }>) => void,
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
      },
    };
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
