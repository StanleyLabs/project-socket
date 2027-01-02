import { describe, expect, it } from 'vitest';
import {
  CONNECTION_EVENT_TYPES,
  CONNECTION_STATES,
  STOP_WAIT_MS,
  canSend,
  connectionState,
  openActionIds,
  startConnection,
  stopDeadline,
  transitionConnection,
  type ConnectionEffect,
  type ConnectionEvent,
  type ConnectionSnapshot,
  type ConnectionState,
} from '../src/server/connection.machine.ts';
import { repeatCount } from '../../../checks/repeat-count.ts';

const T0 = 1_000;
const BEFORE_DEADLINE = T0 + STOP_WAIT_MS - 1;
const AT_DEADLINE = T0 + STOP_WAIT_MS;
const AFTER_DEADLINE = T0 + STOP_WAIT_MS + 25;
const PING_ID = 7;

type Step = { snapshot: ConnectionSnapshot; effects: ConnectionEffect[] };

function start(): Step {
  return startConnection();
}

function send(snapshot: ConnectionSnapshot, event: ConnectionEvent): Step {
  return transitionConnection(snapshot, event);
}

function apply(snapshot: ConnectionSnapshot, events: ConnectionEvent[]): Step {
  let current = snapshot;
  let effects: ConnectionEffect[] = [];
  for (const event of events) {
    const next = send(current, event);
    current = next.snapshot;
    effects = next.effects;
  }
  return { snapshot: current, effects };
}

function hello(): ConnectionEvent {
  return { type: 'hello' };
}

function ping(brainTime = T0, id = PING_ID): ConnectionEvent {
  return { type: 'ping', id, brainTime };
}

function reach(state: ConnectionState): ConnectionSnapshot {
  const started = start().snapshot;
  switch (state) {
    case 'awaitingHello':
      return started;
    case 'awaitingPing':
      return send(started, hello()).snapshot;
    case 'open':
      return apply(started, [hello(), ping(), { type: 'actionSent', actionId: 'act-1' }]).snapshot;
    case 'stopping':
      return apply(started, [
        hello(),
        ping(),
        { type: 'actionSent', actionId: 'act-1' },
        { type: 'stop', brainTime: T0 },
      ]).snapshot;
    case 'held':
      return apply(started, [
        hello(),
        ping(),
        { type: 'actionSent', actionId: 'act-1' },
        { type: 'stop', brainTime: T0 },
        { type: 'stopTimeout', brainTime: AT_DEADLINE },
      ]).snapshot;
    case 'closed':
      return apply(started, [hello(), ping(), { type: 'disconnect' }]).snapshot;
  }
}

function eventFor(type: (typeof CONNECTION_EVENT_TYPES)[number], brainTime: number): ConnectionEvent {
  switch (type) {
    case 'hello':
    case 'badHello':
    case 'disconnect':
      return { type };
    case 'ping':
      return { type, id: PING_ID, brainTime };
    case 'actionSent':
      return { type, actionId: 'act-2' };
    case 'result':
    case 'overdue':
      return { type, actionId: 'act-1', brainTime };
    case 'stop':
    case 'stopTimeout':
    case 'helloTimeout':
    case 'pingTimeout':
    case 'livenessMissed':
      return { type, brainTime };
  }
}

function pong(brainTime: number): ConnectionEffect {
  return { type: 'pong', id: PING_ID, brainTime };
}

const expectedMatrix: Record<
  ConnectionState,
  Record<(typeof CONNECTION_EVENT_TYPES)[number], { state: ConnectionState; effects: ConnectionEffect[] }>
