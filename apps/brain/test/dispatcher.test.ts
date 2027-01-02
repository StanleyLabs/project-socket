import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { BrainToBody, Capability } from 'protocol';
import { MAX_MESSAGE_BYTES } from 'protocol';
import { createRuns } from '../src/actions/runs.ts';
import { createBrainClock } from '../src/clock.ts';
import { openDataFolder, type DataFolder } from '../src/data-folder.ts';
import { createEventBus, type EventBus } from '../src/events/bus.ts';
import type { BrainEventMap } from '../src/events/events.ts';
import { openActionLog, type ActionLog, type LogEntry } from '../src/log/action-log.ts';
import { loadPolicy } from '../src/policy/cedar.ts';
import {
  createDispatcher,
  type BodyLink,
  type BodyLookup,
  type RequestResult,
} from '../src/actions/dispatcher.ts';

type Act = Extract<BrainToBody, { t: 'act' }>;

const defaultPolicyPath = fileURLToPath(new URL('../policies/default.cedar', import.meta.url));
const START = 1_800_000_000_000;
const TEN_MINUTES = 10 * 60 * 1000;

const emptyParams = { type: 'object' as const, properties: {}, additionalProperties: false as const };

function capability(name: string, risk: Capability['risk'], params: Capability['params'] = emptyParams): Capability {
  return { name, description: name, params, risk };
}

const ECHO = capability('sim.echo', 'safe');
const WAIT = capability('sim.wait', 'safe');
const SEND = capability('sim.send', 'safe');
const UNLISTED = capability('sim.unlisted', 'safe');
const ECHO_TEXT = capability('sim.echo', 'safe', {
  type: 'object',
  properties: { text: { type: 'string' } },
  required: ['text'],
  additionalProperties: false,
});
const NESTED = capability('sim.echo', 'safe', {
  type: 'object',
  properties: {
    child: {
      type: 'object',
      properties: { n: { type: 'integer' } },
      additionalProperties: false,
    },
  },
  additionalProperties: false,
});
const UNLISTED_TEXT = capability('sim.unlisted', 'safe', {
  type: 'object',
  properties: { text: { type: 'string' } },
  required: ['text'],
  additionalProperties: false,
});

type FakeBody = BodyLookup & { bodyId: string };

let folders: DataFolder[] = [];
let logs: ActionLog[] = [];
let buses: EventBus[] = [];
let temps: string[] = [];

afterEach(() => {
  for (const bus of buses) bus.close();
  buses = [];
  for (const log of logs) log.close();
  logs = [];
  for (const folder of folders) folder.close();
  folders = [];
  for (const dir of temps) rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  temps = [];
});

function memoryLog() {
  const stored: LogEntry[] = [];
  let seq = 0;
  return {
    path: 'memory',
    append(entry: { kind: string; actionId?: string; bodyId?: string; runId?: string; capability?: string; args?: unknown; detail?: string }) {
      seq += 1;
      const row: LogEntry = {
        seq,
        brainTime: 0,
        wallTime: '',
        kind: entry.kind,
        actionId: entry.actionId ?? null,
        bodyId: entry.bodyId ?? null,
        runId: entry.runId ?? null,
        capability: entry.capability ?? null,
        args: entry.args ?? null,
        detail: entry.detail ?? null,
      };
      stored.push(row);
      return row;
    },
    appendMany(entries: { kind: string; actionId?: string; bodyId?: string; runId?: string; capability?: string; args?: unknown; detail?: string }[]) {
      return entries.map((entry) => this.append(entry));
    },
    entries() {
      return stored;
    },
    settings() {
      throw new Error('memory log has no settings');
    },
    close() {},
  };
}

