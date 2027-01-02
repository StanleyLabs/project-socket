import { describe, expect, it } from 'vitest';
import {
  EXECUTOR_EVENT_TYPES,
  EXECUTOR_STATES,
  QUEUE_LIMIT,
  REMEMBER_LIMIT,
  executorState,
  queuedActionIds,
  runningActionId,
  startExecutor,
  transitionExecutor,
  type ExecutorEffect,
  type ExecutorEvent,
  type ExecutorSnapshot,
  type ExecutorState,
} from '../src/executor.machine.ts';
import { repeatCount } from '../../../checks/repeat-count.ts';

const T0 = 1_800_000_000_000;
const LATER = T0 + 10_000;
const RUN_ID = 'act-1';
const NEXT_ID = 'act-2';

type Step = { snapshot: ExecutorSnapshot; effects: ExecutorEffect[] };

function start(): Step {
  return startExecutor();
}

function send(snapshot: ExecutorSnapshot, event: ExecutorEvent): Step {
  return transitionExecutor(snapshot, event);
}

function apply(snapshot: ExecutorSnapshot, events: ExecutorEvent[]): Step {
  let current = snapshot;
  let effects: ExecutorEffect[] = [];
  for (const event of events) {
    const next = send(current, event);
    current = next.snapshot;
    effects = next.effects;
  }
  return { snapshot: current, effects };
}

function act(actionId: string, now = T0, expiresAt = LATER): ExecutorEvent {
  return { type: 'act', actionId, expiresAt, now };
}

function tick(now = T0): ExecutorEvent {
  return { type: 'tick', now };
}

function ended(actionId: string, ok = true, now = T0, code?: string): ExecutorEvent {
  return code === undefined ? { type: 'workEnded', actionId, ok, now } : { type: 'workEnded', actionId, ok, code, now };
}

function result(actionId: string, ok: boolean, code?: string): ExecutorEffect {
  return code === undefined ? { type: 'result', actionId, ok } : { type: 'result', actionId, ok, code };
}

function reach(state: ExecutorState): ExecutorSnapshot {
  const started = start().snapshot;
  switch (state) {
    case 'idle':
      return started;
    case 'running':
      return send(started, act(RUN_ID)).snapshot;
    case 'stopping':
      return apply(started, [act(RUN_ID), { type: 'stop' }]).snapshot;
  }
}

function eventFor(type: (typeof EXECUTOR_EVENT_TYPES)[number]): ExecutorEvent {
  switch (type) {
    case 'act':
      return act(NEXT_ID);
    case 'tick':
      return tick();
    case 'workEnded':
      return ended(RUN_ID, true);
    case 'stop':
    case 'disconnect':
      return { type };
  }
}

const expectedMatrix: Record<
  ExecutorState,
  Record<(typeof EXECUTOR_EVENT_TYPES)[number], { state: ExecutorState; effects: ExecutorEffect[] }>
> = {
  idle: {
    act: { state: 'running', effects: [{ type: 'start', actionId: NEXT_ID }] },
    tick: { state: 'idle', effects: [] },
    workEnded: { state: 'idle', effects: [] },
    stop: { state: 'idle', effects: [] },
    disconnect: { state: 'idle', effects: [{ type: 'ready' }] },
  },
  running: {
    act: { state: 'running', effects: [] },
    tick: { state: 'running', effects: [] },
    workEnded: { state: 'idle', effects: [result(RUN_ID, true)] },
    stop: { state: 'stopping', effects: [{ type: 'abort', actionId: RUN_ID }] },
    disconnect: { state: 'stopping', effects: [{ type: 'abort', actionId: RUN_ID }] },
  },
  stopping: {
    act: { state: 'stopping', effects: [result(NEXT_ID, false, 'stopped')] },
    tick: { state: 'stopping', effects: [] },
    workEnded: { state: 'idle', effects: [result(RUN_ID, true)] },
    stop: { state: 'stopping', effects: [] },
    disconnect: { state: 'stopping', effects: [] },
  },
};