> = {
  awaitingHello: {
    hello: { state: 'awaitingPing', effects: [{ type: 'welcome' }] },
    badHello: { state: 'closed', effects: [{ type: 'close' }] },
    helloTimeout: { state: 'closed', effects: [{ type: 'close' }] },
    ping: { state: 'closed', effects: [{ type: 'close' }] },
    pingTimeout: { state: 'awaitingHello', effects: [] },
    livenessMissed: { state: 'closed', effects: [{ type: 'close' }] },
    actionSent: { state: 'awaitingHello', effects: [{ type: 'actionNotAllowed' }] },
    result: { state: 'closed', effects: [{ type: 'close' }] },
    overdue: { state: 'awaitingHello', effects: [] },
    stop: { state: 'awaitingHello', effects: [] },
    stopTimeout: { state: 'awaitingHello', effects: [] },
    disconnect: { state: 'closed', effects: [{ type: 'close' }] },
  },
  awaitingPing: {
    hello: { state: 'awaitingPing', effects: [{ type: 'unexpectedMessage' }] },
    badHello: { state: 'awaitingPing', effects: [{ type: 'unexpectedMessage' }] },
    helloTimeout: { state: 'awaitingPing', effects: [] },
    ping: { state: 'open', effects: [pong(BEFORE_DEADLINE)] },
    pingTimeout: { state: 'closed', effects: [{ type: 'close' }] },
    livenessMissed: { state: 'closed', effects: [{ type: 'close' }] },
    actionSent: { state: 'awaitingPing', effects: [{ type: 'actionNotAllowed' }] },
    result: { state: 'awaitingPing', effects: [] },
    overdue: { state: 'awaitingPing', effects: [] },
    stop: { state: 'awaitingPing', effects: [{ type: 'stop' }] },
    stopTimeout: { state: 'awaitingPing', effects: [] },
    disconnect: { state: 'closed', effects: [{ type: 'close' }] },
  },
  open: {
    hello: { state: 'open', effects: [{ type: 'unexpectedMessage' }] },
    badHello: { state: 'open', effects: [{ type: 'unexpectedMessage' }] },
    helloTimeout: { state: 'open', effects: [] },
    ping: { state: 'open', effects: [pong(BEFORE_DEADLINE)] },
    pingTimeout: { state: 'open', effects: [] },
    livenessMissed: { state: 'closed', effects: [{ type: 'close' }] },
    actionSent: { state: 'open', effects: [] },
    result: { state: 'open', effects: [] },
    overdue: { state: 'stopping', effects: [{ type: 'stop' }] },
    stop: { state: 'stopping', effects: [{ type: 'stop' }] },
    stopTimeout: { state: 'open', effects: [] },
    disconnect: { state: 'closed', effects: [{ type: 'close' }] },
  },
  stopping: {
    hello: { state: 'stopping', effects: [{ type: 'unexpectedMessage' }] },
    badHello: { state: 'stopping', effects: [{ type: 'unexpectedMessage' }] },
    helloTimeout: { state: 'stopping', effects: [] },
    ping: { state: 'stopping', effects: [pong(BEFORE_DEADLINE)] },
    pingTimeout: { state: 'stopping', effects: [] },
    livenessMissed: { state: 'closed', effects: [{ type: 'close' }] },
    actionSent: { state: 'stopping', effects: [{ type: 'actionNotAllowed' }] },
    result: { state: 'open', effects: [] },
    overdue: { state: 'stopping', effects: [{ type: 'stop' }] },
    stop: { state: 'stopping', effects: [{ type: 'stop' }] },
    stopTimeout: { state: 'stopping', effects: [] },
    disconnect: { state: 'closed', effects: [{ type: 'close' }] },
  },
  held: {
    hello: { state: 'held', effects: [{ type: 'unexpectedMessage' }] },
    badHello: { state: 'held', effects: [{ type: 'unexpectedMessage' }] },
    helloTimeout: { state: 'held', effects: [] },
    ping: { state: 'held', effects: [pong(AFTER_DEADLINE)] },
    pingTimeout: { state: 'held', effects: [] },
    livenessMissed: { state: 'closed', effects: [{ type: 'close' }] },
    actionSent: { state: 'held', effects: [{ type: 'actionNotAllowed' }] },
    result: { state: 'held', effects: [] },
    overdue: { state: 'held', effects: [{ type: 'stop' }] },
    stop: { state: 'held', effects: [{ type: 'stop' }] },
    stopTimeout: { state: 'held', effects: [] },
    disconnect: { state: 'closed', effects: [{ type: 'close' }] },
  },
  closed: {
    hello: { state: 'closed', effects: [] },
    badHello: { state: 'closed', effects: [] },
    helloTimeout: { state: 'closed', effects: [] },
    ping: { state: 'closed', effects: [] },
    pingTimeout: { state: 'closed', effects: [] },
    livenessMissed: { state: 'closed', effects: [] },
    actionSent: { state: 'closed', effects: [] },
    result: { state: 'closed', effects: [] },
    overdue: { state: 'closed', effects: [] },
    stop: { state: 'closed', effects: [] },
    stopTimeout: { state: 'closed', effects: [] },
    disconnect: { state: 'closed', effects: [] },
  },
};

