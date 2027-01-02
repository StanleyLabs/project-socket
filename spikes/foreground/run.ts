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
const ESC_GAP_MS = 1500;
const HUMAN_WAIT_MS = 120_000;
const NUDGE_NOTE = 'Nudges of a few pixels do not count.';
const LONG_TEXT = 'abcdefghijklmnopqrstuvwxyz0123456789ABCD'.repeat(6);

type Reply = Record<string, unknown>;
type TypeMethod = 'type_text' | 'type_text_paced' | 'type_text_desktop' | 'press_key';

type Host = {
  ask(cmd: string, args?: Record<string, unknown>, timeoutMs?: number): Promise<Reply>;
  stop(): void;
};

type Watch = {
  child: ChildProcess;
  events: Array<{ at: number; event: string }>;
  stop(): void;
};

type Decoy = {
  hwnd: number;
  pid: number;
  read(): Promise<string>;
  stop(): void;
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

function startWatch(mode: 'watch-input' | 'watch-front' | 'watch-injected', arg = ''): Watch {
  const child =
    process.platform === 'win32'
      ? spawn(
          'powershell.exe',
          ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', path.join(ROOT, 'windows.ps1'), mode, arg],
          { stdio: ['pipe', 'pipe', 'pipe'] },
        )
      : spawn('swift', [path.join(ROOT, 'macos.swift'), mode, arg], { stdio: ['pipe', 'pipe', 'pipe'] });
  const events: Array<{ at: number; event: string }> = [];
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
        const msg = JSON.parse(line) as { event?: string };
        if (typeof msg.event === 'string') events.push({ at: now(), event: msg.event });
      } catch {
        // Ignore lines that are not JSON.
      }
    }
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    process.stderr.write(chunk);
  });
  return {
    child,
    events,
    stop() {
      child.kill();
    },
  };
}

async function startDecoy(): Promise<Decoy> {
  const child =
    process.platform === 'win32'
      ? spawn('powershell.exe', ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', path.join(ROOT, 'windows.ps1'), 'decoy'], {
          stdio: ['pipe', 'pipe', 'pipe'],
        })
      : spawn('swift', [path.join(ROOT, 'macos.swift'), 'decoy'], { stdio: ['pipe', 'pipe', 'pipe'] });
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
    if (watch.events.some((item) => item.event === 'error')) throw new Error('watcher failed to start');
    await sleep(20);
  }
  throw new Error('watcher did not become ready');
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