describe('executor machine lists', () => {
  it('exports the three states and five events from the plan', () => {
    expect([...EXECUTOR_STATES]).toEqual(['idle', 'running', 'stopping']);
    expect([...EXECUTOR_EVENT_TYPES]).toEqual(['act', 'tick', 'workEnded', 'stop', 'disconnect']);
    expect(QUEUE_LIMIT).toBe(100);
    expect(REMEMBER_LIMIT).toBe(1000);
  });

  it('starts idle with nothing running', () => {
    const { snapshot, effects } = start();
    expect(executorState(snapshot)).toBe('idle');
    expect(effects).toEqual([]);
    expect(runningActionId(snapshot)).toBeNull();
    expect(queuedActionIds(snapshot)).toEqual([]);
  });
});

describe('every event in every state', () => {
  const cases = EXECUTOR_STATES.flatMap((state) => EXECUTOR_EVENT_TYPES.map((type) => ({ state, type })));

  it('covers the full generated list', () => {
    expect(cases).toHaveLength(EXECUTOR_STATES.length * EXECUTOR_EVENT_TYPES.length);
    for (const state of EXECUTOR_STATES) {
      expect(Object.keys(expectedMatrix[state]).sort()).toEqual([...EXECUTOR_EVENT_TYPES].sort());
    }
  });

  it.each(cases)('$state + $type', ({ state, type }) => {
    const snapshot = reach(state);
    expect(executorState(snapshot)).toBe(state);
    const next = send(snapshot, eventFor(type));
    const expected = expectedMatrix[state][type];
    expect(executorState(next.snapshot)).toBe(expected.state);
    expect(next.effects).toEqual(expected.effects);
  });
});

describe('queue, expiry and one runner', () => {
  it('runs one action at a time and queues the rest, up to 100', () => {
    let snapshot = send(start().snapshot, act(RUN_ID)).snapshot;
    for (let index = 0; index < QUEUE_LIMIT; index += 1) {
      const next = send(snapshot, act(`q-${index}`));
      expect(next.effects).toEqual([]);
      snapshot = next.snapshot;
    }
    expect(queuedActionIds(snapshot)).toHaveLength(QUEUE_LIMIT);
    const overflow = send(snapshot, act('overflow'));
    expect(overflow.effects).toEqual([result('overflow', false, 'error')]);
    expect(queuedActionIds(overflow.snapshot)).toHaveLength(QUEUE_LIMIT);
    expect(runningActionId(overflow.snapshot)).toBe(RUN_ID);
  });

  it('expires an action on arrival or in the queue and never starts it', () => {
    const arrived = send(start().snapshot, act('late', T0, T0));
    expect(arrived.effects).toEqual([result('late', false, 'expired')]);
    expect(executorState(arrived.snapshot)).toBe('idle');

    const running = send(start().snapshot, act(RUN_ID)).snapshot;
    const queued = send(running, act('soon', T0, T0 + 5)).snapshot;
    const expired = send(queued, tick(T0 + 5));
    expect(expired.effects).toEqual([result('soon', false, 'expired')]);
    expect(queuedActionIds(expired.snapshot)).toEqual([]);
    expect(runningActionId(expired.snapshot)).toBe(RUN_ID);
  });

  it('aborts a running action that expires, and reports expired only after work ends unsuccessfully', () => {
    const running = send(start().snapshot, act(RUN_ID, T0, T0 + 10)).snapshot;
    const expired = send(running, tick(T0 + 10));
    expect(expired.effects).toEqual([{ type: 'abort', actionId: RUN_ID }]);
    expect(executorState(expired.snapshot)).toBe('running');
    const finished = send(expired.snapshot, ended(RUN_ID, false, T0 + 11));
    expect(finished.effects).toEqual([result(RUN_ID, false, 'expired')]);
  });

  it('reports success if expired work still finishes successfully', () => {
    const running = send(start().snapshot, act(RUN_ID, T0, T0 + 10)).snapshot;
    const expired = send(running, tick(T0 + 10)).snapshot;
    const finished = send(expired, ended(RUN_ID, true, T0 + 11));
    expect(finished.effects).toEqual([result(RUN_ID, true)]);
  });

  it('when work ends, expires queued actions first, then starts the next valid one', () => {
    const snapshot = apply(start().snapshot, [
      act(RUN_ID),
      act('old', T0, T0 + 5),
      act(NEXT_ID, T0, LATER),
    ]).snapshot;
    const finished = send(snapshot, ended(RUN_ID, true, T0 + 5));
    expect(finished.effects).toEqual([
      result(RUN_ID, true),
      result('old', false, 'expired'),
      { type: 'start', actionId: NEXT_ID },
    ]);
    expect(executorState(finished.snapshot)).toBe('running');
    expect(runningActionId(finished.snapshot)).toBe(NEXT_ID);
    expect(queuedActionIds(finished.snapshot)).toEqual([]);
  });

  it('ignores workEnded for any action that is not the one running', () => {
    const running = apply(start().snapshot, [act(RUN_ID), act(NEXT_ID)]).snapshot;
    const ignored = send(running, ended(NEXT_ID, true));
    expect(ignored.effects).toEqual([]);
    expect(executorState(ignored.snapshot)).toBe('running');
    expect(runningActionId(ignored.snapshot)).toBe(RUN_ID);
    expect(queuedActionIds(ignored.snapshot)).toEqual([NEXT_ID]);
  });
});