describe('connection machine lists', () => {
  it('exports the six states and twelve events from the plan', () => {
    expect([...CONNECTION_STATES]).toEqual([
      'awaitingHello',
      'awaitingPing',
      'open',
      'stopping',
      'held',
      'closed',
    ]);
    expect([...CONNECTION_EVENT_TYPES]).toEqual([
      'hello',
      'badHello',
      'helloTimeout',
      'ping',
      'pingTimeout',
      'livenessMissed',
      'actionSent',
      'result',
      'overdue',
      'stop',
      'stopTimeout',
      'disconnect',
    ]);
    expect(STOP_WAIT_MS).toBe(500);
  });

  it('starts in awaitingHello and allows no sends yet', () => {
    const { snapshot, effects } = start();
    expect(connectionState(snapshot)).toBe('awaitingHello');
    expect(effects).toEqual([]);
    expect(canSend(snapshot)).toBe(false);
    expect(openActionIds(snapshot)).toEqual([]);
    expect(stopDeadline(snapshot)).toBeNull();
  });
});

describe('every event in every state', () => {
  const cases = CONNECTION_STATES.flatMap((state) =>
    CONNECTION_EVENT_TYPES.map((type) => ({ state, type })),
  );

  it('covers the full generated list', () => {
    expect(cases).toHaveLength(CONNECTION_STATES.length * CONNECTION_EVENT_TYPES.length);
    for (const state of CONNECTION_STATES) {
      expect(Object.keys(expectedMatrix[state]).sort()).toEqual([...CONNECTION_EVENT_TYPES].sort());
    }
  });

  it.each(cases)('$state + $type', ({ state, type }) => {
    const snapshot = reach(state);
    expect(connectionState(snapshot)).toBe(state);
    const brainTime = state === 'held' ? AFTER_DEADLINE : BEFORE_DEADLINE;
    const next = send(snapshot, eventFor(type, brainTime));
    const expected = expectedMatrix[state][type];
    expect(connectionState(next.snapshot)).toBe(expected.state);
    expect(next.effects).toEqual(expected.effects);
  });
});

describe('handshake and liveness', () => {
  it('answers ping in every state after hello, including stopping and held', () => {
    for (const state of ['awaitingPing', 'open', 'stopping', 'held'] as const) {
      const next = send(reach(state), ping(BEFORE_DEADLINE, 3));
      expect(next.effects).toEqual([{ type: 'pong', id: 3, brainTime: BEFORE_DEADLINE }]);
      expect(connectionState(next.snapshot)).toBe(state === 'awaitingPing' ? 'open' : state);
    }
  });

  it('treats hello and badHello after the first hello as unexpected', () => {
    for (const state of ['awaitingPing', 'open', 'stopping', 'held'] as const) {
      expect(send(reach(state), { type: 'hello' }).effects).toEqual([{ type: 'unexpectedMessage' }]);
      expect(send(reach(state), { type: 'badHello' }).effects).toEqual([{ type: 'unexpectedMessage' }]);
      expect(connectionState(send(reach(state), { type: 'hello' }).snapshot)).toBe(state);
    }
  });

  it('lets helloTimeout and pingTimeout matter only in their own state', () => {
    expect(connectionState(send(reach('awaitingHello'), { type: 'helloTimeout', brainTime: T0 }).snapshot)).toBe(
      'closed',
    );
    expect(connectionState(send(reach('awaitingPing'), { type: 'pingTimeout', brainTime: T0 }).snapshot)).toBe(
      'closed',
    );
    for (const state of ['awaitingPing', 'open', 'stopping', 'held'] as const) {
      const next = send(reach(state), { type: 'helloTimeout', brainTime: BEFORE_DEADLINE });
      expect(connectionState(next.snapshot)).toBe(state);
      expect(next.effects).toEqual([]);
    }
    for (const state of ['awaitingHello', 'open', 'stopping', 'held'] as const) {
      const next = send(reach(state), { type: 'pingTimeout', brainTime: BEFORE_DEADLINE });
      expect(connectionState(next.snapshot)).toBe(state);
      expect(next.effects).toEqual([]);
    }
  });
});

