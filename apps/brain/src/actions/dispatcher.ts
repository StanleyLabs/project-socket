// The single path for actions. Checks, log writes and sendAct are direct calls.
import { randomUUID } from 'node:crypto';
import type { BrainToBody, Capability, JsonSchema } from 'protocol';
import { MAX_MESSAGE_BYTES } from 'protocol';
import type { BrainClock } from '../clock.ts';
import type { EventBus } from '../events/bus.ts';
import { ActionLogError, type NewLogEntry } from '../log/action-log.ts';
import { decide } from '../policy/decide.ts';
import type { LoadedPolicy } from '../policy/cedar.ts';
import { createFactStore, skillPutsFacts, type FactStore } from '../facts.ts';
import {
  actionState,
  startAction,
  transitionAction,
  type ActionOutcome,
  type ActionSnapshot,
} from './action.machine.ts';
import { checkArgs, compileCapabilitySchema, hasProtoKey, toPlainJson } from './args.ts';
import type { Runs } from './runs.ts';
import type { z } from 'zod';

type Act = Extract<BrainToBody, { t: 'act' }>;
type ResultMessage = { t: 'result'; actionId: string; ok: boolean; code?: string; detail?: string };

export const FLUSH_LIMIT = 200;
export const MAX_UNSAVED = 1000;
export const FINISHED_LIMIT = 1000;
export const ANOMALY_PER_BODY = 10;
export const ANOMALY_GLOBAL = 50;
export const ANOMALY_WINDOW_MS = 60_000;
export const MAX_EXPIRY_AHEAD_MS = 10 * 60 * 1000;
export const STOP_LOG_LIMIT = 20;
export const STOP_LOG_WINDOW_MS = 60_000;
export const OVERDUE_GRACE_MS = 1000;
const DETAIL_LIMIT = 500;
const CAPABILITY_LIMIT = 64;
const ID_LIMIT = 128;

export type BodyLookup = {
  kind: string;
  capabilities: Capability[];
  canTakeActions: boolean;
  connectionId?: number;
};

export type BodyLink = {
  lookup(bodyId: string): BodyLookup | undefined;
  sendAct(bodyId: string, message: Act): 'sent' | 'not_sent' | 'unknown';
  stopAll(reason: string): string[];
  stopBody(bodyId: string, reason: string): string[];
};

export type StopSource = 'voice' | 'key' | 'mouse' | 'button' | 'brain' | 'unknown';

export type StopNotice = {
  source?: StopSource;
  requestedBy?: string | null;
  damaged?: boolean;
};

export type DispatcherLog = {
  append(entry: NewLogEntry): { seq: number };
  appendMany(entries: NewLogEntry[]): { seq: number }[];
};

export type ActionResult = {
  outcome: ActionOutcome;
  code?: string;
  detail?: string;
};

export type RequestResult = {
  actionId: string;
  outcome: Promise<ActionResult>;
};

export type DispatcherOptions = {
  clock: BrainClock;
  log: DispatcherLog;
  bus: EventBus;
  runs: Runs;
  policy: LoadedPolicy;
  bodies: BodyLink;
  facts?: FactStore;
  onError: (error: unknown) => void;
};

export type Dispatcher = {
  request(runId: string, bodyId: string, capability: string, args: unknown, expiresAt: number): RequestResult;
  onResult(bodyId: string, message: ResultMessage): void;
  onHeld(bodyId: string): void;
  stop(notice?: StopNotice): void;
  checkOverdue(): void;
  onDisconnect(bodyId: string): void;
  flush(): void;
  waitingCount(): number;
  facts(): FactStore;
};

type LiveAction = {
  actionId: string;
  runId: string;
  bodyId: string;
  capability: string;
  expiresAt: number;
  snapshot: ActionSnapshot;
  logRunId: string;
  logBodyId: string;
  logCapability: string;
  resolve: (result: ActionResult) => void;
  promise: Promise<ActionResult>;
  settled: boolean;
};

