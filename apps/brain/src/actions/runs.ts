// Tracks which runs are still active. Plain data only: no I/O, timers, clock
// or events. Whoever starts a run must end it, because runs never end by
// themselves. The dispatcher and later the Doer do this.
import { randomUUID } from 'node:crypto';

export type RunCounts = {
  activeRuns: number;
  openActions: number;
};

export type Runs = {
  start(): string;
  isActive(runId: string): boolean;
  addAction(runId: string, actionId: string, bodyId: string): boolean;
  closeAction(actionId: string): void;
  end(runId: string): string[];
  endAll(): string[];
  endOnBody(bodyId: string): string[];
  clearBody(bodyId: string): void;
  counts(): RunCounts;
};

type OpenAction = {
  runId: string;
  bodyId: string;
};

type ActiveRun = {
  actions: Map<string, string>;
};

export function createRuns(): Runs {
  const active = new Map<string, ActiveRun>();
  const open = new Map<string, OpenAction>();

  const dropRun = (runId: string): boolean => {
    const run = active.get(runId);
    if (run === undefined) return false;
    for (const actionId of run.actions.keys()) open.delete(actionId);
    active.delete(runId);
    return true;
  };

  return {
    start() {
      let id = randomUUID();
      while (active.has(id)) id = randomUUID();
      active.set(id, { actions: new Map() });
      return id;
    },
    isActive(runId) {
      return active.has(runId);
    },
    addAction(runId, actionId, bodyId) {
      const run = active.get(runId);
      if (run === undefined || open.has(actionId)) return false;
      run.actions.set(actionId, bodyId);
      open.set(actionId, { runId, bodyId });
      return true;
    },
    closeAction(actionId) {
      const action = open.get(actionId);
      if (action === undefined) return;
      open.delete(actionId);
      active.get(action.runId)?.actions.delete(actionId);
    },
    end(runId) {
      return dropRun(runId) ? [runId] : [];
    },
    endAll() {
      const ended = [...active.keys()];
      active.clear();
      open.clear();
      return ended;
    },
    endOnBody(bodyId) {
      const ended: string[] = [];
      for (const [runId, run] of active) {
        for (const actionBody of run.actions.values()) {
          if (actionBody === bodyId) {
            ended.push(runId);
            break;
          }
        }
      }
      for (const runId of ended) dropRun(runId);
      return ended;
    },
    clearBody(bodyId) {
      const closing: string[] = [];
      for (const [actionId, action] of open) {
        if (action.bodyId === bodyId) closing.push(actionId);
      }
      for (const actionId of closing) {
        const action = open.get(actionId);
        if (action === undefined) continue;
        open.delete(actionId);
        active.get(action.runId)?.actions.delete(actionId);
      }
    },
    counts() {
      return { activeRuns: active.size, openActions: open.size };
    },
  };
}