describe('actions', () => {
  it('allows a send only in open, and reports actionSent just before the network send', () => {
    for (const state of CONNECTION_STATES) {
      expect(canSend(reach(state))).toBe(state === 'open');
    }
    const opened = send(reach('open'), { type: 'actionSent', actionId: 'act-2' });
    expect(opened.effects).toEqual([]);
    expect(openActionIds(opened.snapshot)).toEqual(['act-1', 'act-2']);
  });

  it('refuses actionSent outside open, and refuses a reused actionId even after it finished', () => {
    for (const state of ['awaitingHello', 'awaitingPing', 'stopping', 'held'] as const) {
      const next = send(reach(state), { type: 'actionSent', actionId: 'act-9' });
      expect(next.effects).toEqual([{ type: 'actionNotAllowed' }]);
      expect(connectionState(next.snapshot)).toBe(state);
      expect(openActionIds(next.snapshot)).toEqual(openActionIds(reach(state)));
    }

    const finished = send(reach('open'), { type: 'result', actionId: 'act-1', brainTime: T0 });
    expect(openActionIds(finished.snapshot)).toEqual([]);
    const reused = send(finished.snapshot, { type: 'actionSent', actionId: 'act-1' });
    expect(reused.effects).toEqual([{ type: 'actionNotAllowed' }]);
    expect(openActionIds(reused.snapshot)).toEqual([]);
  });

  it('ignores a result or overdue for an action this body does not have open', () => {
    const idleOpen = apply(start().snapshot, [hello(), ping()]).snapshot;
    expect(send(idleOpen, { type: 'result', actionId: 'missing', brainTime: T0 })).toEqual({
      snapshot: idleOpen,
      effects: [],
    });
    expect(send(idleOpen, { type: 'overdue', actionId: 'missing', brainTime: T0 })).toEqual({
      snapshot: idleOpen,
      effects: [],
    });

    const finished = send(reach('open'), { type: 'result', actionId: 'act-1', brainTime: T0 }).snapshot;
    expect(send(finished, { type: 'result', actionId: 'act-1', brainTime: T0 }).effects).toEqual([]);
    expect(send(finished, { type: 'overdue', actionId: 'act-1', brainTime: T0 }).effects).toEqual([]);
    expect(connectionState(send(finished, { type: 'overdue', actionId: 'act-1', brainTime: T0 }).snapshot)).toBe(
      'open',
    );
  });

  it('keeps an unknown action open until its result arrives', () => {
    const overdue = send(reach('open'), { type: 'overdue', actionId: 'act-1', brainTime: T0 });
    expect(connectionState(overdue.snapshot)).toBe('stopping');
    expect(openActionIds(overdue.snapshot)).toEqual(['act-1']);
    const confirmed = send(overdue.snapshot, { type: 'result', actionId: 'act-1', brainTime: T0 + 10 });
    expect(connectionState(confirmed.snapshot)).toBe('open');
    expect(openActionIds(confirmed.snapshot)).toEqual([]);
  });
});

