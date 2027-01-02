import { describe, expect, it } from 'vitest';
import {
  ACTION_EVENT_TYPES,
  ACTION_STATES,
  actionOutcome,
  actionState,
  resultCounted,
  startAction,
  transitionAction,
  type ActionEffect,
  type ActionEvent,
  type ActionOutcome,
  type ActionSnapshot,
  type ActionState,
} from '../src/actions/action.machine.ts';
import { repeatCount } from '../../../checks/repeat-count.ts';

const CHECK_CODE = 'no_policy';
const OTHER_CODE = 'error';

const RESULT_CASES = ['resultOk', 'resultExpired', 'resultStopped', 'resultFailed', 'resultNoCode'] as const;
type ResultCase = (typeof RESULT_CASES)[number];
type MatrixEvent = Exclude<(typeof ACTION_EVENT_TYPES)[number], 'result'> | ResultCase;

const MATRIX_EVENTS: readonly MatrixEvent[] = [
  ...ACTION_EVENT_TYPES.filter((type): type is Exclude<(typeof ACTION_EVENT_TYPES)[number], 'result'> => type !== 'result'),
  ...RESULT_CASES,
];

const FINAL_STATES = ['succeeded', 'failed', 'refused', 'expired', 'stopped', 'unknown'] as const;
type FinalState = (typeof FINAL_STATES)[number];

type Step = { snapshot: ActionSnapshot; effects: ActionEffect[] };

function start(): Step {
  return startAction();
}

function send(snapshot: ActionSnapshot, event: ActionEvent): Step {
  return transitionAction(snapshot, event);
}

function apply(snapshot: ActionSnapshot, events: ActionEvent[]): Step {
  let current = snapshot;
  let effects: ActionEffect[] = [];
  for (const event of events) {
    const next = send(current, event);
    current = next.snapshot;
    effects = next.effects;
  }
  return { snapshot: current, effects };
}

function finish(outcome: ActionOutcome, extra: { code?: string; detail?: string } = {}): ActionEffect {
  return { type: 'finish', outcome, ...extra };
}

function reach(state: ActionState): ActionSnapshot {
  const started = start().snapshot;
  switch (state) {
    case 'requested':
      return started;
    case 'ready':
      return send(started, { type: 'checksPassed' }).snapshot;
    case 'sent':
      return apply(started, [{ type: 'checksPassed' }, { type: 'logSaved' }]).snapshot;
    case 'stopping':
      return apply(started, [{ type: 'checksPassed' }, { type: 'logSaved' }, { type: 'stop' }]).snapshot;
    case 'succeeded':
      return apply(started, [{ type: 'checksPassed' }, { type: 'logSaved' }, { type: 'result', ok: true }]).snapshot;
    case 'failed':
      return apply(started, [
        { type: 'checksPassed' },
        { type: 'logSaved' },
        { type: 'result', ok: false, code: OTHER_CODE },
      ]).snapshot;
    case 'refused':
      return send(started, { type: 'checkFailed', code: CHECK_CODE }).snapshot;
    case 'expired':
      return send(started, { type: 'pastExpiry' }).snapshot;
    case 'stopped':
      return send(started, { type: 'stop' }).snapshot;
    case 'unknown':
      return apply(started, [{ type: 'checksPassed' }, { type: 'logSaved' }, { type: 'overdue' }]).snapshot;
  }
}

function eventFor(type: MatrixEvent): ActionEvent {
  switch (type) {
    case 'checkFailed':
      return { type, code: CHECK_CODE };
    case 'resultOk':
      return { type: 'result', ok: true };
    case 'resultExpired':
      return { type: 'result', ok: false, code: 'expired' };
    case 'resultStopped':
      return { type: 'result', ok: false, code: 'stopped' };
    case 'resultFailed':
      return { type: 'result', ok: false, code: OTHER_CODE };
    case 'resultNoCode':
      return { type: 'result', ok: false };
    default:
      return { type };
  }
}

function isResultCase(type: MatrixEvent): type is ResultCase {
  return (RESULT_CASES as readonly string[]).includes(type);
}

