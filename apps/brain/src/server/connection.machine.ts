// Pure body-connection lifecycle. The caller runs the returned effects.
// Time arrives on the event; this file never reads a clock or starts a timer.
import { assign, createMachine, initialTransition, transition } from 'xstate';

export const STOP_WAIT_MS = 500;

export const CONNECTION_STATES = [
  'awaitingHello',
  'awaitingPing',
  'open',
  'stopping',
  'held',
  'closed',
] as const;

export const CONNECTION_EVENT_TYPES = [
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
] as const;

export type ConnectionState = (typeof CONNECTION_STATES)[number];
export type ConnectionEventType = (typeof CONNECTION_EVENT_TYPES)[number];

export type ConnectionEvent =
  | { type: 'hello' }
  | { type: 'badHello' }
  | { type: 'disconnect' }
  | { type: 'ping'; id: number; brainTime: number }
  | { type: 'actionSent'; actionId: string }
  | { type: 'result'; actionId: string; brainTime: number }
  | { type: 'overdue'; actionId: string; brainTime: number }
  | { type: 'stop'; brainTime: number }
  | { type: 'stopTimeout'; brainTime: number }
  | { type: 'helloTimeout'; brainTime: number }
  | { type: 'pingTimeout'; brainTime: number }
  | { type: 'livenessMissed'; brainTime: number };

export type ConnectionEffect =
  | { type: 'welcome' }
  | { type: 'pong'; id: number; brainTime: number }
  | { type: 'stop' }
  | { type: 'close' }
  | { type: 'actionNotAllowed' }
  | { type: 'unexpectedMessage' };

type Context = {
  openActionIds: string[];
  seenActionIds: string[];
  stopDeadline: number | null;
};

type MachineEvent = ConnectionEvent;

type MachineAction =
  | { type: 'welcome' }
  | { type: 'pong' }
  | { type: 'stop' }
  | { type: 'close' }
  | { type: 'actionNotAllowed' }
  | { type: 'unexpectedMessage' }
  | { type: 'rememberAction' }
  | { type: 'closeAction' }
  | { type: 'closeActionIfOpen' }
  | { type: 'startDeadline' }
  | { type: 'clearDeadline' };

const connectionMachine = createMachine({
  types: {} as {
    context: Context;
    events: MachineEvent;
    actions: MachineAction;
  },
  context: {
    openActionIds: [],
    seenActionIds: [],
    stopDeadline: null,
  },
  initial: 'awaitingHello',
  states: {
    awaitingHello: {
      on: {
        hello: { target: 'awaitingPing', actions: 'welcome' },
        badHello: { target: 'closed', actions: 'close' },
        helloTimeout: { target: 'closed', actions: 'close' },
        ping: { target: 'closed', actions: 'close' },
        pingTimeout: { target: 'closed', actions: 'close' },
        livenessMissed: { target: 'closed', actions: 'close' },
        actionSent: { target: 'closed', actions: 'close' },
        result: { target: 'closed', actions: 'close' },
        overdue: { target: 'closed', actions: 'close' },
        stop: { target: 'closed', actions: 'close' },
        stopTimeout: { target: 'closed', actions: 'close' },
        disconnect: { target: 'closed', actions: 'close' },
      },
    },
    awaitingPing: {
      on: {
        hello: { actions: 'unexpectedMessage' },
        badHello: { actions: 'unexpectedMessage' },
        ping: { target: 'open', actions: 'pong' },
        pingTimeout: { target: 'closed', actions: 'close' },
        livenessMissed: { target: 'closed', actions: 'close' },
        actionSent: { actions: 'actionNotAllowed' },
        stop: { actions: 'stop' },
        disconnect: { target: 'closed', actions: 'close' },
      },
    },
    open: {
      on: {
        hello: { actions: 'unexpectedMessage' },
        badHello: { actions: 'unexpectedMessage' },
        ping: { actions: 'pong' },
        livenessMissed: { target: 'closed', actions: 'close' },
        actionSent: [
          { guard: 'actionSeen', actions: 'actionNotAllowed' },
          { actions: 'rememberAction' },
        ],
        result: { guard: 'actionOpen', actions: 'closeAction' },
        overdue: {
          guard: 'actionOpen',
          target: 'stopping',
          actions: ['stop', 'startDeadline'],
        },
        stop: [
          { guard: 'hasOpenActions', target: 'stopping', actions: ['stop', 'startDeadline'] },
          { actions: 'stop' },
        ],
        disconnect: { target: 'closed', actions: 'close' },
      },
    },
    stopping: {
      on: {
        hello: [
          { guard: 'deadlineReached', target: 'held', actions: 'unexpectedMessage' },
          { actions: 'unexpectedMessage' },
        ],
        badHello: [
          { guard: 'deadlineReached', target: 'held', actions: 'unexpectedMessage' },
          { actions: 'unexpectedMessage' },
        ],
        helloTimeout: { guard: 'deadlineReached', target: 'held' },
        ping: [
          { guard: 'deadlineReached', target: 'held', actions: 'pong' },
          { actions: 'pong' },
        ],
        pingTimeout: { guard: 'deadlineReached', target: 'held' },
        livenessMissed: { target: 'closed', actions: 'close' },
        actionSent: [
          { guard: 'deadlineReached', target: 'held', actions: 'actionNotAllowed' },
          { actions: 'actionNotAllowed' },
        ],
        result: [
          {
            guard: 'deadlineReached',
            target: 'held',
            actions: 'closeActionIfOpen',
          },
          {
            guard: 'lastOpenResult',
            target: 'open',
            actions: ['closeAction', 'clearDeadline'],
          },
          { guard: 'actionOpen', actions: 'closeAction' },
        ],
        overdue: [
          {
            guard: 'deadlineReachedAndOpen',
            target: 'held',
            actions: 'stop',
          },
          { guard: 'deadlineReached', target: 'held' },
          { guard: 'actionOpen', actions: 'stop' },
        ],
        stop: [
          { guard: 'deadlineReached', target: 'held', actions: 'stop' },
          { actions: 'stop' },
        ],
        stopTimeout: { guard: 'deadlineReached', target: 'held' },
        disconnect: { target: 'closed', actions: 'close' },
      },
    },
    held: {
      on: {
        hello: { actions: 'unexpectedMessage' },
        badHello: { actions: 'unexpectedMessage' },
        ping: { actions: 'pong' },
        livenessMissed: { target: 'closed', actions: 'close' },
        actionSent: { actions: 'actionNotAllowed' },
        result: { guard: 'actionOpen', actions: 'closeAction' },
        overdue: { guard: 'actionOpen', actions: 'stop' },
        stop: { actions: 'stop' },
        disconnect: { target: 'closed', actions: 'close' },
      },
    },
    closed: {},
  },
}).provide({
  guards: {
    deadlineReached: ({ context, event }) =>
      'brainTime' in event && context.stopDeadline !== null && event.brainTime >= context.stopDeadline,
    deadlineReachedAndOpen: ({ context, event }) =>
      event.type === 'overdue' &&
      context.stopDeadline !== null &&
      event.brainTime >= context.stopDeadline &&
      context.openActionIds.includes(event.actionId),
    hasOpenActions: ({ context }) => context.openActionIds.length > 0,
    actionSeen: ({ context, event }) =>
      event.type === 'actionSent' && context.seenActionIds.includes(event.actionId),
    actionOpen: ({ context, event }) =>
      (event.type === 'result' || event.type === 'overdue') && context.openActionIds.includes(event.actionId),
    lastOpenResult: ({ context, event }) =>
      event.type === 'result' &&
      context.openActionIds.length === 1 &&
      context.openActionIds[0] === event.actionId,
  },
  actions: {
    welcome: () => {},
    pong: () => {},
    stop: () => {},
    close: () => {},
    actionNotAllowed: () => {},
    unexpectedMessage: () => {},
    rememberAction: assign(({ context, event }) => {
      if (event.type !== 'actionSent') return {};
      return {
        openActionIds: [...context.openActionIds, event.actionId],
        seenActionIds: [...context.seenActionIds, event.actionId],
      };
    }),
    closeAction: assign(({ context, event }) => {
      if (event.type !== 'result') return {};
      return { openActionIds: context.openActionIds.filter((id) => id !== event.actionId) };
    }),
    closeActionIfOpen: assign(({ context, event }) => {
      if (event.type !== 'result' || !context.openActionIds.includes(event.actionId)) return {};
      return { openActionIds: context.openActionIds.filter((id) => id !== event.actionId) };
    }),
    startDeadline: assign(({ event }) => {
      if (!('brainTime' in event)) return {};
      return { stopDeadline: event.brainTime + STOP_WAIT_MS };
    }),
    clearDeadline: assign({ stopDeadline: null }),
  },
});

