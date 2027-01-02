// Connects the data folder, log, policy, dispatcher and server.
// The returned object is the only public surface: no server, log or dispatcher.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createRuns } from './actions/runs.ts';
import {
  createDispatcher,
  type ActionResult,
  type BodyLink,
  type Dispatcher,
  type DispatcherLog,
  type RequestResult,
  type StopNotice,
} from './actions/dispatcher.ts';
import { createBrainClock, type BrainClock } from './clock.ts';
import { openDataFolder, type DataFolder } from './data-folder.ts';
import { createEventBus, type EventBus, type EventHandler } from './events/bus.ts';
import type { BrainEventName } from './events/events.ts';
import { openActionLog, type ActionLog } from './log/action-log.ts';
import { createFactStore } from './facts.ts';
import { loadPolicy } from './policy/cedar.ts';
import { runMakeNote, type MakeNoteResult } from './skills/make-note.ts';
import { startBodyServer, type BodyServer, type ServerTimers, type TimerHandle } from './server/server.ts';

export const TICK_MS = 100;
export const CLOSE_WAIT_MS = 600;
export const CLOSE_LIMIT_MS = 5_000;

const defaultPolicyPath = fileURLToPath(new URL('../policies/default.cedar', import.meta.url));

export type BrainTimers = ServerTimers;

export type CloseReport = {
  unsaved: number;
};

export type StartBrainOptions = {
  dataDir: string;
  port: number;
  policyPath?: string;
  clock?: BrainClock;
  timers?: BrainTimers;
  onWarning?: (message: string) => void;
  onError?: (error: unknown) => void;
  wrapLog?: (log: ActionLog) => DispatcherLog;
};

export type Brain = {
  readonly port: number;
  readonly brainNumber: number;
  startRun(): string;
  endRun(runId: string): void;
  request(runId: string, bodyId: string, capability: string, args: unknown, expiresAt: number): RequestResult;
  stop(notice?: StopNotice): void;
  subscribe<Name extends BrainEventName>(name: Name, handler: EventHandler<Name>): () => void;
  close(): Promise<CloseReport>;
  facts: ReturnType<typeof createFactStore>;
  makeNote(name: string, text: string): Promise<MakeNoteResult>;
};

const systemTimers: BrainTimers = {
  setTimeout(callback, ms) {
    return setTimeout(callback, ms);
  },
  clearTimeout(handle) {
    clearTimeout(handle as NodeJS.Timeout);
  },
};

function sleep(ms: number): { promise: Promise<void>; cancel: () => void } {
  let handle: NodeJS.Timeout | undefined;
  const promise = new Promise<void>((resolve) => {
    handle = setTimeout(resolve, ms);
  });
  return {
    promise,
    cancel() {
      if (handle !== undefined) clearTimeout(handle);
    },
  };
}

async function raceTimeout(work: Promise<unknown>, ms: number): Promise<void> {
  const timer = sleep(ms);
  try {
    await Promise.race([work, timer.promise]);
  } finally {
    timer.cancel();
  }
}

function refusedClosing(): RequestResult {
  const result: ActionResult = { outcome: 'refused', code: 'brain_closing', detail: 'brain_closing' };
  return { actionId: randomUUID(), outcome: Promise.resolve(result) };
}

