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
import { clearCrashRecord, clearLeftovers, writeCrashRecord, type LeftoverTools } from './crash-record.ts';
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
  program?: string;
  packageFamily?: string;
  publisher?: string;
  path?: string;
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
export const TYPE_GROUP_SIZE = 40;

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

function folderPrefix(folder: string): string {
  const trimmed = folder.replace(/[\\/]+$/, '').replace(/\//g, '\\');
  return `${trimmed}\\`.toLowerCase();
}

function programInPackage(live: LiveFacts): boolean {
  if (!live.program || !live.programPath || !live.installLocation) return false;
  if (live.program !== 'Notepad.exe') return false;
  const programPath = live.programPath.replace(/\//g, '\\').toLowerCase();
  return programPath.startsWith(folderPrefix(live.installLocation)) && programPath.endsWith('\\notepad.exe');
}

function sameFacts(approved: Record<string, unknown>, live: LiveFacts, keys: string[]): boolean {
  return keys.every((key) => {
    const value = live[key as keyof LiveFacts];
    return typeof value === 'string' && value !== '' && textOf(approved, key) === value;
  });
}

function presentFacts(live: LiveFacts, keys: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of keys) {
    const value = live[key as keyof LiveFacts];
    if (typeof value === 'string' && value !== '') out[key] = value;
  }
  return out;
}

function presentApp(app: AppFacts): Record<string, string> {
  const out: Record<string, string> = {};
  if (app.program) out['program'] = app.program;
  if (app.packageFamily) out['packageFamily'] = app.packageFamily;
  if (app.publisher) out['publisher'] = app.publisher;
  return out;
}

function graphemesOf(text: string): string[] {
  return [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(text)].map((part) => part.segment);
}

export function noteGroups(text: string): string[] {
  const groups: string[] = [];
  const lines = text.split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    const suffix = index < lines.length - 1 ? '\n' : '';
    const parts = graphemesOf(line);
    if (parts.length <= TYPE_GROUP_SIZE) {
      if (line !== '' || suffix !== '') groups.push(`${line}${suffix}`);
      continue;
    }
    for (let at = 0; at < parts.length; at += TYPE_GROUP_SIZE) {
      const chunk = parts.slice(at, at + TYPE_GROUP_SIZE).join('');
      const last = at + TYPE_GROUP_SIZE >= parts.length;
      groups.push(`${chunk}${last ? suffix : ''}`);
    }
  }
  return groups;
}

