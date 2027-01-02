// WebSocket adapter for body connections. This is the only brain file that
// imports `ws`. It runs connection-machine effects and timers; it never
// changes a body's state except by sending an event to the machine.
import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import { PROTOCOL_VERSION, decodeBodyToBrain, type BodyToBrain, type BrainToBody } from 'protocol';
import type { BrainClock } from '../clock.ts';
import type { EventBus } from '../events/bus.ts';
import type { NewLogEntry } from '../log/action-log.ts';
import { bodyLookup, bodyState, createBodyRegistry, type BodyRecord } from './bodies.ts';
import { canSend, openActionIds, STOP_WAIT_MS, stopDeadline } from './connection.machine.ts';
import { createProgressLimit } from './progress-limit.ts';

export const HELLO_TIMEOUT_MS = 5_000;
export const PING_TIMEOUT_MS = 5_000;
export const LIVENESS_TIMEOUT_MS = 5_000;
export const DUPLICATE_PING_WAIT_MS = 1_000;
export const CLOSE_FORCE_MS = 1_000;
export const REQUEST_TIMEOUT_MS = 5_000;
export const MAX_WS_PAYLOAD_BYTES = 1024 * 1024;
export const HANDSHAKE_LOG_LIMIT = 10;
export const HANDSHAKE_LOG_WINDOW_MS = 60_000;
export const MAX_PENDING_DISCONNECTS = 100;
export const INVALID_MESSAGE_LIMIT = 10;
export const INVALID_MESSAGE_WINDOW_MS = 10_000;
export const MESSAGE_QUEUE_PAUSE = 100;
export const MESSAGE_QUEUE_RESUME = 50;

const HOST = '127.0.0.1';
const STOP_REASON_LIMIT = 500;

export type TimerHandle = number | object;

export type ServerTimers = {
  setTimeout(callback: () => void, ms: number): TimerHandle;
  clearTimeout(handle: TimerHandle): void;
};

export type BodyLog = {
  append(entry: NewLogEntry): unknown;
};

type ResultMessage = Extract<BodyToBrain, { t: 'result' }>;
type ActMessage = Extract<BrainToBody, { t: 'act' }>;
type UserStopSource = Extract<BodyToBrain, { t: 'user_stop' }>['source'];

export type UserStopNotice = {
  bodyId: string | null;
  source: UserStopSource | null;
  damaged: boolean;
};

export type SendActResult = 'sent' | 'not_sent' | 'unknown';

export type BodyServer = {
  readonly host: string;
  readonly port: number;
  lookup(bodyId: string): ReturnType<typeof bodyLookup>;
  sendAct(bodyId: string, message: ActMessage): SendActResult;
  stopAll(reason: string): string[];
  stopBody(bodyId: string, reason: string): string[];
  queuedCount(bodyId: string): number;
  close(): Promise<void>;
};

export type BodyServerOptions = {
  port: number;
  brainNumber: number;
  clock: BrainClock;
  timers: ServerTimers;
  log: BodyLog;
  bus: EventBus;
  onError: (error: unknown) => void;
  onUserStop: (notice: UserStopNotice) => void;
  onResult: (bodyId: string, message: ResultMessage, wasOpen: boolean) => void;
  onHeld: (bodyId: string) => void;
  onDisconnect: (bodyId: string, openActionIds: string[]) => void;
  onObserve?: (bodyId: string, connectionId: number, sensor: string, data: unknown) => void;
};

type IncomingMessage = {
  data: RawData;
  isBinary: boolean;
  text: string;
  decoded: ReturnType<typeof decodeBodyToBrain>;
};

