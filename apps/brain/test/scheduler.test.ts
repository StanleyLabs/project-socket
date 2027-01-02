import { describe, expect, it } from 'vitest';
import { createFakeModel } from '../src/models/fake-model.ts';
import { createScheduler } from '../src/models/scheduler.ts';

const request = { system: 'skills', user: 'make a note' };

describe('scheduler', () => {
  it('returns a fake reply unchanged', async () => {
    const model = createFakeModel('{"skill":"none"}');
    const scheduler = createScheduler(model);
    await expect(scheduler.complete({ role: 'doer', runId: 'run-1', request })).resolves.toBe('{"skill":"none"}');
    expect(model.calls).toEqual([request]);
  });

  it('never overlaps two calls', async () => {
    const model = createFakeModel('ok');
    model.hold();
    const scheduler = createScheduler(model);
    const first = scheduler.complete({ role: 'doer', runId: 'run-1', request });
    const second = scheduler.complete({ role: 'doer', runId: 'run-2', request: { system: 'skills', user: 'other' } });
    await Promise.resolve();
    expect(model.inFlight).toBe(1);
    expect(model.calls).toHaveLength(1);
    model.release();
    await expect(first).resolves.toBe('ok');
    await expect(second).resolves.toBe('ok');
    expect(model.maxInFlight).toBe(1);
    expect(model.calls).toHaveLength(2);
  });

  it('lets a Talker call cancel a Doer call and retries the Doer call', async () => {
    const model = createFakeModel((call) => (call.user === 'talk' ? 'spoken' : 'done'));
    model.hold();
    const scheduler = createScheduler(model);
    const doer = scheduler.complete({ role: 'doer', runId: 'run-1', request });
    await Promise.resolve();
    expect(model.inFlight).toBe(1);
    const talker = scheduler.complete({
      role: 'talker',
      runId: 'talk-1',
      request: { system: 'skills', user: 'talk' },
    });
    await Promise.resolve();
    model.release();
    await expect(talker).resolves.toBe('spoken');
    await expect(doer).resolves.toBe('done');
    expect(model.calls.map((call) => call.user)).toEqual(['make a note', 'talk', 'make a note']);
    expect(model.maxInFlight).toBe(1);
  });

  it('cancels a call on stop and does not retry it', async () => {
    const model = createFakeModel('ok');
    model.hold();
    const scheduler = createScheduler(model);
    const pending = scheduler.complete({ role: 'doer', runId: 'run-1', request });
    await Promise.resolve();
    scheduler.stop('run-1');
    await expect(pending).rejects.toThrow(/stopped/);
    expect(model.calls).toHaveLength(1);
    expect(model.inFlight).toBe(0);
  });
});
