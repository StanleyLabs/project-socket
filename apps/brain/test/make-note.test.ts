import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { decodeBrainToBody, type BrainToBody, type Capability } from 'protocol';
import { startBrain, type Brain } from '../src/brain.ts';

const NAME = 'groceries';
const TEXT = 'milk and eggs';
const NOTE_PATH = 'C:\\Users\\me\\Socket Test Notes\\groceries.txt';
const APP = {
  program: 'Notepad.exe',
  packageFamily: 'Microsoft.WindowsNotepad_8wekyb3d8bbwe',
  publisher: 'CN=Microsoft Corporation, O=Microsoft Corporation, L=Redmond, S=Washington, C=US',
};
const WINDOW = {
  ...APP,
  window: 'win-1',
  windowClass: 'Notepad',
  windowTitle: 'groceries.txt - Notepad',
  controlType: 'ControlType.Document',
  controlName: 'Text editor',
  controlClass: 'RichEditD2DPT',
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let temps: string[] = [];
let brains: Brain[] = [];
let sockets: WebSocket[] = [];

afterEach(async () => {
  for (const socket of sockets) {
    try {
      socket.close();
    } catch {
      // Already closed.
    }
  }
  sockets = [];
  for (const brain of brains) {
    try {
      await brain.close();
    } catch {
      // A failed close must not hide the test error.
    }
  }
  brains = [];
  for (const dir of temps) rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  temps = [];
});

function capability(name: string, properties: Record<string, { type: 'string' }>, required: string[]): Capability {
  return {
    name,
    description: name,
    risk: 'safe',
    params: { type: 'object', properties, required, additionalProperties: false },
  };
}

const CAPABILITIES: Capability[] = [
  capability('desktop.create_note', { name: { type: 'string' } }, ['name']),
  capability('desktop.open_note', { name: { type: 'string' } }, ['name']),
  capability('desktop.type_note', { name: { type: 'string' }, text: { type: 'string' } }, ['name', 'text']),
  capability('desktop.save_note', { name: { type: 'string' } }, ['name']),
  capability('desktop.check_note', { name: { type: 'string' }, text: { type: 'string' } }, ['name', 'text']),
];

async function waitFor(predicate: () => boolean, label: string, ms = 10_000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < ms) {
    if (predicate()) return;
    await sleep(10);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

type Act = Extract<BrainToBody, { t: 'act' }>;

type FakeDesktop = {
  acts: Act[];
  socket: WebSocket;
};

async function start(): Promise<Brain> {
  const dir = mkdtempSync(path.join(tmpdir(), 'make-note-'));
  temps.push(dir);
  const brain = await startBrain({ dataDir: dir, port: 0 });
  brains.push(brain);
  return brain;
}

async function openDesktop(
  brain: Brain,
  options?: {
    observeDelayMs?: number;
    skipAppObserve?: boolean;
    skipWindowObserve?: boolean;
    failCapability?: string;
    checkNo?: boolean;
    holdCapability?: string;
    titleAfterType?: string;
  },
): Promise<FakeDesktop> {
  const socket = new WebSocket(`ws://127.0.0.1:${brain.port}`);
  sockets.push(socket);
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener('open', () => resolve(), { once: true });
    socket.addEventListener('error', () => reject(new Error('socket failed')), { once: true });
  });
  const received: BrainToBody[] = [];
  const acts: Act[] = [];
  const openIds = new Set<string>();
  socket.addEventListener('message', (event) => {
    const text = typeof event.data === 'string' ? event.data : String(event.data);
    const decoded = decodeBrainToBody(text);
    if (!decoded.ok) return;
    received.push(decoded.message);
    if (decoded.message.t === 'stop') {
      for (const actionId of openIds) {
        socket.send(JSON.stringify({ t: 'result', actionId, ok: false, code: 'stopped', detail: NOTE_PATH }));
      }
      openIds.clear();
      return;
    }
    if (decoded.message.t !== 'act') return;
    const act = decoded.message;
    acts.push(act);
    openIds.add(act.actionId);
    void reply(act);
  });

  const reply = async (act: Act) => {
    if (options?.holdCapability === act.capability) return;
    if (act.capability === 'desktop.create_note' && !options?.skipAppObserve) {
      const sendObserve = () => {
        socket.send(
          JSON.stringify({
            t: 'observe',
            sensor: 'app',
            at: Date.now(),
            data: { actionId: act.actionId, ...APP },
          }),
        );
      };
      if ((options?.observeDelayMs ?? 0) > 0) {
        socket.send(JSON.stringify({ t: 'result', actionId: act.actionId, ok: true, detail: NOTE_PATH }));
        openIds.delete(act.actionId);
        await sleep(options!.observeDelayMs!);
        sendObserve();
        return;
      }
      sendObserve();
    }
    if (act.capability === 'desktop.open_note' && !options?.skipWindowObserve) {
      socket.send(
        JSON.stringify({
          t: 'observe',
          sensor: 'window',
          at: Date.now(),
          data: { actionId: act.actionId, ...WINDOW },
        }),
      );
    }
    if (act.capability === 'desktop.type_note' && options?.titleAfterType) {
      socket.send(
        JSON.stringify({
          t: 'observe',
          sensor: 'window',
          at: Date.now(),
          data: { actionId: act.actionId, ...WINDOW, windowTitle: options.titleAfterType },
        }),
      );
    }
    if (options?.failCapability === act.capability) {
      socket.send(JSON.stringify({ t: 'result', actionId: act.actionId, ok: false, code: 'error' }));
      openIds.delete(act.actionId);
      return;
    }
    if (act.capability === 'desktop.check_note' && options?.checkNo) {
      socket.send(JSON.stringify({ t: 'result', actionId: act.actionId, ok: false, detail: 'no' }));
      openIds.delete(act.actionId);
      return;
    }
    const detail = act.capability === 'desktop.create_note' ? NOTE_PATH : act.capability === 'desktop.check_note' ? 'yes' : undefined;
    socket.send(
      JSON.stringify({
        t: 'result',
        actionId: act.actionId,
        ok: true,
        ...(detail !== undefined ? { detail } : {}),
      }),
    );
    openIds.delete(act.actionId);
  };

  socket.send(
    JSON.stringify({
      t: 'hello',
      protocolVersion: 1,
      bodyId: 'desktop',
      kind: 'desktop',
      capabilities: CAPABILITIES,
    }),
  );
  await waitFor(() => received.some((message) => message.t === 'welcome'), 'welcome');
  socket.send(JSON.stringify({ t: 'ping', id: 1 }));
  await waitFor(() => received.some((message) => message.t === 'pong'), 'pong');
  return { acts, socket };
}

