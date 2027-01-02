// Runs the real brain and sim, then prints five Phase 0 outcomes.
// Always uses a temporary data folder and a free port. Never reads DATA_DIR.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { startBrain, type Brain } from '../apps/brain/src/brain.ts';
import { startSimClient, type SimClient } from '../bodies/sim/src/client.ts';

const BODY = 'sim-1';
const OVERDUE_BODY = 'sim-2';
const STOP_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK'] as const;

type Finished = { outcome: string; code?: string };

function line(started: number, text: string): void {
  const clock = new Date().toISOString().slice(11, 23);
  const elapsed = ((Date.now() - started) / 1000).toFixed(2);
  process.stdout.write(`${clock}  ${elapsed}s  ${text}\n`);
}

async function waitFor(check: () => boolean, label: string, ms = 8_000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < ms) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function main(): Promise<number> {
  const started = Date.now();
  const dataDir = mkdtempSync(path.join(tmpdir(), 'socket-demo-brain-'));
  const stateDir = mkdtempSync(path.join(tmpdir(), 'socket-demo-sim-'));
  const overdueDir = mkdtempSync(path.join(tmpdir(), 'socket-demo-overdue-'));
  const temps = [dataDir, stateDir, overdueDir];
  let brain: Brain | undefined;
  let sim: SimClient | undefined;
  let overdueSim: SimClient | undefined;
  let cleaning = false;
  let interrupted = false;

  const removeTemps = () => {
    for (const dir of temps) rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  };

  const cleanup = async () => {
    if (cleaning) return;
    cleaning = true;
    try {
      await overdueSim?.close();
    } catch {
      // Cleanup must still finish.
    }
    try {
      await sim?.close();
    } catch {
      // Cleanup must still finish.
    }
    try {
      await brain?.close();
    } catch {
      // Cleanup must still finish.
    }
    removeTemps();
  };

  process.on('exit', removeTemps);

  const onSignal = () => {
    interrupted = true;
    void cleanup().finally(() => {
      process.exit(1);
    });
  };
  for (const signal of STOP_SIGNALS) {
    try {
      process.on(signal, onSignal);
    } catch {
      // Some signals are missing on some systems.
    }
  }

  const connected = new Set<string>();
  const running = new Set<string>();

  try {
    brain = await startBrain({ dataDir, port: 0 });
    brain.subscribe('bodyConnected', (event) => {
      connected.add(event.bodyId);
    });

    sim = startSimClient({
      url: `ws://127.0.0.1:${brain.port}`,
      bodyId: BODY,
      stateDir,
      print(text) {
        if (text.startsWith('action ')) running.add(text.slice('action '.length).split(' ')[0] ?? '');
      },
    });
    await waitFor(() => connected.has(BODY), 'sim connect');
    line(started, 'The sim connected to the brain.');

    let ok = true;
    const expectOutcome = async (
      pending: { actionId: string; outcome: Promise<Finished> },
      expected: string,
      label: string,
    ) => {
      const result = await pending.outcome;
      if (result.outcome !== expected) {
        ok = false;
        line(started, `${label}: expected ${expected}, got ${result.outcome}.`);
        return;
      }
      line(started, `${label}.`);
    };

    const echo = brain.request(brain.startRun(), BODY, 'sim.echo', { text: 'hello' }, Date.now() + 10_000);
    await expectOutcome(echo, 'succeeded', 'Success: the echo ran and finished');

    const refused = brain.request(brain.startRun(), BODY, 'sim.unlisted', {}, Date.now() + 10_000);
    await expectOutcome(refused, 'refused', 'Refusal: an action with no permission rule was refused');

    const runId = brain.startRun();
    const wait = brain.request(runId, BODY, 'sim.wait', { ms: 1_500 }, Date.now() + 10_000);
    await waitFor(() => running.has(wait.actionId), 'wait running');
    const queued = brain.request(runId, BODY, 'sim.echo', { text: 'late' }, Date.now() + 200);
    await expectOutcome(queued, 'expired', 'Expiry: a queued action ran out of time');
    brain.stop();
    await wait.outcome;

    const stopRun = brain.startRun();
    const stopping = brain.request(stopRun, BODY, 'sim.wait', { ms: 4_000 }, Date.now() + 10_000);
    await waitFor(() => running.has(stopping.actionId), 'stop wait running');
    brain.stop();
    await expectOutcome(stopping, 'stopped', 'Stop: a running wait was stopped');

    overdueSim = startSimClient({
      url: `ws://127.0.0.1:${brain.port}`,
      bodyId: OVERDUE_BODY,
      stateDir: overdueDir,
      switches: { withholdResult: true },
    });
    await waitFor(() => connected.has(OVERDUE_BODY), 'overdue sim connect');
    const overdue = brain.request(brain.startRun(), OVERDUE_BODY, 'sim.echo', { text: 'hold' }, Date.now() + 150);
    await expectOutcome(overdue, 'unknown', 'Overdue: a missing result was marked unknown');

    if (interrupted) return 1;
    if (!ok) {
      line(started, 'The demo did not get every expected outcome.');
      return 1;
    }
    line(started, 'All five outcomes matched.');
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    line(started, `The demo failed: ${message}`);
    return 1;
  } finally {
    if (!interrupted) await cleanup();
  }
}

const startedAsProgram =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (startedAsProgram) {
  void main().then((code) => {
    process.exit(code);
  });
}
