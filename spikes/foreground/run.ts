// Foreground throwaway: real mouse and keyboard, Windows and macOS.
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startDriver, type Driver, type ToolResult } from './driver.ts';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const SAVE_COUNT = 10;
const INTERRUPT_COUNT = 10;
const SENTENCE = 'Milk and eggs from the shop.';
const SPECIAL = "Hello $5, it's café 😀";
const MISS = 'recieve';
const TYPE_LIMIT_MS = 10_000;
const HEARTBEAT_STALE_MS = 250;
const GROUP = 8;
const LONG_TEXT = 'abcdefghijklmnopqrstuvwxyz0123456789ABCD'.repeat(6);
const HOLD_TEXT = 'the agent keeps typing until a real stop arrives now please '.repeat(8);

type Reply = Record<string, unknown>;
type TypeMethod = 'type_text' | 'type_text_paced' | 'type_text_desktop' | 'press_key';

type Host = {
  ask(cmd: string, args?: Record<string, unknown>, timeoutMs?: number): Promise<Reply>;
  stop(): void;
};

type Watch = {
  child: ChildProcess;
  events: Array<{ at: number; event: string; why?: string }>;
  stop(): void;
};

type Sign = {
  stop(): void;
};

type Decoy = {
  hwnd: number;
  pid: number;
  read(): Promise<string>;
  stop(): void;
};

type Bound = { pid: number; windowId: number; driver: Driver; file: string };

type TypeOutcome = {
  typed: string;
  live: string;
  stopped: boolean;
  why: string;
  stopMs: number | undefined;
  charsAfter: number;
  timedOut: boolean;
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function now(): number {
  return Date.now();
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

function textOf(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function numOf(value: unknown): number {
  return typeof value === 'number' ? value : Number(value);
}

function gone(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

function startHost(): Host {
  const child =
    process.platform === 'win32'
      ? spawn('powershell.exe', ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', path.join(ROOT, 'windows.ps1'), 'serve'], {
          stdio: ['pipe', 'pipe', 'pipe'],
        })
      : spawn('swift', [path.join(ROOT, 'macos.swift'), 'serve'], { stdio: ['pipe', 'pipe', 'pipe'] });
  let nextId = 1;
  let buffer = '';
  let ready: () => void = () => {};
  const readyWait = new Promise<void>((resolve) => {
    ready = resolve;
  });
  const pending = new Map<number, { resolve: (value: Reply) => void; reject: (error: Error) => void }>();
  child.stdout?.on('data', (chunk: Buffer) => {
    buffer += chunk.toString('utf8');
    for (;;) {
      const cut = buffer.indexOf('\n');
      if (cut < 0) return;
      const line = buffer.slice(0, cut).trim();
      buffer = buffer.slice(cut + 1);
      if (line === '') continue;
      try {
        const msg = JSON.parse(line) as { event?: string; id?: number; result?: Reply; error?: string };
        if (msg.event === 'ready') {
          ready();
          continue;
        }
        if (typeof msg.id !== 'number') continue;
        const waiter = pending.get(msg.id);
        if (!waiter) continue;
        pending.delete(msg.id);
        if (msg.error) waiter.reject(new Error(msg.error));
        else waiter.resolve(msg.result ?? {});
      } catch {
        // Ignore lines that are not JSON.
      }
    }
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    process.stderr.write(chunk);
  });
  return {
    async ask(cmd, args = {}, timeoutMs = 8_000) {
      await readyWait;
      const id = nextId;
      nextId += 1;
      return await new Promise<Reply>((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`${cmd} timed out`));
        }, timeoutMs);
        pending.set(id, {
          resolve: (value) => {
            clearTimeout(timer);
            resolve(value);
          },
          reject: (error) => {
            clearTimeout(timer);
            reject(error);
          },
        });
        child.stdin?.write(`${JSON.stringify({ id, cmd, ...args })}\n`);
      });
    },
    stop() {
      try {
        child.stdin?.write('stop\n');
      } catch {
        // Already gone.
      }
      child.kill();
    },
  };
}

function startHelper(mode: string, args: string[]): ChildProcess {
  return process.platform === 'win32'
    ? spawn('powershell.exe', ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', path.join(ROOT, 'windows.ps1'), mode, ...args], {
        stdio: ['pipe', 'pipe', 'pipe'],
      })
    : spawn('swift', [path.join(ROOT, 'macos.swift'), mode, ...args], { stdio: ['pipe', 'pipe', 'pipe'] });
}

