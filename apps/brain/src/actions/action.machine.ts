// Pure action lifecycle. The caller runs the returned effects.
// This file never reads a clock, starts a timer, or does I/O.
import { assign, createMachine, initialTransition, transition } from 'xstate';

export const ACTION_STATES = [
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
] as const;

export const ACTION_EVENT_TYPES = [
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
] as const;

export const ACTION_OUTCOMES = ['succeeded', 'failed', 'refused', 'expired', 'stopped', 'unknown'] as const;

export type ActionState = (typeof ACTION_STATES)[number];
export type ActionEventType = (typeof ACTION_EVENT_TYPES)[number];
export type ActionOutcome = (typeof ACTION_OUTCOMES)[number];

type OptionalReason = { code?: string; detail?: string };

export type ActionEvent =
  | { type: 'checksPassed' }
  | { type: 'checkFailed'; code: string; detail?: string }
  | ({ type: 'pastExpiry' } & OptionalReason)
  | { type: 'logSaved' }
  | ({ type: 'logWriteFailed' } & OptionalReason)
  | ({ type: 'sendFailed' } & OptionalReason)
  | ({ type: 'notSent' } & OptionalReason)
  | { type: 'result'; ok: boolean; code?: string; detail?: string }
  | ({ type: 'overdue' } & OptionalReason)
  | ({ type: 'stop' } & OptionalReason)
  | ({ type: 'stopTimeout' } & OptionalReason)
  | ({ type: 'disconnect' } & OptionalReason);

export type ActionEffect =
  | { type: 'send' }
  | { type: 'finish'; outcome: ActionOutcome; code?: string; detail?: string }
  | { type: 'unexpectedResult' }
  | { type: 'lateResult' }
  | { type: 'duplicateResult' };

type Context = {
  outcome: ActionOutcome | null;
  resultCounted: boolean;
  code: string | null;
  detail: string | null;
};

type MachineEvent = ActionEvent;

type MachineAction =
  | { type: 'send' }
  | { type: 'finish' }
  | { type: 'unexpectedResult' }
  | { type: 'lateResult' }
  | { type: 'duplicateResult' }
  | { type: 'endFromResult' }
  | { type: 'endCheckFailed' }
  | { type: 'endLogWriteFailed' }
  | { type: 'endNotSent' }
  | { type: 'endSendFailed' }
  | { type: 'endExpired' }
  | { type: 'endStopped' }
  | { type: 'endUnknown' }
  | { type: 'countResult' };

const FINAL_STATES = new Set<ActionState>(ACTION_OUTCOMES);

function optionalCode(event: ActionEvent): string | null {
  return 'code' in event && event.code !== undefined ? event.code : null;
}

function optionalDetail(event: ActionEvent): string | null {
  return 'detail' in event && event.detail !== undefined ? event.detail : null;
}

function resultOutcome(event: Extract<ActionEvent, { type: 'result' }>): ActionOutcome {
  if (event.ok) return 'succeeded';
  if (event.code === 'expired') return 'expired';
  if (event.code === 'stopped') return 'stopped';
  return 'failed';
}