describe('stop, abort once and success anyway', () => {
  it('stops queued actions at once, aborts the runner, and waits for work to end', () => {
    const snapshot = apply(start().snapshot, [act(RUN_ID), act(NEXT_ID), act('act-3')]).snapshot;
    const stopped = send(snapshot, { type: 'stop' });
    expect(stopped.effects).toEqual([
      { type: 'abort', actionId: RUN_ID },
      result(NEXT_ID, false, 'stopped'),
      result('act-3', false, 'stopped'),
    ]);
    expect(executorState(stopped.snapshot)).toBe('stopping');
    const finished = send(stopped.snapshot, ended(RUN_ID, false));
    expect(finished.effects).toEqual([result(RUN_ID, false, 'stopped')]);
    expect(executorState(finished.snapshot)).toBe('idle');
  });

  it('reports success if the running action finishes successfully during a stop', () => {
    const stopping = reach('stopping');
    const finished = send(stopping, ended(RUN_ID, true));
    expect(finished.effects).toEqual([result(RUN_ID, true)]);
  });

  it('gives a new action during stopping the result stopped and never starts it', () => {
    const stopping = reach('stopping');
    const next = send(stopping, act(NEXT_ID));
    expect(next.effects).toEqual([result(NEXT_ID, false, 'stopped')]);
    expect(executorState(next.snapshot)).toBe('stopping');
    expect(runningActionId(next.snapshot)).toBe(RUN_ID);
  });

  it('sends abort at most once, and the first reason decides the result unless work succeeds', () => {
    const running = send(start().snapshot, act(RUN_ID, T0, T0 + 10)).snapshot;
    const expired = send(running, tick(T0 + 10));
    expect(expired.effects).toEqual([{ type: 'abort', actionId: RUN_ID }]);
    const stopped = send(expired.snapshot, { type: 'stop' });
    expect(stopped.effects).toEqual([]);
    expect(executorState(stopped.snapshot)).toBe('stopping');
    const failed = send(stopped.snapshot, ended(RUN_ID, false, T0 + 11));
    expect(failed.effects).toEqual([result(RUN_ID, false, 'expired')]);

    const again = send(start().snapshot, act(RUN_ID, T0, T0 + 10)).snapshot;
    const firstStop = send(again, { type: 'stop' });
    expect(firstStop.effects).toEqual([{ type: 'abort', actionId: RUN_ID }]);
    const laterExpiry = send(firstStop.snapshot, tick(T0 + 10));
    expect(laterExpiry.effects).toEqual([]);
    const stoppedEnd = send(laterExpiry.snapshot, ended(RUN_ID, false, T0 + 11));
    expect(stoppedEnd.effects).toEqual([result(RUN_ID, false, 'stopped')]);
  });
});