function collectEvents(child: ChildProcess): Array<{ at: number; event: string; why?: string }> {
  const events: Array<{ at: number; event: string; why?: string }> = [];
  let buffer = '';
  child.stdout?.on('data', (chunk: Buffer) => {
    buffer += chunk.toString('utf8');
    for (;;) {
      const cut = buffer.indexOf('\n');
      if (cut < 0) return;
      const line = buffer.slice(0, cut).trim();
      buffer = buffer.slice(cut + 1);
      if (line === '') continue;
      try {
        const msg = JSON.parse(line) as { event?: string; why?: string };
        if (typeof msg.event === 'string') events.push({ at: now(), event: msg.event, why: msg.why });
      } catch {
        // Ignore lines that are not JSON.
      }
    }
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    process.stderr.write(chunk);
  });
  return events;
}

function startWatch(driverPid: number, hwnd: number): Watch {
  const child = startHelper('watch', [String(driverPid), String(process.pid), String(hwnd)]);
  const events = collectEvents(child);
  return {
    child,
    events,
    stop() {
      child.kill();
    },
  };
}

function startInjectedWatch(): Watch {
  const child = startHelper('watch-injected', []);
  const events = collectEvents(child);
  return {
    child,
    events,
    stop() {
      child.kill();
    },
  };
}

async function startSign(): Promise<Sign> {
  const child = startHelper('sign', []);
  const events = collectEvents(child);
  const deadline = now() + 20_000;
  while (now() < deadline) {
    if (events.some((item) => item.event === 'ready')) {
      return {
        stop() {
          try {
            child.stdin?.write('stop\n');
          } catch {
            // Already gone.
          }
          child.kill();
        },
      };
    }
    if (events.some((item) => item.event === 'error') || gone(child)) throw new Error('stop sign failed to start');
    await sleep(20);
  }
  child.kill();
  throw new Error('stop sign did not become ready');
}

async function startDecoy(): Promise<Decoy> {
  const child = startHelper('decoy', []);
  let nextId = 1;
  let buffer = '';
  let hwnd = 0;
  let pid = 0;
  let ready: () => void = () => {};
  const readyWait = new Promise<void>((resolve) => {
    ready = resolve;
  });
  const pending = new Map<number, { resolve: (value: Reply) => void; reject: (error: Error) => void }>();
  child.stdout?.on('data', (chunk: Buffer) => {
    buffer += chunk.toString('utf8');
    for (;;) {
      const cut = buffer.indexOf('\n');
      if (cut < 0) return;
      const line = buffer.slice(0, cut).trim();
      buffer = buffer.slice(cut + 1);
      if (line === '') continue;
      try {
        const msg = JSON.parse(line) as { event?: string; hwnd?: number; pid?: number; id?: number; result?: Reply; error?: string };
        if (msg.event === 'ready') {
          hwnd = numOf(msg.hwnd);
          pid = numOf(msg.pid);
          ready();
          continue;
        }
        if (typeof msg.id !== 'number') continue;
        const waiter = pending.get(msg.id);
        if (!waiter) continue;
        pending.delete(msg.id);
        if (msg.error) waiter.reject(new Error(msg.error));
        else waiter.resolve(msg.result ?? {});
      } catch {
        // Ignore lines that are not JSON.
      }
    }
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    process.stderr.write(chunk);
  });
  const started = now();
  while (now() - started < 20_000) {
    const done = await Promise.race([readyWait.then(() => true), sleep(50).then(() => false)]);
    if (done) break;
  }
  if (hwnd === 0) {
    child.kill();
    throw new Error('decoy window did not appear');
  }
  return {
    hwnd,
    pid,
    async read() {
      const id = nextId;
      nextId += 1;
      const result = await new Promise<Reply>((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error('decoy read timed out'));
        }, 5_000);
        pending.set(id, {
          resolve: (value) => {
            clearTimeout(timer);
            resolve(value);
          },
          reject: (error) => {
            clearTimeout(timer);
            reject(error);
          },
        });
        child.stdin?.write(`${JSON.stringify({ id, cmd: 'read' })}\n`);
      });
      return textOf(result['text']);
    },
    stop() {
      try {
        child.stdin?.write('stop\n');
      } catch {
        // Already gone.
      }
      child.kill();
    },
  };
}