type PendingWrite = {
  entry: NewLogEntry;
  publish?: (seq: number) => void;
};

type BodyLimit = {
  times: number[];
  skipped: number;
  lastAt: number;
};

function shorten(text: string): string {
  return text.length <= DETAIL_LIMIT ? text : text.slice(0, DETAIL_LIMIT);
}

function logName(value: string, max: number): string {
  if (value.length === 0) return '(empty)';
  return value.length <= max ? value : value.slice(0, max);
}

function withCode(code: string | undefined, rest?: string): string | undefined {
  if (!code && (rest === undefined || rest === '')) return undefined;
  const text = code ? (rest ? `${code}: ${rest}` : code) : rest!;
  return shorten(text);
}

function isInvalid(error: unknown): boolean {
  return error instanceof ActionLogError && error.code === 'invalid';
}

function invalidIndex(error: unknown, size: number): number | undefined {
  if (!(error instanceof ActionLogError) || error.code !== 'invalid') return undefined;
  if (typeof error.index === 'number' && Number.isInteger(error.index) && error.index >= 0 && error.index < size) {
    return error.index;
  }
  const match = /\bentry (\d+)\b/.exec(error.message);
  if (!match) return undefined;
  const index = Number(match[1]);
  return Number.isInteger(index) && index >= 0 && index < size ? index : undefined;
}