type LiveConnection = {
  record: BodyRecord;
  socket: WebSocket;
  helloTimer: TimerHandle | undefined;
  pingTimer: TimerHandle | undefined;
  livenessTimer: TimerHandle | undefined;
  duplicateTimer: TimerHandle | undefined;
  forceCloseTimer: TimerHandle | undefined;
  stopTimer: TimerHandle | undefined;
  closing: boolean;
  helloAccepted: boolean;
  reachedOpen: boolean;
  disconnectNotified: boolean;
  heldNotified: boolean;
  invalidTimes: number[];
  inbox: IncomingMessage[];
  pumping: boolean;
  paused: boolean;
};

type PendingDisconnect = {
  bodyId: string;
};

function rawText(data: RawData): string {
  if (typeof data === 'string') return data;
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  return Buffer.from(data).toString('utf8');
}

function closeReason(reason: string): string {
  return reason.length <= 123 ? reason : reason.slice(0, 123);
}

function withSkip(detail: string, skipped: number): string {
  const text = skipped > 0 ? `${detail} skipped=${skipped}` : detail;
  return text.length <= 500 ? text : text.slice(0, 500);
}

function isUserStop(decoded: ReturnType<typeof decodeBodyToBrain>): boolean {
  if (decoded.ok) return decoded.message.t === 'user_stop';
  return decoded.error.isStop;
}