const actionMachine = createMachine({
  types: {} as {
    context: Context;
    events: MachineEvent;
    actions: MachineAction;
  },
  context: {
    outcome: null,
    resultCounted: false,
    code: null,
    detail: null,
  },
  initial: 'requested',
  states: {
    requested: {
      on: {
        checksPassed: { target: 'ready' },
        checkFailed: { target: 'refused', actions: ['endCheckFailed', 'finish'] },
        pastExpiry: { target: 'expired', actions: ['endExpired', 'finish'] },
        result: { actions: 'unexpectedResult' },
        stop: { target: 'stopped', actions: ['endStopped', 'finish'] },
        disconnect: { target: 'stopped', actions: ['endStopped', 'finish'] },
      },
    },
    ready: {
      on: {
        pastExpiry: { target: 'expired', actions: ['endExpired', 'finish'] },
        logSaved: { target: 'sent', actions: 'send' },
        logWriteFailed: { target: 'refused', actions: ['endLogWriteFailed', 'finish'] },
        result: { actions: 'unexpectedResult' },
        stop: { target: 'stopped', actions: ['endStopped', 'finish'] },
        disconnect: { target: 'stopped', actions: ['endStopped', 'finish'] },
      },
    },
    sent: {
      on: {
        sendFailed: { target: 'unknown', actions: ['endSendFailed', 'finish'] },
        notSent: { target: 'refused', actions: ['endNotSent', 'finish'] },
        result: [
          { guard: 'resultOk', target: 'succeeded', actions: ['endFromResult', 'finish'] },
          { guard: 'resultExpired', target: 'expired', actions: ['endFromResult', 'finish'] },
          { guard: 'resultStopped', target: 'stopped', actions: ['endFromResult', 'finish'] },
          { target: 'failed', actions: ['endFromResult', 'finish'] },
        ],
        overdue: { target: 'unknown', actions: ['endUnknown', 'finish'] },
        stop: { target: 'stopping' },
        disconnect: { target: 'unknown', actions: ['endUnknown', 'finish'] },
      },
    },
    stopping: {
      on: {
        result: [
          { guard: 'resultOk', target: 'succeeded', actions: ['endFromResult', 'finish'] },
          { guard: 'resultExpired', target: 'expired', actions: ['endFromResult', 'finish'] },
          { guard: 'resultStopped', target: 'stopped', actions: ['endFromResult', 'finish'] },
          { target: 'failed', actions: ['endFromResult', 'finish'] },
        ],
        stopTimeout: { target: 'unknown', actions: ['endUnknown', 'finish'] },
        disconnect: { target: 'unknown', actions: ['endUnknown', 'finish'] },
      },
    },
    succeeded: {
      on: {
        result: [{ guard: 'resultAlreadyCounted', actions: 'duplicateResult' }, { actions: ['lateResult', 'countResult'] }],
      },
    },
    failed: {
      on: {
        result: [{ guard: 'resultAlreadyCounted', actions: 'duplicateResult' }, { actions: ['lateResult', 'countResult'] }],
      },
    },
    refused: {
      on: {
        result: [{ guard: 'resultAlreadyCounted', actions: 'duplicateResult' }, { actions: ['lateResult', 'countResult'] }],
      },
    },
    expired: {
      on: {
        result: [{ guard: 'resultAlreadyCounted', actions: 'duplicateResult' }, { actions: ['lateResult', 'countResult'] }],
      },
    },
    stopped: {
      on: {
        result: [{ guard: 'resultAlreadyCounted', actions: 'duplicateResult' }, { actions: ['lateResult', 'countResult'] }],
      },
    },
    unknown: {
      on: {
        result: [{ guard: 'resultAlreadyCounted', actions: 'duplicateResult' }, { actions: ['lateResult', 'countResult'] }],
      },
    },
  },
}).provide({
  guards: {
    resultOk: ({ event }) => event.type === 'result' && event.ok,
    resultExpired: ({ event }) => event.type === 'result' && !event.ok && event.code === 'expired',
    resultStopped: ({ event }) => event.type === 'result' && !event.ok && event.code === 'stopped',
    resultAlreadyCounted: ({ context }) => context.resultCounted,
  },
  actions: {
    send: () => {},
    finish: () => {},
    unexpectedResult: () => {},
    lateResult: () => {},
    duplicateResult: () => {},
    endFromResult: assign(({ event }) => {
      if (event.type !== 'result') return {};
      return {
        outcome: resultOutcome(event),
        resultCounted: true,
        code: event.ok ? null : optionalCode(event),
        detail: optionalDetail(event),
      };
    }),
    endCheckFailed: assign(({ event }) => {
      if (event.type !== 'checkFailed') return {};
      return { outcome: 'refused', code: event.code, detail: optionalDetail(event) };
    }),
    endLogWriteFailed: assign(({ event }) => {
      if (event.type !== 'logWriteFailed') return {};
      return {
        outcome: 'refused',
        code: event.code ?? 'log_unavailable',
        detail: optionalDetail(event),
      };
    }),
    endNotSent: assign(({ event }) => {
      if (event.type !== 'notSent') return {};
      return { outcome: 'refused', code: 'not_sent', detail: optionalDetail(event) };
    }),
    endSendFailed: assign(({ event }) => {
      if (event.type !== 'sendFailed') return {};
      return {
        outcome: 'unknown',
        code: event.code ?? 'send_failed',
        detail: optionalDetail(event),
      };
    }),
    endExpired: assign(({ event }) => {
      if (event.type !== 'pastExpiry') return {};
      return { outcome: 'expired', code: optionalCode(event), detail: optionalDetail(event) };
    }),
    endStopped: assign(({ event }) => {
      if (event.type !== 'stop' && event.type !== 'disconnect') return {};
      return { outcome: 'stopped', code: optionalCode(event), detail: optionalDetail(event) };
    }),
    endUnknown: assign(({ event }) => {
      if (event.type !== 'overdue' && event.type !== 'stopTimeout' && event.type !== 'disconnect') return {};
      return { outcome: 'unknown', code: optionalCode(event), detail: optionalDetail(event) };
    }),
    countResult: assign({ resultCounted: true }),
  },
});