describe('make_note runner', () => {
  it('requests each step in order and uses observe facts, not skill facts', async () => {
    const brain = await start();
    const desktop = await openDesktop(brain);
    const result = await brain.makeNote(NAME, TEXT);
    expect(result).toMatchObject({ ok: true });
    expect(desktop.acts.map((act) => act.capability)).toEqual([
      'desktop.create_note',
      'desktop.open_note',
      'desktop.type_note',
      'desktop.save_note',
      'desktop.check_note',
    ]);
    expect(desktop.acts[0]?.args).toEqual({ name: NAME, effect: 'create' });
    expect(desktop.acts[1]?.args).toMatchObject({
      name: NAME,
      effect: 'open',
      program: APP.program,
      packageFamily: APP.packageFamily,
      publisher: APP.publisher,
    });
    expect(desktop.acts[2]?.args).toMatchObject({
      name: NAME,
      text: TEXT,
      effect: 'type',
      window: WINDOW.window,
      controlClass: WINDOW.controlClass,
    });
    for (const act of desktop.acts) {
      const args = act.args as Record<string, unknown>;
      expect(args['name']).toBe(NAME);
      expect(JSON.stringify(args)).not.toContain(NOTE_PATH);
      expect(JSON.stringify(args)).not.toContain('Socket Test Notes');
    }
  });

  it('stops the rest when a step is refused', async () => {
    const brain = await start();
    const desktop = await openDesktop(brain, { failCapability: 'desktop.open_note' });
    const result = await brain.makeNote(NAME, TEXT);
    expect(result.ok).toBe(false);
    expect(desktop.acts.map((act) => act.capability)).toEqual(['desktop.create_note', 'desktop.open_note']);
  });

  it('ends the run when the check returns no', async () => {
    const brain = await start();
    const desktop = await openDesktop(brain, { checkNo: true });
    const result = await brain.makeNote(NAME, TEXT);
    expect(result).toMatchObject({ ok: false, reason: 'check_failed' });
    expect(desktop.acts.map((act) => act.capability)).toContain('desktop.check_note');
  });

  it('ends the run when the app observe is missing after 2 seconds', async () => {
    const brain = await start();
    const desktop = await openDesktop(brain, { skipAppObserve: true });
    const started = Date.now();
    const result = await brain.makeNote(NAME, TEXT);
    expect(Date.now() - started).toBeGreaterThanOrEqual(1_900);
    expect(result).toMatchObject({ ok: false, reason: 'missing_observe' });
    expect(desktop.acts.map((act) => act.capability)).toEqual(['desktop.create_note']);
  });

  it('still works when the result arrives before the observe', async () => {
    const brain = await start();
    await openDesktop(brain, { observeDelayMs: 40 });
    await expect(brain.makeNote(NAME, TEXT)).resolves.toMatchObject({ ok: true });
  });

  it('sends no later step after a stop and reports the note path from the body', async () => {
    const brain = await start();
    const desktop = await openDesktop(brain, { holdCapability: 'desktop.open_note' });
    const pending = brain.makeNote(NAME, TEXT);
    await waitFor(() => desktop.acts.some((act) => act.capability === 'desktop.open_note'), 'open_note');
    brain.stop({ source: 'key' });
    const result = await pending;
    expect(result).toMatchObject({ ok: false, reason: 'stopped', path: NOTE_PATH });
    expect(desktop.acts.map((act) => act.capability)).toEqual(['desktop.create_note', 'desktop.open_note']);
  });

  it('types then saves when the title starts with * until save', async () => {
    const brain = await start();
    const desktop = await openDesktop(brain, { titleAfterType: '*groceries.txt - Notepad' });
    await expect(brain.makeNote(NAME, TEXT)).resolves.toMatchObject({ ok: true });
    expect(desktop.acts.map((act) => act.capability)).toEqual([
      'desktop.create_note',
      'desktop.open_note',
      'desktop.type_note',
      'desktop.save_note',
      'desktop.check_note',
    ]);
  });
});
