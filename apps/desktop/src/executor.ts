// Runs the shared body-kit executor machine. The caller supplies the clock and timers.
import {
  queuedActionIds,
  runningActionId,
  startExecutor,
  transitionExecutor,
  type ExecutorEffect,
  type ExecutorSnapshot,
} from 'body-kit';

export type TimerHandle = number | object;

export type ExecutorTimers = {
  setTimeout(callback: () => void, ms: number): TimerHandle;
  clearTimeout(handle: TimerHandle): void;
};

export type ExecutorResult = {
  actionId: string;
  ok: boolean;
  code?: 'expired' | 'stopped' | 'invalid' | 'unsupported' | 'error';
  detail?: string;
};

export type ActRequest = {
  actionId: string;
  capability: string;
  args: unknown;
  expiresAt: number;
};

export type WorkOutcome = {
  ok: boolean;
  detail?: string;
  code?: ExecutorResult['code'];
};

export type WorkRunner = (input: {
  actionId: string;
  capability: string;
  args: unknown;
  signal: AbortSignal;
}) => Promise<WorkOutcome> | WorkOutcome;

export type ExecutorOptions = {
  stateDir: string;
  now: () => number;
  timers: ExecutorTimers;
  runWork?: WorkRunner;
  onResult: (result: ExecutorResult) => void;
  onReady?: () => void;
  onProblem?: (message: string) => void;
};

export type Executor = {
  start(): void;
  handleAct(act: ActRequest): void;
  stop(): void;
  disconnect(): void;
  close(): void;
  heldCount(): number;
};

type RunningWork = {
  actionId: string;
  capability: string;
  args: unknown;
  abort: AbortController;
};

function resultOf(
  actionId: string,
  ok: boolean,
  code?: ExecutorResult['code'],
  detail?: string,
): ExecutorResult {
  return {
    actionId,
    ok,
    ...(code !== undefined ? { code } : {}),
    ...(detail !== undefined ? { detail } : {}),
  };
}

