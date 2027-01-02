// Runs the sim executor machine. No network. The caller supplies the clock and timers.
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { checkCapabilityArgs, findCapability } from './capabilities.ts';
import {
  queuedActionIds,
  runningActionId,
  startExecutor,
  transitionExecutor,
  type ExecutorEffect,
  type ExecutorSnapshot,
} from './executor.machine.ts';

export const RECORD_NAME = 'running.json';
const RECORD_TEMP = 'running.json-new';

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

export type ExecutorProgress = {
  actionId: string;
  label: string;
  state: 'next' | 'active' | 'done' | 'failed';
};

export type ActRequest = {
  actionId: string;
  capability: string;
  args: unknown;
  expiresAt: number;
};

export type WorkRunner = (input: {
  actionId: string;
  capability: string;
  args: unknown;
}) => { ok: boolean; detail?: string };

export type ExecutorOptions = {
  stateDir: string;
  now: () => number;
  timers: ExecutorTimers;
  abortEndMs?: number;
  runWork?: WorkRunner;
  onResult: (result: ExecutorResult) => void;
  onProgress?: (progress: ExecutorProgress) => void;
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

const leftoverSchema = z.strictObject({
  actionId: z.string().min(1).max(128),
  capability: z.string().min(1).max(64),
});

type RunningWork = {
  actionId: string;
  capability: string;
  args: unknown;
  waitEndsAt: number | null;
  abortEndsAt: number | null;
};

function recordFile(stateDir: string): string {
  return path.join(stateDir, RECORD_NAME);
}

function tempFile(stateDir: string): string {
  return path.join(stateDir, RECORD_TEMP);
}

function syncFile(file: string): void {
  const fd = openSync(file, 'r+');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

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
  const abortEndMs = options.abortEndMs ?? 0;
  let snapshot: ExecutorSnapshot = startExecutor().snapshot;
  let timer: TimerHandle | undefined;
  let work: RunningWork | null = null;
  let closed = false;
  const expires = new Map<string, number>();
  const stored = new Map<string, ExecutorResult>();
  const details = new Map<string, string>();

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

  const deleteRecord = () => {
    rmSync(recordFile(options.stateDir), { force: true });
    rmSync(tempFile(options.stateDir), { force: true });
  };

  const saveRecord = (actionId: string, capability: string): boolean => {
    try {
      mkdirSync(options.stateDir, { recursive: true });
      const temporary = tempFile(options.stateDir);
      writeFileSync(temporary, `${JSON.stringify({ actionId, capability })}\n`);
      syncFile(temporary);
      renameSync(temporary, recordFile(options.stateDir));
      return true;
    } catch (error) {
      report(`The running-work record could not be saved: ${error instanceof Error ? error.message : String(error)}`);
      try {
        deleteRecord();
      } catch {
        // The failed save is already being reported.
      }
      return false;
    }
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
    try {
      deleteRecord();
    } catch (error) {
      report(`The running-work record could not be deleted: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (ok && detail !== undefined) details.set(current.actionId, detail);
    send({
      type: 'workEnded',
      actionId: current.actionId,
      ok,
      now: options.now(),
      ...(code !== undefined ? { code } : {}),
    });
  };

  const defaultRun = (capability: string, args: unknown): { ok: boolean; detail?: string; waitMs?: number } => {
    if (capability === 'sim.wait') {
      const ms = isObject(args) && typeof args['ms'] === 'number' ? args['ms'] : 0;
      return { ok: true, waitMs: ms };
    }
    if (capability === 'sim.echo') {
      const text = isObject(args) && typeof args['text'] === 'string' ? args['text'] : undefined;
      return text === undefined ? { ok: true } : { ok: true, detail: text };
    }
    return { ok: true };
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
    if (!saveRecord(actionId, capability)) {
      send({ type: 'workEnded', actionId, ok: false, code: 'error', now: options.now() });
      return;
    }
    work = { actionId, capability, args, waitEndsAt: null, abortEndsAt: null };
    try {
      const outcome = options.runWork
        ? options.runWork({ actionId, capability, args })
        : defaultRun(capability, args);
      if ('waitMs' in outcome && typeof outcome.waitMs === 'number' && !options.runWork) {
        work.waitEndsAt = options.now() + outcome.waitMs;
        options.onProgress?.({ actionId, label: 'waiting', state: 'active' });
        schedule();
        return;
      }
      if (outcome.ok) {
        options.onProgress?.({ actionId, label: capability, state: 'done' });
        finishWork(true, undefined, outcome.detail);
      } else {
        finishWork(false, 'error', outcome.detail);
      }
    } catch (error) {
      report(`Work failed: ${error instanceof Error ? error.message : String(error)}`);
      finishWork(false, 'error');
    }
  };

  const abortWork = (actionId: string) => {
    if (!work || work.actionId !== actionId) return;
    work.waitEndsAt = null;
    if (abortEndMs <= 0) {
      options.onProgress?.({ actionId, label: work.capability, state: 'failed' });
      finishWork(false);
      return;
    }
    work.abortEndsAt = options.now() + abortEndMs;
    schedule();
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
    const now = options.now();
    const times: number[] = [];
    const running = runningActionId(snapshot);
    if (running && work?.abortEndsAt == null) {
      const expiresAt = expires.get(running);
      if (expiresAt !== undefined) times.push(expiresAt);
    }
    for (const actionId of queuedActionIds(snapshot)) {
      const expiresAt = expires.get(actionId);
      if (expiresAt !== undefined) times.push(expiresAt);
    }
    if (work?.waitEndsAt !== null && work?.waitEndsAt !== undefined) times.push(work.waitEndsAt);
    if (work?.abortEndsAt !== null && work?.abortEndsAt !== undefined) times.push(work.abortEndsAt);
    if (times.length === 0) return undefined;
    const deadline = Math.min(...times);
    return deadline < now ? now : deadline;
  };

  const schedule = () => {
    if (closed) return;
    clearTimer();
    const deadline = nextDeadline();
    if (deadline === undefined) return;
    const delay = Math.max(0, deadline - options.now());
    timer = options.timers.setTimeout(() => {
      timer = undefined;
      onTimer();
    }, delay);
  };

  const onTimer = () => {
    if (closed) return;
    const now = options.now();
    send({ type: 'tick', now });
    if (work?.abortEndsAt !== null && work?.abortEndsAt !== undefined && now >= work.abortEndsAt) {
      const actionId = work.actionId;
      options.onProgress?.({ actionId, label: work.capability, state: 'failed' });
      finishWork(false);
      return;
    }
    if (work?.waitEndsAt !== null && work?.waitEndsAt !== undefined && now >= work.waitEndsAt) {
      const actionId = work.actionId;
      options.onProgress?.({ actionId, label: 'waiting', state: 'done' });
      finishWork(true);
      return;
    }
    schedule();
  };

  const pendingCapability = new Map<string, string>();
  const pendingArgs = new Map<string, unknown>();

  const clearLeftovers = () => {
    const file = recordFile(options.stateDir);
    if (!existsSync(file) && !existsSync(tempFile(options.stateDir))) return;
    try {
      if (existsSync(file)) {
        const parsed = leftoverSchema.safeParse(JSON.parse(readFileSync(file, 'utf8')) as unknown);
        if (!parsed.success) report('The running-work record is damaged and was cleared.');
      } else {
        report('The running-work record is damaged and was cleared.');
      }
    } catch {
      report('The running-work record is damaged and was cleared.');
    }
    try {
      deleteRecord();
    } catch (error) {
      report(`The running-work record could not be cleared: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  return {
    start() {
      if (closed) return;
      try {
        mkdirSync(options.stateDir, { recursive: true });
      } catch (error) {
        report(`The state folder could not be opened: ${error instanceof Error ? error.message : String(error)}`);
      }
      clearLeftovers();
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
      const capability = findCapability(act.capability);
      if (!capability) {
        emitResult(resultOf(act.actionId, false, 'unsupported'));
        return;
      }
      const checked = checkCapabilityArgs(capability, act.args);
      if (!checked.ok) {
        emitResult(resultOf(act.actionId, false, 'invalid'));
        return;
      }
      pendingCapability.set(act.actionId, capability.name);
      pendingArgs.set(act.actionId, checked.args);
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

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}
