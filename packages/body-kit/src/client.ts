// Connects a body executor, clock, brain number and outbox to the brain.
// Test switches are options here. They are never protocol messages.
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { PROTOCOL_VERSION, decodeBrainToBody, type BodyToBrain, type Capability } from 'protocol';
import { createBodyClock } from './brain-clock.ts';
import { openBrainNumberStore } from './brain-number.ts';
import { createOutbox, type Outbox } from './outbox.ts';

export const PING_EVERY_MS = 2_000;
export const HANDSHAKE_MS = 5_000;
export const PONG_WAIT_MS = 5_000;
export const BACKOFF_START_MS = 250;
export const BACKOFF_MAX_MS = 5_000;
export const BACKOFF_JITTER_MS = 50;
export const PROGRESS_RETRY_MS = 20;
export const EXIT_WAIT_MS = 100;
export const MAX_SOCKET_BYTES = 1024 * 1024;
export const BACKED_UP_BYTES = 64 * 1024;
export const STOP_KEEP_MS = 10_000;
export const RECORD_NAME = 'running.json';

export type TimerHandle = number | object;

export type BodyKind = Extract<BodyToBrain, { t: 'hello' }>['kind'];

export type ExecutorResult = {
  actionId: string;
  ok: boolean;
  code?: 'expired' | 'stopped' | 'invalid' | 'unsupported' | 'error';
  detail?: string;
};

export type ExecutorProgress = {
  actionId: string;
  label: string;
  state: 'next' | 'active' | 'done' | 'failed';
};

export type BodyExecutor = {
  start(): void;
  handleAct(act: { actionId: string; capability: string; args: unknown; expiresAt: number }): void;
  stop(): void;
  disconnect(): void;
  close(): void;
  heldCount(): number;
};

export type BodyExecutorOptions = {
  stateDir: string;
  now: () => number;
  timers: ClientTimers;
  abortEndMs?: number;
  onResult: (result: ExecutorResult) => void;
  onProgress?: (progress: ExecutorProgress) => void;
  onReady?: () => void;
};

export type ClientTimers = {
  setTimeout(callback: () => void, ms: number): TimerHandle;
  clearTimeout(handle: TimerHandle): void;
};

export type ClientSwitches = {
  abortEndMs?: number;
  delayMessageMs?: number;
  duplicateResult?: boolean;
  withholdResult?: boolean;
  clockOffsetMs?: number;
  floodProgress?: boolean;
  bufferedAmount?: () => number;
};

export type BodyClientOptions = {
  url: string;
  bodyId: string;
  stateDir: string;
  kind: BodyKind;
  capabilities: Capability[];
  createExecutor: (options: BodyExecutorOptions) => BodyExecutor;
  print?: (line: string) => void;
  timers?: ClientTimers;
  monoMs?: () => number;
  random?: () => number;
  switches?: ClientSwitches;
};

export type BodyClient = {
  userStop(source: 'voice' | 'key' | 'mouse' | 'button'): void;
  observe(sensor: string, data: unknown): void;
  dropConnection(): void;
  close(): Promise<void>;
};

const systemTimers: ClientTimers = {
  setTimeout(callback, ms) {
    return setTimeout(callback, ms);
  },
  clearTimeout(handle) {
    clearTimeout(handle as NodeJS.Timeout);
  },
};

function utf8Size(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

function messageSize(data: unknown): number {
  if (typeof data === 'string') return utf8Size(data);
  if (data instanceof ArrayBuffer) return data.byteLength;
  if (ArrayBuffer.isView(data)) return data.byteLength;
  if (typeof Blob !== 'undefined' && data instanceof Blob) return data.size;
  return utf8Size(String(data));
}

function isBinaryMessage(data: unknown): boolean {
  return typeof data !== 'string';
}

export function assertLocalBrainUrl(url: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('BRAIN_URL must be a ws://127.0.0.1 address.');
  }
  if (parsed.protocol !== 'ws:' || parsed.hostname !== '127.0.0.1') {
    throw new Error('BRAIN_URL must be a ws://127.0.0.1 address.');
  }
  return parsed;
}