export function createExecutor(options: ExecutorOptions): Executor {
  let snapshot: ExecutorSnapshot = startExecutor().snapshot;
  let timer: TimerHandle | undefined;
  let work: RunningWork | null = null;
  let closed = false;
  const expires = new Map<string, number>();
  const stored = new Map<string, ExecutorResult>();
  const details = new Map<string, string>();
  const pendingCapability = new Map<string, string>();
  const pendingArgs = new Map<string, unknown>();

  const report = (message: string) => {
    try {
      options.onProblem?.(message);
    } catch {
      // A problem callback must not stop the executor.
    }
  };

  const remember = (result: ExecutorResult) => {
    stored.delete(result.actionId);
    stored.set(result.actionId, result);
    while (stored.size > 1000) {
      const oldest = stored.keys().next().value;
      if (oldest === undefined) break;
      stored.delete(oldest);
    }
  };

  const forget = (actionId: string) => {
    pendingCapability.delete(actionId);
    pendingArgs.delete(actionId);
    expires.delete(actionId);
    details.delete(actionId);
  };

  const emitResult = (result: ExecutorResult) => {
    remember(result);
    forget(result.actionId);
    options.onResult(result);
  };

  const clearTimer = () => {
    if (timer === undefined) return;
    options.timers.clearTimeout(timer);
    timer = undefined;
  };

  const send = (event: Parameters<typeof transitionExecutor>[1]) => {
    const next = transitionExecutor(snapshot, event);
    snapshot = next.snapshot;
    runEffects(next.effects);
  };

  const finishWork = (ok: boolean, code?: string, detail?: string) => {
    const current = work;
    if (!current) return;
    work = null;
    if (ok && detail !== undefined) details.set(current.actionId, detail);
    send({
      type: 'workEnded',
      actionId: current.actionId,
      ok,
      now: options.now(),
      ...(code !== undefined ? { code } : {}),
    });
  };

  const beginWork = (actionId: string) => {
    const capability = pendingCapability.get(actionId);
    const args = pendingArgs.get(actionId);
    pendingCapability.delete(actionId);
    pendingArgs.delete(actionId);
    if (capability === undefined) {
      send({ type: 'workEnded', actionId, ok: false, code: 'error', now: options.now() });
      return;
    }
    const abort = new AbortController();
    work = { actionId, capability, args, abort };
    const runner = options.runWork ?? (() => ({ ok: true }));
    void Promise.resolve()
      .then(() => runner({ actionId, capability, args, signal: abort.signal }))
      .then((outcome) => {
        if (!work || work.actionId !== actionId) return;
        if (abort.signal.aborted) finishWork(false);
        else if (outcome.ok) finishWork(true, undefined, outcome.detail);
        else finishWork(false, outcome.code ?? 'error', outcome.detail);
      })
      .catch((error: unknown) => {
        report(`Work failed: ${error instanceof Error ? error.message : String(error)}`);
        if (!work || work.actionId !== actionId) return;
        finishWork(false, abort.signal.aborted ? undefined : 'error');
      });
  };

  const abortWork = (actionId: string) => {
    if (!work || work.actionId !== actionId) return;
    work.abort.abort();
  };

  function runEffects(effects: ExecutorEffect[]): void {
    for (const effect of effects) {
      if (effect.type === 'start') beginWork(effect.actionId);
      else if (effect.type === 'abort') abortWork(effect.actionId);
      else if (effect.type === 'result') {
        const detail = details.get(effect.actionId);
        emitResult(
          resultOf(
            effect.actionId,
            effect.ok,
            effect.code as ExecutorResult['code'] | undefined,
            effect.ok ? detail : undefined,
          ),
        );
      } else if (effect.type === 'ready') {
        options.onReady?.();
      }
    }
    schedule();
  }

  const nextDeadline = (): number | undefined => {
    const times: number[] = [];
    const running = runningActionId(snapshot);
    if (running && work?.abort.signal.aborted !== true) {
      const expiresAt = expires.get(running);
      if (expiresAt !== undefined) times.push(expiresAt);
    }
    for (const actionId of queuedActionIds(snapshot)) {
      const expiresAt = expires.get(actionId);
      if (expiresAt !== undefined) times.push(expiresAt);
    }
    if (times.length === 0) return undefined;
    return Math.min(...times);
  };

  const schedule = () => {
    if (closed) return;
    clearTimer();
    const deadline = nextDeadline();
    if (deadline === undefined) return;
    const delay = Math.max(0, deadline - options.now());
    timer = options.timers.setTimeout(() => {
      timer = undefined;
      if (closed) return;
      send({ type: 'tick', now: options.now() });
    }, delay);
  };

  return {
    start() {
      if (closed) return;
      void options.stateDir;
      options.onReady?.();
    },
    handleAct(act) {
      if (closed) return;
      const previous = stored.get(act.actionId);
      if (previous) {
        options.onResult(previous);
        return;
      }
      if (
        pendingCapability.has(act.actionId) ||
        pendingArgs.has(act.actionId) ||
        expires.has(act.actionId) ||
        work?.actionId === act.actionId
      ) {
        return;
      }
      pendingCapability.set(act.actionId, act.capability);
      pendingArgs.set(act.actionId, act.args);
      expires.set(act.actionId, act.expiresAt);
      send({ type: 'act', actionId: act.actionId, expiresAt: act.expiresAt, now: options.now() });
    },
    stop() {
      if (closed) return;
      send({ type: 'stop' });
    },
    disconnect() {
      if (closed) return;
      send({ type: 'disconnect' });
      for (const actionId of [...pendingCapability.keys(), ...pendingArgs.keys(), ...expires.keys()]) {
        if (work?.actionId === actionId) continue;
        forget(actionId);
      }
    },
    close() {
      closed = true;
      clearTimer();
    },
    heldCount() {
      const ids = new Set<string>([...pendingCapability.keys(), ...pendingArgs.keys(), ...expires.keys()]);
      if (work) ids.add(work.actionId);
      return ids.size;
    },
  };
}
