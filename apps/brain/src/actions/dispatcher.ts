// The single path for actions. Checks, log writes and sendAct are direct calls.
// Stop, overdue results and disconnects are left for later tasks.
import { randomUUID } from 'node:crypto';
import type { BrainToBody, Capability } from 'protocol';
import { MAX_MESSAGE_BYTES } from 'protocol';
import type { BrainClock } from '../clock.ts';
import type { EventBus } from '../events/bus.ts';
import { ActionLogError, type NewLogEntry } from '../log/action-log.ts';
import { decide } from '../policy/decide.ts';
import type { LoadedPolicy } from '../policy/cedar.ts';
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

export const FLUSH_LIMIT = 20;
export const MAX_UNSAVED = 1000;
export const FINISHED_LIMIT = 1000;
export const ANOMALY_PER_BODY = 10;
export const ANOMALY_GLOBAL = 50;
export const ANOMALY_WINDOW_MS = 60_000;
export const MAX_EXPIRY_AHEAD_MS = 10 * 60 * 1000;
const DETAIL_LIMIT = 500;
const CAPABILITY_LIMIT = 64;
const ID_LIMIT = 128;

export type BodyLookup = {
  kind: string;
  capabilities: Capability[];
  canTakeActions: boolean;
};

export type BodyLink = {
  lookup(bodyId: string): BodyLookup | undefined;
  sendAct(bodyId: string, message: Act): 'sent' | 'not_sent' | 'unknown';
};

export type DispatcherLog = {
  append(entry: NewLogEntry): { seq: number };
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
  onError: (error: unknown) => void;
};

export type Dispatcher = {
  request(runId: string, bodyId: string, capability: string, args: unknown, expiresAt: number): RequestResult;
  onResult(bodyId: string, message: ResultMessage): void;
  flush(): void;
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

type SchemaCache = Map<string, z.ZodType>;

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

function utf8Size(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

export function createDispatcher(options: DispatcherOptions): Dispatcher {
  const open = new Map<string, LiveAction>();
  const unknown = new Map<string, LiveAction>();
  const finished = new Map<string, LiveAction>();
  const finishedOrder: string[] = [];
  const schemas = new Map<string, SchemaCache>();
  const unsaved: PendingWrite[] = [];
  const bodyLimits = new Map<string, BodyLimit>();
  const carriedBodySkips = new Map<string, number>();
  const globalTimes: number[] = [];
  let globalSkipped = 0;
  let logUnavailableSkips = 0;
  let dropped = 0;
  let blocked = false;

  const report = (error: unknown) => {
    try {
      options.onError(error);
    } catch {
      // A throwing error callback must not affect an action.
    }
  };

  const publish = (name: 'actionSent' | 'actionFinished', data: unknown) => {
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

  const flush = () => {
    let written = 0;
    while (unsaved.length > 0 && written < FLUSH_LIMIT) {
      const next = unsaved[0]!;
      try {
        const stored = options.log.append(next.entry);
        unsaved.shift();
        written += 1;
        next.publish?.(stored.seq);
      } catch (error) {
        if (isInvalid(error)) {
          report(error);
          unsaved.shift();
          continue;
        }
        report(error);
        blocked = true;
        return;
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

  const schemasFor = (bodyId: string, capabilities: Capability[]): SchemaCache => {
    let cached = schemas.get(bodyId);
    if (!cached) {
      cached = new Map();
      schemas.set(bodyId, cached);
    }
    for (const capability of capabilities) {
      if (!cached.has(capability.name)) {
        cached.set(capability.name, compileCapabilitySchema(capability.params));
      }
    }
    return cached;
  };

  const pruneLimits = (now: number) => {
    for (const [bodyId, limit] of bodyLimits) {
      if (now - limit.lastAt >= ANOMALY_WINDOW_MS) {
        if (limit.skipped > 0) carriedBodySkips.set(bodyId, (carriedBodySkips.get(bodyId) ?? 0) + limit.skipped);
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
    const skipped = limit.skipped + (carriedBodySkips.get(bodyId) ?? 0) + globalSkipped;
    carriedBodySkips.delete(bodyId);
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
      if (!body) {
        schemas.delete(bodyId);
        return refuse(action, 'body_missing');
      }
      if (!body.canTakeActions) return refuse(action, 'body_not_open');

      const declared = body.capabilities.find((item) => item.name === capability);
      if (!declared) return refuse(action, 'unknown_capability');

      if (hasProtoKey(args)) return refuse(action, 'bad_arguments', '__proto__');
      const json = toPlainJson(args);
      if (!json.ok) return refuse(action, 'bad_arguments', '(root)');
      if (hasProtoKey(json.args)) return refuse(action, 'bad_arguments', '__proto__');
      const schema = schemasFor(bodyId, body.capabilities).get(capability);
      if (!schema) return refuse(action, 'unknown_capability');
      const checked = checkArgs(schema, json.args);
      if (!checked.ok) return refuse(action, 'bad_arguments', checked.detail);

      const act: Act = {
        t: 'act',
        actionId,
        capability,
        args: json.args,
        expiresAt,
      };
      if (utf8Size(JSON.stringify(act)) > MAX_MESSAGE_BYTES) return refuse(action, 'too_large');

      const decision = decide(options.policy, {
        bodyId,
        bodyKind: body.kind,
        capability,
        declaredRisk: declared.risk,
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
          args: json.args,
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

  // Task 18: stop every run, bar actions, send stop. Not built here.
  // Task 19: overdue results and disconnects. Not built here.

  return { request, onResult, flush };
}