function harness(options?: { bodies?: FakeBody[]; onError?: (error: unknown) => void; memoryLog?: boolean }) {
  const dir = mkdtempSync(path.join(tmpdir(), 'dispatcher-'));
  temps.push(dir);
  let wall = START;
  let mono = 0;
  const clock = createBrainClock({ wallMs: () => wall, monoMs: () => mono });
  const folder = openDataFolder(dir);
  folders.push(folder);
  const realLog = options?.memoryLog ? undefined : openActionLog(folder, clock);
  if (realLog) logs.push(realLog);
  const log = realLog ?? memoryLog();
  const errors: unknown[] = [];
  const bus = createEventBus({
    onError: (error) => {
      errors.push(error);
    },
  });
  buses.push(bus);
  const runs = createRuns();
  const sent: Array<{ bodyId: string; message: Act }> = [];
  const bodies = new Map<string, FakeBody>();
  for (const body of options?.bodies ?? [
    { bodyId: 'sim-1', kind: 'sim', capabilities: [ECHO, WAIT, SEND, UNLISTED], canTakeActions: true, connectionId: 1 },
    { bodyId: 'sim-2', kind: 'sim', capabilities: [ECHO], canTakeActions: true, connectionId: 2 },
  ]) {
    bodies.set(body.bodyId, { ...body, capabilities: [...body.capabilities] });
  }
  let sendImpl: BodyLink['sendAct'] = (bodyId, message) => {
    sent.push({ bodyId, message });
    return 'sent';
  };
  const link: BodyLink = {
    lookup(bodyId) {
      const body = bodies.get(bodyId);
      if (!body) return undefined;
      return {
        kind: body.kind,
        capabilities: body.capabilities,
        canTakeActions: body.canTakeActions,
        ...(body.connectionId !== undefined ? { connectionId: body.connectionId } : {}),
      };
    },
    sendAct(bodyId, message) {
      return sendImpl(bodyId, message);
    },
    stopAll() {
      return [];
    },
    stopBody() {
      return [];
    },
  };
  const dispatcher = createDispatcher({
    clock,
    log,
    bus,
    runs,
    policy: loadPolicy(defaultPolicyPath),
    bodies: link,
    onError: options?.onError ?? ((error) => errors.push(error)),
  });
  const runId = runs.start();
  return {
    clock,
    log,
    bus,
    runs,
    dispatcher,
    runId,
    sent,
    bodies,
    errors,
    advance(ms: number) {
      mono += ms;
      wall += ms;
    },
    setSend(next: BodyLink['sendAct']) {
      sendImpl = next;
    },
    expiresAt() {
      return clock.now() + 60_000;
    },
  };
}

function request(
  h: ReturnType<typeof harness>,
  extra: Partial<{ runId: string; bodyId: string; capability: string; args: unknown; expiresAt: number }> = {},
): RequestResult {
  return h.dispatcher.request(
    extra.runId ?? h.runId,
    extra.bodyId ?? 'sim-1',
    extra.capability ?? 'sim.echo',
    extra.args ?? {},
    extra.expiresAt ?? h.expiresAt(),
  );
}

function finishOk(h: ReturnType<typeof harness>, actionId: string, bodyId = 'sim-1') {
  h.dispatcher.onResult(bodyId, { t: 'result', actionId, ok: true });
}

function kinds(log: ActionLog): string[] {
  return log.entries().map((entry) => entry.kind);
}

function last(log: ActionLog, kind: string): LogEntry | undefined {
  return [...log.entries()].reverse().find((entry) => entry.kind === kind);
}

async function tick(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
}