export type ActionSnapshot = ReturnType<typeof actionMachine.getInitialSnapshot>;

function finishEffect(context: Context): ActionEffect {
  if (context.outcome === null) {
    throw new Error('finish requires an outcome');
  }
  return {
    type: 'finish',
    outcome: context.outcome,
    ...(context.code !== null ? { code: context.code } : {}),
    ...(context.detail !== null ? { detail: context.detail } : {}),
  };
}

function effectsFrom(actions: readonly { type: string }[], context: Context): ActionEffect[] {
  const effects: ActionEffect[] = [];
  for (const action of actions) {
    switch (action.type) {
      case 'send':
      case 'unexpectedResult':
      case 'lateResult':
      case 'duplicateResult':
        effects.push({ type: action.type });
        break;
      case 'finish':
        effects.push(finishEffect(context));
        break;
      default:
        break;
    }
  }
  return effects;
}

function sameContext(left: Context, right: Context): boolean {
  return (
    left.outcome === right.outcome &&
    left.resultCounted === right.resultCounted &&
    left.code === right.code &&
    left.detail === right.detail
  );
}

function isFinal(state: ActionState): boolean {
  return FINAL_STATES.has(state);
}

export function startAction(): { snapshot: ActionSnapshot; effects: ActionEffect[] } {
  const [snapshot, actions] = initialTransition(actionMachine);
  return { snapshot, effects: effectsFrom(actions, snapshot.context) };
}

export function transitionAction(
  snapshot: ActionSnapshot,
  event: ActionEvent,
): { snapshot: ActionSnapshot; effects: ActionEffect[] } {
  if (isFinal(actionState(snapshot)) && event.type !== 'result') {
    return { snapshot, effects: [] };
  }
  const [next, actions] = transition(actionMachine, snapshot, event);
  const effects = effectsFrom(actions, next.context);
  if (effects.length === 0 && actionState(next) === actionState(snapshot) && sameContext(next.context, snapshot.context)) {
    return { snapshot, effects };
  }
  return { snapshot: next, effects };
}

export function actionState(snapshot: ActionSnapshot): ActionState {
  return snapshot.value as ActionState;
}

export function actionOutcome(snapshot: ActionSnapshot): ActionOutcome | null {
  return snapshot.context.outcome;
}

export function resultCounted(snapshot: ActionSnapshot): boolean {
  return snapshot.context.resultCounted;
}
