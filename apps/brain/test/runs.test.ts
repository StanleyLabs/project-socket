import { describe, expect, it } from 'vitest';
import { createRuns } from '../src/actions/runs.ts';

const MANY = 10_000;

function started(runs: ReturnType<typeof createRuns>, count: number): string[] {
  const ids: string[] = [];
  for (let i = 0; i < count; i += 1) ids.push(runs.start());
  return ids;
}

describe('runs', () => {
  it('starts a run with a new random ID that is never reused', () => {
    const runs = createRuns();
    const first = runs.start();
    const second = runs.start();

    expect(first.length).toBeGreaterThan(0);
    expect(second.length).toBeGreaterThan(0);
    expect(first).not.toBe(second);
    expect(runs.isActive(first)).toBe(true);
    expect(runs.isActive(second)).toBe(true);

    const ids = new Set(started(runs, MANY));
    ids.add(first);
    ids.add(second);
    expect(ids.size).toBe(MANY + 2);
  });

  it('treats an unknown ID as ended, and never starts that ID again', () => {
    const runs = createRuns();
    const unknown = 'never-started';
    const startedId = runs.start();

    expect(runs.isActive(startedId)).toBe(true);
    expect(runs.isActive(unknown)).toBe(false);
    expect(runs.addAction(unknown, 'act-1', 'body-1')).toBe(false);
    expect(runs.end(unknown)).toEqual([]);
    expect(startedId).not.toBe(unknown);
    expect(runs.isActive(unknown)).toBe(false);
    expect(runs.isActive(startedId)).toBe(true);
  });

  it('refuses to add an action to a run that is not active', () => {
    const runs = createRuns();
    const runId = runs.start();
    expect(runs.addAction(runId, 'act-1', 'body-1')).toBe(true);

    expect(runs.end(runId)).toEqual([runId]);
    expect(runs.isActive(runId)).toBe(false);
    expect(runs.addAction(runId, 'act-2', 'body-1')).toBe(false);
    expect(runs.counts()).toEqual({ activeRuns: 0, openActions: 0 });
  });

  it('refuses a duplicate open action ID and ignores closing an unknown action', () => {
    const runs = createRuns();
    const first = runs.start();
    const second = runs.start();
    expect(runs.addAction(first, 'act-1', 'body-1')).toBe(true);
    expect(runs.addAction(second, 'act-1', 'body-2')).toBe(false);
    expect(runs.addAction(first, 'act-1', 'body-1')).toBe(false);

    runs.closeAction('missing');
    expect(runs.isActive(first)).toBe(true);
    expect(runs.counts()).toEqual({ activeRuns: 2, openActions: 1 });
  });

  it('keeps a run active after one of its actions is closed', () => {
    const runs = createRuns();
    const runId = runs.start();
    expect(runs.addAction(runId, 'act-1', 'body-1')).toBe(true);
    expect(runs.addAction(runId, 'act-2', 'body-1')).toBe(true);

    runs.closeAction('act-1');

    expect(runs.isActive(runId)).toBe(true);
    expect(runs.counts()).toEqual({ activeRuns: 1, openActions: 1 });
    expect(runs.addAction(runId, 'act-3', 'body-2')).toBe(true);
  });

  it('ends one run, returns its ID, and treats a second end as harmless', () => {
    const runs = createRuns();
    const keep = runs.start();
    const stop = runs.start();
    expect(runs.addAction(stop, 'act-1', 'body-1')).toBe(true);

    expect(runs.end(stop)).toEqual([stop]);
    expect(runs.isActive(stop)).toBe(false);
    expect(runs.isActive(keep)).toBe(true);
    expect(runs.end(stop)).toEqual([]);
    expect(runs.isActive(keep)).toBe(true);
    expect(runs.counts()).toEqual({ activeRuns: 1, openActions: 0 });
  });

  it('ends every run and returns the IDs it ended', () => {
    const runs = createRuns();
    const first = runs.start();
    const second = runs.start();
    expect(runs.addAction(first, 'act-1', 'body-1')).toBe(true);
    expect(runs.addAction(second, 'act-2', 'body-2')).toBe(true);

    const ended = runs.endAll();
    expect(ended.sort()).toEqual([first, second].sort());
    expect(runs.isActive(first)).toBe(false);
    expect(runs.isActive(second)).toBe(false);
    expect(runs.endAll()).toEqual([]);
    expect(runs.counts()).toEqual({ activeRuns: 0, openActions: 0 });
  });

  it('ends every run in one step that does not throw', () => {
    const runs = createRuns();
    const runId = runs.start();
    expect(runs.addAction(runId, 'act-1', 'body-1')).toBe(true);
    expect(() => runs.endAll()).not.toThrow();
    expect(runs.isActive(runId)).toBe(false);
    expect(() => runs.endAll()).not.toThrow();
    expect(runs.counts()).toEqual({ activeRuns: 0, openActions: 0 });
  });

  it('ends only the runs with an open action on the given body', () => {
    const runs = createRuns();
    const onA = runs.start();
    const onB = runs.start();
    const onBoth = runs.start();
    const idle = runs.start();
    expect(runs.addAction(onA, 'act-a', 'body-a')).toBe(true);
    expect(runs.addAction(onB, 'act-b', 'body-b')).toBe(true);
    expect(runs.addAction(onBoth, 'act-both-a', 'body-a')).toBe(true);
    expect(runs.addAction(onBoth, 'act-both-b', 'body-b')).toBe(true);

    const ended = runs.endOnBody('body-a');
    expect(ended.sort()).toEqual([onA, onBoth].sort());
    expect(runs.isActive(onA)).toBe(false);
    expect(runs.isActive(onBoth)).toBe(false);
    expect(runs.isActive(onB)).toBe(true);
    expect(runs.isActive(idle)).toBe(true);
    expect(runs.endOnBody('body-a')).toEqual([]);
    expect(runs.counts()).toEqual({ activeRuns: 2, openActions: 1 });
  });

  it('does not end a run after its last action on that body is closed', () => {
    const runs = createRuns();
    const runId = runs.start();
    expect(runs.addAction(runId, 'act-1', 'body-a')).toBe(true);
    runs.closeAction('act-1');

    expect(runs.endOnBody('body-a')).toEqual([]);
    expect(runs.isActive(runId)).toBe(true);
  });

  it('clears a disconnected body\'s open actions without ending its runs', () => {
    const runs = createRuns();
    const runId = runs.start();
    const other = runs.start();
    expect(runs.addAction(runId, 'act-1', 'body-a')).toBe(true);
    expect(runs.addAction(runId, 'act-2', 'body-b')).toBe(true);
    expect(runs.addAction(other, 'act-3', 'body-a')).toBe(true);

    runs.clearBody('body-a');

    expect(runs.isActive(runId)).toBe(true);
    expect(runs.isActive(other)).toBe(true);
    expect(runs.counts()).toEqual({ activeRuns: 2, openActions: 1 });
    expect(runs.endOnBody('body-a')).toEqual([]);
    expect(runs.isActive(runId)).toBe(true);
    expect(runs.isActive(other)).toBe(true);
    expect(runs.endOnBody('body-b')).toEqual([runId]);
  });

  it('leaves nothing in memory after 10,000 runs end one by one', () => {
    const runs = createRuns();
    for (let i = 0; i < MANY; i += 1) {
      const runId = runs.start();
      expect(runs.addAction(runId, `act-${i}`, 'body-1')).toBe(true);
      expect(runs.end(runId)).toEqual([runId]);
    }
    expect(runs.counts()).toEqual({ activeRuns: 0, openActions: 0 });
  });

  it('ends 10,000 active runs that all have open actions', () => {
    const runs = createRuns();
    const ids: string[] = [];
    for (let i = 0; i < MANY; i += 1) {
      const runId = runs.start();
      expect(runs.addAction(runId, `act-${i}`, `body-${i % 3}`)).toBe(true);
      ids.push(runId);
    }
    expect(runs.counts()).toEqual({ activeRuns: MANY, openActions: MANY });

    const ended = runs.endAll();
    expect(ended.sort()).toEqual([...ids].sort());
    expect(runs.counts()).toEqual({ activeRuns: 0, openActions: 0 });
    for (const runId of ids) expect(runs.isActive(runId)).toBe(false);
  });
});
