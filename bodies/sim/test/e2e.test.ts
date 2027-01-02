import { afterEach, describe, expect, it } from 'vitest';
import {
  HOUR_MS,
  STOP_LIMIT_MS,
  brainClockOffset,
  closeHarness,
  failingLog,
  logHas,
  memoryLog,
  ranAction,
  readRecord,
  recordingLog,
  spawnBrain,
  startFakeBrainWithoutClock,
  startTestBrain,
  startTestSim,
  tempDir,
  watchBrain,
  writeBrainNumber,
} from './harness.ts';

const BODY = 'sim-1';
const BODY_B = 'sim-2';

afterEach(async () => {
  await closeHarness();
});

async function connectedPair(options?: {
  switches?: Parameters<typeof startTestSim>[0]['switches'];
  monoMs?: () => number;
}) {
  const log = recordingLog();
  const brain = await startTestBrain({ wrapLog: log.wrapLog.bind(log) });
  const watch = watchBrain(brain);
  const sim = startTestSim({
    url: `ws://127.0.0.1:${brain.port}`,
    bodyId: BODY,
    ...(options?.switches !== undefined ? { switches: options.switches } : {}),
    ...(options?.monoMs !== undefined ? { monoMs: options.monoMs } : {}),
  });
  await watch.wait(() => watch.connected(BODY), `connect ${BODY}`);
  return { brain, watch, sim, log };
}

