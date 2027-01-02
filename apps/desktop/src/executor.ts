// Runs the shared body-kit executor machine. The caller supplies the clock and timers.
import {
  queuedActionIds,
  runningActionId,
  startExecutor,
  transitionExecutor,
  type ExecutorEffect,
  type ExecutorSnapshot,
} from 'body-kit';
import { readFileSync } from 'node:fs';
import { checkDesktopArgs, findDesktopCapability } from './capabilities.ts';
import { clearLeftovers, type LeftoverTools } from './crash-record.ts';
import type { Driver } from './fake-driver.ts';
import type { LiveFacts, Reader } from './fake-reader.ts';
import { createNoteFile, notePath } from './note-path.ts';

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

export type AppFacts = {
  program: string;
  packageFamily: string;
  publisher: string;
};

export type OpenedNote = { pid: number; windowId: number } | { tab: true };

export type ExecutorOptions = {
  stateDir: string;
  now: () => number;
  timers: ExecutorTimers;
  runWork?: WorkRunner;
  noteDir?: string;
  reader?: Reader;
  createDriver?: () => Driver;
  lookupApp?: () => Promise<AppFacts>;
  openNote?: (file: string) => Promise<OpenedNote>;
  leftoverTools?: LeftoverTools;
  onObserve?: (sensor: 'app' | 'window', data: Record<string, unknown>) => void;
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

const READ_MS = 500;
const CHECK_MS = 2_000;

function asRecord(args: unknown): Record<string, unknown> {
  return args !== null && typeof args === 'object' && !Array.isArray(args) ? (args as Record<string, unknown>) : {};
}

function textOf(args: Record<string, unknown>, key: string): string {
  return typeof args[key] === 'string' ? args[key] : '';
}

function titleOk(name: string, title: string, allowStar: boolean): boolean {
  const plain = `${name}.txt - Notepad`;
  return title === plain || (allowStar && title === `*${plain}`);
}

function programInPackage(live: LiveFacts): boolean {
  const folder = live.programPath.toLowerCase();
  return (
    live.program === 'Notepad.exe' &&
    folder.includes(live.packageFamily.toLowerCase()) &&
    folder.endsWith('notepad.exe')
  );
}

function sameFacts(approved: Record<string, unknown>, live: LiveFacts, keys: string[]): boolean {
  return keys.every((key) => textOf(approved, key) === String(live[key as keyof LiveFacts] ?? ''));
}

export function createExecutor(options: ExecutorOptions): Executor {
  let snapshot: ExecutorSnapshot = startExecutor().snapshot;
  let timer: TimerHandle | undefined;
  let work: RunningWork | null = null;
  let closed = false;
  let driver: Driver | undefined;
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
    if (detail !== undefined) details.set(current.actionId, detail);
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
    const runner = options.runWork ?? ((input) => runNoteWork(input));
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
            detail,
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
      if (options.leftoverTools) clearLeftovers(options.stateDir, options.leftoverTools);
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
      if (!options.runWork) {
        const capability = findDesktopCapability(act.capability);
        if (!capability) {
          emitResult(resultOf(act.actionId, false, 'unsupported'));
          return;
        }
        const checked = checkDesktopArgs(capability, act.args);
        if (!checked.ok) {
          emitResult(resultOf(act.actionId, false, 'invalid'));
          return;
        }
      }
      pendingCapability.set(act.actionId, act.capability);
      pendingArgs.set(act.actionId, act.args);
      expires.set(act.actionId, act.expiresAt);
      send({ type: 'act', actionId: act.actionId, expiresAt: act.expiresAt, now: options.now() });
    },
    stop() {
      if (closed) return;
      try {
        driver?.stop();
      } catch {
        // Stop still continues if the driver is already gone.
      }
      try {
        options.reader?.stop();
      } catch {
        // Stop never waits for the reader.
      }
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

  async function runNoteWork(input: {
    actionId: string;
    capability: string;
    args: unknown;
    signal: AbortSignal;
  }): Promise<WorkOutcome> {
    const args = asRecord(input.args);
    const name = textOf(args, 'name');
    const noteDir = options.noteDir;
    if (!noteDir) return { ok: false, code: 'error', detail: 'NOTE_DIR is missing.' };

    if (input.capability === 'desktop.create_note') {
      const file = createNoteFile(noteDir, name);
      const app = options.lookupApp ? await options.lookupApp() : undefined;
      if (!app) return { ok: false, code: 'error', detail: 'Notepad could not be found.' };
      options.onObserve?.('app', { actionId: input.actionId, ...app });
      return { ok: true, detail: file };
    }

    if (input.capability === 'desktop.open_note') {
      const file = notePath(noteDir, name);
      const opened = options.openNote ? await options.openNote(file) : undefined;
      if (!opened) return { ok: false, code: 'error', detail: 'The note could not be opened.' };
      if ('tab' in opened) {
        return {
          ok: false,
          code: 'error',
          detail: 'The note opened as a tab in an existing window. Turn off Notepad tabs in Settings.',
        };
      }
      driver = options.createDriver?.();
      if (!driver) return { ok: false, code: 'error', detail: 'The driver is missing.' };
      await driver.start({ pid: opened.pid, windowId: opened.windowId });
      const live = await readLive();
      if (!live) return { ok: false, code: 'error', detail: 'The reader did not answer in 500 ms.' };
      if (live.tab) {
        return {
          ok: false,
          code: 'error',
          detail: 'The note opened as a tab in an existing window. Turn off Notepad tabs in Settings.',
        };
      }
      if (!sameFacts(args, live, ['program', 'packageFamily', 'publisher']) || !programInPackage(live)) {
        return { ok: false, code: 'error', detail: 'The live Notepad facts do not match.' };
      }
      options.onObserve?.('window', {
        actionId: input.actionId,
        program: live.program,
        packageFamily: live.packageFamily,
        publisher: live.publisher,
        window: live.window,
        windowClass: live.windowClass,
        windowTitle: live.windowTitle,
        controlType: live.controlType,
        controlName: live.controlName,
        controlClass: live.controlClass,
      });
      return { ok: true };
    }

    const live = await readLive();
    if (!live) return { ok: false, code: 'error', detail: 'The reader did not answer in 500 ms.' };
    if (input.signal.aborted) return { ok: false, code: 'stopped' };
    const needed = ['window', 'controlType', 'controlClass', 'packageFamily', 'publisher', 'program'];
    if (!sameFacts(args, live, needed) || !programInPackage(live)) {
      return { ok: false, code: 'error', detail: 'The live window does not match the approved facts.' };
    }
    const allowStar = input.capability !== 'desktop.check_note';
    if (!titleOk(name, live.windowTitle, allowStar)) {
      return { ok: false, code: 'error', detail: 'The window title does not match the note.' };
    }

    if (input.capability === 'desktop.type_note') {
      if (!driver || driver.gone()) return { ok: false, code: 'error', detail: 'The driver is not running.' };
      await driver.typeText(textOf(args, 'text'));
      return { ok: true };
    }
    if (input.capability === 'desktop.save_note') {
      if (!driver || driver.gone()) return { ok: false, code: 'error', detail: 'The driver is not running.' };
      await driver.pressKey('ctrl+s');
      return { ok: true };
    }
    if (input.capability === 'desktop.check_note') {
      const expected = textOf(args, 'text');
      const deadline = Date.now() + CHECK_MS;
      let current = live;
      for (;;) {
        let fileText = '';
        try {
          fileText = readFileSync(notePath(noteDir, name), 'utf8');
        } catch {
          fileText = '';
        }
        if (fileText === expected && current.text === expected) return { ok: true, detail: 'yes' };
        if (Date.now() >= deadline) return { ok: true, detail: 'no' };
        await new Promise((resolve) => setTimeout(resolve, 50));
        const again = await readLive();
        if (!again) return { ok: true, detail: 'no' };
        current = again;
      }
    }
    return { ok: false, code: 'unsupported' };
  }

  async function readLive(): Promise<LiveFacts | undefined> {
    if (!options.reader) return undefined;
    try {
      return await options.reader.read(READ_MS);
    } catch {
      return undefined;
    }
  }
}