async function waitReady(watch: Watch, ms = 20_000): Promise<void> {
  const deadline = now() + ms;
  while (now() < deadline) {
    if (watch.events.some((item) => item.event === 'ready')) return;
    if (watch.events.some((item) => item.event === 'error') || gone(watch.child)) throw new Error('watcher failed to start');
    await sleep(20);
  }
  throw new Error('watcher did not become ready');
}

function lastAlive(watch: Watch): number | undefined {
  for (let i = watch.events.length - 1; i >= 0; i -= 1) {
    const item = watch.events[i];
    if (item !== undefined && (item.event === 'alive' || item.event === 'ready')) return item.at;
  }
  return undefined;
}

function watchHealthy(watch: Watch | undefined): boolean {
  if (watch === undefined || gone(watch.child)) return false;
  const at = lastAlive(watch);
  return at !== undefined && now() - at <= HEARTBEAT_STALE_MS;
}

function stopEvent(watch: Watch): { at: number; event: string; why?: string } | undefined {
  return watch.events.find((item) => item.event === 'stop');
}

function groupsOf(text: string, size: number): string[] {
  const parts = [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(text)].map((part) => part.segment);
  const groups: string[] = [];
  for (let at = 0; at < parts.length; at += size) groups.push(parts.slice(at, at + size).join(''));
  return groups;
}

function driverAnswer(result: ToolResult): string {
  return JSON.stringify({ ok: result.ok, text: result.text, data: result.data });
}

async function bringFront(host: Host, driver: Driver, pid: number, windowId: number): Promise<ToolResult> {
  if (process.platform === 'win32') {
    return driver.call('bring_to_front', { pid, window_id: windowId });
  }
  const focused = await host.ask('focusWindow', { hwnd: windowId, pid });
  return { ok: focused['ok'] === true, text: JSON.stringify(focused), data: focused, raw: focused };
}

async function typeGroup(driver: Driver, pid: number, windowId: number, text: string, method: TypeMethod): Promise<ToolResult> {
  if (method === 'press_key') {
    let last: ToolResult = { ok: true, text: '', data: {}, raw: {} };
    for (const ch of text) {
      if (!driver.alive()) return { ok: false, text: 'driver ended', data: {}, raw: {} };
      last = await pressChar(driver, pid, windowId, ch);
      if (!last.ok) return last;
    }
    return last;
  }
  if (method === 'type_text_desktop') {
    return driver.call('type_text', {
      scope: 'desktop',
      text,
      delivery_mode: 'foreground',
      delay_ms: 0,
      literal: true,
    });
  }
  return driver.call('type_text', {
    pid,
    window_id: windowId,
    text,
    delivery_mode: 'foreground',
    delay_ms: method === 'type_text_paced' ? 12 : 0,
    literal: true,
  });
}

async function pressChar(driver: Driver, pid: number, windowId: number, ch: string): Promise<ToolResult> {
  if (ch === ' ') {
    return driver.call('press_key', { pid, window_id: windowId, key: 'space', delivery_mode: 'foreground' });
  }
  if (/^[A-Z]$/.test(ch)) {
    return driver.call('press_key', {
      pid,
      window_id: windowId,
      key: ch.toLowerCase(),
      modifiers: ['shift'],
      delivery_mode: 'foreground',
    });
  }
  return driver.call('press_key', { pid, window_id: windowId, key: ch, delivery_mode: 'foreground' });
}

async function saveNote(driver: Driver, pid: number, windowId: number): Promise<ToolResult> {
  const modifiers = process.platform === 'darwin' ? ['cmd'] : ['ctrl'];
  return driver.call('press_key', {
    pid,
    window_id: windowId,
    key: 's',
    modifiers,
    delivery_mode: 'foreground',
  });
}

async function waitFile(file: string, expected: string, ms = 2_000): Promise<string> {
  const deadline = now() + ms;
  let last = '';
  while (now() < deadline) {
    try {
      last = readFileSync(file, 'utf8');
      if (last === expected) return last;
    } catch {
      last = '';
    }
    await sleep(50);
  }
  return last;
}