/** Starts the body WebSocket server on 127.0.0.1. Port 0 picks a free port. */
export async function startBodyServer(options: BodyServerOptions): Promise<BodyServer> {
  const registry = createBodyRegistry();
  const live = new Map<number, LiveConnection>();
  const pendingDisconnects: PendingDisconnect[] = [];
  const handshakeLogTimes: number[] = [];
  const sockets = new Set<Socket>();
  const requestTimers = new Map<Socket, TimerHandle>();
  const progressLimit = createProgressLimit(options.clock);
  let skippedHandshakeLogs = 0;
  let closed = false;

  const report = (error: unknown) => {
    try {
      options.onError(error);
    } catch {
      // An error callback must not crash the brain.
    }
  };

  const clearTimer = (handle: TimerHandle | undefined) => {
    if (handle !== undefined) options.timers.clearTimeout(handle);
  };

  const writeLog = (entry: NewLogEntry): boolean => {
    if (!flushPendingDisconnects()) return false;
    try {
      options.log.append(entry);
      return true;
    } catch (error) {
      report(error);
      return false;
    }
  };

  const publishDisconnected = (bodyId: string) => {
    try {
      options.bus.publish('bodyDisconnected', { bodyId });
    } catch (error) {
      report(error);
    }
  };

  const flushPendingDisconnects = (): boolean => {
    while (pendingDisconnects.length > 0) {
      const next = pendingDisconnects[0];
      if (!next) return true;
      try {
        options.log.append({ kind: 'body_disconnected', bodyId: next.bodyId });
      } catch (error) {
        report(error);
        return false;
      }
      pendingDisconnects.shift();
      publishDisconnected(next.bodyId);
    }
    return true;
  };

  const clearRequestTimer = (socket: Socket) => {
    const handle = requestTimers.get(socket);
    if (handle === undefined) return;
    clearTimer(handle);
    requestTimers.delete(socket);
  };

  const pruneHandshakeLogs = (now: number) => {
    while (handshakeLogTimes.length > 0 && now - handshakeLogTimes[0]! >= HANDSHAKE_LOG_WINDOW_MS) {
      handshakeLogTimes.shift();
    }
  };

  const writeHandshakeLog = (entry: NewLogEntry) => {
    const now = options.clock.now();
    pruneHandshakeLogs(now);
    if (handshakeLogTimes.length >= HANDSHAKE_LOG_LIMIT) {
      skippedHandshakeLogs += 1;
      return;
    }
    const detail = withSkip(entry.detail ?? '', skippedHandshakeLogs);
    const written = writeLog({ ...entry, detail: detail === '' ? undefined : detail });
    if (!written) return;
    handshakeLogTimes.push(now);
    skippedHandshakeLogs = 0;
  };

  const sendJson = (socket: WebSocket, message: unknown) => {
    if (socket.readyState !== WebSocket.OPEN) return;
    socket.send(JSON.stringify(message));
  };

  const clearStopTimer = (connection: LiveConnection) => {
    clearTimer(connection.stopTimer);
    connection.stopTimer = undefined;
  };

  const clearConnectionTimers = (connection: LiveConnection) => {
    clearTimer(connection.helloTimer);
    clearTimer(connection.pingTimer);
    clearTimer(connection.livenessTimer);
    clearTimer(connection.duplicateTimer);
    clearTimer(connection.forceCloseTimer);
    clearStopTimer(connection);
    connection.helloTimer = undefined;
    connection.pingTimer = undefined;
    connection.livenessTimer = undefined;
    connection.duplicateTimer = undefined;
    connection.forceCloseTimer = undefined;
  };

  const notifyHeld = (connection: LiveConnection) => {
    const bodyId = connection.record.bodyId;
    if (!bodyId || connection.heldNotified) return;
    if (bodyState(connection.record) !== 'held') return;
    connection.heldNotified = true;
    try {
      options.onHeld(bodyId);
    } catch (error) {
      report(error);
    }
  };

  const scheduleStopTimer = (connection: LiveConnection, ms: number) => {
    clearStopTimer(connection);
    const wait = Math.max(1, ms);
    connection.stopTimer = options.timers.setTimeout(() => {
      connection.stopTimer = undefined;
      if (connection.closing || connection.record.closed) return;
      const before = bodyState(connection.record);
      try {
        registry.apply(connection.record, { type: 'stopTimeout', brainTime: options.clock.now() });
      } catch (error) {
        report(error);
      }
      const after = bodyState(connection.record);
      if (after === 'stopping') {
        const deadline = stopDeadline(connection.record.snapshot);
        const left = deadline === null ? 1 : deadline - options.clock.now();
        scheduleStopTimer(connection, left);
        return;
      }
      if (before !== 'held' && after === 'held') notifyHeld(connection);
    }, wait);
  };

  const syncStopTimer = (connection: LiveConnection) => {
    if (bodyState(connection.record) === 'stopping') {
      if (connection.stopTimer === undefined) scheduleStopTimer(connection, STOP_WAIT_MS);
      return;
    }
    clearStopTimer(connection);
  };

  const afterMachine = (connection: LiveConnection, before: ReturnType<typeof bodyState>, notify: boolean) => {
    syncStopTimer(connection);
    if (notify && before !== 'held' && bodyState(connection.record) === 'held') notifyHeld(connection);
  };

  const stopReason = (reason: string) => (reason.length <= STOP_REASON_LIMIT ? reason : reason.slice(0, STOP_REASON_LIMIT));

  const stopOne = (connection: LiveConnection, reason: string): boolean => {
    if (connection.record.closed) return false;
    const before = bodyState(connection.record);
    let effects: ReturnType<typeof registry.apply> = [];
    try {
      effects = registry.apply(connection.record, { type: 'stop', brainTime: options.clock.now() });
    } catch (error) {
      report(error);
    }
    for (const effect of effects) {
      if (effect.type !== 'stop') continue;
      try {
        sendJson(connection.socket, { t: 'stop', reason: stopReason(reason) });
      } catch (error) {
        report(error);
      }
    }
    afterMachine(connection, before, false);
    return before !== 'held' && bodyState(connection.record) === 'held';
  };

  const notifyDisconnect = (connection: LiveConnection) => {
    const { record } = connection;
    const ids = openActionIds(record.snapshot);
    if (bodyState(record) !== 'closed') {
      registry.apply(record, { type: 'disconnect' });
    }
    if (!connection.reachedOpen || connection.disconnectNotified || !record.bodyId) return;
    connection.disconnectNotified = true;
    progressLimit.drop(record.bodyId);
    try {
      options.onDisconnect(record.bodyId, ids);
    } catch (error) {
      report(error);
    }
  };

  const finishDisconnect = (connection: LiveConnection) => {
    const { record } = connection;
    if (record.closed) return;
    if (record.published) {
      const saved = writeLog({ kind: 'body_disconnected', bodyId: record.bodyId ?? undefined });
      if (saved) {
        publishDisconnected(record.bodyId ?? '');
      } else if (record.bodyId) {
        if (pendingDisconnects.length >= MAX_PENDING_DISCONNECTS) {
          report(new Error('Too many unsaved body disconnects'));
        } else {
          pendingDisconnects.push({ bodyId: record.bodyId });
        }
      }
      record.published = false;
    }
    registry.release(record);
    live.delete(record.connectionId);
  };

  const drainInbox = (connection: LiveConnection) => {
    while (connection.inbox.length > 0) {
      const next = connection.inbox.shift();
      if (!next) break;
      try {
        handleIncoming(connection, next);
      } catch (error) {
        report(error);
      }
    }
    connection.pumping = false;
    resumeIfNeeded(connection);
  };

  const closeConnection = (connection: LiveConnection, reason: string) => {
    if (connection.closing) return;
    drainInbox(connection);
    if (connection.closing) return;
    connection.closing = true;
    clearTimer(connection.helloTimer);
    clearTimer(connection.pingTimer);
    clearTimer(connection.livenessTimer);
    clearTimer(connection.duplicateTimer);
    clearStopTimer(connection);
    connection.helloTimer = undefined;
    connection.pingTimer = undefined;
    connection.livenessTimer = undefined;
    connection.duplicateTimer = undefined;

    notifyDisconnect(connection);
    finishDisconnect(connection);

    try {
      if (connection.socket.readyState === WebSocket.OPEN || connection.socket.readyState === WebSocket.CONNECTING) {
        connection.socket.close(1008, closeReason(reason));
      }
    } catch (error) {
      report(error);
    }

    connection.forceCloseTimer = options.timers.setTimeout(() => {
      connection.forceCloseTimer = undefined;
      try {
        connection.socket.terminate();
      } catch (error) {
        report(error);
      }
    }, CLOSE_FORCE_MS);
  };

  const runEffects = (connection: LiveConnection, effects: ReturnType<typeof registry.apply>, reason: string) => {
    for (const effect of effects) {
      switch (effect.type) {
        case 'welcome':
          sendJson(connection.socket, { t: 'welcome', brainNumber: options.brainNumber });
          break;
        case 'pong':
          sendJson(connection.socket, { t: 'pong', id: effect.id, brainTime: effect.brainTime });
          break;
        case 'close':
          closeConnection(connection, reason);
          break;
        case 'unexpectedMessage':
        case 'actionNotAllowed':
        case 'stop':
          break;
        default:
          break;
      }
    }
  };

  const startLiveness = (connection: LiveConnection) => {
    clearTimer(connection.livenessTimer);
    connection.livenessTimer = options.timers.setTimeout(() => {
      connection.livenessTimer = undefined;
      if (connection.closing) return;
      const before = bodyState(connection.record);
      const effects = registry.apply(connection.record, {
        type: 'livenessMissed',
        brainTime: options.clock.now(),
      });
      runEffects(connection, effects, 'liveness missed');
      afterMachine(connection, before, true);
    }, LIVENESS_TIMEOUT_MS);
  };

  const markOpen = (connection: LiveConnection) => {
    const hello = connection.record.hello;
    if (!hello) return;
    connection.reachedOpen = true;
    const saved = writeLog({ kind: 'body_connected', bodyId: hello.bodyId });
    if (!saved) return;
    connection.record.published = true;
    try {
      options.bus.publish('bodyConnected', {
        bodyId: hello.bodyId,
        kind: hello.kind,
        capabilities: hello.capabilities,
      });
    } catch (error) {
      report(error);
    }
  };

  const checkDuplicate = (first: LiveConnection) => {
    if (first.closing) return;
    if (first.duplicateTimer !== undefined) return;
    let answered = false;
    const onPong = () => {
      answered = true;
      first.socket.off('pong', onPong);
      clearTimer(first.duplicateTimer);
      first.duplicateTimer = undefined;
    };
    first.socket.on('pong', onPong);
    try {
      first.socket.ping();
    } catch (error) {
      report(error);
    }
    first.duplicateTimer = options.timers.setTimeout(() => {
      first.duplicateTimer = undefined;
      first.socket.off('pong', onPong);
      if (!answered && !first.closing) closeConnection(first, 'duplicate body check failed');
    }, DUPLICATE_PING_WAIT_MS);
  };

  const callUserStop = (connection: LiveConnection, decoded: ReturnType<typeof decodeBodyToBrain>) => {
    const valid = decoded.ok && decoded.message.t === 'user_stop' ? decoded.message : undefined;
    try {
      options.onUserStop({
        bodyId: connection.helloAccepted ? connection.record.bodyId : null,
        source: valid ? valid.source : null,
        damaged: valid === undefined,
      });
    } catch (error) {
      report(error);
    }
  };

  const noteInvalid = (connection: LiveConnection, paths: string, size: number) => {
    const now = options.clock.now();
    connection.invalidTimes = connection.invalidTimes.filter((at) => now - at < INVALID_MESSAGE_WINDOW_MS);
    connection.invalidTimes.push(now);
    writeHandshakeLog({
      kind: 'invalid_message',
      bodyId: connection.record.bodyId ?? undefined,
      detail: `paths=${paths} size=${size}`,
    });
    if (connection.invalidTimes.length >= INVALID_MESSAGE_LIMIT) {
      closeConnection(connection, 'too many invalid messages');
    }
  };

  const handleFirstMessage = (connection: LiveConnection, incoming: IncomingMessage) => {
    if (incoming.isBinary) {
      writeHandshakeLog({ kind: 'bad_hello', detail: 'paths=(root) size=0' });
      const effects = registry.apply(connection.record, { type: 'badHello' });
      runEffects(connection, effects, 'bad hello');
      return;
    }
    const text = incoming.text;
    const decoded = incoming.decoded;
    if (!decoded.ok || decoded.message.t !== 'hello') {
      const size = decoded.ok ? Buffer.byteLength(text, 'utf8') : decoded.error.size;
      const paths = decoded.ok ? 't' : decoded.error.paths.join(',') || '(root)';
      writeHandshakeLog({
        kind: 'bad_hello',
        detail: `paths=${paths} size=${size}`,
      });
      const effects = registry.apply(connection.record, { type: 'badHello' });
      runEffects(connection, effects, 'bad hello');
      return;
    }

    const hello = decoded.message;
    if (hello.protocolVersion !== PROTOCOL_VERSION) {
      writeHandshakeLog({
        kind: 'protocol_mismatch',
        bodyId: hello.bodyId,
        detail: `protocolVersion ${hello.protocolVersion}`,
      });
      const effects = registry.apply(connection.record, { type: 'badHello' });
      runEffects(connection, effects, 'protocol version mismatch');
      return;
    }

    const claimed = registry.claim(connection.record, {
      bodyId: hello.bodyId,
      kind: hello.kind,
      capabilities: hello.capabilities,
    });
    if (claimed === 'stale') return;
    if (claimed === 'duplicate') {
      writeHandshakeLog({
        kind: 'duplicate_body',
        bodyId: hello.bodyId,
        detail: 'bodyId already connected',
      });
      closeConnection(connection, 'bodyId already connected');
      const holder = registry.holder(hello.bodyId);
      const first = holder ? live.get(holder.connectionId) : undefined;
      if (first) checkDuplicate(first);
      return;
    }

    connection.helloAccepted = true;
    clearTimer(connection.helloTimer);
    connection.helloTimer = undefined;
    const effects = registry.apply(connection.record, { type: 'hello' });
    runEffects(connection, effects, 'bad hello');
    connection.pingTimer = options.timers.setTimeout(() => {
      connection.pingTimer = undefined;
      if (connection.closing) return;
      const before = bodyState(connection.record);
      const timeoutEffects = registry.apply(connection.record, {
        type: 'pingTimeout',
        brainTime: options.clock.now(),
      });
      runEffects(connection, timeoutEffects, 'ping timeout');
      afterMachine(connection, before, true);
    }, PING_TIMEOUT_MS);
  };

  const handleLaterMessage = (connection: LiveConnection, incoming: IncomingMessage) => {
    if (incoming.isBinary) {
      closeConnection(connection, 'binary messages are not allowed');
      return;
    }
    const decoded = incoming.decoded;
    if (!decoded.ok) {
      const paths = decoded.error.paths.join(',') || '(root)';
      noteInvalid(connection, paths, decoded.error.size);
      return;
    }
    const message = decoded.message;
    if (message.t === 'ping') {
      const before = bodyState(connection.record);
      const effects = registry.apply(connection.record, {
        type: 'ping',
        id: message.id,
        brainTime: options.clock.now(),
      });
      runEffects(connection, effects, 'bad hello');
      afterMachine(connection, before, true);
      if (before === 'awaitingPing' && bodyState(connection.record) === 'open') {
        clearTimer(connection.pingTimer);
        connection.pingTimer = undefined;
        markOpen(connection);
        startLiveness(connection);
      } else if (bodyState(connection.record) === 'open' || bodyState(connection.record) === 'stopping' || bodyState(connection.record) === 'held') {
        if (!connection.record.published) markOpen(connection);
        startLiveness(connection);
      }
      return;
    }
    if (message.t === 'hello') {
      const before = bodyState(connection.record);
      const effects = registry.apply(connection.record, { type: 'hello' });
      runEffects(connection, effects, 'unexpected hello');
      afterMachine(connection, before, true);
      return;
    }
    if (message.t === 'result') {
      const bodyId = connection.record.bodyId;
      if (!bodyId) return;
      const before = bodyState(connection.record);
      const wasOpen = openActionIds(connection.record.snapshot).includes(message.actionId);
      registry.apply(connection.record, {
        type: 'result',
        actionId: message.actionId,
        brainTime: options.clock.now(),
      });
      afterMachine(connection, before, true);
      try {
        options.onResult(bodyId, message, wasOpen);
      } catch (error) {
        report(error);
      }
      return;
    }
    if (message.t === 'progress') {
      const bodyId = connection.record.bodyId;
      if (!bodyId) return;
      if (!openActionIds(connection.record.snapshot).includes(message.actionId)) return;
      if (!progressLimit.allow(bodyId)) return;
      try {
        options.bus.publish('progressReported', {
          bodyId,
          actionId: message.actionId,
          label: message.label,
          state: message.state,
          target: message.target,
        });
      } catch (error) {
        report(error);
      }
      return;
    }
    if (message.t === 'observe') {
      const bodyId = connection.record.bodyId;
      if (!bodyId) return;
      try {
        options.onObserve?.(bodyId, connection.record.connectionId, message.sensor, message.data);
      } catch (error) {
        report(error);
      }
    }
  };

  const handleStop = (connection: LiveConnection, decoded: ReturnType<typeof decodeBodyToBrain>) => {
    callUserStop(connection, decoded);
    if (!connection.helloAccepted && !connection.closing && !connection.record.closed) {
      const effects = registry.apply(connection.record, { type: 'badHello' });
      runEffects(connection, effects, 'bad hello');
    }
  };

  const handleIncoming = (connection: LiveConnection, incoming: IncomingMessage) => {
    if (isUserStop(incoming.decoded)) {
      handleStop(connection, incoming.decoded);
      return;
    }
    if (connection.closing || connection.record.closed) return;
    if (bodyState(connection.record) === 'awaitingHello') handleFirstMessage(connection, incoming);
    else handleLaterMessage(connection, incoming);
  };

  const resumeIfNeeded = (connection: LiveConnection) => {
    if (!connection.paused || connection.inbox.length >= MESSAGE_QUEUE_RESUME) return;
    connection.paused = false;
    try {
      connection.socket.resume();
    } catch (error) {
      report(error);
    }
  };

  const pump = (connection: LiveConnection) => {
    if (connection.pumping) return;
    connection.pumping = true;
    const step = () => {
      if (connection.inbox.length === 0) {
        connection.pumping = false;
        resumeIfNeeded(connection);
        if (connection.inbox.length > 0) pump(connection);
        return;
      }
      const handleNext = () => {
        const next = connection.inbox.shift();
        if (!next) return;
        try {
          handleIncoming(connection, next);
        } catch (error) {
          report(error);
          closeConnection(connection, 'connection error');
        }
      };
      const started = performance.now();
      handleNext();
      while (connection.inbox.length > 0 && performance.now() - started < 2) {
        handleNext();
      }
      resumeIfNeeded(connection);
      setImmediate(step);
    };
    step();
  };

  const onConnection = (socket: WebSocket) => {
    if (closed) {
      socket.terminate();
      return;
    }
    const record = registry.add();
    const connection: LiveConnection = {
      record,
      socket,
      helloTimer: undefined,
      pingTimer: undefined,
      livenessTimer: undefined,
      duplicateTimer: undefined,
      forceCloseTimer: undefined,
      stopTimer: undefined,
      closing: false,
      helloAccepted: false,
      reachedOpen: false,
      disconnectNotified: false,
      heldNotified: false,
      invalidTimes: [],
      inbox: [],
      pumping: false,
      paused: false,
    };
    live.set(record.connectionId, connection);

    connection.helloTimer = options.timers.setTimeout(() => {
      connection.helloTimer = undefined;
      if (connection.closing) return;
      const before = bodyState(record);
      const effects = registry.apply(record, { type: 'helloTimeout', brainTime: options.clock.now() });
      runEffects(connection, effects, 'hello timeout');
      afterMachine(connection, before, true);
    }, HELLO_TIMEOUT_MS);

    socket.on('message', (data, isBinary) => {
      const text = rawText(data);
      const decoded = decodeBodyToBrain(text);
      if (isUserStop(decoded)) {
        try {
          handleStop(connection, decoded);
        } catch (error) {
          report(error);
        }
        return;
      }
      if (
        decoded.ok &&
        connection.helloAccepted &&
        (decoded.message.t === 'result' || decoded.message.t === 'observe')
      ) {
        try {
          handleLaterMessage(connection, { data, isBinary, text, decoded });
        } catch (error) {
          report(error);
        }
        return;
      }
      connection.inbox.push({ data, isBinary, text, decoded });
      if (connection.inbox.length >= MESSAGE_QUEUE_PAUSE) {
        connection.paused = true;
        try {
          connection.socket.pause();
        } catch (error) {
          report(error);
        }
      }
      pump(connection);
    });

    socket.on('close', () => {
      try {
        drainInbox(connection);
        clearConnectionTimers(connection);
        if (!record.closed) {
          notifyDisconnect(connection);
          finishDisconnect(connection);
        }
      } catch (error) {
        report(error);
      }
    });

    socket.on('error', (error) => {
      report(error);
      try {
        closeConnection(connection, 'socket error');
      } catch (closeError) {
        report(closeError);
      }
    });
  };

  const httpServer: HttpServer = createServer((request, response) => {
    clearRequestTimer(request.socket);
    response.writeHead(404);
    response.end();
  });

  const wss = new WebSocketServer({
    server: httpServer,
    perMessageDeflate: false,
    maxPayload: MAX_WS_PAYLOAD_BYTES,
    verifyClient: (info, done) => {
      if (Object.hasOwn(info.req.headers, 'origin')) {
        done(false, 403, 'Origin refused');
        return;
      }
      done(true);
    },
  });

  httpServer.on('connection', (socket) => {
    sockets.add(socket);
    const timer = options.timers.setTimeout(() => {
      requestTimers.delete(socket);
      socket.destroy();
    }, REQUEST_TIMEOUT_MS);
    requestTimers.set(socket, timer);
    socket.on('close', () => {
      clearRequestTimer(socket);
      sockets.delete(socket);
    });
  });
  httpServer.on('upgrade', (_request, socket) => {
    clearRequestTimer(socket as Socket);
  });

  wss.on('connection', onConnection);
  wss.on('error', report);
  httpServer.on('error', report);

  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(options.port, HOST, () => {
      httpServer.off('error', reject);
      resolve();
    });
  });

  const address = httpServer.address() as AddressInfo;

  const queuedCount = (bodyId: string): number => {
    const holder = registry.holder(bodyId);
    if (!holder) return 0;
    return live.get(holder.connectionId)?.inbox.length ?? 0;
  };

  const lookup = (bodyId: string) => {
    const holder = registry.holder(bodyId);
    if (!holder) return undefined;
    return bodyLookup(holder);
  };

  const stopConnections = (connections: LiveConnection[], reason: string): string[] => {
    const held: LiveConnection[] = [];
    for (const connection of connections) {
      try {
        if (stopOne(connection, reason)) held.push(connection);
      } catch (error) {
        report(error);
      }
    }
    const heldIds: string[] = [];
    for (const connection of held) {
      const bodyId = connection.record.bodyId;
      if (!bodyId) continue;
      heldIds.push(bodyId);
      notifyHeld(connection);
    }
    return heldIds;
  };

  const stopAll = (reason: string): string[] => stopConnections([...live.values()], reason);

  const stopBody = (bodyId: string, reason: string): string[] => {
    const holder = registry.holder(bodyId);
    if (!holder) return [];
    const connection = live.get(holder.connectionId);
    if (!connection) return [];
    return stopConnections([connection], reason);
  };

  const sendAct = (bodyId: string, message: ActMessage): SendActResult => {
    const holder = registry.holder(bodyId);
    if (!holder) return 'not_sent';
    const connection = live.get(holder.connectionId);
    if (!connection || connection.closing || connection.record.closed) return 'not_sent';
    if (connection.socket.readyState !== WebSocket.OPEN) return 'not_sent';
    if (!canSend(holder.snapshot)) return 'not_sent';
    const before = bodyState(holder);
    const effects = registry.apply(holder, { type: 'actionSent', actionId: message.actionId });
    afterMachine(connection, before, true);
    if (effects.some((effect) => effect.type === 'actionNotAllowed')) return 'not_sent';
    if (!openActionIds(holder.snapshot).includes(message.actionId)) return 'not_sent';
    try {
      connection.socket.send(JSON.stringify(message));
      return 'sent';
    } catch (error) {
      report(error);
      return 'unknown';
    }
  };

  return {
    host: HOST,
    port: address.port,
    lookup,
    sendAct,
    stopAll,
    stopBody,
    queuedCount,
    async close() {
      if (closed) return;
      closed = true;
      flushPendingDisconnects();
      for (const connection of [...live.values()]) {
        closeConnection(connection, 'server closing');
        try {
          connection.socket.terminate();
        } catch (error) {
          report(error);
        }
        clearConnectionTimers(connection);
        if (!connection.record.closed) {
          notifyDisconnect(connection);
          finishDisconnect(connection);
        }
      }
      for (const socket of [...sockets]) {
        clearRequestTimer(socket);
        socket.destroy();
      }
      await new Promise<void>((resolve) => {
        wss.close(() => resolve());
      });
      await new Promise<void>((resolve, reject) => {
        httpServer.close((error) => {
          if (error) reject(error);
          else resolve();
        });
      });
    },
  };
}