describe('request send and refuse', () => {
  it('returns an actionId at once and a promise that resolves after the body result', async () => {
    const h = harness();
    const pending = request(h);
    expect(pending.actionId.length).toBeGreaterThan(0);
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]?.message).toMatchObject({ t: 'act', actionId: pending.actionId, capability: 'sim.echo', args: {} });
    let settled = false;
    void pending.outcome.then(() => {
      settled = true;
    });
    await tick();
    expect(settled).toBe(false);
    finishOk(h, pending.actionId);
    await expect(pending.outcome).resolves.toMatchObject({ outcome: 'succeeded' });
    expect(kinds(h.log)).toEqual(['sent', 'succeeded']);
  });

  it('never rejects the outcome promise', async () => {
    const h = harness();
    const refused = request(h, { runId: 'missing-run' });
    await expect(refused.outcome).resolves.toMatchObject({ outcome: 'refused', code: 'run_ended' });
  });

  it('refuses an ended or unknown run', async () => {
    const h = harness();
    h.runs.end(h.runId);
    const ended = request(h);
    await expect(ended.outcome).resolves.toMatchObject({ outcome: 'refused', code: 'run_ended' });
    expect(h.sent).toEqual([]);
    expect(last(h.log, 'refused')?.detail?.startsWith('run_ended')).toBe(true);
  });

  it('refuses a missing body and a body that cannot take actions', async () => {
    const h = harness();
    await expect(request(h, { bodyId: 'no-such' }).outcome).resolves.toMatchObject({
      outcome: 'refused',
      code: 'body_missing',
    });
    h.bodies.get('sim-1')!.canTakeActions = false;
    await expect(request(h).outcome).resolves.toMatchObject({ outcome: 'refused', code: 'body_not_open' });
    expect(h.sent).toEqual([]);
  });

  it('refuses an unknown capability', async () => {
    const h = harness();
    await expect(request(h, { capability: 'sim.missing' }).outcome).resolves.toMatchObject({
      outcome: 'refused',
      code: 'unknown_capability',
    });
  });

  it('refuses arguments that cannot become JSON, fail the schema, or contain __proto__', async () => {
    const h = harness({
      bodies: [{ bodyId: 'sim-1', kind: 'sim', capabilities: [ECHO_TEXT], canTakeActions: true }],
    });
    const cyclic: { self?: unknown } = {};
    cyclic.self = cyclic;
    await expect(request(h, { args: cyclic }).outcome).resolves.toMatchObject({
      outcome: 'refused',
      code: 'bad_arguments',
    });
    const badOutcome = await request(h, { args: { text: 1 } }).outcome;
    expect(badOutcome).toMatchObject({ outcome: 'refused', code: 'bad_arguments' });
    expect(badOutcome.detail).toMatch(/text/);
    expect(badOutcome.detail).not.toMatch(/: 1\b/);

    const proto = JSON.parse('{"text":"ok","__proto__":{"polluted":true}}') as unknown;
    await expect(request(h, { args: proto }).outcome).resolves.toMatchObject({
      outcome: 'refused',
      code: 'bad_arguments',
    });

    h.bodies.get('sim-1')!.capabilities = [NESTED];
    const nested = JSON.parse('{"child":{"n":1,"__proto__":{"x":1}}}') as unknown;
    await expect(request(h, { args: nested }).outcome).resolves.toMatchObject({
      outcome: 'refused',
      code: 'bad_arguments',
    });
    expect(h.sent).toEqual([]);
  });

  it('refuses an act message over 64 KB', async () => {
    const h = harness({
      bodies: [{ bodyId: 'sim-1', kind: 'sim', capabilities: [ECHO_TEXT], canTakeActions: true }],
    });
    await expect(request(h, { args: { text: 'x'.repeat(MAX_MESSAGE_BYTES) } }).outcome).resolves.toMatchObject({
      outcome: 'refused',
      code: 'too_large',
    });
    expect(h.sent).toEqual([]);
  });

  it('refuses no_policy with the decide reason, and ask as needs_approval', async () => {
    const h = harness();
    const blocked = await request(h, { capability: 'sim.unlisted' }).outcome;
    expect(blocked).toMatchObject({ outcome: 'refused', code: 'no_policy' });
    expect(blocked.detail).toMatch(/^no_policy:/);
    expect(blocked.detail?.toLowerCase()).toMatch(/no matching rule|blocked|declared/);
    await expect(request(h, { capability: 'sim.send' }).outcome).resolves.toMatchObject({
      outcome: 'refused',
      code: 'needs_approval',
    });
    expect(h.sent).toEqual([]);
  });

  it('refuses a bad expiresAt, and treats now or earlier as already expired', async () => {
    const h = harness();
    await expect(request(h, { expiresAt: h.clock.now() + 1.5 }).outcome).resolves.toMatchObject({
      outcome: 'refused',
      code: 'bad_expiry',
    });
    await expect(request(h, { expiresAt: h.clock.now() + TEN_MINUTES + 1 }).outcome).resolves.toMatchObject({
      outcome: 'refused',
      code: 'bad_expiry',
    });
    await expect(request(h, { expiresAt: h.clock.now() }).outcome).resolves.toMatchObject({ outcome: 'expired' });
    await expect(request(h, { expiresAt: h.clock.now() - 1 }).outcome).resolves.toMatchObject({ outcome: 'expired' });
    const ok = request(h, { expiresAt: h.clock.now() + TEN_MINUTES });
    expect(h.sent).toHaveLength(1);
    finishOk(h, ok.actionId);
    await expect(ok.outcome).resolves.toMatchObject({ outcome: 'succeeded' });
  });

  it('checks in order: run, body, capability, args, size, policy, expiry', async () => {
    const h = harness({
      bodies: [{ bodyId: 'sim-1', kind: 'sim', capabilities: [ECHO_TEXT], canTakeActions: true }],
    });
    h.runs.end(h.runId);
    await expect(request(h, { bodyId: 'missing', capability: 'nope', args: 1 }).outcome).resolves.toMatchObject({
      code: 'run_ended',
    });
    const runId = h.runs.start();
    await expect(
      request(h, { runId, bodyId: 'missing', capability: 'nope', args: { text: 1 } }).outcome,
    ).resolves.toMatchObject({ code: 'body_missing' });
    await expect(request(h, { runId, capability: 'nope', args: { text: 1 } }).outcome).resolves.toMatchObject({
      code: 'unknown_capability',
    });
    await expect(
      request(h, { runId, capability: 'sim.echo', args: { text: 1 }, expiresAt: h.clock.now() }).outcome,
    ).resolves.toMatchObject({ code: 'bad_arguments' });

    h.bodies.get('sim-1')!.capabilities = [UNLISTED_TEXT];
    await expect(
      request(h, {
        runId,
        capability: 'sim.unlisted',
        args: { text: 'x'.repeat(MAX_MESSAGE_BYTES) },
        expiresAt: h.clock.now(),
      }).outcome,
    ).resolves.toMatchObject({ code: 'too_large' });
    await expect(
      request(h, { runId, capability: 'sim.unlisted', args: { text: 'ok' }, expiresAt: h.clock.now() }).outcome,
    ).resolves.toMatchObject({ code: 'no_policy' });
  });

  it('logs and publishes with the code at the start of detail, and shortens empty or long names', async () => {
    const h = harness();
    const finished: BrainEventMap['actionFinished'][] = [];
    h.bus.subscribe('actionFinished', (event) => {
      finished.push({ ...event });
    });
    await request(h, { runId: '' }).outcome;
    await tick();
    const emptyRun = last(h.log, 'refused');
    expect(emptyRun?.runId).toBe('(empty)');
    expect(emptyRun?.detail?.startsWith('run_ended')).toBe(true);

    await request(h, { capability: '' }).outcome;
    expect(last(h.log, 'refused')?.capability).toBe('(empty)');

    const longCap = `sim.${'a'.repeat(70)}`;
    await request(h, { capability: longCap }).outcome;
    expect(last(h.log, 'refused')?.capability).toBe(longCap.slice(0, 64));

    const longBody = `b${'x'.repeat(140)}`;
    await request(h, { bodyId: longBody }).outcome;
    expect(last(h.log, 'refused')?.bodyId).toBe(longBody.slice(0, 128));

    await tick();
    expect(finished.some((event) => event.code === 'run_ended' && event.detail?.startsWith('run_ended'))).toBe(true);
  });

  it('sends the JSON copy of args, not the original object', async () => {
    const h = harness({
      bodies: [{ bodyId: 'sim-1', kind: 'sim', capabilities: [ECHO_TEXT], canTakeActions: true }],
    });
    const args = { text: 'hello' };
    const pending = request(h, { args });
    args.text = 'changed';
    expect(h.sent[0]?.message.args).toEqual({ text: 'hello' });
    expect(last(h.log, 'sent')?.args).toEqual({ text: 'hello' });
    finishOk(h, pending.actionId);
    await pending.outcome;
  });

  it('compiles each params object once', async () => {
    const params = ECHO_TEXT.params;
    const h = harness({
      bodies: [{ bodyId: 'sim-1', kind: 'sim', capabilities: [{ ...ECHO_TEXT, params }], canTakeActions: true }],
    });
    const first = request(h, { args: { text: 'one' } });
    expect(h.sent).toHaveLength(1);
    finishOk(h, first.actionId);
    await first.outcome;
    h.bodies.get('sim-1')!.capabilities = [{ ...ECHO_TEXT, params }];
    const second = request(h, { args: { text: 'two' } });
    expect(h.sent).toHaveLength(2);
    finishOk(h, second.actionId);
    await second.outcome;
  });

  it('uses new params after the same bodyId reconnects', async () => {
    const h = harness({
      bodies: [{ bodyId: 'sim-1', kind: 'sim', capabilities: [ECHO_TEXT], canTakeActions: true }],
    });
    const first = request(h, { args: { text: 'one' } });
    expect(h.sent).toHaveLength(1);
    finishOk(h, first.actionId);
    await first.outcome;

    h.bodies.delete('sim-1');
    h.bodies.set('sim-1', {
      bodyId: 'sim-1',
      kind: 'sim',
      capabilities: [
        capability('sim.echo', 'safe', {
          type: 'object',
          properties: { count: { type: 'integer' } },
          required: ['count'],
          additionalProperties: false,
        }),
      ],
      canTakeActions: true,
    });

    const oldStyle = request(h, { args: { text: 'old' } });
    if (h.sent.length > 1) finishOk(h, oldStyle.actionId);
    await expect(oldStyle.outcome).resolves.toMatchObject({
      outcome: 'refused',
      code: 'bad_arguments',
    });
    const next = request(h, { args: { count: 2 } });
    expect(h.sent.at(-1)?.message.args).toEqual({ count: 2 });
    finishOk(h, next.actionId);
    await expect(next.outcome).resolves.toMatchObject({ outcome: 'succeeded' });
  });

  it('refuses throwing or extremely nested arguments as bad_arguments without the thrown message', async () => {
    const h = harness({
      bodies: [{ bodyId: 'sim-1', kind: 'sim', capabilities: [ECHO_TEXT], canTakeActions: true }],
    });
    const throwing = {
      get text() {
        throw new Error('secret-getter-value');
      },
    };
    const getter = await request(h, { args: throwing }).outcome;
    expect(getter).toMatchObject({ outcome: 'refused', code: 'bad_arguments' });
    expect(getter.detail).toMatch(/\(root\)/);
    expect(getter.detail).not.toMatch(/secret-getter-value/);

    const proxy = new Proxy(
      {},
      {
        get() {
          throw new Error('secret-proxy-value');
        },
        ownKeys() {
          throw new Error('secret-proxy-value');
        },
      },
    );
    const proxied = await request(h, { args: proxy }).outcome;
    expect(proxied).toMatchObject({ outcome: 'refused', code: 'bad_arguments' });
    expect(proxied.detail).toMatch(/\(root\)/);
    expect(proxied.detail).not.toMatch(/secret-proxy-value/);

    let nested: unknown = { text: 'deep' };
    for (let i = 0; i < 20_000; i += 1) nested = { child: nested };
    const deep = await request(h, { args: nested }).outcome;
    expect(deep).toMatchObject({ outcome: 'refused', code: 'bad_arguments' });
    expect(deep.detail).toMatch(/\(root\)/);
    expect(h.sent).toEqual([]);
  });

  it('keeps the action open before sendAct, so a result during send still counts', async () => {
    const h = harness();
    h.setSend((bodyId, message) => {
      h.sent.push({ bodyId, message });
      h.dispatcher.onResult(bodyId, { t: 'result', actionId: message.actionId, ok: true });
      return 'sent';
    });
    const pending = request(h);
    await expect(pending.outcome).resolves.toMatchObject({ outcome: 'succeeded' });
    expect(kinds(h.log)).toEqual(['sent', 'succeeded']);
  });

  it('maps not_sent and send_failed from the body link', async () => {
    const h = harness();
    h.setSend(() => 'not_sent');
    await expect(request(h).outcome).resolves.toMatchObject({ outcome: 'refused', code: 'not_sent' });
    h.setSend(() => 'unknown');
    const unknown = request(h);
    await expect(unknown.outcome).resolves.toMatchObject({ outcome: 'unknown', code: 'send_failed' });
    expect(h.runs.counts().openActions).toBe(1);
    h.dispatcher.onResult('sim-1', { t: 'result', actionId: unknown.actionId, ok: true });
    expect(last(h.log, 'late_result')?.actionId).toBe(unknown.actionId);
    expect(h.runs.counts().openActions).toBe(0);
    expect((await unknown.outcome).outcome).toBe('unknown');
  });
});