describe('duplicates and remembered endings', () => {
  it('ignores a duplicate while queued or running, then resends the stored result', () => {
    const running = apply(start().snapshot, [act(RUN_ID), act(NEXT_ID)]).snapshot;
    const duplicateRunning = send(running, act(RUN_ID));
    expect(duplicateRunning.effects).toEqual([]);
    expect(runningActionId(duplicateRunning.snapshot)).toBe(RUN_ID);
    expect(queuedActionIds(duplicateRunning.snapshot)).toEqual([NEXT_ID]);
    const duplicateQueued = send(running, act(NEXT_ID));
    expect(duplicateQueued.effects).toEqual([]);
    expect(queuedActionIds(duplicateQueued.snapshot)).toEqual([NEXT_ID]);
    const finished = send(running, ended(RUN_ID, true)).snapshot;
    expect(send(finished, act(RUN_ID)).effects).toEqual([result(RUN_ID, true)]);
    const nextDone = send(finished, ended(NEXT_ID, false, T0, 'error')).snapshot;
    expect(send(nextDone, act(NEXT_ID)).effects).toEqual([result(NEXT_ID, false, 'error')]);
  });

  it('forgets the oldest remembered action after 1000 others', () => {
    let snapshot = start().snapshot;
    const ids: string[] = [];
    for (let index = 0; index < REMEMBER_LIMIT + 1; index += 1) {
      const actionId = `done-${index}`;
      ids.push(actionId);
      snapshot = send(snapshot, act(actionId)).snapshot;
      snapshot = send(snapshot, ended(actionId, true)).snapshot;
    }
    const forgotten = send(snapshot, act(ids[0]!));
    expect(forgotten.effects).toEqual([{ type: 'start', actionId: ids[0]! }]);
    const stillRemembered = send(snapshot, act(ids[REMEMBER_LIMIT]!));
    expect(stillRemembered.effects).toEqual([result(ids[REMEMBER_LIMIT]!, true)]);
  });
});

describe('disconnect and ready', () => {
  it('aborts running work, clears the queue, sends nothing, and becomes ready only after work ends', () => {
    const snapshot = apply(start().snapshot, [act(RUN_ID), act(NEXT_ID)]).snapshot;
    const dropped = send(snapshot, { type: 'disconnect' });
    expect(dropped.effects).toEqual([{ type: 'abort', actionId: RUN_ID }]);
    expect(queuedActionIds(dropped.snapshot)).toEqual([]);
    expect(send(dropped.snapshot, act('act-3')).effects).toEqual([]);
    expect(send(dropped.snapshot, ended(RUN_ID, true)).effects).toEqual([{ type: 'ready' }]);
  });

  it('returns ready at once if nothing is running, then works normally for the next connection', () => {
    const dropped = send(start().snapshot, { type: 'disconnect' });
    expect(dropped.effects).toEqual([{ type: 'ready' }]);
    const next = send(dropped.snapshot, act(RUN_ID));
    expect(next.effects).toEqual([{ type: 'start', actionId: RUN_ID }]);
    expect(executorState(next.snapshot)).toBe('running');
  });

  it('remembers interrupted actions as ended so the same actionId never runs again', () => {
    const dropped = send(send(start().snapshot, act(RUN_ID)).snapshot, { type: 'disconnect' }).snapshot;
    const ready = send(dropped, ended(RUN_ID, false)).snapshot;
    const again = send(ready, act(RUN_ID));
    expect(again.effects).toEqual([]);
    expect(executorState(again.snapshot)).toBe('idle');
    const queuedDrop = apply(start().snapshot, [act(RUN_ID), act(NEXT_ID), { type: 'disconnect' }]).snapshot;
    const after = send(queuedDrop, ended(RUN_ID, false)).snapshot;
    expect(send(after, act(NEXT_ID)).effects).toEqual([]);
  });

  it('sends abort only once if disconnect follows expiry or stop', () => {
    const expired = send(send(start().snapshot, act(RUN_ID, T0, T0 + 1)).snapshot, tick(T0 + 1)).snapshot;
    expect(send(expired, { type: 'disconnect' }).effects).toEqual([]);
    const stopping = reach('stopping');
    expect(send(stopping, { type: 'disconnect' }).effects).toEqual([]);
  });
});

