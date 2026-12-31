// Typed event bus. publish() copies the data and returns at once; subscribers
// run later, one event at a time, so Node can handle network messages between
// them. A subscriber that throws, rejects or never finishes cannot stop the
// others, and is never awaited.
//
// A subscriber stuck in an endless loop blocks the whole brain, and the bus
// cannot prevent that. Slow work belongs in another process.
import { EventEmitter } from 'node:events';
import type { BrainEventMap, BrainEventName, DeepReadonly } from './events.ts';

export type EventHandler<Name extends BrainEventName> = (
  data: DeepReadonly<BrainEventMap[Name]>,
) => void | Promise<void>;

export type EventBus = {
  publish<Name extends BrainEventName>(name: Name, data: BrainEventMap[Name]): void;
  subscribe<Name extends BrainEventName>(name: Name, handler: EventHandler<Name>): () => void;
  close(): void;
};

export type EventBusOptions = {
  onError: (error: unknown, name: BrainEventName) => void | Promise<void>;
};

type Subscriber = {
  handler: (data: unknown) => void | Promise<void>;
  active: boolean;
  wrapped: (data: unknown) => void;
};

type QueuedEvent = {
  name: BrainEventName;
  data: unknown;
  subscribers: Subscriber[];
};

function subscribersOf(emitter: EventEmitter, name: BrainEventName): Subscriber[] {
  return emitter.listeners(name).flatMap((listener) => {
    const subscriber = (listener as { subscriber?: Subscriber }).subscriber;
    return subscriber?.active ? [subscriber] : [];
  });
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return typeof value === 'object' && value !== null && typeof (value as { then?: unknown }).then === 'function';
}

function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const child of Object.values(value)) deepFreeze(child);
  return value;
}

function copyAndFreeze<T>(value: T): DeepReadonly<T> {
  return deepFreeze(structuredClone(value)) as DeepReadonly<T>;
}

/** Creates the brain event bus. Subscriber errors go to `onError` with the event name. */
export function createEventBus(options: EventBusOptions): EventBus {
  const emitter = new EventEmitter();
  emitter.setMaxListeners(0);

  const queue: QueuedEvent[] = [];
  let closed = false;
  let scheduled: NodeJS.Immediate | undefined;

  const report = (error: unknown, name: BrainEventName) => {
    try {
      const result = options.onError(error, name);
      if (isThenable(result)) void Promise.resolve(result).then(undefined, () => {});
    } catch {
      // A failing error callback must not affect delivery.
    }
  };

  const schedule = () => {
    if (closed || scheduled !== undefined || queue.length === 0) return;
    scheduled = setImmediate(deliverOne);
  };

  const deliverOne = () => {
    scheduled = undefined;
    if (closed) {
      queue.length = 0;
      return;
    }
    const item = queue.shift();
    if (!item) return;

    // Walk the publish-time snapshot so a new subscriber misses this event,
    // and skip anyone who unsubscribed while it was waiting.
    for (const subscriber of item.subscribers) {
      if (closed) break;
      if (!subscriber.active) continue;
      try {
        const result = subscriber.handler(item.data);
        if (isThenable(result)) {
          void Promise.resolve(result).then(undefined, (error: unknown) => {
            report(error, item.name);
          });
        }
      } catch (error) {
        report(error, item.name);
      }
    }

    schedule();
  };

  return {
    publish(name, data) {
      if (closed) return;
      queue.push({ name, data: copyAndFreeze(data), subscribers: subscribersOf(emitter, name) });
      schedule();
    },
    subscribe(name, handler) {
      const subscriber: Subscriber = {
        handler: handler as Subscriber['handler'],
        active: true,
        wrapped: () => {},
      };
      subscriber.wrapped = Object.assign(() => {}, { subscriber });
      emitter.on(name, subscriber.wrapped);

      let stopped = false;
      return () => {
        if (stopped) return;
        stopped = true;
        subscriber.active = false;
        emitter.off(name, subscriber.wrapped);
      };
    },
    close() {
      if (closed) return;
      closed = true;
      queue.length = 0;
      if (scheduled !== undefined) {
        clearImmediate(scheduled);
        scheduled = undefined;
      }
      emitter.removeAllListeners();
    },
  };
}