function stay(state: ActionState): { state: ActionState; effects: ActionEffect[] } {
  return { state, effects: [] };
}

function end(
  outcome: ActionOutcome,
  extra: { code?: string; detail?: string } = {},
): { state: ActionState; effects: ActionEffect[] } {
  return { state: outcome, effects: [finish(outcome, extra)] };
}

function resultAfterEnd(state: FinalState): { state: ActionState; effects: ActionEffect[] } {
  const counted = state === 'succeeded' || state === 'failed';
  return { state, effects: [{ type: counted ? 'duplicateResult' : 'lateResult' }] };
}

function unexpected(): { state: ActionState; effects: ActionEffect[] } {
  return { state: 'requested', effects: [{ type: 'unexpectedResult' }] };
}

function unexpectedReady(): { state: ActionState; effects: ActionEffect[] } {
  return { state: 'ready', effects: [{ type: 'unexpectedResult' }] };
}

const expectedMatrix: Record<ActionState, Record<MatrixEvent, { state: ActionState; effects: ActionEffect[] }>> = {
  requested: {
    checksPassed: { state: 'ready', effects: [] },
    checkFailed: end('refused', { code: CHECK_CODE }),
    pastExpiry: end('expired'),
    logSaved: stay('requested'),
    logWriteFailed: stay('requested'),
    sendFailed: stay('requested'),
    notSent: stay('requested'),
    resultOk: unexpected(),
    resultExpired: unexpected(),
    resultStopped: unexpected(),
    resultFailed: unexpected(),
    resultNoCode: unexpected(),
    overdue: stay('requested'),
    stop: end('stopped'),
    stopTimeout: stay('requested'),
    disconnect: end('stopped'),
  },
  ready: {
    checksPassed: stay('ready'),
    checkFailed: stay('ready'),
    pastExpiry: end('expired'),
    logSaved: { state: 'sent', effects: [{ type: 'send' }] },
    logWriteFailed: end('refused', { code: 'log_unavailable' }),
    sendFailed: stay('ready'),
    notSent: stay('ready'),
    resultOk: unexpectedReady(),
    resultExpired: unexpectedReady(),
    resultStopped: unexpectedReady(),
    resultFailed: unexpectedReady(),
    resultNoCode: unexpectedReady(),
    overdue: stay('ready'),
    stop: end('stopped'),
    stopTimeout: stay('ready'),
    disconnect: end('stopped'),
  },
  sent: {
    checksPassed: stay('sent'),
    checkFailed: stay('sent'),
    pastExpiry: stay('sent'),
    logSaved: stay('sent'),
    logWriteFailed: stay('sent'),
    sendFailed: end('unknown', { code: 'send_failed' }),
    notSent: end('refused', { code: 'not_sent' }),
    resultOk: end('succeeded'),
    resultExpired: end('expired', { code: 'expired' }),
    resultStopped: end('stopped', { code: 'stopped' }),
    resultFailed: end('failed', { code: OTHER_CODE }),
    resultNoCode: end('failed'),
    overdue: end('unknown'),
    stop: { state: 'stopping', effects: [] },
    stopTimeout: stay('sent'),
    disconnect: end('unknown'),
  },
  stopping: {
    checksPassed: stay('stopping'),
    checkFailed: stay('stopping'),
    pastExpiry: stay('stopping'),
    logSaved: stay('stopping'),
    logWriteFailed: stay('stopping'),
    sendFailed: stay('stopping'),
    notSent: stay('stopping'),
    resultOk: end('succeeded'),
    resultExpired: end('expired', { code: 'expired' }),
    resultStopped: end('stopped', { code: 'stopped' }),
    resultFailed: end('failed', { code: OTHER_CODE }),
    resultNoCode: end('failed'),
    overdue: stay('stopping'),
    stop: stay('stopping'),
    stopTimeout: end('unknown'),
    disconnect: end('unknown'),
  },
  succeeded: {
    checksPassed: stay('succeeded'),
    checkFailed: stay('succeeded'),
    pastExpiry: stay('succeeded'),
    logSaved: stay('succeeded'),
    logWriteFailed: stay('succeeded'),
    sendFailed: stay('succeeded'),
    notSent: stay('succeeded'),
    resultOk: resultAfterEnd('succeeded'),
    resultExpired: resultAfterEnd('succeeded'),
    resultStopped: resultAfterEnd('succeeded'),
    resultFailed: resultAfterEnd('succeeded'),
    resultNoCode: resultAfterEnd('succeeded'),
    overdue: stay('succeeded'),
    stop: stay('succeeded'),
    stopTimeout: stay('succeeded'),
    disconnect: stay('succeeded'),
  },
  failed: {
    checksPassed: stay('failed'),
    checkFailed: stay('failed'),
    pastExpiry: stay('failed'),
    logSaved: stay('failed'),
    logWriteFailed: stay('failed'),
    sendFailed: stay('failed'),
    notSent: stay('failed'),
    resultOk: resultAfterEnd('failed'),
    resultExpired: resultAfterEnd('failed'),
    resultStopped: resultAfterEnd('failed'),
    resultFailed: resultAfterEnd('failed'),
    resultNoCode: resultAfterEnd('failed'),
    overdue: stay('failed'),
    stop: stay('failed'),
    stopTimeout: stay('failed'),
    disconnect: stay('failed'),
  },
  refused: {
    checksPassed: stay('refused'),
    checkFailed: stay('refused'),
    pastExpiry: stay('refused'),
    logSaved: stay('refused'),
    logWriteFailed: stay('refused'),
    sendFailed: stay('refused'),
    notSent: stay('refused'),
    resultOk: resultAfterEnd('refused'),
    resultExpired: resultAfterEnd('refused'),
    resultStopped: resultAfterEnd('refused'),
    resultFailed: resultAfterEnd('refused'),
    resultNoCode: resultAfterEnd('refused'),
    overdue: stay('refused'),
    stop: stay('refused'),
    stopTimeout: stay('refused'),
    disconnect: stay('refused'),
  },
  expired: {
    checksPassed: stay('expired'),
    checkFailed: stay('expired'),
    pastExpiry: stay('expired'),
    logSaved: stay('expired'),
    logWriteFailed: stay('expired'),
    sendFailed: stay('expired'),
    notSent: stay('expired'),
    resultOk: resultAfterEnd('expired'),
    resultExpired: resultAfterEnd('expired'),
    resultStopped: resultAfterEnd('expired'),
    resultFailed: resultAfterEnd('expired'),
    resultNoCode: resultAfterEnd('expired'),
    overdue: stay('expired'),
    stop: stay('expired'),
    stopTimeout: stay('expired'),
    disconnect: stay('expired'),
  },
  stopped: {
    checksPassed: stay('stopped'),
    checkFailed: stay('stopped'),
    pastExpiry: stay('stopped'),
    logSaved: stay('stopped'),
    logWriteFailed: stay('stopped'),
    sendFailed: stay('stopped'),
    notSent: stay('stopped'),
    resultOk: resultAfterEnd('stopped'),
    resultExpired: resultAfterEnd('stopped'),
    resultStopped: resultAfterEnd('stopped'),
    resultFailed: resultAfterEnd('stopped'),
    resultNoCode: resultAfterEnd('stopped'),
    overdue: stay('stopped'),
    stop: stay('stopped'),
    stopTimeout: stay('stopped'),
    disconnect: stay('stopped'),
  },
  unknown: {
    checksPassed: stay('unknown'),
    checkFailed: stay('unknown'),
    pastExpiry: stay('unknown'),
    logSaved: stay('unknown'),
    logWriteFailed: stay('unknown'),
    sendFailed: stay('unknown'),
    notSent: stay('unknown'),
    resultOk: resultAfterEnd('unknown'),
    resultExpired: resultAfterEnd('unknown'),
    resultStopped: resultAfterEnd('unknown'),
    resultFailed: resultAfterEnd('unknown'),
    resultNoCode: resultAfterEnd('unknown'),
    overdue: stay('unknown'),
    stop: stay('unknown'),
    stopTimeout: stay('unknown'),
    disconnect: stay('unknown'),
  },
};