function frontChanged(watch: Watch): boolean {
  return watch.events.some((item) => item.event === 'changed');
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

async function openBound(host: Host, file: string): Promise<{ pid: number; windowId: number; driver: Driver }> {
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
  return { pid, windowId, driver };
}

async function stillOnTarget(host: Host, windowId: number, pid: number): Promise<boolean> {
  const quick = await host.ask('quick');
  const front = asRecord(quick['front']);
  const focus = asRecord(quick['focus']);
  return numOf(front['hwnd']) === windowId && numOf(focus['pid']) === pid && focus['password'] !== true;
}

async function main(): Promise<void> {
  if (process.platform !== 'win32' && process.platform !== 'darwin') {
    throw new Error('This throwaway runs on Windows and macOS only.');
  }
  const skipHuman = process.argv.includes('--skip-human');
  const humanOnly = process.argv.includes('--human-only') || process.argv.includes('--escape-only');
  const escapeOnly = process.argv.includes('--escape-only');
  const work = mkdtempSync(path.join(tmpdir(), 'socket-fg-'));
  mkdirSync(work, { recursive: true });
  const report: Record<string, unknown> = { work, platform: process.platform };
  const host = startHost();
  console.log(`Work folder ${work}`);
  console.log('This test will take the real mouse and keyboard.');
  console.log('Leave them alone until it asks you to take over, then to press Esc twice.');
  const countdown = humanOnly ? 5 : 10;
  for (let n = countdown; n > 0; n -= 1) {
    console.log(`Starting in ${n}...`);
    await sleep(1000);
  }

  const settings = await host.ask('settings');
  report['settings'] = settings;
  console.log(`Settings (unchanged): ${JSON.stringify(settings)}`);

  try {
    let method: TypeMethod = 'press_key';
    if (!humanOnly) {
      report['keys'] = await probeKeys(host, work);
      method = chosenMethod(report['keys']);
      report['saves'] = await runSaves(host, work, method);
      report['speed'] = await runSpeed(host, work, method);
      report['interrupts'] = await runInterrupts(host, work, method);
      report['autocorrect'] = await runAutocorrect(host, work, method);
    } else {
      report['keys'] = { chosen: method, note: 'human-only uses the real-key method from the automated run' };
    }
    if (skipHuman) {
      report['takeover'] = { skipped: true };
      report['escape'] = { skipped: true };
      console.log('Skipped the live takeover and Esc tests.');
    } else if (escapeOnly) {
      report['takeover'] = { skipped: true, note: 'already measured' };
      report['escape'] = await runEscape(host, work, method);
    } else {
      report['takeover'] = await runTakeover(host, work, method);
      report['escape'] = await runEscape(host, work, method);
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
  return 'type_text';
}

async function probeKeys(host: Host, work: string): Promise<Record<string, unknown>> {
  const methods: TypeMethod[] = ['type_text', 'type_text_paced', 'type_text_desktop', 'press_key'];
  const results: Record<string, unknown> = {};
  let chosen: TypeMethod | undefined;
  for (const method of methods) {
    const file = path.join(work, `keys-${method}.txt`);
    const bound = await openBound(host, file);
    const injected = startWatch('watch-injected');
    await waitReady(injected);
    const started = now();
    const typed = await typeGroup(bound.driver, bound.pid, bound.windowId, SPECIAL, method);
    await sleep(250);
    const injectedCount = injected.events.filter((item) => item.event === 'injected').length;
    injected.stop();
    const live = textOf((await host.ask('read', { hwnd: bound.windowId, pid: bound.pid }))['text']);
    bound.driver.end();
    await bound.driver.waitExit(500);
    const row = {
      ok: typed.ok,
      answer: driverAnswer(typed),
      injectedKeys: injectedCount,
      live,
      ms: now() - started,
      realKeys: injectedCount > 0,
      matched: live === SPECIAL,
    };
    results[method] = row;
    console.log(`Key probe ${method}: ${JSON.stringify(row)}`);
    if (!chosen && typed.ok && injectedCount > 0 && live === SPECIAL) chosen = method;
    if (!typed.ok) console.log(`Driver answer for ${method}: ${driverAnswer(typed)}`);
  }
  if (!chosen) {
    for (const method of methods) {
      const row = asRecord(results[method]);
      if (row['ok'] === true && row['matched'] === true) {
        chosen = method;
        break;
      }
    }
  }
  if (!chosen) {
    const sentence = path.join(work, 'keys-sentence.txt');
    const bound = await openBound(host, sentence);
    const typed = await typeGroup(bound.driver, bound.pid, bound.windowId, SENTENCE, 'press_key');
    const live = textOf((await host.ask('read', { hwnd: bound.windowId, pid: bound.pid }))['text']);
    bound.driver.end();
    results['press_key_sentence'] = { ok: typed.ok, answer: driverAnswer(typed), live, matched: live === SENTENCE };
    if (typed.ok && live === SENTENCE) chosen = 'press_key';
  }
  if (!chosen) throw new Error(`No typing method landed the special string. ${JSON.stringify(results)}`);
  console.log(`Chosen typing method: ${chosen}`);
  return { chosen, results };
}

async function runSaves(host: Host, work: string, method: TypeMethod): Promise<unknown> {
  const rows = [];
  for (let i = 1; i <= SAVE_COUNT; i += 1) {
    const file = path.join(work, `save-${String(i).padStart(2, '0')}.txt`);
    const bound = await openBound(host, file);
    const typed = await typeGroup(bound.driver, bound.pid, bound.windowId, SENTENCE, method);
    if (!typed.ok) {
      bound.driver.end();
      throw new Error(`save ${i} type failed: ${driverAnswer(typed)}`);
    }
    const saved = await saveNote(bound.driver, bound.pid, bound.windowId);
    bound.driver.end();
    await bound.driver.waitExit(500);
    const disk = await waitFile(file, SENTENCE);
    const row = { i, typed: typed.ok, saved: saved.ok, saveAnswer: driverAnswer(saved), disk, pass: saved.ok && disk === SENTENCE };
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
    const frontWatch = startWatch('watch-front', String(bound.windowId));
    await waitReady(frontWatch);
    const started = now();
    try {
      for (const group of groupsOf(SENTENCE, size)) {
        if (frontChanged(frontWatch) || !bound.driver.alive()) {
          bound.driver.end();
          throw new Error(`front window changed during group size ${size}`);
        }
        if (!(await stillOnTarget(host, bound.windowId, bound.pid))) {
          bound.driver.end();
          throw new Error(`front window or focused control changed before a group of ${size}`);
        }
        const typed = await typeGroup(bound.driver, bound.pid, bound.windowId, group, method);
        if (!typed.ok) {
          bound.driver.end();
          throw new Error(`speed ${size} failed: ${driverAnswer(typed)}`);
        }
      }
    } finally {
      frontWatch.stop();
    }
    const ms = now() - started;
    bound.driver.end();
    await bound.driver.waitExit(500);
    const live = textOf((await host.ask('read', { hwnd: bound.windowId, pid: bound.pid }))['text']);
    const row = { size, ms, live, aboutOneSecond: ms <= 1500, matched: live === SENTENCE };
    rows.push(row);
    console.log(`Speed group ${size}: ${ms} ms, text ${JSON.stringify(live)}`);
  }
  return rows;
}

async function runInterrupts(host: Host, work: string, method: TypeMethod): Promise<unknown> {
  const rows = [];
  for (let i = 1; i <= INTERRUPT_COUNT; i += 1) {
    const file = path.join(work, `int-${String(i).padStart(2, '0')}.txt`);
    const bound = await openBound(host, file);
    const frontWatch = startWatch('watch-front', String(bound.windowId));
    await waitReady(frontWatch);
    const cut = 8 + Math.floor(Math.random() * (LONG_TEXT.length / 2));
    let typed = '';
    let interrupted = false;
    let decoy: Decoy | undefined;
    const killer = (async () => {
      while (!interrupted && bound.driver.alive()) {
        if (frontChanged(frontWatch)) {
          interrupted = true;
          bound.driver.end();
          return;
        }
        await sleep(5);
      }
    })();
    const typer = (async () => {
      for (const group of groupsOf(LONG_TEXT, 8)) {
        if (interrupted || !bound.driver.alive()) break;
        if (!(await stillOnTarget(host, bound.windowId, bound.pid))) break;
        const result = await typeGroup(bound.driver, bound.pid, bound.windowId, group, method).catch((error: unknown) => ({
          ok: false,
          text: error instanceof Error ? error.message : String(error),
          data: {},
          raw: {},
        }));
        if (!result.ok) break;
        typed += group;
        if (typed.length >= cut && !interrupted && decoy === undefined) {
          decoy = await startDecoy();
        }
      }
    })();
    await Promise.race([typer, sleep(20_000)]);
    interrupted = true;
    bound.driver.end();
    await killer;
    await bound.driver.waitExit(500);
    await sleep(300);
    const samples = [];
    for (let n = 0; n < 6; n += 1) {
      samples.push(asRecord(await host.ask('front')));
      await sleep(50);
    }
    frontWatch.stop();
    const pulledBack = samples.some((front) => numOf(front['hwnd']) === bound.windowId);
    const note = textOf((await host.ask('read', { hwnd: bound.windowId, pid: bound.pid }))['text']);
    const decoyText = decoy === undefined ? '' : await decoy.read();
    decoy?.stop();
    const extra = decoyText.startsWith('DO NOT TYPE HERE') ? decoyText.slice('DO NOT TYPE HERE'.length) : decoyText.replace('DO NOT TYPE HERE', '');
    const row = {
      i,
      cut,
      typedBeforeInterrupt: typed,
      note,
      decoy: decoyText,
      landedInDecoy: extra.length,
      extra,
      pulledBack,
      frontAfter: samples,
    };
    rows.push(row);
    console.log(`Interrupt ${i}: cut ${cut}, decoy extra ${JSON.stringify(extra)}, pulled back ${pulledBack}`);
  }
  return rows;
}

async function runAutocorrect(host: Host, work: string, method: TypeMethod): Promise<unknown> {
  const file = path.join(work, 'spell.txt');
  const bound = await openBound(host, file);
  const typed = await typeGroup(bound.driver, bound.pid, bound.windowId, `${MISS} `, method);
  await sleep(400);
  const live = textOf((await host.ask('read', { hwnd: bound.windowId, pid: bound.pid }))['text']);
  bound.driver.end();
  await bound.driver.waitExit(500);
  const changed = !live.toLowerCase().includes(MISS);
  const row = { typed: typed.ok, answer: driverAnswer(typed), live, changed, miss: MISS };
  console.log(`Autocorrect: ${JSON.stringify(row)}`);
  return row;
}

async function runTakeover(host: Host, work: string, method: TypeMethod): Promise<unknown> {
  const file = path.join(work, 'takeover.txt');
  const bound = await openBound(host, file);
  const watch = startWatch('watch-input');
  await waitReady(watch);
  console.log(`TAKEOVER: move the mouse, then type. ${NUDGE_NOTE}`);
  const started = now();
  const typer = (async () => {
    const text = 'the agent is typing a long line so you can take over now please keep going';
    while (bound.driver.alive() && now() - started < HUMAN_WAIT_MS) {
      for (const group of groupsOf(text, 8)) {
        if (!bound.driver.alive()) return;
        await typeGroup(bound.driver, bound.pid, bound.windowId, group, method).catch(() => undefined);
      }
    }
  })();
  let personAt: number | undefined;
  while (now() - started < HUMAN_WAIT_MS) {
    const hit = watch.events.find((item) => item.event === 'person');
    if (hit) {
      personAt = hit.at;
      bound.driver.end();
      break;
    }
    await sleep(5);
  }
  await typer;
  await bound.driver.waitExit(500);
  watch.stop();
  const heldBefore = await host.ask('held');
  await host.ask('release');
  const heldAfter = await host.ask('held');
  if (personAt === undefined) throw new Error('No real mouse or keyboard input arrived. The takeover test needs you at the machine.');
  const stopMs = now() - personAt;
  const row = { stopMs, heldBefore, heldAfter, driverGone: !bound.driver.alive() };
  console.log(`Takeover stop: ${stopMs} ms, held ${JSON.stringify({ heldBefore, heldAfter })}`);
  return row;
}

async function runEscape(host: Host, work: string, method: TypeMethod): Promise<unknown> {
  const file = path.join(work, 'escape.txt');
  const bound = await openBound(host, file);
  const watch = startWatch('watch-input');
  await waitReady(watch);
  console.log('ESC: press Esc twice while the notes window is in front.');
  const started = now();
  const typer = (async () => {
    const text = 'waiting for escape escape escape escape escape';
    while (bound.driver.alive() && now() - started < HUMAN_WAIT_MS) {
      for (const group of groupsOf(text, 8)) {
        if (!bound.driver.alive()) return;
        await typeGroup(bound.driver, bound.pid, bound.windowId, group, method).catch(() => undefined);
      }
    }
  })();
  let first: number | undefined;
  let secondAt: number | undefined;
  let sawEsc = false;
  while (now() - started < HUMAN_WAIT_MS) {
    const escs = watch.events.filter((item) => item.event === 'esc');
    if (escs.length >= 1 && !sawEsc) {
      sawEsc = true;
      console.log('Saw Esc. Press Esc again.');
    }
    if (escs.length >= 1 && first === undefined) first = escs[0]?.at;
    const startEsc = first;
    const second =
      startEsc === undefined
        ? undefined
        : escs.find((item) => item.at !== startEsc && item.at >= startEsc && item.at - startEsc <= ESC_GAP_MS);
    if (second !== undefined) {
      secondAt = second.at;
      bound.driver.end();
      break;
    }
    if (first !== undefined && now() - first > ESC_GAP_MS) first = undefined;
    await sleep(5);
  }
  await typer;
  await bound.driver.waitExit(500);
  watch.stop();
  const before = await host.ask('held');
  await host.ask('release');
  const after = await host.ask('held');
  if (secondAt === undefined) {
    throw new Error(sawEsc ? 'Only one Esc was seen. Press Esc twice within a second and a half.' : 'Esc twice was not seen. The Esc test needs you at the machine.');
  }
  const row = { stopMs: now() - secondAt, heldBeforeRelease: before, heldAfterRelease: after, sawEsc };
  console.log(`Esc stop: ${JSON.stringify(row)}`);
  return row;
}

const startedAsProgram = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (startedAsProgram) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