/** Starts the brain. Port 0 picks a free port. */
export async function startBrain(options: StartBrainOptions): Promise<Brain> {
  const timers = options.timers ?? systemTimers;
  const report = (error: unknown) => {
    try {
      options.onError?.(error);
    } catch {
      // An error callback must not crash the brain.
    }
  };
  const warn = (message: string) => {
    try {
      options.onWarning?.(message);
    } catch (error) {
      report(error);
    }
  };

  let folder: DataFolder | undefined;
  let log: ActionLog | undefined;
  let bus: EventBus | undefined;
  let server: BodyServer | undefined;
  let dispatcher: Dispatcher | undefined;
  let tick: TimerHandle | undefined;
  let closing = false;
  let closed = false;

  const clearTick = () => {
    if (tick === undefined) return;
    timers.clearTimeout(tick);
    tick = undefined;
  };

  const undo = async () => {
    closed = true;
    clearTick();
    if (server) {
      try {
        await server.close();
      } catch (error) {
        report(error);
      }
      server = undefined;
    }
    if (bus) {
      try {
        bus.close();
      } catch (error) {
        report(error);
      }
      bus = undefined;
    }
    if (log) {
      try {
        log.close();
      } catch (error) {
        report(error);
      }
      log = undefined;
    }
    if (folder) {
      try {
        folder.close();
      } catch (error) {
        report(error);
      }
      folder = undefined;
    }
  };

  try {
    folder = openDataFolder(options.dataDir);
    const clock = options.clock ?? createBrainClock();
    log = openActionLog(folder, clock);
    const policy = loadPolicy(options.policyPath ?? defaultPolicyPath);
    if (policy.loadError !== null) {
      warn(`Permission policy is broken, so every action is blocked: ${policy.loadError}`);
    }

    const logForWrites: DispatcherLog = options.wrapLog ? options.wrapLog(log) : log;
    bus = createEventBus({
      onError: (error) => {
        report(error);
      },
    });
    const runs = createRuns();
    const facts = createFactStore({ runs, now: () => clock.now() });
    const bodies: BodyLink = {
      lookup(bodyId) {
        return server?.lookup(bodyId);
      },
      sendAct(bodyId, message) {
        return server?.sendAct(bodyId, message) ?? 'not_sent';
      },
      stopAll(reason) {
        return server?.stopAll(reason) ?? [];
      },
      stopBody(bodyId, reason) {
        return server?.stopBody(bodyId, reason) ?? [];
      },
    };
    dispatcher = createDispatcher({
      clock,
      log: logForWrites,
      bus,
      runs,
      policy,
      bodies,
      facts,
      onError: report,
    });

    const live = dispatcher;
    server = await startBodyServer({
      port: options.port,
      brainNumber: folder.brainNumber,
      clock,
      timers,
      log: {
        append(entry) {
          live.flush();
          return logForWrites.append(entry);
        },
      },
      bus,
      onError: report,
      onUserStop(notice) {
        live.stop({
          source: notice.damaged || notice.source === null ? 'unknown' : notice.source,
          requestedBy: notice.bodyId,
          damaged: notice.damaged,
        });
      },
      onResult(bodyId, message) {
        live.onResult(bodyId, message);
      },
      onHeld(bodyId) {
        live.onHeld(bodyId);
      },
      onDisconnect(bodyId) {
        live.onDisconnect(bodyId);
      },
      onObserve(bodyId, connectionId, sensor, data) {
        facts.accept({ bodyId, connectionId, sensor, data });
      },
    });

    const outcomes = new Set<Promise<ActionResult>>();
    const scheduleTick = () => {
      if (closed || closing) return;
      tick = timers.setTimeout(() => {
        tick = undefined;
        try {
          live.flush();
        } catch (error) {
          report(error);
        }
        try {
          live.checkOverdue();
        } catch (error) {
          report(error);
        }
        scheduleTick();
      }, TICK_MS);
    };
    scheduleTick();

    let closePromise: Promise<CloseReport> | undefined;

    const flushUntilStuck = () => {
      let previous = live.waitingCount();
      while (previous > 0) {
        try {
          live.flush();
        } catch (error) {
          report(error);
        }
        const next = live.waitingCount();
        if (next >= previous) return next;
        previous = next;
      }
      return 0;
    };

    const finishClose = async (): Promise<CloseReport> => {
      const deadline = Date.now() + CLOSE_LIMIT_MS;
      const remaining = () => Math.max(0, deadline - Date.now());
      clearTick();
      try {
        live.stop({ source: 'brain' });
      } catch (error) {
        report(error);
      }

      const waitMs = Math.min(CLOSE_WAIT_MS, remaining());
      if (outcomes.size > 0 && waitMs > 0) {
        await raceTimeout(Promise.allSettled([...outcomes]), waitMs);
      }

      if (server) {
        try {
          await raceTimeout(server.close(), remaining());
        } catch (error) {
          report(error);
        }
        server = undefined;
      }

      let unsaved = live.waitingCount();
      const flushDeadline = Date.now() + remaining();
      while (unsaved > 0 && Date.now() < flushDeadline) {
        const next = flushUntilStuck();
        if (next >= unsaved) {
          unsaved = next;
          break;
        }
        unsaved = next;
      }
      unsaved = live.waitingCount();

      if (bus) {
        try {
          bus.close();
        } catch (error) {
          report(error);
        }
        bus = undefined;
      }
      if (log) {
        try {
          log.close();
        } catch (error) {
          report(error);
        }
        log = undefined;
      }
      if (folder) {
        try {
          folder.close();
        } catch (error) {
          report(error);
        }
        folder = undefined;
      }
      closed = true;
      return { unsaved };
    };

    const brain: Brain = {
      port: server.port,
      brainNumber: folder.brainNumber,
      startRun() {
        return runs.start();
      },
      endRun(runId) {
        runs.end(runId);
        facts.forgetRun(runId);
      },
      request(runId, bodyId, capability, args, expiresAt) {
        if (closing || closed) return refusedClosing();
        const pending = live.request(runId, bodyId, capability, args, expiresAt);
        outcomes.add(pending.outcome);
        void pending.outcome.finally(() => {
          outcomes.delete(pending.outcome);
        });
        return pending;
      },
      stop(notice) {
        live.stop(notice);
      },
      subscribe(name, handler) {
        if (!bus) return () => {};
        return bus.subscribe(name, handler);
      },
      facts,
      makeNote(name, text) {
        return runMakeNote(
          {
            startRun: () => runs.start(),
            endRun: (runId) => {
              runs.end(runId);
              facts.forgetRun(runId);
            },
            request: (runId, bodyId, capability, args, expiresAt) => {
              if (closing || closed) return refusedClosing();
              const pending = live.request(runId, bodyId, capability, args, expiresAt);
              outcomes.add(pending.outcome);
              void pending.outcome.finally(() => {
                outcomes.delete(pending.outcome);
              });
              return pending;
            },
            facts,
            clock,
          },
          name,
          text,
        );
      },
      close() {
        if (closePromise) return closePromise;
        closing = true;
        closePromise = finishClose();
        return closePromise;
      },
    };
    return brain;
  } catch (error) {
    await undo();
    throw error;
  }
}