describe('action machine lists', () => {
  it('exports the ten states and twelve events from the plan', () => {
    expect([...ACTION_STATES]).toEqual([
      'requested',
      'ready',
      'sent',
      'stopping',
      'succeeded',
      'failed',
      'refused',
      'expired',
      'stopped',
      'unknown',
    ]);
    expect([...ACTION_EVENT_TYPES]).toEqual([
      'checksPassed',
      'checkFailed',
      'pastExpiry',
      'logSaved',
      'logWriteFailed',
      'sendFailed',
      'notSent',
      'result',
      'overdue',
      'stop',
      'stopTimeout',
      'disconnect',
    ]);
  });

  it('starts in requested with no outcome yet', () => {
    const { snapshot, effects } = start();
    expect(actionState(snapshot)).toBe('requested');
    expect(effects).toEqual([]);
    expect(actionOutcome(snapshot)).toBeNull();
    expect(resultCounted(snapshot)).toBe(false);
  });
});

describe('every event in every state', () => {
  const cases = ACTION_STATES.flatMap((state) => MATRIX_EVENTS.map((type) => ({ state, type })));

  it('covers the full generated list, including every result variant', () => {
    expect(cases).toHaveLength(ACTION_STATES.length * MATRIX_EVENTS.length);
    expect(MATRIX_EVENTS).toHaveLength(ACTION_EVENT_TYPES.length - 1 + RESULT_CASES.length);
    for (const state of ACTION_STATES) {
      expect(Object.keys(expectedMatrix[state]).sort()).toEqual([...MATRIX_EVENTS].sort());
    }
  });

  it.each(cases)('$state + $type', ({ state, type }) => {
    const snapshot = reach(state);
    expect(actionState(snapshot)).toBe(state);
    const next = send(snapshot, eventFor(type));
    const expected = expectedMatrix[state][type];
    expect(actionState(next.snapshot)).toBe(expected.state);
    expect(next.effects).toEqual(expected.effects);
    if ((FINAL_STATES as readonly string[]).includes(expected.state)) {
      expect(actionOutcome(next.snapshot)).toBe(expected.state);
    } else {
      expect(actionOutcome(next.snapshot)).toBeNull();
    }
    if (isResultCase(type) && (state === 'requested' || state === 'ready')) {
      expect(resultCounted(next.snapshot)).toBe(false);
    }
  });
});

