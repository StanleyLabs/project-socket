// Sends body messages in priority order. Progress never holds anything else back.
import type { BodyToBrain } from 'protocol';

export type Outbox = {
  enqueue(message: BodyToBrain): void;
  flush(): void;
  disconnect(): void;
  waitingProgress(): BodyToBrain[];
};

export type OutboxOptions = {
  send(message: BodyToBrain): boolean;
  backedUp(): boolean;
};

export function createOutbox(options: OutboxOptions): Outbox {
  const stops: BodyToBrain[] = [];
  const results: BodyToBrain[] = [];
  const pings: BodyToBrain[] = [];
  const rest: BodyToBrain[] = [];
  const observe: BodyToBrain[] = [];
  const progress = new Map<string, BodyToBrain>();

  const clear = () => {
    stops.length = 0;
    results.length = 0;
    pings.length = 0;
    rest.length = 0;
    observe.length = 0;
    progress.clear();
  };

  const sendQueue = (queue: BodyToBrain[]): boolean => {
    while (queue.length > 0) {
      const next = queue[0];
      if (!next) return true;
      if (!options.send(next)) return false;
      queue.shift();
    }
    return true;
  };

  return {
    enqueue(message) {
      if (message.t === 'user_stop') stops.push(message);
      else if (message.t === 'result') results.push(message);
      else if (message.t === 'ping') pings.push(message);
      else if (message.t === 'progress') progress.set(message.actionId, message);
      else if (message.t === 'observe') observe.push(message);
      else rest.push(message);
    },
    flush() {
      if (!sendQueue(stops)) return;
      while (results.length > 0) {
        const next = results[0];
        if (!next) break;
        if (!options.send(next)) return;
        results.shift();
        if (next.t === 'result') progress.delete(next.actionId);
      }
      if (!sendQueue(pings)) return;
      if (!sendQueue(rest)) return;
      if (!sendQueue(observe)) return;
      if (options.backedUp()) return;
      for (const [actionId, message] of progress) {
        if (!options.send(message)) return;
        progress.delete(actionId);
      }
    },
    disconnect() {
      clear();
    },
    waitingProgress() {
      return [...progress.values()];
    },
  };
}