describe('stop rules', () => {
  it('sends stop on in awaitingPing, open, stopping and held, and does not change state when nothing is open', () => {
    const idleOpen = apply(start().snapshot, [hello(), ping()]).snapshot;
    for (const snapshot of [reach('awaitingPing'), idleOpen, reach('stopping'), reach('held')]) {
      const before = connectionState(snapshot);
      const next = send(snapshot, { type: 'stop', brainTime: BEFORE_DEADLINE });
      expect(next.effects).toEqual([{ type: 'stop' }]);
      if (before === 'open' && openActionIds(snapshot).length > 0) {
        expect(connectionState(next.snapshot)).toBe('stopping');
      } else if (before === 'open') {
        expect(connectionState(next.snapshot)).toBe('open');
      } else {
        expect(connectionState(next.snapshot)).toBe(before);
      }
    }
  });

  it('leaves awaitingHello alone for brain events that are not a body message', () => {
    const startHello = reach('awaitingHello');
    for (const event of [
      { type: 'stop', brainTime: T0 },
      { type: 'overdue', actionId: 'act-1', brainTime: T0 },
      { type: 'stopTimeout', brainTime: T0 },
      { type: 'pingTimeout', brainTime: T0 },
    ] as const) {
      const next = send(startHello, event);
      expect(connectionState(next.snapshot)).toBe('awaitingHello');
      expect(next.effects).toEqual([]);
    }
    const refused = send(startHello, { type: 'actionSent', actionId: 'act-1' });
    expect(connectionState(refused.snapshot)).toBe('awaitingHello');
    expect(refused.effects).toEqual([{ type: 'actionNotAllowed' }]);
  });

  it('stores a 500 ms deadline, and a second stop or overdue while stopping never moves it', () => {
    const stopping = reach('stopping');
    expect(stopDeadline(stopping)).toBe(AT_DEADLINE);
    const second = send(stopping, { type: 'stop', brainTime: T0 + 50 });
    expect(second.effects).toEqual([{ type: 'stop' }]);
    expect(stopDeadline(second.snapshot)).toBe(AT_DEADLINE);
    const overdue = send(second.snapshot, { type: 'overdue', actionId: 'act-1', brainTime: T0 + 80 });
    expect(overdue.effects).toEqual([{ type: 'stop' }]);
    expect(stopDeadline(overdue.snapshot)).toBe(AT_DEADLINE);
    expect(connectionState(overdue.snapshot)).toBe('stopping');
  });

  it('holds at exactly 500 ms, even when the event that shows it is a result', () => {
    const stopping = reach('stopping');
    const early = send(stopping, { type: 'result', actionId: 'act-1', brainTime: BEFORE_DEADLINE });
    expect(connectionState(early.snapshot)).toBe('open');

    const late = send(stopping, { type: 'result', actionId: 'act-1', brainTime: AT_DEADLINE });
    expect(connectionState(late.snapshot)).toBe('held');
    expect(openActionIds(late.snapshot)).toEqual([]);
    expect(canSend(late.snapshot)).toBe(false);
  });

  it('still applies the rest of an event after the deadline moves the body to held', () => {
    const stopping = reach('stopping');
    const pinged = send(stopping, ping(AT_DEADLINE, 4));
    expect(connectionState(pinged.snapshot)).toBe('held');
    expect(pinged.effects).toEqual([{ type: 'pong', id: 4, brainTime: AT_DEADLINE }]);

    const stopped = send(stopping, { type: 'stop', brainTime: AT_DEADLINE });
    expect(connectionState(stopped.snapshot)).toBe('held');
    expect(stopped.effects).toEqual([{ type: 'stop' }]);
    expect(stopDeadline(stopped.snapshot)).toBe(AT_DEADLINE);

    const overdue = send(stopping, { type: 'overdue', actionId: 'act-1', brainTime: AFTER_DEADLINE });
    expect(connectionState(overdue.snapshot)).toBe('held');
    expect(overdue.effects).toEqual([{ type: 'stop' }]);
    expect(openActionIds(overdue.snapshot)).toEqual(['act-1']);
  });

  it('ignores a late stopTimeout from an earlier stop', () => {
    const resumed = send(reach('stopping'), {
      type: 'result',
      actionId: 'act-1',
      brainTime: T0 + 10,
    }).snapshot;
    const stoppingAgain = apply(resumed, [
      { type: 'actionSent', actionId: 'act-2' },
      { type: 'stop', brainTime: T0 + 100 },
    ]).snapshot;
    expect(stopDeadline(stoppingAgain)).toBe(T0 + 100 + STOP_WAIT_MS);

    const late = send(stoppingAgain, { type: 'stopTimeout', brainTime: AT_DEADLINE });
    expect(connectionState(late.snapshot)).toBe('stopping');
    expect(stopDeadline(late.snapshot)).toBe(T0 + 100 + STOP_WAIT_MS);
    expect(late.effects).toEqual([]);
  });

  it('never returns from held to open, even after every result arrives', () => {
    const held = reach('held');
    const confirmed = send(held, { type: 'result', actionId: 'act-1', brainTime: AFTER_DEADLINE });
    expect(connectionState(confirmed.snapshot)).toBe('held');
    expect(openActionIds(confirmed.snapshot)).toEqual([]);
    expect(canSend(confirmed.snapshot)).toBe(false);
    expect(send(confirmed.snapshot, { type: 'actionSent', actionId: 'act-2' }).effects).toEqual([
      { type: 'actionNotAllowed' },
    ]);
  });

  it('holds when a timed event arrives after the deadline, including helloTimeout and pingTimeout', () => {
    const stopping = reach('stopping');
    for (const event of [
      { type: 'helloTimeout', brainTime: AT_DEADLINE },
      { type: 'pingTimeout', brainTime: AT_DEADLINE },
      { type: 'stopTimeout', brainTime: AT_DEADLINE },
    ] as const) {
      const next = send(stopping, event);
      expect(connectionState(next.snapshot)).toBe('held');
      expect(next.effects).toEqual([]);
    }
  });
});