describe('results', () => {
  it('records failed, expired and stopped results from the body', async () => {
    const h = harness();
    const failed = request(h);
    h.dispatcher.onResult('sim-1', { t: 'result', actionId: failed.actionId, ok: false, code: 'error', detail: 'nope' });
    await expect(failed.outcome).resolves.toMatchObject({ outcome: 'failed', code: 'error' });

    const expired = request(h);
    h.dispatcher.onResult('sim-1', { t: 'result', actionId: expired.actionId, ok: false, code: 'expired' });
    await expect(expired.outcome).resolves.toMatchObject({ outcome: 'expired', code: 'expired' });

    const stopped = request(h);
    h.dispatcher.onResult('sim-1', { t: 'result', actionId: stopped.actionId, ok: false, code: 'stopped' });
    await expect(stopped.outcome).resolves.toMatchObject({ outcome: 'stopped', code: 'stopped' });
  });

  it('logs late and duplicate results and does not change the outcome', async () => {
    const h = harness();
    const pending = request(h);
    finishOk(h, pending.actionId);
    await expect(pending.outcome).resolves.toMatchObject({ outcome: 'succeeded' });
    h.dispatcher.onResult('sim-1', { t: 'result', actionId: pending.actionId, ok: false, code: 'error' });
    h.dispatcher.onResult('sim-1', { t: 'result', actionId: pending.actionId, ok: true });
    expect(kinds(h.log).filter((kind) => kind === 'late_result' || kind === 'duplicate_result')).toEqual([
      'duplicate_result',
      'duplicate_result',
    ]);
    expect((await pending.outcome).outcome).toBe('succeeded');

    h.setSend(() => 'unknown');
    const lost = request(h);
    await expect(lost.outcome).resolves.toMatchObject({ outcome: 'unknown', code: 'send_failed' });
    h.dispatcher.onResult('sim-1', { t: 'result', actionId: lost.actionId, ok: true });
    h.dispatcher.onResult('sim-1', { t: 'result', actionId: lost.actionId, ok: true });
    expect(kinds(h.log).filter((kind) => kind === 'late_result' || kind === 'duplicate_result').slice(-2)).toEqual([
      'late_result',
      'duplicate_result',
    ]);
    expect((await lost.outcome).outcome).toBe('unknown');
  });

  it('logs a wrong-body result and changes nothing', async () => {
    const h = harness();
    const pending = request(h);
    h.dispatcher.onResult('sim-2', { t: 'result', actionId: pending.actionId, ok: true });
    expect(last(h.log, 'wrong_body_result')?.actionId).toBe(pending.actionId);
    let settled = false;
    void pending.outcome.then(() => {
      settled = true;
    });
    await tick();
    expect(settled).toBe(false);
    finishOk(h, pending.actionId);
    await expect(pending.outcome).resolves.toMatchObject({ outcome: 'succeeded' });
  });

  it('logs an unrecognised result', () => {
    const h = harness();
    h.dispatcher.onResult('sim-1', { t: 'result', actionId: 'no-such-action', ok: true });
    expect(last(h.log, 'unrecognised_result')?.actionId).toBe('no-such-action');
  });

  it('forgets the oldest finished action after 1000 others', async () => {
    const h = harness({ memoryLog: true });
    const ids: string[] = [];
    for (let i = 0; i < 1001; i += 1) {
      const pending = request(h);
      ids.push(pending.actionId);
      finishOk(h, pending.actionId);
      await pending.outcome;
    }
    h.dispatcher.onResult('sim-1', { t: 'result', actionId: ids[0]!, ok: true });
    expect(last(h.log, 'unrecognised_result')?.actionId).toBe(ids[0]);
    h.dispatcher.onResult('sim-1', { t: 'result', actionId: ids[1000]!, ok: true });
    expect(last(h.log, 'duplicate_result')?.actionId).toBe(ids[1000]);
  });

  it('logs at most 10 result problems a minute per body, then a skipped count', () => {
    const h = harness();
    for (let i = 0; i < 12; i += 1) {
      h.dispatcher.onResult('sim-1', { t: 'result', actionId: `missing-${i}`, ok: true });
    }
    expect(h.log.entries().filter((entry) => entry.kind === 'unrecognised_result')).toHaveLength(10);
    h.advance(60_000);
    h.dispatcher.onResult('sim-1', { t: 'result', actionId: 'missing-later', ok: true });
    expect(last(h.log, 'unrecognised_result')?.detail).toMatch(/skipped=2/);
  });

  it('logs at most 50 result problems a minute across all bodies', () => {
    const bodies: FakeBody[] = [];
    for (let i = 0; i < 6; i += 1) {
      bodies.push({ bodyId: `sim-${i}`, kind: 'sim', capabilities: [ECHO], canTakeActions: true });
    }
    const h = harness({ bodies });
    for (let b = 0; b < 6; b += 1) {
      for (let i = 0; i < 10; i += 1) {
        h.dispatcher.onResult(`sim-${b}`, { t: 'result', actionId: `missing-${b}-${i}`, ok: true });
      }
    }
    expect(h.log.entries().filter((entry) => entry.kind === 'unrecognised_result')).toHaveLength(50);
  });

  it('drops a body rate-limit record after a quiet minute', () => {
    const h = harness();
    for (let i = 0; i < 10; i += 1) {
      h.dispatcher.onResult('sim-1', { t: 'result', actionId: `missing-${i}`, ok: true });
    }
    h.advance(60_000);
    for (let i = 0; i < 10; i += 1) {
      h.dispatcher.onResult('sim-1', { t: 'result', actionId: `again-${i}`, ok: true });
    }
    expect(h.log.entries().filter((entry) => entry.kind === 'unrecognised_result')).toHaveLength(20);
  });

  it('moves a quiet body skip count onto the global skip count', () => {
    const h = harness();
    for (let i = 0; i < 12; i += 1) {
      h.dispatcher.onResult('sim-1', { t: 'result', actionId: `missing-${i}`, ok: true });
    }
    expect(h.log.entries().filter((entry) => entry.kind === 'unrecognised_result')).toHaveLength(10);
    h.advance(60_000);
    h.dispatcher.onResult('sim-2', { t: 'result', actionId: 'other-body', ok: true });
    expect(last(h.log, 'unrecognised_result')?.detail).toMatch(/skipped=2/);
  });
});