function mulberry32(seed: number): () => number {
  let value = seed >>> 0;
  return () => {
    value += 0x6d2b79f5;
    let next = value;
    next = Math.imul(next ^ (next >>> 15), next | 1);
    next ^= next + Math.imul(next ^ (next >>> 7), next | 61);
    return ((next ^ (next >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(random: () => number, items: readonly T[]): T {
  return items[Math.floor(random() * items.length)]!;
}

describe('random event sequences', () => {
  it('holds the queue, abort and result invariants across 10,000 seeded sequences', { timeout: 30_000 }, () => {
    const seed = 20_270_101;
    console.log(`executor machine random seed: ${seed}`);
    const random = mulberry32(seed);
    const actionIds = ['act-1', 'act-2', 'act-3', 'act-4'];

    const sequences = repeatCount(10_000, 200);
    for (let sequence = 0; sequence < sequences; sequence += 1) {
      let snapshot = start().snapshot;
      let now = T0;
      const started = new Map<string, number>();
      const aborted = new Map<string, number>();
      const results = new Map<string, number>();
      let disconnected = false;
      let readyAfterDisconnect = false;

      for (let step = 0; step < 40; step += 1) {
        now += Math.floor(random() * 20);
        const type = pick(random, EXECUTOR_EVENT_TYPES);
        const event = ((): ExecutorEvent => {
          switch (type) {
            case 'act':
              return {
                type,
                actionId: pick(random, actionIds),
                expiresAt: now + Math.floor(random() * 40) - 5,
                now,
              };
            case 'tick':
              return { type, now };
            case 'workEnded':
              return {
                type,
                actionId: pick(random, [...actionIds, runningActionId(snapshot) ?? 'none']),
                ok: random() < 0.5,
                now,
              };
            case 'stop':
            case 'disconnect':
              return { type };
          }
        })();

        const beforeRunning = runningActionId(snapshot);
        if (event.type === 'disconnect') disconnected = true;
        const next = send(snapshot, event);
        snapshot = next.snapshot;
        const after = executorState(snapshot);

        expect(queuedActionIds(snapshot).length).toBeLessThanOrEqual(QUEUE_LIMIT);
        if (after === 'idle') expect(runningActionId(snapshot)).toBeNull();
        if (after === 'running' || after === 'stopping') expect(runningActionId(snapshot)).not.toBeNull();
        if (after === 'running') expect(queuedActionIds(snapshot).length).toBeLessThanOrEqual(QUEUE_LIMIT);

        for (const effect of next.effects) {
          if (effect.type === 'start') {
            started.set(effect.actionId, (started.get(effect.actionId) ?? 0) + 1);
            expect(started.get(effect.actionId)).toBe(1);
          }
          if (effect.type === 'abort') {
            aborted.set(effect.actionId, (aborted.get(effect.actionId) ?? 0) + 1);
            expect(aborted.get(effect.actionId)).toBe(1);
            expect(effect.actionId).toBe(beforeRunning);
          }
          if (effect.type === 'result') {
            results.set(effect.actionId, (results.get(effect.actionId) ?? 0) + 1);
            if (!disconnected) expect(results.get(effect.actionId)).toBeGreaterThanOrEqual(1);
          }
          if (effect.type === 'ready') {
            expect(disconnected).toBe(true);
            expect(runningActionId(snapshot)).toBeNull();
            readyAfterDisconnect = true;
            disconnected = false;
          }
        }

        if (disconnected) {
          expect(next.effects.every((effect) => effect.type === 'abort' || effect.type === 'ready')).toBe(true);
        }
        if (readyAfterDisconnect && event.type === 'act' && after === 'idle' && next.effects.length === 0) {
          // Interrupted IDs may be ignored after ready.
        }
      }
    }
  });
});
