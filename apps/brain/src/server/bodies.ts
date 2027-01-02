// Tracks each body connection. Every state change goes through the connection
// machine. This file never opens a socket, starts a timer or reads a clock.
import type { Capability } from 'protocol';
import {
  canSend,
  connectionState,
  startConnection,
  transitionConnection,
  type ConnectionEffect,
  type ConnectionEvent,
  type ConnectionSnapshot,
  type ConnectionState,
} from './connection.machine.ts';

export type BodyHello = {
  bodyId: string;
  kind: 'desktop' | 'phone' | 'screen' | 'robot' | 'sim';
  capabilities: Capability[];
};

export type BodyRecord = {
  readonly connectionId: number;
  snapshot: ConnectionSnapshot;
  bodyId: string | null;
  hello: BodyHello | null;
  published: boolean;
  closed: boolean;
};

export type BodyRegistry = {
  add(): BodyRecord;
  get(connectionId: number): BodyRecord | undefined;
  holder(bodyId: string): BodyRecord | undefined;
  claim(record: BodyRecord, hello: BodyHello): 'claimed' | 'duplicate' | 'stale';
  apply(record: BodyRecord, event: ConnectionEvent): ConnectionEffect[];
  release(record: BodyRecord): void;
  list(): BodyRecord[];
};

export function createBodyRegistry(): BodyRegistry {
  let nextId = 1;
  const byConnection = new Map<number, BodyRecord>();
  const byBodyId = new Map<string, number>();

  const current = (record: BodyRecord): BodyRecord | undefined => {
    const live = byConnection.get(record.connectionId);
    return live === record && !record.closed ? record : undefined;
  };

  return {
    add() {
      const started = startConnection();
      const record: BodyRecord = {
        connectionId: nextId,
        snapshot: started.snapshot,
        bodyId: null,
        hello: null,
        published: false,
        closed: false,
      };
      nextId += 1;
      byConnection.set(record.connectionId, record);
      return record;
    },
    get(connectionId) {
      return byConnection.get(connectionId);
    },
    holder(bodyId) {
      const connectionId = byBodyId.get(bodyId);
      if (connectionId === undefined) return undefined;
      const record = byConnection.get(connectionId);
      if (!record || record.closed) return undefined;
      return record;
    },
    claim(record, hello) {
      if (!current(record)) return 'stale';
      const existing = this.holder(hello.bodyId);
      if (existing && existing.connectionId !== record.connectionId) return 'duplicate';
      record.bodyId = hello.bodyId;
      record.hello = hello;
      byBodyId.set(hello.bodyId, record.connectionId);
      return 'claimed';
    },
    apply(record, event) {
      if (!current(record) || connectionState(record.snapshot) === 'closed') return [];
      const next = transitionConnection(record.snapshot, event);
      record.snapshot = next.snapshot;
      return next.effects;
    },
    release(record) {
      if (record.bodyId !== null && byBodyId.get(record.bodyId) === record.connectionId) {
        byBodyId.delete(record.bodyId);
      }
      record.closed = true;
      byConnection.delete(record.connectionId);
    },
    list() {
      return [...byConnection.values()];
    },
  };
}

export function bodyState(record: BodyRecord): ConnectionState {
  return connectionState(record.snapshot);
}

export function bodyLookup(record: BodyRecord):
  | {
      kind: BodyHello['kind'];
      capabilities: Capability[];
      canTakeActions: boolean;
      connectionId: number;
    }
  | undefined {
  if (!record.hello || record.closed) return undefined;
  return {
    kind: record.hello.kind,
    capabilities: record.hello.capabilities,
    canTakeActions: canSend(record.snapshot),
    connectionId: record.connectionId,
  };
}