describe('bus and errors', () => {
  it('does not change an outcome when a subscriber throws, rejects or never finishes', async () => {
    const h = harness();
    h.bus.subscribe('actionFinished', () => {
      throw new Error('subscriber threw');
    });
    h.bus.subscribe('actionFinished', () => Promise.reject(new Error('subscriber rejected')));
    h.bus.subscribe('actionFinished', () => new Promise(() => {}));
    const pending = request(h);
    finishOk(h, pending.actionId);
    await expect(pending.outcome).resolves.toMatchObject({ outcome: 'succeeded' });
  });

  it('refuses a skill that puts facts in its own arguments', async () => {
    const h = harness({
      bodies: [
        {
          bodyId: 'desktop',
          kind: 'desktop',
          capabilities: [
            capability('desktop.create_note', 'safe', {
              type: 'object',
              properties: { name: { type: 'string' }, effect: { type: 'string' } },
              required: ['name'],
              additionalProperties: false,
            }),
          ],
          canTakeActions: true,
          connectionId: 1,
        },
      ],
    });
    const pending = request(h, {
      bodyId: 'desktop',
      capability: 'desktop.create_note',
      args: { name: 'groceries', effect: 'create' },
    });
    await expect(pending.outcome).resolves.toMatchObject({ outcome: 'refused', code: 'facts_in_args' });
    expect(h.sent).toEqual([]);
  });

  it('does not let a throwing onError affect an action', async () => {
    const h = harness({
      onError: () => {
        throw new Error('onError threw');
      },
    });
    h.bus.subscribe('actionSent', () => {
      throw new Error('sent subscriber');
    });
    const pending = request(h);
    finishOk(h, pending.actionId);
    await expect(pending.outcome).resolves.toMatchObject({ outcome: 'succeeded' });
  });
});