function utf8Size(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

export function createDispatcher(options: DispatcherOptions): Dispatcher {
  const open = new Map<string, LiveAction>();
  const unknown = new Map<string, LiveAction>();
  const finished = new Map<string, LiveAction>();
  const finishedOrder: string[] = [];
  const schemas = new WeakMap<object, z.ZodType | null>();
  const unsaved: PendingWrite[] = [];
  const bodyLimits = new Map<string, BodyLimit>();
  const globalTimes: number[] = [];
  let globalSkipped = 0;
  let logUnavailableSkips = 0;
  let dropped = 0;
  let blocked = false;
  const stopLogTimes: number[] = [];
  let stopLogSkipped = 0;
  const facts = options.facts ?? createFactStore({ runs: options.runs, now: () => options.clock.now() });

  const report = (error: unknown) => {
    try {
      options.onError(error);
    } catch {
      // A throwing error callback must not affect an action.
    }
  };

  const publish = (name: 'actionSent' | 'actionFinished' | 'stopRequested', data: unknown) => {
    try {
      options.bus.publish(name, data as never);
    } catch (error) {
      report(error);
    }
  };

  const rememberFinished = (action: LiveAction) => {
    finished.set(action.actionId, action);
    finishedOrder.push(action.actionId);
    while (finishedOrder.length > FINISHED_LIMIT) {
      const oldest = finishedOrder.shift();
      if (oldest) finished.delete(oldest);
    }
  };

  const findAction = (actionId: string): LiveAction | undefined =>
    open.get(actionId) ?? unknown.get(actionId) ?? finished.get(actionId);

  const queueWrite = (pending: PendingWrite): boolean => {
    if (unsaved.length >= MAX_UNSAVED) {
      dropped += 1;
      report(new Error('Too many unsaved action log entries'));
      return false;
    }
    unsaved.push(pending);
    blocked = true;
    return true;
  };

  const writeCounts = (): boolean => {
    if (logUnavailableSkips > 0) {
      try {
        options.log.append({
          kind: 'log_unavailable',
          detail: shorten(`log_unavailable: skipped=${logUnavailableSkips}`),
        });
        logUnavailableSkips = 0;
      } catch (error) {
        if (isInvalid(error)) report(error);
        else {
          report(error);
          blocked = true;
          return false;
        }
      }
    }
    if (dropped > 0) {
      try {
        options.log.append({
          kind: 'log_dropped',
          detail: shorten(`log_dropped: dropped=${dropped}`),
        });
        dropped = 0;
      } catch (error) {
        if (isInvalid(error)) report(error);
        else {
          report(error);
          blocked = true;
          return false;
        }
      }
    }
    return true;
  };

  const publishSaved = (batch: PendingWrite[], stored: { seq: number }[]) => {
    for (let i = 0; i < batch.length; i += 1) batch[i]!.publish?.(stored[i]!.seq);
  };

  const saveOneByOne = (batch: PendingWrite[]): PendingWrite[] | null => {
    const leftover: PendingWrite[] = [];
    for (let i = 0; i < batch.length; i += 1) {
      const item = batch[i]!;
      try {
        const stored = options.log.append(item.entry);
        item.publish?.(stored.seq);
      } catch (error) {
        if (isInvalid(error)) {
          report(error);
          continue;
        }
        report(error);
        leftover.push(item, ...batch.slice(i + 1));
        blocked = true;
        return leftover;
      }
    }
    return leftover;
  };

  const saveBatch = (batch: PendingWrite[]): PendingWrite[] => {
    let remaining = batch;
    while (remaining.length > 0) {
      try {
        const stored = options.log.appendMany(remaining.map((item) => item.entry));
        publishSaved(remaining, stored);
        return [];
      } catch (error) {
        if (isInvalid(error)) {
          report(error);
          const index = invalidIndex(error, remaining.length);
          if (index === undefined) return saveOneByOne(remaining) ?? remaining;
          remaining = remaining.filter((_, i) => i !== index);
          continue;
        }
        report(error);
        blocked = true;
        return remaining;
      }
    }
    return [];
  };

  const flush = () => {
    if (unsaved.length > 0) {
      let size = Math.min(FLUSH_LIMIT, unsaved.length);
      while (size > 0) {
        const batch = unsaved.slice(0, size);
        try {
          const stored = options.log.appendMany(batch.map((item) => item.entry));
          unsaved.splice(0, size);
          publishSaved(batch, stored);
          break;
        } catch (error) {
          if (isInvalid(error)) {
            report(error);
            const index = invalidIndex(error, size);
            if (index === undefined) {
              const leftover = saveOneByOne(batch);
              unsaved.splice(0, size);
              if (leftover && leftover.length > 0) unsaved.unshift(...leftover);
              if (blocked) return;
              break;
            }
            unsaved.splice(index, 1);
            size -= 1;
            continue;
          }
          report(error);
          blocked = true;
          return;
        }
      }
    }
    if (unsaved.length > 0) {
      blocked = true;
      return;
    }
    if (!writeCounts()) return;
    blocked = false;
  };

  const save = (entry: NewLogEntry, onSaved?: (seq: number) => void): 'saved' | 'queued' | 'invalid' | 'dropped' => {
    const clean: NewLogEntry = {
      ...entry,
      ...(entry.detail !== undefined ? { detail: shorten(entry.detail) } : {}),
    };
    if (unsaved.length > 0 || blocked) flush();
    if (unsaved.length > 0 || blocked) {
      return queueWrite({ entry: clean, publish: onSaved }) ? 'queued' : 'dropped';
    }
    try {
      const stored = options.log.append(clean);
      onSaved?.(stored.seq);
      return 'saved';
    } catch (error) {
      if (isInvalid(error)) {
        report(error);
        return 'invalid';
      }
      report(error);
      blocked = true;
      return queueWrite({ entry: clean, publish: onSaved }) ? 'queued' : 'dropped';
    }
  };

  const settle = (action: LiveAction, result: ActionResult) => {
    if (action.settled) return;
    action.settled = true;
    action.resolve(result);
  };

  const finish = (action: LiveAction, outcome: ActionOutcome, code?: string, rest?: string) => {
    const detail = withCode(code, rest);
    const result: ActionResult = {
      outcome,
      ...(code !== undefined ? { code } : {}),
      ...(detail !== undefined ? { detail } : {}),
    };
    const entry: NewLogEntry = {
      kind: outcome,
      actionId: action.actionId,
      bodyId: action.logBodyId,
      runId: action.logRunId,
      capability: action.logCapability,
      ...(detail !== undefined ? { detail } : {}),
    };
    const publishFinished = (seq: number) => {
      publish('actionFinished', {
        seq,
        actionId: action.actionId,
        bodyId: action.logBodyId,
        runId: action.logRunId,
        outcome,
        ...(code !== undefined ? { code } : {}),
        ...(detail !== undefined ? { detail } : {}),
      });
    };
    const saved = save(entry, publishFinished);
    settle(action, result);
    if (saved === 'invalid') {
      // The outcome is known, but the bad entry is not published.
    }
    open.delete(action.actionId);
    if (outcome === 'unknown') {
      unknown.set(action.actionId, action);
      return;
    }
    unknown.delete(action.actionId);
    options.runs.closeAction(action.actionId);
    rememberFinished(action);
  };

  const apply = (action: LiveAction, event: Parameters<typeof transitionAction>[1]) => {
    const next = transitionAction(action.snapshot, event);
    action.snapshot = next.snapshot;
    return next.effects;
  };

  const refuse = (action: LiveAction, code: string, rest?: string): RequestResult => {
    if (actionState(action.snapshot) === 'requested') {
      apply(action, { type: 'checkFailed', code, detail: rest });
    }
    finish(action, 'refused', code, rest);
    return { actionId: action.actionId, outcome: action.promise };
  };

  const resultOf = (action: LiveAction, outcome: ActionOutcome, code?: string, rest?: string): ActionResult => {
    const detail = withCode(code, rest);
    return {
      outcome,
      ...(code !== undefined ? { code } : {}),
      ...(detail !== undefined ? { detail } : {}),
    };
  };

  const schemaFor = (params: JsonSchema): z.ZodType | undefined => {
    if (schemas.has(params)) return schemas.get(params) ?? undefined;
    try {
      const compiled = compileCapabilitySchema(params);
      schemas.set(params, compiled);
      return compiled;
    } catch (error) {
      report(error);
      schemas.set(params, null);
      return undefined;
    }
  };

  const pruneLimits = (now: number) => {
    for (const [bodyId, limit] of bodyLimits) {
      if (now - limit.lastAt >= ANOMALY_WINDOW_MS) {
        globalSkipped += limit.skipped;
        bodyLimits.delete(bodyId);
      }
    }
    while (globalTimes.length > 0 && now - globalTimes[0]! >= ANOMALY_WINDOW_MS) globalTimes.shift();
  };

  const logAnomaly = (kind: string, bodyId: string, actionId: string, rest?: string) => {
    const now = options.clock.now();
    pruneLimits(now);
    const logBodyId = logName(bodyId, ID_LIMIT);
    let limit = bodyLimits.get(bodyId);
    if (!limit) {
      limit = { times: [], skipped: 0, lastAt: now };
      bodyLimits.set(bodyId, limit);
    }
    limit.times = limit.times.filter((at) => now - at < ANOMALY_WINDOW_MS);
    const bodyFull = limit.times.length >= ANOMALY_PER_BODY;
    const globalFull = globalTimes.length >= ANOMALY_GLOBAL;
    if (bodyFull || globalFull) {
      if (bodyFull) limit.skipped += 1;
      else globalSkipped += 1;
      limit.lastAt = now;
      return;
    }
    const skipped = limit.skipped + globalSkipped;
    const detail = withCode(undefined, [rest, skipped > 0 ? `skipped=${skipped}` : undefined].filter(Boolean).join(' '));
    save({
      kind,
      actionId: logName(actionId, ID_LIMIT),
      bodyId: logBodyId,
      ...(detail !== undefined ? { detail } : {}),
    });
    limit.times.push(now);
    globalTimes.push(now);
    limit.skipped = 0;
    globalSkipped = 0;
    limit.lastAt = now;
  };

  const request = (
    runId: string,
    bodyId: string,
    capability: string,
    args: unknown,
    expiresAt: number,
  ): RequestResult => {
    const actionId = randomUUID();
    let resolve!: (result: ActionResult) => void;
    const outcome = new Promise<ActionResult>((done) => {
      resolve = done;
    });
    const action: LiveAction = {
      actionId,
      runId,
      bodyId,
      capability,
      expiresAt,
      snapshot: startAction().snapshot,
      logRunId: logName(runId, ID_LIMIT),
      logBodyId: logName(bodyId, ID_LIMIT),
      logCapability: logName(capability, CAPABILITY_LIMIT),
      resolve,
      promise: outcome,
      settled: false,
    };

    try {
      flush();
      if (unsaved.length > 0 || blocked) {
        logUnavailableSkips += 1;
        const result = resultOf(action, 'refused', 'log_unavailable');
        settle(action, result);
        return { actionId, outcome };
      }

      if (!options.runs.isActive(runId)) return refuse(action, 'run_ended');

      const body = options.bodies.lookup(bodyId);
      if (!body) return refuse(action, 'body_missing');
      if (!body.canTakeActions) return refuse(action, 'body_not_open');

      const declared = body.capabilities.find((item) => item.name === capability);
      if (!declared) return refuse(action, 'unknown_capability');

      let json: ReturnType<typeof toPlainJson>;
      try {
        if (hasProtoKey(args)) return refuse(action, 'bad_arguments', '__proto__');
        json = toPlainJson(args);
      } catch {
        return refuse(action, 'bad_arguments', '(root)');
      }
      if (!json.ok) return refuse(action, 'bad_arguments', '(root)');
      try {
        if (hasProtoKey(json.args)) return refuse(action, 'bad_arguments', '__proto__');
      } catch {
        return refuse(action, 'bad_arguments', '(root)');
      }
      const schema = schemaFor(declared.params);
      if (!schema) return refuse(action, 'internal_error');
      const checked = checkArgs(schema, json.args);
      if (!checked.ok) return refuse(action, 'bad_arguments', checked.detail);
      if (skillPutsFacts(checked.args)) return refuse(action, 'facts_in_args');

      const approved = facts.factsFor(bodyId, runId, capability);
      const actArgs =
        approved === undefined
          ? checked.args
          : { ...(checked.args as Record<string, unknown>), ...approved };

      const act: Act = {
        t: 'act',
        actionId,
        capability,
        args: actArgs,
        expiresAt,
      };
      if (utf8Size(JSON.stringify(act)) > MAX_MESSAGE_BYTES) return refuse(action, 'too_large');

      const decision = decide(options.policy, {
        bodyId,
        bodyKind: body.kind,
        capability,
        declaredRisk: declared.risk,
        ...(approved !== undefined ? { facts: approved } : {}),
      });
      if (decision.risk === 'ask') return refuse(action, 'needs_approval', decision.reason);
      if (decision.risk === 'blocked') return refuse(action, 'no_policy', decision.reason);

      if (!Number.isInteger(expiresAt) || expiresAt > options.clock.now() + MAX_EXPIRY_AHEAD_MS) {
        return refuse(action, 'bad_expiry');
      }
      if (expiresAt <= options.clock.now()) {
        apply(action, { type: 'pastExpiry' });
        finish(action, 'expired');
        return { actionId, outcome: action.promise };
      }

      apply(action, { type: 'checksPassed' });
      if (!options.runs.addAction(runId, actionId, bodyId)) return refuse(action, 'run_ended');

      const sentSave = save(
        {
          kind: 'sent',
          actionId,
          bodyId: action.logBodyId,
          runId: action.logRunId,
          capability: action.logCapability,
          args: actArgs,
        },
        (seq) => {
          publish('actionSent', {
            seq,
            actionId,
            bodyId: action.logBodyId,
            runId: action.logRunId,
            capability: action.logCapability,
            expiresAt,
          });
        },
      );
      if (sentSave === 'invalid') {
        apply(action, { type: 'logWriteFailed', code: 'internal_error' });
        finish(action, 'refused', 'internal_error');
        return { actionId, outcome };
      }
      if (sentSave !== 'saved') {
        apply(action, { type: 'logWriteFailed' });
        finish(action, 'refused', 'log_unavailable');
        return { actionId, outcome };
      }

      apply(action, { type: 'logSaved' });
      open.set(actionId, action);
      facts.rememberAction({
        actionId,
        bodyId,
        runId,
        connectionId: body.connectionId ?? 0,
      });

      let sendResult: 'sent' | 'not_sent' | 'unknown' = 'unknown';
      try {
        sendResult = options.bodies.sendAct(bodyId, act);
      } catch (error) {
        report(error);
        sendResult = 'unknown';
      }

      if (!open.has(actionId)) return { actionId, outcome };

      if (sendResult === 'not_sent') {
        apply(action, { type: 'notSent' });
        finish(action, 'refused', 'not_sent');
      } else if (sendResult !== 'sent') {
        apply(action, { type: 'sendFailed' });
        finish(action, 'unknown', 'send_failed');
      }
      return { actionId, outcome };
    } catch (error) {
      report(error);
      if (!action.settled) {
        finish(action, open.has(actionId) ? 'unknown' : 'refused', open.has(actionId) ? 'send_failed' : 'internal_error');
      }
      return { actionId, outcome };
    }
  };

  const onResult = (bodyId: string, message: ResultMessage) => {
    try {
      const action = findAction(message.actionId);
      if (!action) {
        logAnomaly('unrecognised_result', bodyId, message.actionId);
        return;
      }
      if (action.bodyId !== bodyId) {
        logAnomaly('wrong_body_result', bodyId, message.actionId);
        return;
      }
      const effects = apply(action, {
        type: 'result',
        ok: message.ok,
        ...(message.code !== undefined ? { code: message.code } : {}),
        ...(message.detail !== undefined ? { detail: message.detail } : {}),
      });
      for (const effect of effects) {
        if (effect.type === 'finish') {
          finish(action, effect.outcome, effect.code, effect.detail);
        } else if (effect.type === 'lateResult') {
          logAnomaly('late_result', bodyId, message.actionId);
          if (unknown.has(action.actionId)) {
            unknown.delete(action.actionId);
            options.runs.closeAction(action.actionId);
            rememberFinished(action);
          }
        } else if (effect.type === 'duplicateResult') {
          logAnomaly('duplicate_result', bodyId, message.actionId);
        }
      }
    } catch (error) {
      report(error);
    }
  };

  const writeStopLog = (entry: NewLogEntry, onSaved?: (seq: number) => void) => {
    const clean: NewLogEntry = {
      ...entry,
      ...(entry.detail !== undefined ? { detail: shorten(entry.detail) } : {}),
    };
    if (unsaved.length > 0 || blocked) {
      queueWrite({ entry: clean, publish: onSaved });
      return;
    }
    try {
      const stored = options.log.append(clean);
      onSaved?.(stored.seq);
    } catch (error) {
      if (isInvalid(error)) {
        report(error);
        return;
      }
      report(error);
      blocked = true;
      queueWrite({ entry: clean, publish: onSaved });
    }
  };

  const unknownWrite = (action: LiveAction, code?: string): PendingWrite => {
    const detail = withCode(code);
    const result: ActionResult = {
      outcome: 'unknown',
      ...(code !== undefined ? { code } : {}),
      ...(detail !== undefined ? { detail } : {}),
    };
    const entry: NewLogEntry = {
      kind: 'unknown',
      actionId: action.actionId,
      bodyId: action.logBodyId,
      runId: action.logRunId,
      capability: action.logCapability,
      ...(detail !== undefined ? { detail } : {}),
    };
    const publishFinished = (seq: number) => {
      publish('actionFinished', {
        seq,
        actionId: action.actionId,
        bodyId: action.logBodyId,
        runId: action.logRunId,
        outcome: 'unknown',
        ...(code !== undefined ? { code } : {}),
        ...(detail !== undefined ? { detail } : {}),
      });
    };
    settle(action, result);
    open.delete(action.actionId);
    unknown.set(action.actionId, action);
    return { entry, publish: publishFinished };
  };

  const savePending = (pending: PendingWrite[]) => {
    if (pending.length === 0) return;
    if (unsaved.length > 0 || blocked) {
      for (const item of pending) queueWrite(item);
      return;
    }
    for (const item of saveBatch(pending)) queueWrite(item);
  };

  const finishUnknown = (action: LiveAction, event: 'overdue' | 'disconnect' | 'stopTimeout', code?: string) => {
    apply(action, code !== undefined ? { type: event, code } : { type: event });
    if (actionState(action.snapshot) !== 'unknown') return undefined;
    return unknownWrite(action, code);
  };

  const retireUnknown = (bodyId: string) => {
    for (const action of [...unknown.values()]) {
      if (action.bodyId !== bodyId) continue;
      unknown.delete(action.actionId);
      rememberFinished(action);
    }
  };

  const onHeld = (bodyId: string) => {
    try {
      const heldActions = [...open.values()].filter((action) => action.bodyId === bodyId);
      const pending: PendingWrite[] = [];
      for (const action of heldActions) {
        const state = actionState(action.snapshot);
        if (state === 'sent') apply(action, { type: 'stop' });
        if (actionState(action.snapshot) === 'stopping') apply(action, { type: 'stopTimeout' });
        if (actionState(action.snapshot) !== 'unknown') continue;
        pending.push(unknownWrite(action));
      }
      savePending(pending);
    } catch (error) {
      report(error);
    }
  };

  const stop = (notice?: StopNotice) => {
    try {
      const damaged = notice?.damaged === true;
      const source: StopSource = damaged ? 'unknown' : (notice?.source ?? 'brain');
      const requestedBy = notice?.requestedBy ?? undefined;
      try {
        options.runs.endAll();
      } catch (error) {
        report(error);
      }
      try {
        facts.clearAll();
      } catch (error) {
        report(error);
      }
      let held: string[] = [];
      try {
        held = options.bodies.stopAll('stop') ?? [];
      } catch (error) {
        report(error);
      }
      try {
        for (const action of open.values()) {
          if (actionState(action.snapshot) === 'sent') apply(action, { type: 'stop' });
        }
      } catch (error) {
        report(error);
      }
      for (const bodyId of held) {
        try {
          onHeld(bodyId);
        } catch (error) {
          report(error);
        }
      }
      const now = options.clock.now();
      while (stopLogTimes.length > 0 && now - stopLogTimes[0]! >= STOP_LOG_WINDOW_MS) stopLogTimes.shift();
      if (stopLogTimes.length >= STOP_LOG_LIMIT) {
        stopLogSkipped += 1;
        return;
      }
      const detailParts = [
        `source=${source}`,
        requestedBy ? `requestedBy=${logName(requestedBy, ID_LIMIT)}` : undefined,
        `damaged=${damaged}`,
        stopLogSkipped > 0 ? `skipped=${stopLogSkipped}` : undefined,
      ].filter((part): part is string => part !== undefined);
      const detail = shorten(detailParts.join(' '));
      writeStopLog(
        {
          kind: 'stop_requested',
          ...(requestedBy ? { bodyId: logName(requestedBy, ID_LIMIT) } : {}),
          detail,
        },
        (seq) => {
          publish('stopRequested', {
            seq,
            source,
            ...(requestedBy ? { requestedBy } : {}),
          });
        },
      );
      stopLogTimes.push(now);
      stopLogSkipped = 0;
    } catch (error) {
      report(error);
    }
  };

  const takeStopLog = (
    bodyId: string,
  ): PendingWrite | undefined => {
    const now = options.clock.now();
    while (stopLogTimes.length > 0 && now - stopLogTimes[0]! >= STOP_LOG_WINDOW_MS) stopLogTimes.shift();
    if (stopLogTimes.length >= STOP_LOG_LIMIT) {
      stopLogSkipped += 1;
      return undefined;
    }
    const detailParts = [
      'source=brain',
      'damaged=false',
      stopLogSkipped > 0 ? `skipped=${stopLogSkipped}` : undefined,
    ].filter((part): part is string => part !== undefined);
    const detail = shorten(detailParts.join(' '));
    stopLogTimes.push(now);
    stopLogSkipped = 0;
    return {
      entry: {
        kind: 'stop_requested',
        bodyId: logName(bodyId, ID_LIMIT),
        detail,
      },
      publish: (seq) => {
        publish('stopRequested', {
          seq,
          source: 'brain',
          stoppedBodyId: bodyId,
        });
      },
    };
  };

  const checkOverdue = () => {
    try {
      const now = options.clock.now();
      const overdueBodies: string[] = [];
      const seen = new Set<string>();
      for (const action of open.values()) {
        if (actionState(action.snapshot) !== 'sent') continue;
        if (now < action.expiresAt + OVERDUE_GRACE_MS) continue;
        if (seen.has(action.bodyId)) continue;
        seen.add(action.bodyId);
        overdueBodies.push(action.bodyId);
      }
      if (overdueBodies.length === 0) return;

      const pending: PendingWrite[] = [];
      const heldIds: string[] = [];
      for (const bodyId of overdueBodies) {
        try {
          const ended = options.runs.endOnBody(bodyId);
          for (const runId of ended) facts.forgetRun(runId);
        } catch (error) {
          report(error);
        }
        try {
          heldIds.push(...(options.bodies.stopBody(bodyId, 'stop') ?? []));
        } catch (error) {
          report(error);
        }
        const overdueIds = new Set<string>();
        for (const action of open.values()) {
          if (action.bodyId !== bodyId) continue;
          if (actionState(action.snapshot) !== 'sent') continue;
          if (now < action.expiresAt + OVERDUE_GRACE_MS) continue;
          overdueIds.add(action.actionId);
        }
        for (const actionId of overdueIds) {
          const action = open.get(actionId);
          if (!action) continue;
          try {
            const write = finishUnknown(action, 'overdue', 'overdue');
            if (write) pending.push(write);
          } catch (error) {
            report(error);
          }
        }
        for (const action of open.values()) {
          if (action.bodyId !== bodyId) continue;
          if (actionState(action.snapshot) !== 'sent') continue;
          try {
            apply(action, { type: 'stop' });
          } catch (error) {
            report(error);
          }
        }
      }
      for (const bodyId of heldIds) {
        try {
          onHeld(bodyId);
        } catch (error) {
          report(error);
        }
      }
      for (const bodyId of overdueBodies) {
        const stopLog = takeStopLog(bodyId);
        if (stopLog) pending.push(stopLog);
      }
      savePending(pending);
    } catch (error) {
      report(error);
    }
  };

  const onDisconnect = (bodyId: string) => {
    try {
      const pending: PendingWrite[] = [];
      for (const action of [...open.values()]) {
        if (action.bodyId !== bodyId) continue;
        const state = actionState(action.snapshot);
        if (state !== 'sent' && state !== 'stopping') continue;
        try {
          const write = finishUnknown(action, 'disconnect', 'body_disconnected');
          if (write) pending.push(write);
        } catch (error) {
          report(error);
        }
      }
      retireUnknown(bodyId);
      try {
        facts.clearBody(bodyId);
      } catch (error) {
        report(error);
      }
      try {
        options.runs.clearBody(bodyId);
      } catch (error) {
        report(error);
      }
      savePending(pending);
    } catch (error) {
      report(error);
    }
  };

  const waitingCount = () => unsaved.length + (logUnavailableSkips > 0 ? 1 : 0) + (dropped > 0 ? 1 : 0);

  return { request, onResult, onHeld, stop, checkOverdue, onDisconnect, flush, waitingCount, facts: () => facts };
}
