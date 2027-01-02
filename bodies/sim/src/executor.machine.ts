// Pure sim-executor lifecycle and queue. The caller runs the returned effects.
// Time arrives on the event; this file never reads a clock or starts a timer.
import { assign, createMachine, initialTransition, transition } from 'xstate';

export const QUEUE_LIMIT = 100;
export const REMEMBER_LIMIT = 1000;

export const EXECUTOR_STATES = ['idle', 'running', 'stopping'] as const;
export const EXECUTOR_EVENT_TYPES = ['act', 'tick', 'workEnded', 'stop', 'disconnect'] as const;

export type ExecutorState = (typeof EXECUTOR_STATES)[number];
export type ExecutorEventType = (typeof EXECUTOR_EVENT_TYPES)[number];
export type AbortReason = 'expired' | 'stopped';

export type ExecutorEvent =
  | { type: 'act'; actionId: string; expiresAt: number; now: number }
  | { type: 'tick'; now: number }
  | { type: 'workEnded'; actionId: string; ok: boolean; code?: string; now: number }
  | { type: 'stop' }
  | { type: 'disconnect' };

export type ExecutorEffect =
  | { type: 'start'; actionId: string }
  | { type: 'abort'; actionId: string }
  | { type: 'result'; actionId: string; ok: boolean; code?: string }
  | { type: 'ready' };

type QueuedAction = { actionId: string; expiresAt: number };
type RunningAction = { actionId: string; expiresAt: number; abortReason: AbortReason | null };
type StoredResult = { ok: boolean; code?: string };
type Remembered = { actionId: string; result: StoredResult | null };

type Context = {
  phase: ExecutorState;
  queue: QueuedAction[];
  running: RunningAction | null;
  remembered: Remembered[];
  disconnected: boolean;
  effects: ExecutorEffect[];
};

type MachineEvent = ExecutorEvent;

type Handled = { phase: ExecutorState; context: Omit<Context, 'effects' | 'phase'>; effects: ExecutorEffect[] };

function expired(expiresAt: number, now: number): boolean {
  return now >= expiresAt;
}

function resultEffect(actionId: string, stored: StoredResult): ExecutorEffect {
  return stored.code === undefined
    ? { type: 'result', actionId, ok: stored.ok }
    : { type: 'result', actionId, ok: stored.ok, code: stored.code };
}

function findRemembered(remembered: Remembered[], actionId: string): Remembered | undefined {
  return remembered.find((item) => item.actionId === actionId);
}

function remember(remembered: Remembered[], actionId: string, result: StoredResult | null): Remembered[] {
  const next = remembered.filter((item) => item.actionId !== actionId);
  next.push({ actionId, result });
  while (next.length > REMEMBER_LIMIT) next.shift();
  return next;
}

function abortOnce(running: RunningAction, reason: AbortReason): { running: RunningAction; effects: ExecutorEffect[] } {
  if (running.abortReason !== null) return { running, effects: [] };
  return {
    running: { ...running, abortReason: reason },
    effects: [{ type: 'abort', actionId: running.actionId }],
  };
}

function expireQueued(
  queue: QueuedAction[],
  remembered: Remembered[],
  now: number,
): { queue: QueuedAction[]; remembered: Remembered[]; effects: ExecutorEffect[] } {
  const kept: QueuedAction[] = [];
  const effects: ExecutorEffect[] = [];
  let nextRemembered = remembered;
  for (const item of queue) {
    if (expired(item.expiresAt, now)) {
      const stored = { ok: false, code: 'expired' };
      effects.push(resultEffect(item.actionId, stored));
      nextRemembered = remember(nextRemembered, item.actionId, stored);
    } else {
      kept.push(item);
    }
  }
  return { queue: kept, remembered: nextRemembered, effects };
}

function startNext(
  queue: QueuedAction[],
): { phase: ExecutorState; queue: QueuedAction[]; running: RunningAction | null; effects: ExecutorEffect[] } {
  const next = queue[0];
  if (!next) return { phase: 'idle', queue, running: null, effects: [] };
  return {
    phase: 'running',
    queue: queue.slice(1),
    running: { actionId: next.actionId, expiresAt: next.expiresAt, abortReason: null },
    effects: [{ type: 'start', actionId: next.actionId }],
  };
}

function abortIfExpired(running: RunningAction | null, now: number): { running: RunningAction | null; effects: ExecutorEffect[] } {
  if (!running || running.abortReason !== null || !expired(running.expiresAt, now)) {
    return { running, effects: [] };
  }
  return abortOnce(running, 'expired');
}