describe('results and finish codes', () => {
  it('copies result detail, and treats any failed code other than expired or stopped as failed', () => {
    const sent = reach('sent');
    expect(send(sent, { type: 'result', ok: true, detail: 'opened' }).effects).toEqual([
      finish('succeeded', { detail: 'opened' }),
    ]);
    expect(send(sent, { type: 'result', ok: false, code: 'invalid', detail: 'bad args' }).effects).toEqual([
      finish('failed', { code: 'invalid', detail: 'bad args' }),
    ]);
    expect(send(sent, { type: 'result', ok: false, code: 'unsupported' }).effects).toEqual([
      finish('failed', { code: 'unsupported' }),
    ]);
    expect(send(reach('stopping'), { type: 'result', ok: false, detail: 'no code' }).effects).toEqual([
      finish('failed', { detail: 'no code' }),
    ]);
  });

  it('requires a refusal code, and defaults log and send failures', () => {
    expect(send(reach('requested'), { type: 'checkFailed', code: 'needs_approval', detail: 'ask' }).effects).toEqual([
      finish('refused', { code: 'needs_approval', detail: 'ask' }),
    ]);
    expect(send(reach('ready'), { type: 'logWriteFailed' }).effects).toEqual([
      finish('refused', { code: 'log_unavailable' }),
    ]);
    expect(send(reach('ready'), { type: 'logWriteFailed', code: 'disk_full', detail: 'log' }).effects).toEqual([
      finish('refused', { code: 'disk_full', detail: 'log' }),
    ]);
    expect(send(reach('sent'), { type: 'sendFailed' }).effects).toEqual([finish('unknown', { code: 'send_failed' })]);
    expect(send(reach('sent'), { type: 'sendFailed', detail: 'socket closed' }).effects).toEqual([
      finish('unknown', { code: 'send_failed', detail: 'socket closed' }),
    ]);
    expect(send(reach('sent'), { type: 'notSent' }).effects).toEqual([finish('refused', { code: 'not_sent' })]);
  });

  it('copies optional code and detail from the other ending events', () => {
    expect(send(reach('requested'), { type: 'pastExpiry', code: 'expired', detail: 'deadline' }).effects).toEqual([
      finish('expired', { code: 'expired', detail: 'deadline' }),
    ]);
    expect(send(reach('ready'), { type: 'stop', code: 'user_stop', detail: 'esc' }).effects).toEqual([
      finish('stopped', { code: 'user_stop', detail: 'esc' }),
    ]);
    expect(send(reach('sent'), { type: 'overdue', detail: 'late' }).effects).toEqual([
      finish('unknown', { detail: 'late' }),
    ]);
    expect(send(reach('stopping'), { type: 'stopTimeout', code: 'timeout' }).effects).toEqual([
      finish('unknown', { code: 'timeout' }),
    ]);
    expect(send(reach('sent'), { type: 'disconnect', detail: 'gone' }).effects).toEqual([
      finish('unknown', { detail: 'gone' }),
    ]);
  });
});