describe('phase 0 done when', () => {
  it('The fake body connects, receives an action and returns a result.', async () => {
    const { brain, watch, sim, log } = await connectedPair();
    const pending = brain.request(brain.startRun(), BODY, 'sim.echo', { text: 'hello' }, Date.now() + 10_000);
    await watch.wait(() => watch.finished(pending.actionId) !== undefined, 'echo finished');
    await expect(pending.outcome).resolves.toMatchObject({ outcome: 'succeeded' });
    expect(ranAction(sim, pending.actionId)).toBe(true);
    expect(logHas(log.entries, 'sent', pending.actionId)).toBe(true);
    expect(logHas(log.entries, 'succeeded', pending.actionId)).toBe(true);
  });

  it('An expired action is refused, and stop clears the queue.', async () => {
    const { brain, watch, sim, log } = await connectedPair();
    const expired = brain.request(brain.startRun(), BODY, 'sim.echo', { text: 'late' }, Date.now() - 1);
    await expect(expired.outcome).resolves.toMatchObject({ outcome: 'expired' });
    expect(ranAction(sim, expired.actionId)).toBe(false);
    expect(logHas(log.entries, 'expired', expired.actionId)).toBe(true);

    const runId = brain.startRun();
    const running = brain.request(runId, BODY, 'sim.wait', { ms: 8_000 }, Date.now() + 15_000);
    await sim.wait(
      () => ranAction(sim, running.actionId) && readRecord(sim.stateDir)?.actionId === running.actionId,
      'wait running',
    );
    const queued = brain.request(runId, BODY, 'sim.echo', { text: 'queued' }, Date.now() + 250);
    await watch.wait(
      () => watch.events.some((item) => item.name === 'actionSent' && (item.event as { actionId: string }).actionId === queued.actionId),
      'queued sent',
    );
    await watch.wait(() => watch.finished(queued.actionId) !== undefined, 'queued expired');
    await expect(queued.outcome).resolves.toMatchObject({ outcome: 'expired' });
    expect(readRecord(sim.stateDir)?.actionId).toBe(running.actionId);
    expect(sim.printed.includes(`action ${queued.actionId} ok`)).toBe(false);
    expect(logHas(log.entries, 'expired', queued.actionId)).toBe(true);

    const queuedStop = brain.request(runId, BODY, 'sim.wait', { ms: 8_000 }, Date.now() + 15_000);
    await watch.wait(
      () =>
        watch.events.some((item) => item.name === 'actionSent' && (item.event as { actionId: string }).actionId === queuedStop.actionId),
      'second queued',
    );
    brain.stop();
    await watch.wait(() => watch.finished(running.actionId) !== undefined, 'running stopped');
    await expect(running.outcome).resolves.toMatchObject({ outcome: 'stopped' });
    await expect(queuedStop.outcome).resolves.toMatchObject({ outcome: 'stopped' });
    expect(sim.printed.includes(`action ${queuedStop.actionId} ok`)).toBe(false);
    expect(logHas(log.entries, 'stopped', running.actionId)).toBe(true);
    expect(logHas(log.entries, 'stop_requested')).toBe(true);
  });

  it('The fake body can send progress, and a flood of it does not delay stop or a result.', async () => {
    const log = memoryLog();
    const brain = await startTestBrain({ wrapLog: () => log.wrapLog() });
    const watch = watchBrain(brain);
    const flood = startTestSim({
      url: `ws://127.0.0.1:${brain.port}`,
      bodyId: BODY,
      switches: { floodProgress: true },
    });
    const other = startTestSim({ url: `ws://127.0.0.1:${brain.port}`, bodyId: BODY_B });
    await watch.wait(() => watch.connected(BODY) && watch.connected(BODY_B), 'both bodies');
    const wait = brain.request(brain.startRun(), BODY, 'sim.wait', { ms: 8_000 }, Date.now() + 15_000);
    await watch.wait(
      () =>
        watch.events.filter((item) => item.name === 'progressReported' && (item.event as { bodyId: string }).bodyId === BODY)
          .length >= 5,
      'progress flood',
    );
    const echoStarted = Date.now();
    const echo = brain.request(brain.startRun(), BODY_B, 'sim.echo', { text: 'during-flood' }, Date.now() + 10_000);
    await watch.wait(() => watch.finished(echo.actionId) !== undefined, 'second body result');
    expect(Date.now() - echoStarted).toBeLessThan(STOP_LIMIT_MS);
    await expect(echo.outcome).resolves.toMatchObject({ outcome: 'succeeded' });
    expect(ranAction(other, echo.actionId)).toBe(true);
    expect(logHas(log.entries, 'succeeded', echo.actionId)).toBe(true);

    const stopStarted = Date.now();
    brain.stop();
    await watch.wait(() => watch.finished(wait.actionId) !== undefined, 'flood stop');
    expect(Date.now() - stopStarted).toBeLessThan(STOP_LIMIT_MS);
    await expect(wait.outcome).resolves.toMatchObject({ outcome: 'stopped' });
    expect(ranAction(flood, wait.actionId)).toBe(true);
    expect(logHas(log.entries, 'stopped', wait.actionId)).toBe(true);
  });

  it('An action that no permission rule allows is refused and logged.', async () => {
    const { brain, sim, log } = await connectedPair();
    const pending = brain.request(brain.startRun(), BODY, 'sim.unlisted', {}, Date.now() + 10_000);
    await expect(pending.outcome).resolves.toMatchObject({ outcome: 'refused', code: 'no_policy' });
    expect(ranAction(sim, pending.actionId)).toBe(false);
    expect(logHas(log.entries, 'refused', pending.actionId)).toBe(true);
  });

  it('After a stop, the stopped task cannot send another action, and a body that does not confirm in time gets nothing until it reconnects.', async () => {
    const log = recordingLog();
    const brain = await startTestBrain({ wrapLog: log.wrapLog.bind(log) });
    const watch = watchBrain(brain);
    const confirmer = startTestSim({ url: `ws://127.0.0.1:${brain.port}`, bodyId: BODY });
    await watch.wait(() => watch.connected(BODY), 'confirmer');
    const runId = brain.startRun();
    const first = brain.request(runId, BODY, 'sim.wait', { ms: 8_000 }, Date.now() + 15_000);
    await confirmer.wait(() => ranAction(confirmer, first.actionId), 'first wait');
    brain.stop();
    await watch.wait(() => watch.finished(first.actionId) !== undefined, 'confirmed stop');
    await expect(first.outcome).resolves.toMatchObject({ outcome: 'stopped' });
    const again = brain.request(runId, BODY, 'sim.echo', { text: 'again' }, Date.now() + 10_000);
    await expect(again.outcome).resolves.toMatchObject({ outcome: 'refused', code: 'run_ended' });
    expect(ranAction(confirmer, again.actionId)).toBe(false);
    expect(logHas(log.entries, 'refused', again.actionId)).toBe(true);

    const stuck = startTestSim({
      url: `ws://127.0.0.1:${brain.port}`,
      bodyId: BODY_B,
      switches: { withholdResult: true },
    });
    await watch.wait(() => watch.connected(BODY_B), 'stuck body');
    const hanging = brain.request(brain.startRun(), BODY_B, 'sim.wait', { ms: 8_000 }, Date.now() + 15_000);
    await stuck.wait(() => ranAction(stuck, hanging.actionId), 'stuck wait');
    brain.stop();
    await watch.wait(() => watch.finished(hanging.actionId) !== undefined, 'unconfirmed stop');
    await expect(hanging.outcome).resolves.toMatchObject({ outcome: 'unknown' });
    const blocked = brain.request(brain.startRun(), BODY_B, 'sim.echo', { text: 'nope' }, Date.now() + 10_000);
    await expect(blocked.outcome).resolves.toMatchObject({ outcome: 'refused', code: 'body_not_open' });
    expect(ranAction(stuck, blocked.actionId)).toBe(false);
    expect(logHas(log.entries, 'unknown', hanging.actionId)).toBe(true);

    await stuck.client.close();
    const replacement = startTestSim({ url: `ws://127.0.0.1:${brain.port}`, bodyId: BODY_B });
    await watch.wait(
      () => watch.events.filter((item) => item.name === 'bodyConnected' && (item.event as { bodyId: string }).bodyId === BODY_B).length >= 2,
      'reconnect',
    );
    const next = brain.request(brain.startRun(), BODY_B, 'sim.echo', { text: 'after' }, Date.now() + 10_000);
    await watch.wait(() => watch.finished(next.actionId) !== undefined, 'after reconnect');
    await expect(next.outcome).resolves.toMatchObject({ outcome: 'succeeded' });
    expect(ranAction(replacement, next.actionId)).toBe(true);
  });

  it('stop still reaches every body while log writes are failing.', async () => {
    const log = failingLog();
    const brain = await startTestBrain({ wrapLog: log.wrapLog.bind(log) });
    const watch = watchBrain(brain);
    const first = startTestSim({ url: `ws://127.0.0.1:${brain.port}`, bodyId: BODY });
    const second = startTestSim({ url: `ws://127.0.0.1:${brain.port}`, bodyId: BODY_B });
    await watch.wait(() => watch.connected(BODY) && watch.connected(BODY_B), 'both bodies');
    const waitA = brain.request(brain.startRun(), BODY, 'sim.wait', { ms: 8_000 }, Date.now() + 15_000);
    const waitB = brain.request(brain.startRun(), BODY_B, 'sim.wait', { ms: 8_000 }, Date.now() + 15_000);
    await first.wait(() => ranAction(first, waitA.actionId), 'first running');
    await second.wait(() => ranAction(second, waitB.actionId), 'second running');
    log.fail();
    brain.stop();
    await first.wait(() => first.printed.includes('stop'), 'first stop');
    await second.wait(() => second.printed.includes('stop'), 'second stop');
    await expect(waitA.outcome).resolves.toMatchObject({ outcome: 'stopped' });
    await expect(waitB.outcome).resolves.toMatchObject({ outcome: 'stopped' });
  });

  it('A second brain refuses to start on the same data folder.', async () => {
    const dir = tempDir('brain-lock-');
    const first = spawnBrain(dir);
    await first.wait(() => /Listening on 127\.0\.0\.1:(\d+)/.test(first.stdout()), 'first listen');
    const port = Number(/Listening on 127\.0\.0\.1:(\d+)/.exec(first.stdout())?.[1]);
    const second = spawnBrain(dir);
    const result = await second.exited;
    expect(result.code).toBe(1);
    expect(`${second.stdout()}${second.stderr()}`).toMatch(/already using the data folder/);
    const sim = startTestSim({ url: `ws://127.0.0.1:${port}`, bodyId: BODY });
    await sim.wait(() => sim.printed.includes('connect'), 'sim connect');
  });

  it('The fake body refuses a brain with a lower number than the last one it accepted.', async () => {
    const log = recordingLog();
    const brain = await startTestBrain({ wrapLog: log.wrapLog.bind(log) });
    const watch = watchBrain(brain);
    const stateDir = tempDir('sim-number-');
    writeBrainNumber(stateDir, '5\n');
    const sim = startTestSim({ url: `ws://127.0.0.1:${brain.port}`, bodyId: BODY, stateDir });
    await sim.wait(() => sim.printed.some((line) => /lower than the last accepted/i.test(line)), 'lower number');
    expect(watch.connected(BODY)).toBe(false);
    expect(sim.printed.includes('connect')).toBe(false);
  });

  it('The fake body refuses actions until it has measured its clock difference, and expiry still works when its clock is an hour wrong.', async () => {
    const fake = await startFakeBrainWithoutClock();
    const earlySim = startTestSim({ url: fake.url, bodyId: BODY });
    await fake.wait(() => fake.received.some((text) => text.includes('"hello"')), 'hello before clock');
    fake.send({
      t: 'act',
      actionId: 'early-1',
      capability: 'sim.echo',
      args: { text: 'nope' },
      expiresAt: Date.now() + 10_000,
    });
    await fake.wait(() => fake.received.some((text) => text.includes('clock not measured')), 'clock refusal');
    const refusal = fake.received
      .map((text) => JSON.parse(text) as { t: string; actionId?: string; ok?: boolean; code?: string; detail?: string })
      .find((item) => item.t === 'result');
    expect(refusal).toMatchObject({ t: 'result', actionId: 'early-1', ok: false, code: 'error', detail: 'clock not measured' });
    expect(ranAction(earlySim, 'early-1')).toBe(false);
    await earlySim.client.close();
    await fake.close();

    for (const offsetMs of [HOUR_MS, -HOUR_MS]) {
      const clock = brainClockOffset(offsetMs);
      const log = recordingLog();
      const brain = await startTestBrain({ clock, wrapLog: log.wrapLog.bind(log) });
      const watch = watchBrain(brain);
      const sim = startTestSim({ url: `ws://127.0.0.1:${brain.port}`, bodyId: BODY });
      await watch.wait(() => watch.connected(BODY), `clock body ${offsetMs}`);

      const live = brain.request(brain.startRun(), BODY, 'sim.echo', { text: 'live' }, clock.now() + 10_000);
      await watch.wait(() => watch.finished(live.actionId) !== undefined, `live echo ${offsetMs}`);
      await expect(live.outcome).resolves.toMatchObject({ outcome: 'succeeded' });
      expect(ranAction(sim, live.actionId)).toBe(true);
      expect(logHas(log.entries, 'succeeded', live.actionId)).toBe(true);

      const runId = brain.startRun();
      const running = brain.request(runId, BODY, 'sim.wait', { ms: 8_000 }, clock.now() + 15_000);
      await sim.wait(() => ranAction(sim, running.actionId), `wait running ${offsetMs}`);
      const queued = brain.request(runId, BODY, 'sim.echo', { text: 'expire' }, clock.now() + 250);
      await watch.wait(() => watch.finished(queued.actionId) !== undefined, `queued expiry ${offsetMs}`);
      await expect(queued.outcome).resolves.toMatchObject({ outcome: 'expired' });
      expect(sim.printed.includes(`action ${queued.actionId} ok`)).toBe(false);
      expect(logHas(log.entries, 'expired', queued.actionId)).toBe(true);
      brain.stop();
      await watch.wait(() => watch.finished(running.actionId) !== undefined, `stop wait ${offsetMs}`);
      await brain.close();
      await sim.client.close();
    }
  });
});