function finishRunning(
  context: Context,
  event: Extract<ExecutorEvent, { type: 'workEnded' }>,
): Handled {
  const running = context.running!;
  let remembered = context.remembered;
  const effects: ExecutorEffect[] = [];

  if (context.disconnected) {
    remembered = remember(remembered, running.actionId, null);
    return {
      phase: 'idle',
      context: { queue: [], running: null, remembered, disconnected: false },
      effects: [{ type: 'ready' }],
    };
  }

  let stored: StoredResult;
  if (event.ok) stored = { ok: true };
  else if (running.abortReason === 'expired') stored = { ok: false, code: 'expired' };
  else if (running.abortReason === 'stopped' || context.phase === 'stopping') stored = { ok: false, code: 'stopped' };
  else stored = event.code === undefined ? { ok: false } : { ok: false, code: event.code };

  remembered = remember(remembered, running.actionId, stored);
  effects.push(resultEffect(running.actionId, stored));

  if (context.phase === 'stopping') {
    return {
      phase: 'idle',
      context: { queue: [], running: null, remembered, disconnected: false },
      effects,
    };
  }

  const drained = expireQueued(context.queue, remembered, event.now);
  effects.push(...drained.effects);
  const started = startNext(drained.queue);
  effects.push(...started.effects);
  return {
    phase: started.phase,
    context: {
      queue: started.queue,
      running: started.running,
      remembered: drained.remembered,
      disconnected: false,
    },
    effects,
  };
}

function handle(context: Context, event: ExecutorEvent): Handled {
  const unchanged = (): Handled => ({
    phase: context.phase,
    context: {
      queue: context.queue,
      running: context.running,
      remembered: context.remembered,
      disconnected: context.disconnected,
    },
    effects: [],
  });

  if (event.type === 'act') {
    if (context.disconnected) return unchanged();
    const known = findRemembered(context.remembered, event.actionId);
    if (known) {
      if (known.result === null) return unchanged();
      return { ...unchanged(), effects: [resultEffect(event.actionId, known.result)] };
    }
    if (context.running?.actionId === event.actionId || context.queue.some((item) => item.actionId === event.actionId)) {
      return unchanged();
    }

    let running = context.running;
    let remembered = context.remembered;
    const queue = context.queue;
    const effects: ExecutorEffect[] = [];

    if (event.now !== undefined) {
      const aborted = abortIfExpired(running, event.now);
      running = aborted.running;
      effects.push(...aborted.effects);
    }

    if (context.phase === 'stopping') {
      const stored = { ok: false, code: 'stopped' };
      remembered = remember(remembered, event.actionId, stored);
      effects.push(resultEffect(event.actionId, stored));
      return {
        phase: 'stopping',
        context: { queue, running, remembered, disconnected: false },
        effects,
      };
    }

    if (expired(event.expiresAt, event.now)) {
      const stored = { ok: false, code: 'expired' };
      remembered = remember(remembered, event.actionId, stored);
      effects.push(resultEffect(event.actionId, stored));
      return {
        phase: running ? 'running' : 'idle',
        context: { queue, running, remembered, disconnected: false },
        effects,
      };
    }

    if (!running) {
      return {
        phase: 'running',
        context: {
          queue,
          running: { actionId: event.actionId, expiresAt: event.expiresAt, abortReason: null },
          remembered,
          disconnected: false,
        },
        effects: [...effects, { type: 'start', actionId: event.actionId }],
      };
    }

    if (queue.length >= QUEUE_LIMIT) {
      const stored = { ok: false, code: 'error' };
      remembered = remember(remembered, event.actionId, stored);
      effects.push(resultEffect(event.actionId, stored));
      return {
        phase: 'running',
        context: { queue, running, remembered, disconnected: false },
        effects,
      };
    }

    return {
      phase: 'running',
      context: {
        queue: [...queue, { actionId: event.actionId, expiresAt: event.expiresAt }],
        running,
        remembered,
        disconnected: false,
      },
      effects,
    };
  }

  if (event.type === 'tick') {
    if (context.disconnected) return unchanged();
    const aborted = abortIfExpired(context.running, event.now);
    const drained = expireQueued(context.queue, context.remembered, event.now);
    return {
      phase: context.phase,
      context: {
        queue: drained.queue,
        running: aborted.running,
        remembered: drained.remembered,
        disconnected: false,
      },
      effects: [...aborted.effects, ...drained.effects],
    };
  }

  if (event.type === 'workEnded') {
    if (!context.running || context.running.actionId !== event.actionId) return unchanged();
    return finishRunning(context, event);
  }

  if (event.type === 'stop') {
    if (context.disconnected || !context.running) return unchanged();
    const aborted = abortOnce(context.running, 'stopped');
    let remembered = context.remembered;
    const effects = [...aborted.effects];
    for (const item of context.queue) {
      const stored = { ok: false, code: 'stopped' };
      remembered = remember(remembered, item.actionId, stored);
      effects.push(resultEffect(item.actionId, stored));
    }
    return {
      phase: 'stopping',
      context: { queue: [], running: aborted.running, remembered, disconnected: false },
      effects,
    };
  }

  if (context.disconnected) return unchanged();
  if (!context.running) {
    return {
      phase: 'idle',
      context: {
        queue: [],
        running: null,
        remembered: context.remembered,
        disconnected: false,
      },
      effects: [{ type: 'ready' }],
    };
  }

  const aborted = abortOnce(context.running, context.running.abortReason ?? 'stopped');
  let remembered = context.remembered;
  for (const item of context.queue) remembered = remember(remembered, item.actionId, null);
  return {
    phase: 'stopping',
    context: {
      queue: [],
      running: aborted.running,
      remembered,
      disconnected: true,
    },
    effects: aborted.effects,
  };
}