describe('late, duplicate and unexpected results', () => {
  it('treats the first result after an uncounted ending as late, then later ones as duplicates', () => {
    for (const state of ['refused', 'expired', 'stopped', 'unknown'] as const) {
      const ended = reach(state);
      expect(resultCounted(ended)).toBe(false);
      const late = send(ended, { type: 'result', ok: true, detail: 'done' });
      expect(actionState(late.snapshot)).toBe(state);
      expect(actionOutcome(late.snapshot)).toBe(state);
      expect(late.effects).toEqual([{ type: 'lateResult' }]);
      expect(resultCounted(late.snapshot)).toBe(true);
      const duplicate = send(late.snapshot, { type: 'result', ok: false, code: 'error' });
      expect(actionState(duplicate.snapshot)).toBe(state);
      expect(actionOutcome(duplicate.snapshot)).toBe(state);
      expect(duplicate.effects).toEqual([{ type: 'duplicateResult' }]);
    }
  });

  it('treats a result after a counted result as a duplicate, including expired and stopped from the body', () => {
    const countedEnds: { state: FinalState; events: ActionEvent[] }[] = [
      { state: 'succeeded', events: [{ type: 'checksPassed' }, { type: 'logSaved' }, { type: 'result', ok: true }] },
      {
        state: 'failed',
        events: [{ type: 'checksPassed' }, { type: 'logSaved' }, { type: 'result', ok: false, code: OTHER_CODE }],
      },
      {
        state: 'expired',
        events: [{ type: 'checksPassed' }, { type: 'logSaved' }, { type: 'result', ok: false, code: 'expired' }],
      },
      {
        state: 'stopped',
        events: [
          { type: 'checksPassed' },
          { type: 'logSaved' },
          { type: 'stop' },
          { type: 'result', ok: false, code: 'stopped' },
        ],
      },
    ];

    for (const { state, events } of countedEnds) {
      const ended = apply(start().snapshot, events).snapshot;
      expect(actionState(ended)).toBe(state);
      expect(resultCounted(ended)).toBe(true);
      const duplicate = send(ended, { type: 'result', ok: true });
      expect(actionOutcome(duplicate.snapshot)).toBe(state);
      expect(duplicate.effects).toEqual([{ type: 'duplicateResult' }]);
    }
  });

  it('does not count an unexpected result in requested or ready', () => {
    const requested = send(reach('requested'), { type: 'result', ok: true });
    expect(requested.effects).toEqual([{ type: 'unexpectedResult' }]);
    expect(resultCounted(requested.snapshot)).toBe(false);
    const refused = send(requested.snapshot, { type: 'checkFailed', code: CHECK_CODE });
    expect(refused.effects).toEqual([finish('refused', { code: CHECK_CODE })]);
    expect(send(refused.snapshot, { type: 'result', ok: false }).effects).toEqual([{ type: 'lateResult' }]);

    const ready = send(reach('ready'), { type: 'result', ok: false, code: 'expired' });
    expect(ready.effects).toEqual([{ type: 'unexpectedResult' }]);
    expect(actionState(ready.snapshot)).toBe('ready');
    expect(resultCounted(ready.snapshot)).toBe(false);
  });
});