export type ConnectionSnapshot = ReturnType<typeof connectionMachine.getInitialSnapshot>;

function effectsFrom(actions: readonly { type: string }[], event: ConnectionEvent | undefined): ConnectionEffect[] {
  const effects: ConnectionEffect[] = [];
  for (const action of actions) {
    switch (action.type) {
      case 'welcome':
      case 'stop':
      case 'close':
      case 'actionNotAllowed':
      case 'unexpectedMessage':
        effects.push({ type: action.type });
        break;
      case 'pong':
        if (event?.type === 'ping') {
          effects.push({ type: 'pong', id: event.id, brainTime: event.brainTime });
        }
        break;
      default:
        break;
    }
  }
  return effects;
}

function sameContext(left: Context, right: Context): boolean {
  return (
    left.stopDeadline === right.stopDeadline &&
    left.openActionIds.length === right.openActionIds.length &&
    left.seenActionIds.length === right.seenActionIds.length &&
    left.openActionIds.every((id, index) => id === right.openActionIds[index]) &&
    left.seenActionIds.every((id, index) => id === right.seenActionIds[index])
  );
}

export function startConnection(): { snapshot: ConnectionSnapshot; effects: ConnectionEffect[] } {
  const [snapshot, actions] = initialTransition(connectionMachine);
  return { snapshot, effects: effectsFrom(actions, undefined) };
}

export function transitionConnection(
  snapshot: ConnectionSnapshot,
  event: ConnectionEvent,
): { snapshot: ConnectionSnapshot; effects: ConnectionEffect[] } {
  if (connectionState(snapshot) === 'closed') {
    return { snapshot, effects: [] };
  }
  const [next, actions] = transition(connectionMachine, snapshot, event);
  const effects = effectsFrom(actions, event);
  if (
    effects.length === 0 &&
    connectionState(next) === connectionState(snapshot) &&
    sameContext(next.context, snapshot.context)
  ) {
    return { snapshot, effects };
  }
  return { snapshot: next, effects };
}

export function connectionState(snapshot: ConnectionSnapshot): ConnectionState {
  return snapshot.value as ConnectionState;
}

export function canSend(snapshot: ConnectionSnapshot): boolean {
  return connectionState(snapshot) === 'open';
}

export function openActionIds(snapshot: ConnectionSnapshot): string[] {
  return [...snapshot.context.openActionIds];
}

export function stopDeadline(snapshot: ConnectionSnapshot): number | null {
  return snapshot.context.stopDeadline;
}