describe('closed', () => {
  it('ignores everything and produces no effects', () => {
    const closed = reach('closed');
    for (const type of CONNECTION_EVENT_TYPES) {
      const next = send(closed, eventFor(type, AFTER_DEADLINE));
      expect(connectionState(next.snapshot)).toBe('closed');
      expect(next.effects).toEqual([]);
      expect(canSend(next.snapshot)).toBe(false);
    }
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
  it('holds the stop invariants across 10,000 seeded sequences', { timeout: 30_000 }, () => {
    const seed = 20_261_230;
    console.log(`connection machine random seed: ${seed}`);
    const random = mulberry32(seed);
    const actionIds = ['act-1', 'act-2', 'act-3', 'missing'];

    const sequences = repeatCount(10_000, 200);
    for (let sequence = 0; sequence < sequences; sequence += 1) {
      let snapshot = start().snapshot;
      let sawHeldOrClosed = false;
      let brainTime = T0;

      for (let step = 0; step < 40; step += 1) {
        const type = pick(random, CONNECTION_EVENT_TYPES);
        brainTime += Math.floor(random() * 200);
        const event = ((): ConnectionEvent => {
          switch (type) {
            case 'hello':
            case 'badHello':
            case 'disconnect':
              return { type };
            case 'ping':
              return { type, id: Math.floor(random() * 5), brainTime };
            case 'actionSent':
              return { type, actionId: pick(random, actionIds) };
            case 'result':
            case 'overdue':
              return { type, actionId: pick(random, actionIds), brainTime };
            case 'stop':
            case 'stopTimeout':
            case 'helloTimeout':
            case 'pingTimeout':
            case 'livenessMissed':
              return { type, brainTime };
          }
        })();

        const before = connectionState(snapshot);
        const next = send(snapshot, event);
        snapshot = next.snapshot;
        const after = connectionState(snapshot);

        expect(canSend(snapshot)).toBe(after === 'open');
        if (after === 'stopping') {
          expect(openActionIds(snapshot).length).toBeGreaterThan(0);
          expect(stopDeadline(snapshot)).not.toBeNull();
        }
        if (sawHeldOrClosed) {
          expect(after).not.toBe('open');
        }
        if (after === 'held' || after === 'closed') sawHeldOrClosed = true;
        if (before === 'closed') {
          expect(after).toBe('closed');
          expect(next.effects).toEqual([]);
        }
        if (event.type === 'stop' && (before === 'awaitingPing' || before === 'open' || before === 'stopping' || before === 'held')) {
          expect(next.effects).toEqual([{ type: 'stop' }]);
        }
      }
    }
  });
});