async function stillOnTarget(host: Host, windowId: number, pid: number): Promise<boolean> {
  const quick = await host.ask('quick');
  const front = asRecord(quick['front']);
  const focus = asRecord(quick['focus']);
  return numOf(front['hwnd']) === windowId && numOf(focus['pid']) === pid && focus['password'] !== true;
}

async function readNote(host: Host, bound: Bound): Promise<string> {
  return textOf((await host.ask('read', { hwnd: bound.windowId, pid: bound.pid }))['text']);
}

async function closeNote(host: Host, bound: Bound): Promise<void> {
  try {
    await host.ask('close', { hwnd: bound.windowId, pid: bound.pid }, 5_000);
  } catch {
    // Closing must not hide the test result.
  }
}

async function openBound(host: Host, file: string): Promise<Bound> {
  writeFileSync(file, '');
  const opened = await host.ask('open', { file }, 20_000);
  const pid = numOf(opened['pid']);
  const windowId = numOf(opened['hwnd']);
  if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(windowId) || windowId === 0) {
    throw new Error(`open failed: ${JSON.stringify(opened)}`);
  }
  const driver = await startDriver({ pid, windowId });
  const brought = await bringFront(host, driver, pid, windowId);
  if (!brought.ok) {
    driver.end();
    throw new Error(`bring to front failed: ${driverAnswer(brought)}`);
  }
  await host.ask('focusWindow', { hwnd: windowId, pid });
  await sleep(150);
  return { pid, windowId, driver, file };
}

async function finishBound(host: Host, bound: Bound, watch?: Watch, sign?: Sign): Promise<void> {
  sign?.stop();
  watch?.stop();
  bound.driver.end();
  await bound.driver.waitExit(1_000);
  await closeNote(host, bound);
}

async function typeAll(
  host: Host,
  bound: Bound,
  text: string,
  method: TypeMethod,
  groupSize = GROUP,
  onWatch?: (watch: Watch) => void,
): Promise<TypeOutcome> {
  const watch = startWatch(bound.driver.pid, bound.windowId);
  onWatch?.(watch);
  await waitReady(watch);
  if (process.argv.includes('--hold-type')) console.log(`WATCH ${watch.child.pid ?? 0}`);
  if (!watchHealthy(watch)) {
    bound.driver.end();
    watch.stop();
    throw new Error('watcher is missing or silent');
  }
  const sign = await startSign();
  const started = now();
  let typed = '';
  let textAtStop = '';
  let stopAt: number | undefined;
  let why = '';
  let timedOut = false;
  const guard = setInterval(() => {
    if (!watchHealthy(watch) || stopEvent(watch) !== undefined || !bound.driver.alive()) {
      bound.driver.end();
    }
  }, 50);
  try {
    for (const group of groupsOf(text, groupSize)) {
      if (now() - started >= TYPE_LIMIT_MS) {
        timedOut = true;
        bound.driver.end();
        break;
      }
      if (!watchHealthy(watch)) {
        why = 'watcher';
        bound.driver.end();
        break;
      }
      const hit = stopEvent(watch);
      if (hit !== undefined || !bound.driver.alive()) {
        stopAt = hit?.at ?? now();
        why = hit?.why ?? 'ended';
        textAtStop = await readNote(host, bound).catch(() => typed);
        bound.driver.end();
        break;
      }
      if (!(await stillOnTarget(host, bound.windowId, bound.pid))) {
        stopAt = now();
        why = 'front';
        textAtStop = await readNote(host, bound).catch(() => typed);
        bound.driver.end();
        break;
      }
      const result = await typeGroup(bound.driver, bound.pid, bound.windowId, group, method).catch((error: unknown) => ({
        ok: false,
        text: error instanceof Error ? error.message : String(error),
        data: {},
        raw: {},
      }));
      if (!result.ok || !bound.driver.alive() || stopEvent(watch) !== undefined) {
        const late = stopEvent(watch);
        stopAt = late?.at ?? now();
        why = late?.why ?? (result.ok ? 'ended' : result.text);
        textAtStop = await readNote(host, bound).catch(() => typed);
        bound.driver.end();
        break;
      }
      typed += group;
    }
  } finally {
    clearInterval(guard);
    sign.stop();
  }
  const stopped = stopAt !== undefined || why === 'watcher' || !bound.driver.alive();
  if (stopped && stopAt === undefined) stopAt = stopEvent(watch)?.at ?? now();
  await bound.driver.waitExit(1_000);
  const exitAt = now();
  watch.stop();
  const live = await readNote(host, bound).catch(() => typed);
  const charsAfter = stopped ? Math.max(0, live.length - textAtStop.length) : 0;
  return {
    typed,
    live,
    stopped,
    why,
    stopMs: stopAt === undefined ? undefined : Math.max(0, exitAt - stopAt),
    charsAfter,
    timedOut,
  };
}