describe('stop, overdue and timeout', () => {
  it('lets overdue matter only in sent, and the 500 ms timeout only in stopping', () => {
    for (const state of ACTION_STATES) {
      if (state === 'sent') continue;
      const next = send(reach(state), { type: 'overdue' });
      expect(actionState(next.snapshot)).toBe(state);
      expect(next.effects).toEqual([]);
    }
    for (const state of ACTION_STATES) {
      if (state === 'stopping') continue;
      const next = send(reach(state), { type: 'stopTimeout' });
      expect(actionState(next.snapshot)).toBe(state);
      expect(next.effects).toEqual([]);
    }
  });

  it('moves sent to stopping on the first stop, and a second stop changes nothing', () => {
    const stopping = send(reach('sent'), { type: 'stop' });
    expect(actionState(stopping.snapshot)).toBe('stopping');
    expect(stopping.effects).toEqual([]);
    const second = send(stopping.snapshot, { type: 'stop', detail: 'again' });
    expect(actionState(second.snapshot)).toBe('stopping');
    expect(second.effects).toEqual([]);
    expect(actionOutcome(second.snapshot)).toBeNull();
  });

  it('still accepts a body result while stopping', () => {
    const stopped = send(reach('stopping'), { type: 'result', ok: false, code: 'stopped', detail: 'ended' });
    expect(actionState(stopped.snapshot)).toBe('stopped');
    expect(stopped.effects).toEqual([finish('stopped', { code: 'stopped', detail: 'ended' })]);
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

function randomEvent(random: () => number): ActionEvent {
  const type = pick(random, ACTION_EVENT_TYPES);
  switch (type) {
    case 'checkFailed':
      return { type, code: pick(random, [CHECK_CODE, 'needs_approval', 'bad_args']), detail: 'random' };
    case 'result': {
      const variant = pick(random, RESULT_CASES);
      return eventFor(variant);
    }
    case 'logWriteFailed':
    case 'sendFailed':
    case 'pastExpiry':
    case 'overdue':
    case 'stop':
    case 'stopTimeout':
    case 'disconnect':
      return random() < 0.5 ? { type } : { type, code: 'from_event', detail: 'random' };
    default:
      return { type };
  }
}

describe('random event sequences', () => {
  it('holds the finish, send and outcome invariants across 10,000 seeded sequences', { timeout: 30_000 }, () => {
    const seed = 20_270_101;
    console.log(`action machine random seed: ${seed}`);
    const random = mulberry32(seed);

    const sequences = repeatCount(10_000, 200);
    for (let sequence = 0; sequence < sequences; sequence += 1) {
      let snapshot = start().snapshot;
      let finishCount = 0;
      let sendCount = 0;
      let outcome: ActionOutcome | null = null;

      const applyEvent = (event: ActionEvent) => {
        const before = actionOutcome(snapshot);
        const next = send(snapshot, event);
        snapshot = next.snapshot;
        finishCount += next.effects.filter((effect) => effect.type === 'finish').length;
        sendCount += next.effects.filter((effect) => effect.type === 'send').length;
        const after = actionOutcome(snapshot);
        if (before !== null) {
          expect(after).toBe(before);
        }
        if (after !== null) {
          if (outcome !== null) expect(after).toBe(outcome);
          outcome = after;
          expect(actionState(snapshot)).toBe(after);
        }
        expect(finishCount).toBeLessThanOrEqual(1);
        expect(sendCount).toBeLessThanOrEqual(1);
      };

      for (let step = 0; step < 40; step += 1) {
        applyEvent(randomEvent(random));
      }

      applyEvent({ type: 'disconnect' });
      expect(finishCount).toBe(1);
      expect(sendCount).toBeLessThanOrEqual(1);
      expect(actionOutcome(snapshot)).not.toBeNull();
      expect((FINAL_STATES as readonly string[]).includes(actionState(snapshot))).toBe(true);
    }
  });
});