function applyHandle(context: Context, event: ExecutorEvent): Context {
  const next = handle(context, event);
  return {
    phase: next.phase,
    queue: next.context.queue,
    running: next.context.running,
    remembered: next.context.remembered,
    disconnected: next.context.disconnected,
    effects: next.effects,
  };
}

const executorMachine = createMachine({
  types: {} as {
    context: Context;
    events: MachineEvent;
  },
  context: {
    phase: 'idle',
    queue: [],
    running: null,
    remembered: [],
    disconnected: false,
    effects: [],
  },
  initial: 'idle',
  states: {
    idle: {
      on: {
        act: [
          { guard: 'goesRunning', target: 'running', actions: 'apply' },
          { actions: 'apply' },
        ],
        tick: { actions: 'apply' },
        workEnded: { actions: 'apply' },
        stop: { actions: 'apply' },
        disconnect: { actions: 'apply' },
      },
    },
    running: {
      on: {
        act: { actions: 'apply' },
        tick: { actions: 'apply' },
        workEnded: [
          { guard: 'goesIdle', target: 'idle', actions: 'apply' },
          { actions: 'apply' },
        ],
        stop: { target: 'stopping', actions: 'apply' },
        disconnect: { target: 'stopping', actions: 'apply' },
      },
    },
    stopping: {
      on: {
        act: { actions: 'apply' },
        tick: { actions: 'apply' },
        workEnded: [
          { guard: 'goesIdle', target: 'idle', actions: 'apply' },
          { actions: 'apply' },
        ],
        stop: { actions: 'apply' },
        disconnect: { actions: 'apply' },
      },
    },
  },
}).provide({
  guards: {
    goesIdle: ({ context, event }) => handle(context, event).phase === 'idle',
    goesRunning: ({ context, event }) => handle(context, event).phase === 'running',
  },
  actions: {
    apply: assign(({ context, event }) => applyHandle(context, event)),
  },
});

export type ExecutorSnapshot = ReturnType<typeof executorMachine.getInitialSnapshot>;

function sameContext(left: Context, right: Context): boolean {
  return (
    left.phase === right.phase &&
    left.disconnected === right.disconnected &&
    left.running?.actionId === right.running?.actionId &&
    left.running?.expiresAt === right.running?.expiresAt &&
    left.running?.abortReason === right.running?.abortReason &&
    left.queue.length === right.queue.length &&
    left.remembered.length === right.remembered.length &&
    left.queue.every(
      (item, index) =>
        item.actionId === right.queue[index]?.actionId && item.expiresAt === right.queue[index]?.expiresAt,
    ) &&
    left.remembered.every((item, index) => item.actionId === right.remembered[index]?.actionId)
  );
}

export function startExecutor(): { snapshot: ExecutorSnapshot; effects: ExecutorEffect[] } {
  const [snapshot] = initialTransition(executorMachine);
  return { snapshot, effects: [] };
}

export function transitionExecutor(
  snapshot: ExecutorSnapshot,
  event: ExecutorEvent,
): { snapshot: ExecutorSnapshot; effects: ExecutorEffect[] } {
  const [next] = transition(executorMachine, snapshot, event);
  const effects = next.context.effects;
  if (effects.length === 0 && executorState(next) === executorState(snapshot) && sameContext(next.context, snapshot.context)) {
    return { snapshot, effects };
  }
  return { snapshot: next, effects };
}

export function executorState(snapshot: ExecutorSnapshot): ExecutorState {
  return snapshot.value as ExecutorState;
}

export function runningActionId(snapshot: ExecutorSnapshot): string | null {
  return snapshot.context.running?.actionId ?? null;
}

export function queuedActionIds(snapshot: ExecutorSnapshot): string[] {
  return snapshot.context.queue.map((item) => item.actionId);
}

export function isDisconnected(snapshot: ExecutorSnapshot): boolean {
  return snapshot.context.disconnected;
}
