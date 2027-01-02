import { existsSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  HOUR_MS,
  brainClockOffset,
  closeHarness,
  failingLog,
  killChild,
  logHas,
  openRawBody,
  ranAction,
  readLogRows,
  readRecord,
  waitForRecord,
  recordingLog,
  spawnBrainDriver,
  spawnSim,
  startTestBrain,
  startTestSim,
  tempDir,
  watchBrain,
  writeBrainNumber,
} from './harness.ts';
import { RECORD_NAME } from '../src/executor.ts';

const BODY = 'sim-1';
const BODY_B = 'sim-2';

afterEach(async () => {
  await closeHarness();
});

describe('phase 0 failure handling', () => {
  it('Body disconnects mid-action.', async () => {
    const log = recordingLog();
    const dir = tempDir('brain-');
    const brain = await startTestBrain({ dir, wrapLog: log.wrapLog.bind(log) });
    const watch = watchBrain(brain);
    const stateDir = tempDir('sim-proc-');
    const sim = spawnSim({ url: `ws://127.0.0.1:${brain.port}`, bodyId: BODY, stateDir });
    await watch.wait(() => watch.connected(BODY), 'process sim connect');
    const pending = brain.request(brain.startRun(), BODY, 'sim.wait', { ms: 20_000 }, Date.now() + 30_000);
    await sim.wait(() => sim.stdout().includes(`action ${pending.actionId}`), 'process sim ran');
    await waitForRecord(stateDir, pending.actionId);
    expect(existsSync(path.join(stateDir, RECORD_NAME))).toBe(true);
    killChild(sim.child);
    await sim.exited;
    await watch.wait(() => watch.finished(pending.actionId) !== undefined, 'disconnect unknown');
    await expect(pending.outcome).resolves.toMatchObject({ outcome: 'unknown' });
    expect(logHas(log.entries, 'unknown', pending.actionId)).toBe(true);

    const restarted = spawnSim({ url: `ws://127.0.0.1:${brain.port}`, bodyId: BODY, stateDir });
    await watch.wait(
      () => watch.events.filter((item) => item.name === 'bodyConnected' && (item.event as { bodyId: string }).bodyId === BODY).length >= 2,
      'process sim restart',
    );
    await restarted.wait(() => restarted.stdout().includes('connect'), 'restart printed connect');
    expect(existsSync(path.join(stateDir, RECORD_NAME))).toBe(false);
    const next = brain.request(brain.startRun(), BODY, 'sim.echo', { text: 'after-kill' }, Date.now() + 10_000);
    await watch.wait(() => watch.finished(next.actionId) !== undefined, 'after restart');
    await expect(next.outcome).resolves.toMatchObject({ outcome: 'succeeded' });
    expect(restarted.stdout().includes(`action ${pending.actionId}`)).toBe(false);
  });

  it('Result arrives twice.', async () => {
    const log = recordingLog();
    const brain = await startTestBrain({ wrapLog: log.wrapLog.bind(log) });
    const watch = watchBrain(brain);
    const sim = startTestSim({
      url: `ws://127.0.0.1:${brain.port}`,
      bodyId: BODY,
      switches: { duplicateResult: true },
    });
    await watch.wait(() => watch.connected(BODY), 'connect');
    const pending = brain.request(brain.startRun(), BODY, 'sim.echo', { text: 'once' }, Date.now() + 10_000);
    await watch.wait(() => watch.finished(pending.actionId) !== undefined, 'first result');
    await expect(pending.outcome).resolves.toMatchObject({ outcome: 'succeeded' });
    await log.wait(() => logHas(log.entries, 'duplicate_result', pending.actionId), 'duplicate logged');
    expect(sim.printed.filter((line) => line === `action ${pending.actionId}`)).toHaveLength(1);
    expect(log.entries.filter((entry) => entry.kind === 'succeeded' && entry.actionId === pending.actionId)).toHaveLength(1);
  });

  it('Result from the wrong body.', async () => {
    const log = recordingLog();
    const brain = await startTestBrain({ wrapLog: log.wrapLog.bind(log) });
    const watch = watchBrain(brain);
    const sim = startTestSim({ url: `ws://127.0.0.1:${brain.port}`, bodyId: BODY });
    await watch.wait(() => watch.connected(BODY), 'sim connect');
    const other = await openRawBody(brain.port, BODY_B);
    const pending = brain.request(brain.startRun(), BODY, 'sim.wait', { ms: 4_000 }, Date.now() + 10_000);
    await sim.wait(() => ranAction(sim, pending.actionId), 'sim running');
    other.send({ t: 'result', actionId: pending.actionId, ok: true });
    await log.wait(() => logHas(log.entries, 'wrong_body_result', pending.actionId), 'wrong body logged');
    expect(watch.finished(pending.actionId)).toBeUndefined();
    expect(readRecord(sim.stateDir)?.actionId).toBe(pending.actionId);
    brain.stop();
    await watch.wait(() => watch.finished(pending.actionId) !== undefined, 'stop after wrong body');
  });

  it('Action expires in transit.', async () => {
    const log = recordingLog();
    const brain = await startTestBrain({ wrapLog: log.wrapLog.bind(log) });
    const watch = watchBrain(brain);
    const sim = startTestSim({
      url: `ws://127.0.0.1:${brain.port}`,
      bodyId: BODY,
      switches: { delayMessageMs: 400 },
    });
    await watch.wait(() => watch.connected(BODY), 'connect');
    const pending = brain.request(brain.startRun(), BODY, 'sim.echo', { text: 'late' }, Date.now() + 80);
    await watch.wait(() => watch.finished(pending.actionId) !== undefined, 'expired in transit');
    await expect(pending.outcome).resolves.toMatchObject({ outcome: 'expired' });
    expect(sim.printed.includes(`action ${pending.actionId} ok`)).toBe(false);
    expect(logHas(log.entries, 'expired', pending.actionId)).toBe(true);
  });

  it("Body's clock is wrong.", async () => {
    for (const offsetMs of [HOUR_MS, -HOUR_MS]) {
      const clock = brainClockOffset(offsetMs);
      const log = recordingLog();
      const brain = await startTestBrain({ clock, wrapLog: log.wrapLog.bind(log) });
      const watch = watchBrain(brain);
      const sim = startTestSim({
        url: `ws://127.0.0.1:${brain.port}`,
        bodyId: BODY,
      });
      await watch.wait(() => watch.connected(BODY), `connect ${offsetMs}`);
      const live = brain.request(brain.startRun(), BODY, 'sim.echo', { text: 'ok' }, clock.now() + 10_000);
      await watch.wait(() => watch.finished(live.actionId) !== undefined, `live echo ${offsetMs}`);
      await expect(live.outcome).resolves.toMatchObject({ outcome: 'succeeded' });
      expect(ranAction(sim, live.actionId)).toBe(true);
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

  it('An old brain appears.', async () => {
    const brain = await startTestBrain();
    const watch = watchBrain(brain);
    const stateDir = tempDir('sim-number-');
    writeBrainNumber(stateDir, '5\n');
    const sim = startTestSim({ url: `ws://127.0.0.1:${brain.port}`, bodyId: BODY, stateDir });
    await sim.wait(() => sim.printed.some((line) => /lower than the last accepted/i.test(line)), 'lower number');
    expect(watch.connected(BODY)).toBe(false);
  });

  it('Message fails validation.', async () => {
    const log = recordingLog();
    const brain = await startTestBrain({ wrapLog: log.wrapLog.bind(log) });
    const raw = await openRawBody(brain.port, BODY);
    raw.send('{"t":"progress","actionId":"x"}');
    await log.wait(() => log.entries.some((entry) => entry.kind === 'invalid_message'), 'invalid logged');
    const invalid = log.entries.find((entry) => entry.kind === 'invalid_message');
    expect(invalid?.detail).toMatch(/paths=/);
    expect(invalid?.detail).toMatch(/size=/);
    expect(JSON.stringify(invalid)).not.toMatch(/hunter2|secret-content/);

    const bad = new WebSocket(`ws://127.0.0.1:${brain.port}`);
    const waiterClosed = new Promise<void>((resolve) => {
      bad.addEventListener('close', () => resolve());
    });
    await new Promise<void>((resolve, reject) => {
      bad.addEventListener('open', () => resolve());
      bad.addEventListener('error', () => reject(new Error('bad socket failed')));
    });
    bad.send(JSON.stringify({ t: 'ping', id: 1 }));
    await waiterClosed;
    expect(bad.readyState).toBe(WebSocket.CLOSED);
  });

  it('No policy allows the action.', async () => {
    const log = recordingLog();
    const brain = await startTestBrain({ wrapLog: log.wrapLog.bind(log) });
    const watch = watchBrain(brain);
    const sim = startTestSim({ url: `ws://127.0.0.1:${brain.port}`, bodyId: BODY });
    await watch.wait(() => watch.connected(BODY), 'connect');
    const pending = brain.request(brain.startRun(), BODY, 'sim.unlisted', {}, Date.now() + 10_000);
    await expect(pending.outcome).resolves.toMatchObject({ outcome: 'refused', code: 'no_policy' });
    expect(ranAction(sim, pending.actionId)).toBe(false);
    expect(logHas(log.entries, 'refused', pending.actionId)).toBe(true);
  });

  it('If a result is overdue, the brain stops that one body.', async () => {
    const log = recordingLog();
    const brain = await startTestBrain({ wrapLog: log.wrapLog.bind(log) });
    const watch = watchBrain(brain);
    const sim = startTestSim({
      url: `ws://127.0.0.1:${brain.port}`,
      bodyId: BODY,
      switches: { withholdResult: true },
    });
    await watch.wait(() => watch.connected(BODY), 'connect');
    const pending = brain.request(brain.startRun(), BODY, 'sim.echo', { text: 'hold' }, Date.now() + 150);
    await sim.wait(() => ranAction(sim, pending.actionId), 'ran');
    await watch.wait(() => watch.finished(pending.actionId) !== undefined, 'overdue', 5_000);
    await expect(pending.outcome).resolves.toMatchObject({ outcome: 'unknown' });
    expect(logHas(log.entries, 'unknown', pending.actionId)).toBe(true);
    expect(log.entries.some((entry) => entry.kind === 'stop_requested' && entry.bodyId === BODY)).toBe(true);
  });

  it('two sims where only one is overdue', async () => {
    const log = recordingLog();
    const brain = await startTestBrain({ wrapLog: log.wrapLog.bind(log) });
    const watch = watchBrain(brain);
    const overdue = startTestSim({
      url: `ws://127.0.0.1:${brain.port}`,
      bodyId: BODY,
      switches: { withholdResult: true },
    });
    const healthy = startTestSim({ url: `ws://127.0.0.1:${brain.port}`, bodyId: BODY_B });
    await watch.wait(() => watch.connected(BODY) && watch.connected(BODY_B), 'both');
    const healthyWait = brain.request(brain.startRun(), BODY_B, 'sim.wait', { ms: 3_000 }, Date.now() + 10_000);
    await healthy.wait(() => ranAction(healthy, healthyWait.actionId), 'healthy wait running');
    expect(readRecord(healthy.stateDir)?.actionId).toBe(healthyWait.actionId);
    const stuck = brain.request(brain.startRun(), BODY, 'sim.echo', { text: 'hold' }, Date.now() + 150);
    await overdue.wait(() => ranAction(overdue, stuck.actionId), 'overdue ran');
    expect(readRecord(healthy.stateDir)?.actionId).toBe(healthyWait.actionId);
    expect(watch.finished(healthyWait.actionId)).toBeUndefined();
    await watch.wait(() => watch.finished(stuck.actionId) !== undefined, 'overdue finished', 5_000);
    await expect(stuck.outcome).resolves.toMatchObject({ outcome: 'unknown' });
    expect(readRecord(healthy.stateDir)?.actionId).toBe(healthyWait.actionId);
    expect(watch.finished(healthyWait.actionId)).toBeUndefined();
    await watch.wait(() => watch.finished(healthyWait.actionId) !== undefined, 'healthy wait finished');
    await expect(healthyWait.outcome).resolves.toMatchObject({ outcome: 'succeeded' });
    expect(logHas(log.entries, 'succeeded', healthyWait.actionId)).toBe(true);
    const next = brain.request(brain.startRun(), BODY_B, 'sim.echo', { text: 'still-ok' }, Date.now() + 10_000);
    await watch.wait(() => watch.finished(next.actionId) !== undefined, 'healthy echo');
    await expect(next.outcome).resolves.toMatchObject({ outcome: 'succeeded' });
    expect(ranAction(healthy, next.actionId)).toBe(true);
    const blocked = brain.request(brain.startRun(), BODY, 'sim.echo', { text: 'no' }, Date.now() + 10_000);
    await expect(blocked.outcome).resolves.toMatchObject({ outcome: 'refused' });
  });

  it('a brain restart with an action running', async () => {
    const dir = tempDir('brain-restart-');
    const first = await startTestBrain({ dir });
    const port = first.port;
    const watch = watchBrain(first);
    const sim = startTestSim({ url: `ws://127.0.0.1:${port}`, bodyId: BODY });
    await watch.wait(() => watch.connected(BODY), 'connect');
    const pending = first.request(first.startRun(), BODY, 'sim.wait', { ms: 8_000 }, Date.now() + 15_000);
    await sim.wait(() => ranAction(sim, pending.actionId), 'running');
    await first.close();
    const second = await startTestBrain({ dir, port });
    const watch2 = watchBrain(second);
    await watch2.wait(() => watch2.connected(BODY), 'reconnect after clean close');
    const next = second.request(second.startRun(), BODY, 'sim.echo', { text: 'after-close' }, Date.now() + 10_000);
    await watch2.wait(() => watch2.finished(next.actionId) !== undefined, 'after clean restart');
    await expect(next.outcome).resolves.toMatchObject({ outcome: 'succeeded' });

    const crashDir = tempDir('brain-crash-');
    const driver = spawnBrainDriver(crashDir, 0);
    await driver.wait(() => /\{"port":\d+\}/.test(driver.stdout()), 'driver port');
    const crashPort = (JSON.parse(driver.stdout().trim().split(/\r?\n/)[0] ?? '{}') as { port: number }).port;
    const crashSim = spawnSim({
      url: `ws://127.0.0.1:${crashPort}`,
      bodyId: BODY,
      stateDir: tempDir('crash-sim-'),
    });
    await driver.wait(() => /\{"actionId":/.test(driver.stdout()), 'driver action');
    const actionId = (JSON.parse(driver.stdout().trim().split(/\r?\n/).find((line) => line.includes('actionId')) ?? '{}') as { actionId: string })
      .actionId;
    await crashSim.wait(() => crashSim.stdout().includes(`action ${actionId}`), 'crash sim ran');
    killChild(driver.child);
    await driver.exited;
    const recovered = await startTestBrain({ dir: crashDir, port: crashPort });
    await recovered.close();
    const rows = await readLogRows(crashDir);
    expect(rows.filter((row) => row.kind === 'unknown' && row.actionId === actionId)).toHaveLength(1);
  });

  it('a log that cannot be written during a stop', async () => {
    const log = failingLog();
    const brain = await startTestBrain({ wrapLog: log.wrapLog.bind(log) });
    const watch = watchBrain(brain);
    const sim = startTestSim({ url: `ws://127.0.0.1:${brain.port}`, bodyId: BODY });
    await watch.wait(() => watch.connected(BODY), 'connect');
    const pending = brain.request(brain.startRun(), BODY, 'sim.wait', { ms: 8_000 }, Date.now() + 15_000);
    await sim.wait(() => ranAction(sim, pending.actionId), 'running');
    log.fail();
    brain.stop();
    await sim.wait(() => sim.printed.includes('stop'), 'stop reached');
    await expect(pending.outcome).resolves.toMatchObject({ outcome: 'stopped' });
  });

  it('a sim that never confirms a stop', async () => {
    const log = recordingLog();
    const brain = await startTestBrain({ wrapLog: log.wrapLog.bind(log) });
    const watch = watchBrain(brain);
    const sim = startTestSim({
      url: `ws://127.0.0.1:${brain.port}`,
      bodyId: BODY,
      switches: { withholdResult: true },
    });
    await watch.wait(() => watch.connected(BODY), 'connect');
    const pending = brain.request(brain.startRun(), BODY, 'sim.wait', { ms: 8_000 }, Date.now() + 15_000);
    await sim.wait(() => ranAction(sim, pending.actionId), 'running');
    brain.stop();
    await watch.wait(() => watch.finished(pending.actionId) !== undefined, 'unconfirmed');
    await expect(pending.outcome).resolves.toMatchObject({ outcome: 'unknown' });
    const blocked = brain.request(brain.startRun(), BODY, 'sim.echo', { text: 'nope' }, Date.now() + 10_000);
    await expect(blocked.outcome).resolves.toMatchObject({ outcome: 'refused', code: 'body_not_open' });
    expect(logHas(log.entries, 'unknown', pending.actionId)).toBe(true);
  });
});