export function createExecutor(options: ExecutorOptions): Executor {
  let snapshot: ExecutorSnapshot = startExecutor().snapshot;
  let timer: TimerHandle | undefined;
  let work: RunningWork | null = null;
  let closed = false;
  let halted = false;
  let haltCode: 'stopped' | 'expired' = 'stopped';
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

  const endDriver = () => {
    const current = driver;
    driver = undefined;
    try {
      current?.stop();
    } catch {
      // Stop still continues if the driver is already gone.
    }
    try {
      clearCrashRecord(options.stateDir);
    } catch {
      // A missing record must not block stop.
    }
  };

  const halt = (code: 'stopped' | 'expired') => {
    halted = true;
    haltCode = code;
    work?.abort.abort();
    endDriver();
  };

  const raceHalt = async <T>(promise: Promise<T>, signal: AbortSignal): Promise<T | undefined> => {
    if (halted || signal.aborted) return undefined;
    return await new Promise<T | undefined>((resolve, reject) => {
      const onHalt = () => resolve(undefined);
      signal.addEventListener('abort', onHalt, { once: true });
      promise.then(
        (value) => {
          signal.removeEventListener('abort', onHalt);
          resolve(halted || signal.aborted ? undefined : value);
        },
        (error: unknown) => {
          signal.removeEventListener('abort', onHalt);
          if (halted || signal.aborted) resolve(undefined);
          else reject(error instanceof Error ? error : new Error(String(error)));
        },
      );
    });
  };

  const finishWork = (ok: boolean, code?: string, detail?: string) => {
    const current = work;
    if (!current) return;
    work = null;
    if (detail !== undefined) details.set(current.actionId, detail);
    if (!ok || current.capability === 'desktop.check_note') endDriver();
    send({
      type: 'workEnded',
      actionId: current.actionId,
      ok,
      now: options.now(),
      ...(code !== undefined ? { code } : {}),
    });
    if (!work && !closed) halted = false;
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
        if (abort.signal.aborted || halted) finishWork(false);
        else if (outcome.ok) finishWork(true, undefined, outcome.detail);
        else finishWork(false, outcome.code ?? 'error', outcome.detail);
      })
      .catch((error: unknown) => {
        report(`Work failed: ${error instanceof Error ? error.message : String(error)}`);
        if (!work || work.actionId !== actionId) return;
        finishWork(false, abort.signal.aborted || halted ? undefined : 'error');
      });
  };

  const abortWork = (actionId: string) => {
    if (!work || work.actionId !== actionId) return;
    const expiresAt = expires.get(actionId);
    halt(expiresAt !== undefined && options.now() >= expiresAt ? 'expired' : 'stopped');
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
        halted = false;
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

  const haltOutcome = (): WorkOutcome => ({ ok: false, code: haltCode });

  const stoppedOrExpired = (actionId: string, signal: AbortSignal): boolean => {
    if (halted || signal.aborted) return true;
    const expiresAt = expires.get(actionId);
    return expiresAt !== undefined && options.now() >= expiresAt;
  };

  return {
    start() {
      if (closed) return;
      if (!options.leftoverTools) {
        options.onReady?.();
        return;
      }
      void clearLeftovers(options.stateDir, options.leftoverTools)
        .catch((error: unknown) => {
          report(`Leftover cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
        })
        .finally(() => {
          if (!closed) options.onReady?.();
        });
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
      const idle =
        work === null && runningActionId(snapshot) === null && queuedActionIds(snapshot).length === 0;
      halt('stopped');
      send({ type: 'stop' });
      if (idle) halted = false;
    },
    disconnect() {
      if (closed) return;
      halt('stopped');
      send({ type: 'disconnect' });
      for (const actionId of [...pendingCapability.keys(), ...pendingArgs.keys(), ...expires.keys()]) {
        if (work?.actionId === actionId) continue;
        forget(actionId);
      }
    },
    close() {
      halt('stopped');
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
    if (stoppedOrExpired(input.actionId, input.signal)) return haltOutcome();
    if (input.capability === 'desktop.create_note' || input.capability === 'desktop.open_note') {
      if (driver) endDriver();
    }

    if (input.capability === 'desktop.create_note') {
      let file: string;
      try {
        file = createNoteFile(noteDir, name);
      } catch (error) {
        const message = error instanceof Error ? error.message : '';
        return { ok: false, code: 'error', detail: /exist/i.test(message) ? 'already_exists' : 'name_not_allowed' };
      }
      if (stoppedOrExpired(input.actionId, input.signal)) return haltOutcome();
      const app = options.lookupApp ? await raceHalt(options.lookupApp(), input.signal) : undefined;
      if (stoppedOrExpired(input.actionId, input.signal)) return haltOutcome();
      if (!app) return { ok: false, code: 'error', detail: 'Notepad could not be found.' };
      options.onObserve?.('app', { actionId: input.actionId, ...presentApp(app) });
      return { ok: true, detail: file };
    }

    if (input.capability === 'desktop.open_note') {
      let file: string;
      try {
        file = notePath(noteDir, name);
      } catch {
        return { ok: false, code: 'error', detail: 'name_not_allowed' };
      }
      const opened = options.openNote ? await raceHalt(options.openNote(file), input.signal) : undefined;
      if (stoppedOrExpired(input.actionId, input.signal)) return haltOutcome();
      if (!opened) return { ok: false, code: 'error', detail: 'The note could not be opened.' };
      if ('tab' in opened) {
        return {
          ok: false,
          code: 'error',
          detail: 'The note opened as a tab in an existing window. Turn off Notepad tabs in Settings.',
        };
      }
      options.reader?.bind?.(opened.windowId);
      driver = options.createDriver?.();
      if (!driver) return { ok: false, code: 'error', detail: 'The driver is missing.' };
      const started = await raceHalt(
        driver.start({ pid: opened.pid, windowId: opened.windowId }).then(() => true),
        input.signal,
      );
      if (started !== true || stoppedOrExpired(input.actionId, input.signal)) {
        endDriver();
        return haltOutcome();
      }
      const pid = driver.pid();
      const startTime = driver.startTime();
      if (pid === undefined || startTime === undefined) {
        endDriver();
        return { ok: false, code: 'error', detail: 'The driver process could not be identified.' };
      }
      writeCrashRecord(options.stateDir, {
        actionIds: [input.actionId],
        pid,
        program: driver.program(),
        startTime,
      });
      const live = await readLive();
      if (stoppedOrExpired(input.actionId, input.signal)) return haltOutcome();
      if (!live) return { ok: false, code: 'error', detail: 'The reader did not answer in 500 ms.' };
      if (live.tab) {
        return {
          ok: false,
          code: 'error',
          detail: 'The note opened as a tab in an existing window. Turn off Notepad tabs in Settings.',
        };
      }
      if (!sameFacts(args, live, ['program', 'packageFamily', 'publisher']) || !programInPackage(live)) {
        return { ok: false, code: 'error', detail: 'window_changed' };
      }
      options.onObserve?.('window', {
        actionId: input.actionId,
        ...presentFacts(live, [
          'program',
          'packageFamily',
          'publisher',
          'window',
          'windowClass',
          'windowTitle',
          'controlType',
          'controlName',
          'controlClass',
        ]),
      });
      return { ok: true };
    }

    const live = await readLive();
    if (stoppedOrExpired(input.actionId, input.signal)) return haltOutcome();
    if (!live) return { ok: false, code: 'error', detail: 'The reader did not answer in 500 ms.' };
    const needed = ['window', 'controlType', 'controlClass', 'packageFamily', 'publisher', 'program'];
    if (!sameFacts(args, live, needed) || !programInPackage(live)) {
      return { ok: false, code: 'error', detail: 'window_changed' };
    }
    if (input.capability !== 'desktop.check_note') {
      if (!live.windowTitle || !titleOk(name, live.windowTitle, true)) {
        return { ok: false, code: 'error', detail: 'window_changed' };
      }
    }

    if (input.capability === 'desktop.type_note') {
      if (!driver || driver.gone()) return { ok: false, code: 'error', detail: 'The driver is not running.' };
      for (const group of noteGroups(textOf(args, 'text'))) {
        if (stoppedOrExpired(input.actionId, input.signal)) return haltOutcome();
        const again = await readLive();
        if (stoppedOrExpired(input.actionId, input.signal)) return haltOutcome();
        if (!again) return { ok: false, code: 'error', detail: 'The reader did not answer in 500 ms.' };
        if (
          !sameFacts(args, again, needed) ||
          !programInPackage(again) ||
          !again.windowTitle ||
          !titleOk(name, again.windowTitle, true)
        ) {
          return { ok: false, code: 'error', detail: 'window_changed' };
        }
        const typed = await raceHalt(
          driver.runSteps([{ tool: 'type_text', args: { text: group } }]).then(() => true),
          input.signal,
        );
        if (typed !== true || stoppedOrExpired(input.actionId, input.signal)) return haltOutcome();
      }
      return { ok: true };
    }
    if (input.capability === 'desktop.save_note') {
      if (!driver || driver.gone()) return { ok: false, code: 'error', detail: 'The driver is not running.' };
      if (stoppedOrExpired(input.actionId, input.signal)) return haltOutcome();
      const saved = await raceHalt(driver.pressKey('ctrl+s').then(() => true), input.signal);
      if (saved !== true || stoppedOrExpired(input.actionId, input.signal)) return haltOutcome();
      return { ok: true };
    }
    if (input.capability === 'desktop.check_note') {
      const expected = textOf(args, 'text');
      const deadline = Date.now() + CHECK_MS;
      let current = live;
      for (;;) {
        if (stoppedOrExpired(input.actionId, input.signal)) return haltOutcome();
        if (!sameFacts(args, current, needed) || !programInPackage(current)) {
          return { ok: false, code: 'error', detail: 'window_changed' };
        }
        let fileText = '';
        try {
          fileText = readFileSync(notePath(noteDir, name), 'utf8');
        } catch {
          fileText = '';
        }
        const titleReady = Boolean(current.windowTitle && titleOk(name, current.windowTitle, false));
        if (titleReady && fileText === expected && current.text === expected) return { ok: true, detail: 'yes' };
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
      const reading = options.reader.read(READ_MS);
      if (!work) return await reading;
      return await raceHalt(reading, work.abort.signal);
    } catch {
      return undefined;
    }
  }
}