async function main(): Promise<void> {
  if (process.platform !== 'win32' && process.platform !== 'darwin') {
    throw new Error('This throwaway runs on Windows and macOS only.');
  }
  const work = mkdtempSync(path.join(tmpdir(), 'socket-fg-'));
  mkdirSync(work, { recursive: true });
  const report: Record<string, unknown> = { work, platform: process.platform };
  const host = startHost();
  const selfCheck = process.argv.includes('--self-check');
  const holdType = process.argv.includes('--hold-type');
  const stopTrial = process.argv.includes('--stop-trial');
  const skipHuman = process.argv.includes('--skip-human') || selfCheck || holdType || stopTrial;
  console.log(`Work folder ${work}`);
  if (!holdType) {
    console.log('This test will take the real mouse and keyboard.');
    console.log('Leave them alone until a stop test asks you to act.');
    for (let n = selfCheck ? 3 : 5; n > 0; n -= 1) {
      console.log(`Starting in ${n}...`);
      await sleep(1000);
    }
  }

  try {
    if (holdType) {
      report['hold'] = await runHold(host, work);
    } else if (selfCheck) {
      report['selfCheck'] = await runSelfCheck(host, work);
    } else if (stopTrial) {
      const label = process.argv[process.argv.indexOf('--stop-trial') + 1] ?? 'stop';
      report['stop'] = await runStopTrial(host, work, label);
    } else {
      const settings = await host.ask('settings');
      report['settings'] = settings;
      console.log(`Settings (unchanged): ${JSON.stringify(settings)}`);
      report['keys'] = await probeKeys(host, work);
      const method = chosenMethod(report['keys']);
      report['saves'] = await runSaves(host, work, method);
      report['speed'] = await runSpeed(host, work, method);
      report['interrupts'] = await runInterrupts(host, work, method);
      report['autocorrect'] = await runAutocorrect(host, work, method);
      if (skipHuman) console.log('Skipped the live stop tests.');
    }
  } finally {
    host.stop();
  }

  const out = path.join(work, 'report.json');
  writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
  console.log(`Report ${out}`);
  console.log(JSON.stringify(report, null, 2));
}

function chosenMethod(keys: unknown): TypeMethod {
  const chosen = asRecord(keys)['chosen'];
  if (chosen === 'type_text' || chosen === 'type_text_paced' || chosen === 'type_text_desktop' || chosen === 'press_key') {
    return chosen;
  }
  return 'press_key';
}

async function probeKeys(host: Host, work: string): Promise<Record<string, unknown>> {
  const methods: TypeMethod[] = ['type_text', 'type_text_paced', 'type_text_desktop', 'press_key'];
  const results: Record<string, unknown> = {};
  let chosen: TypeMethod | undefined;
  for (const method of methods) {
    const file = path.join(work, `keys-${method}.txt`);
    const bound = await openBound(host, file);
    const injected = startInjectedWatch();
    await waitReady(injected);
    const started = now();
    const typed = await typeAll(host, bound, SPECIAL, method);
    await sleep(250);
    const injectedCount = injected.events.filter((item) => item.event === 'injected').length;
    injected.stop();
    const live = typed.live;
    await finishBound(host, bound);
    const row = {
      ok: !typed.stopped && live === SPECIAL,
      injectedKeys: injectedCount,
      live,
      ms: now() - started,
      realKeys: injectedCount > 0,
      matched: live === SPECIAL,
      stopped: typed.stopped,
    };
    results[method] = row;
    console.log(`Key probe ${method}: ${JSON.stringify(row)}`);
    if (!chosen && row.ok && injectedCount > 0) chosen = method;
  }
  if (!chosen) throw new Error(`No real-key method landed the special string. ${JSON.stringify(results)}`);
  console.log(`Chosen typing method: ${chosen}`);
  return { chosen, results };
}