export function startBodyClient(options: BodyClientOptions): BodyClient {
  assertLocalBrainUrl(options.url);
  const timers = options.timers ?? systemTimers;
  const monoMs = options.monoMs ?? (() => performance.now());
  const random = options.random ?? Math.random;
  const switches = options.switches ?? {};
  const print = (line: string) => {
    try {
      options.print?.(line);
    } catch {
      // Printing must not stop the client.
    }
  };

  const clock = createBodyClock({ monoMs });
  const numbers = openBrainNumberStore(options.stateDir);
  let socket: WebSocket | undefined;
  let generation = 0;
  let closed = false;
  let executorReady = false;
  let welcomed = false;
  let connectionMeasured = false;
  let reachedFirstPong = false;
  let pingId = 0;
  let backoffMs = BACKOFF_START_MS;
  let printedNumberProblem = false;
  let handshakeTimer: TimerHandle | undefined;
  let pingTimer: TimerHandle | undefined;
  let pongTimer: TimerHandle | undefined;
  let progressTimer: TimerHandle | undefined;
  let reconnectTimer: TimerHandle | undefined;
  let readyWaiters: Array<() => void> = [];
  let pendingStop: { source: 'voice' | 'key' | 'mouse' | 'button'; at: number } | undefined;
  let floodActionId: string | undefined;
  let floodTimer: TimerHandle | undefined;

  const clear = (handle: TimerHandle | undefined): undefined => {
    if (handle !== undefined) timers.clearTimeout(handle);
    return undefined;
  };

  const waitReady = (): Promise<void> => {
    if (executorReady) return Promise.resolve();
    return new Promise((resolve) => {
      readyWaiters.push(resolve);
    });
  };

  const markReady = () => {
    executorReady = true;
    const waiters = readyWaiters;
    readyWaiters = [];
    for (const waiter of waiters) waiter();
  };

  const sendRaw = (message: BodyToBrain): boolean => {
    if (!socket || socket.readyState !== WebSocket.OPEN) return false;
    try {
      socket.send(JSON.stringify(message));
      return true;
    } catch {
      return false;
    }
  };

  const bufferedBytes = (): number => {
    if (switches.bufferedAmount) return switches.bufferedAmount();
    return socket?.bufferedAmount ?? 0;
  };

  const flush = () => {
    outbox.flush();
    if (socket && socket.readyState === WebSocket.OPEN && bufferedBytes() > BACKED_UP_BYTES) {
      progressTimer = clear(progressTimer);
      progressTimer = timers.setTimeout(() => {
        progressTimer = undefined;
        flush();
      }, PROGRESS_RETRY_MS);
    }
  };

  const enqueue = (message: BodyToBrain) => {
    if (!welcomed && message.t !== 'hello') return;
    outbox.enqueue(message);
    flush();
  };

  const sendPendingStop = () => {
    const pending = pendingStop;
    pendingStop = undefined;
    if (!pending) return;
    if (monoMs() - pending.at > STOP_KEEP_MS) return;
    enqueue({ t: 'user_stop', source: pending.source });
  };

  const stopFlood = () => {
    floodActionId = undefined;
    floodTimer = clear(floodTimer);
  };

  const runningActionId = (): string | undefined => {
    const file = path.join(options.stateDir, RECORD_NAME);
    if (!existsSync(file)) return undefined;
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as { actionId?: unknown };
      return typeof parsed.actionId === 'string' ? parsed.actionId : undefined;
    } catch {
      return undefined;
    }
  };

  const startFlood = (actionId: string) => {
    if (!switches.floodProgress) return;
    if (runningActionId() !== actionId) return;
    stopFlood();
    floodActionId = actionId;
    const tick = () => {
      floodTimer = undefined;
      if (closed || floodActionId !== actionId || !welcomed) return;
      enqueue({ t: 'progress', actionId, label: 'flood', state: 'active' });
      floodTimer = timers.setTimeout(tick, 0);
    };
    tick();
  };

  const latestNow = (): number => {
    const latest = clock.latestNow();
    return (latest ?? 0) + (switches.clockOffsetMs ?? 0);
  };

  const sendResult = (result: ExecutorResult) => {
    print(`action ${result.actionId} ${result.ok ? 'ok' : (result.code ?? 'failed')}`);
    if (floodActionId === result.actionId) stopFlood();
    if (switches.withholdResult) return;
    const message: BodyToBrain = {
      t: 'result',
      actionId: result.actionId,
      ok: result.ok,
      ...(result.code !== undefined ? { code: result.code } : {}),
      ...(result.detail !== undefined ? { detail: result.detail } : {}),
    };
    enqueue(message);
    if (switches.duplicateResult) enqueue(message);
  };

  const outbox: Outbox = createOutbox({
    send: sendRaw,
    backedUp() {
      return !socket || socket.readyState !== WebSocket.OPEN || bufferedBytes() > BACKED_UP_BYTES;
    },
  });

  const executor: BodyExecutor = options.createExecutor({
    stateDir: options.stateDir,
    now: latestNow,
    timers,
    abortEndMs: switches.abortEndMs ?? 0,
    onResult: sendResult,
    onProgress(progress) {
      enqueue({ t: 'progress', actionId: progress.actionId, label: progress.label, state: progress.state });
    },
    onReady: markReady,
  });

  const stopExecutor = () => {
    print('stop');
    executor.stop();
  };

  const scheduleReconnect = () => {
    if (closed) return;
    const jitter = Math.floor(random() * BACKOFF_JITTER_MS);
    const delay = Math.min(BACKOFF_MAX_MS, backoffMs) + jitter;
    backoffMs = Math.min(BACKOFF_MAX_MS, backoffMs * 2);
    reconnectTimer = clear(reconnectTimer);
    reconnectTimer = timers.setTimeout(() => {
      reconnectTimer = undefined;
      void connectWhenReady();
    }, delay);
  };

  const drop = (reason: string) => {
    const current = socket;
    socket = undefined;
    generation += 1;
    handshakeTimer = clear(handshakeTimer);
    pingTimer = clear(pingTimer);
    pongTimer = clear(pongTimer);
    progressTimer = clear(progressTimer);
    stopFlood();
    welcomed = false;
    connectionMeasured = false;
    reachedFirstPong = false;
    executorReady = false;
    outbox.disconnect();
    executor.disconnect();
    print(`disconnect ${reason}`);
    try {
      current?.close();
    } catch {
      // Already closed.
    }
    void waitReady().then(() => {
      if (!closed) scheduleReconnect();
    });
  };

  const armHandshake = (mine: number) => {
    handshakeTimer = clear(handshakeTimer);
    handshakeTimer = timers.setTimeout(() => {
      handshakeTimer = undefined;
      if (closed || mine !== generation) return;
      if (!socket || socket.readyState !== WebSocket.OPEN || !welcomed || !reachedFirstPong) {
        drop('handshake timeout');
      }
    }, HANDSHAKE_MS);
  };

  const sendPing = () => {
    pingId += 1;
    clock.pingSent(pingId);
    enqueue({ t: 'ping', id: pingId });
    if (pongTimer === undefined) {
      pongTimer = timers.setTimeout(() => {
        pongTimer = undefined;
        if (!closed) drop('pong timeout');
      }, PONG_WAIT_MS);
    }
  };

  const schedulePing = () => {
    pingTimer = clear(pingTimer);
    pingTimer = timers.setTimeout(() => {
      pingTimer = undefined;
      if (closed || !welcomed) return;
      sendPing();
      schedulePing();
    }, PING_EVERY_MS);
  };

  const sendHello = () => {
    if (!socket || socket.readyState !== WebSocket.OPEN || !executorReady || welcomed) return;
    enqueue({
      t: 'hello',
      protocolVersion: PROTOCOL_VERSION,
      bodyId: options.bodyId,
      kind: options.kind,
      capabilities: options.capabilities,
    });
  };

  const handleBrainMessage = (text: string) => {
    const decoded = decodeBrainToBody(text);
    if (!decoded.ok) {
      if (decoded.error.isStop) stopExecutor();
      return;
    }
    const message = decoded.message;
    if (message.t === 'stop') {
      stopExecutor();
      return;
    }
    if (message.t === 'welcome') {
      const accepted = numbers.accept(message.brainNumber);
      if (!accepted.ok) {
        if (!printedNumberProblem) {
          printedNumberProblem = true;
          print(accepted.error);
        }
        drop(accepted.reason);
        return;
      }
      welcomed = true;
      print('connect');
      sendPendingStop();
      sendPing();
      schedulePing();
      return;
    }
    if (message.t === 'pong') {
      const accepted = clock.acceptPong(message.id, message.brainTime);
      if (accepted === 'accepted') {
        connectionMeasured = true;
        if (!reachedFirstPong) {
          reachedFirstPong = true;
          handshakeTimer = clear(handshakeTimer);
          backoffMs = BACKOFF_START_MS;
        }
        pongTimer = clear(pongTimer);
        pongTimer = timers.setTimeout(() => {
          pongTimer = undefined;
          if (!closed) drop('pong timeout');
        }, PONG_WAIT_MS);
      }
      return;
    }
    if (message.t === 'act') {
      if (!connectionMeasured || !clock.hasFreshMeasurement()) {
        enqueue({
          t: 'result',
          actionId: message.actionId,
          ok: false,
          code: 'error',
          detail: 'clock not measured',
        });
        return;
      }
      print(`action ${message.actionId}`);
      executor.handleAct({
        actionId: message.actionId,
        capability: message.capability,
        args: message.args,
        expiresAt: message.expiresAt,
      });
      startFlood(message.actionId);
    }
  };

  const connect = () => {
    if (closed) return;
    generation += 1;
    const mine = generation;
    welcomed = false;
    connectionMeasured = false;
    reachedFirstPong = false;
    armHandshake(mine);
    let next: WebSocket;
    try {
      next = new WebSocket(options.url);
    } catch {
      drop('connect failed');
      return;
    }
    socket = next;
    next.binaryType = 'arraybuffer';
    next.addEventListener('open', () => {
      if (mine !== generation || closed) return;
      sendHello();
    });
    next.addEventListener('message', (event) => {
      if (mine !== generation || closed) return;
      const data: unknown = event.data;
      if (isBinaryMessage(data) || messageSize(data) > MAX_SOCKET_BYTES) {
        drop(isBinaryMessage(data) ? 'binary' : 'too large');
        return;
      }
      const text = String(data);
      const delay = switches.delayMessageMs ?? 0;
      if (delay > 0) {
        timers.setTimeout(() => {
          if (mine !== generation || closed) return;
          handleBrainMessage(text);
        }, delay);
        return;
      }
      handleBrainMessage(text);
    });
    next.addEventListener('close', () => {
      if (mine !== generation || closed) return;
      drop('close');
    });
    next.addEventListener('error', () => {
      if (mine !== generation || closed) return;
      drop('error');
    });
  };

  const connectWhenReady = async () => {
    await waitReady();
    if (!closed) connect();
  };

  executor.start();
  void connectWhenReady();

  return {
    observe(sensor, data) {
      enqueue({ t: 'observe', sensor, at: latestNow(), data });
    },
    userStop(source) {
      stopExecutor();
      if (!welcomed) {
        pendingStop = { source, at: monoMs() };
        return;
      }
      enqueue({ t: 'user_stop', source });
    },
    dropConnection() {
      drop('dropped');
    },
    async close() {
      if (closed) return;
      closed = true;
      reconnectTimer = clear(reconnectTimer);
      handshakeTimer = clear(handshakeTimer);
      pingTimer = clear(pingTimer);
      pongTimer = clear(pongTimer);
      stopFlood();
      executor.stop();
      flush();
      const started = performance.now();
      while (socket && bufferedBytes() > 0 && performance.now() - started < EXIT_WAIT_MS) {
        await new Promise((resolve) => timers.setTimeout(() => resolve(undefined), 10));
      }
      progressTimer = clear(progressTimer);
      try {
        socket?.close();
      } catch {
        // Already closed.
      }
      socket = undefined;
      executor.close();
    },
  };
}