async function runSaves(host: Host, work: string, method: TypeMethod): Promise<unknown> {
  const rows = [];
  for (let i = 1; i <= SAVE_COUNT; i += 1) {
    const file = path.join(work, `save-${String(i).padStart(2, '0')}.txt`);
    const bound = await openBound(host, file);
    const typed = await typeAll(host, bound, SENTENCE, method);
    if (typed.stopped || typed.live !== SENTENCE) {
      await finishBound(host, bound);
      throw new Error(`save ${i} type failed: ${JSON.stringify(typed)}`);
    }
    const saved = await saveNote(bound.driver, bound.pid, bound.windowId);
    const disk = await waitFile(file, SENTENCE);
    const row = { i, typed: typed.live, saved: saved.ok, saveAnswer: driverAnswer(saved), disk, pass: saved.ok && disk === SENTENCE };
    await finishBound(host, bound);
    rows.push(row);
    console.log(`Save ${i}: ${row.pass ? 'pass' : 'FAIL'} ${row.saveAnswer}`);
    if (!row.pass) throw new Error(`Save ${i} failed. Driver answer: ${row.saveAnswer}. File: ${JSON.stringify(disk)}`);
  }
  return { passed: rows.length, rows };
}

async function runSpeed(host: Host, work: string, method: TypeMethod): Promise<unknown> {
  const rows = [];
  for (const size of [8, 16, 32]) {
    const file = path.join(work, `speed-${size}.txt`);
    const bound = await openBound(host, file);
    const started = now();
    const typed = await typeAll(host, bound, SENTENCE, method, size);
    const ms = now() - started;
    await finishBound(host, bound);
    const row = { size, ms, live: typed.live, aboutOneSecond: ms <= 1500, matched: typed.live === SENTENCE, stopped: typed.stopped };
    rows.push(row);
    console.log(`Speed group ${size}: ${ms} ms, text ${JSON.stringify(typed.live)}`);
    if (!row.matched) throw new Error(`speed ${size} failed: ${JSON.stringify(row)}`);
  }
  return rows;
}

async function runInterrupts(host: Host, work: string, method: TypeMethod): Promise<unknown> {
  const rows = [];
  for (let i = 1; i <= INTERRUPT_COUNT; i += 1) {
    const file = path.join(work, `int-${String(i).padStart(2, '0')}.txt`);
    const bound = await openBound(host, file);
    const cut = 8 + Math.floor(Math.random() * (LONG_TEXT.length / 2));
    let decoy: Decoy | undefined;
    const typer = typeAll(host, bound, LONG_TEXT, method);
    const opener = (async () => {
      while (decoy === undefined) {
        const live = await readNote(host, bound).catch(() => '');
        if (live.length >= cut) {
          decoy = await startDecoy();
          return;
        }
        if (!bound.driver.alive()) return;
        await sleep(20);
      }
    })();
    const typed = await typer;
    await opener;
    await sleep(200);
    const front = asRecord(await host.ask('front'));
    const pulledBack = numOf(front['hwnd']) === bound.windowId;
    const decoyText = decoy === undefined ? '' : await decoy.read();
    decoy?.stop();
    const extra = decoyText.startsWith('DO NOT TYPE HERE') ? decoyText.slice('DO NOT TYPE HERE'.length) : decoyText.replace('DO NOT TYPE HERE', '');
    await finishBound(host, bound);
    const row = {
      i,
      cut,
      note: typed.live,
      decoy: decoyText,
      landedInDecoy: extra.length,
      extra,
      pulledBack,
      stopMs: typed.stopMs,
      charsAfter: typed.charsAfter,
    };
    rows.push(row);
    console.log(`Interrupt ${i}: cut ${cut}, decoy extra ${JSON.stringify(extra)}, pulled back ${pulledBack}`);
  }
  return rows;
}

async function runAutocorrect(host: Host, work: string, method: TypeMethod): Promise<unknown> {
  const file = path.join(work, 'spell.txt');
  const bound = await openBound(host, file);
  const typed = await typeAll(host, bound, `${MISS} `, method);
  await sleep(400);
  const live = await readNote(host, bound);
  await finishBound(host, bound);
  const changed = !live.toLowerCase().includes(MISS);
  const row = { live, changed, miss: MISS, stopped: typed.stopped };
  console.log(`Autocorrect: ${JSON.stringify(row)}`);
  return row;
}

async function runHold(host: Host, work: string): Promise<unknown> {
  const file = path.join(work, 'hold.txt');
  const bound = await openBound(host, file);
  console.log(`DRIVER ${bound.driver.pid}`);
  const typed = await typeAll(host, bound, HOLD_TEXT, 'press_key');
  await finishBound(host, bound);
  return typed;
}

function driverAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function runSelfCheck(host: Host, work: string): Promise<unknown> {
  const watcherKill = await checkKillWatcher(host, work);
  const testKill = await checkKillTest();
  const row = { watcherKill, testKill, pass: watcherKill.pass && testKill.pass };
  console.log(`Self-check: ${JSON.stringify(row)}`);
  if (!row.pass) throw new Error(`self-check failed: ${JSON.stringify(row)}`);
  return row;
}

async function checkKillWatcher(host: Host, work: string): Promise<{ pass: boolean; driverGone: boolean; live: string }> {
  const file = path.join(work, 'kill-watcher.txt');
  const bound = await openBound(host, file);
  let watch: Watch | undefined;
  const typing = typeAll(host, bound, HOLD_TEXT, 'press_key', GROUP, (started) => {
    watch = started;
  });
  const readyDeadline = now() + 15_000;
  while (now() < readyDeadline && (watch === undefined || !watch.events.some((item) => item.event === 'ready'))) {
    await sleep(20);
  }
  const typedDeadline = now() + 5_000;
  while (now() < typedDeadline) {
    const live = await readNote(host, bound).catch(() => '');
    if (live.length > 0) break;
    await sleep(50);
  }
  watch?.stop();
  const typed = await typing;
  await sleep(400);
  const driverGone = !bound.driver.alive() && !driverAlive(bound.driver.pid);
  const live = await readNote(host, bound).catch(() => typed.live);
  await finishBound(host, bound, watch);
  const pass = driverGone && typed.live.length > 0;
  console.log(`Kill watcher: driver gone ${driverGone}, text ${JSON.stringify(live)}, why ${typed.why}`);
  return { pass, driverGone, live };
}

async function checkKillTest(): Promise<{ pass: boolean; driverGone: boolean; driverPid: number }> {
  const child = spawn(process.execPath, [path.join(ROOT, 'run.ts'), '--hold-type'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    cwd: path.resolve(ROOT, '..', '..'),
  });
  let driverPid = 0;
  let buf = '';
  child.stdout?.on('data', (chunk: Buffer) => {
    buf += chunk.toString('utf8');
    const match = /DRIVER (\d+)/.exec(buf);
    if (match?.[1] !== undefined) driverPid = Number(match[1]);
    process.stdout.write(chunk);
  });
  child.stderr?.on('data', (chunk: Buffer) => process.stderr.write(chunk));
  const deadline = now() + 20_000;
  while (now() < deadline && !/WATCH \d+/.test(buf)) await sleep(50);
  const driverMatch = /DRIVER (\d+)/.exec(buf);
  driverPid = driverMatch?.[1] === undefined ? 0 : Number(driverMatch[1]);
  if (driverPid === 0 || !/WATCH \d+/.test(buf)) {
    child.kill();
    throw new Error('hold-type did not start the driver and watcher');
  }
  await sleep(800);
  child.kill();
  await sleep(800);
  const driverGone = !driverAlive(driverPid);
  console.log(`Kill test: driver ${driverPid} gone ${driverGone}`);
  return { pass: driverGone, driverGone, driverPid };
}

export async function runStopTrial(host: Host, work: string, label: string): Promise<TypeOutcome> {
  const file = path.join(work, `${label}.txt`);
  const bound = await openBound(host, file);
  console.log(`STOP TEST ${label}: act now. Typing stops after 10 seconds either way.`);
  const typed = await typeAll(host, bound, HOLD_TEXT, 'press_key');
  await finishBound(host, bound);
  console.log(`STOP TEST ${label}: ${JSON.stringify(typed)}`);
  return typed;
}

const startedAsProgram = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (startedAsProgram) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
