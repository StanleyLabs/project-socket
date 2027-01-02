// Body facts for Cedar. Effect comes from this table, never from the body.
import type { Runs } from './actions/runs.ts';

export const OBSERVE_DATA_LIMIT = 4_096;
export const OBSERVE_LIMIT = 10;
export const OBSERVE_WINDOW_MS = 1_000;

export const FACT_KEYS = [
  'packageFamily',
  'publisher',
  'program',
  'window',
  'windowClass',
  'windowTitle',
  'controlType',
  'controlName',
  'controlClass',
  'effect',
] as const;

export type FactKey = (typeof FACT_KEYS)[number];
export type Facts = Partial<Record<FactKey, string>>;

export const EFFECT_BY_CAPABILITY: Record<string, string> = {
  'desktop.create_note': 'create',
  'desktop.open_note': 'open',
  'desktop.type_note': 'type',
  'desktop.save_note': 'save',
  'desktop.check_note': 'check',
};

const WINDOW_FACTS = [
  'packageFamily',
  'publisher',
  'program',
  'window',
  'controlType',
  'controlName',
  'controlClass',
  'effect',
] as const satisfies readonly FactKey[];

export const NEEDED_FACTS: Record<string, readonly FactKey[]> = {
  'desktop.create_note': ['effect'],
  'desktop.open_note': ['effect', 'program', 'packageFamily', 'publisher'],
  'desktop.type_note': WINDOW_FACTS,
  'desktop.save_note': WINDOW_FACTS,
  'desktop.check_note': WINDOW_FACTS,
};

const BODY_FACT_KEYS = FACT_KEYS.filter((key) => key !== 'effect');
const RISKY_LABEL = /\b(delete|remove|send|buy|install|format|share|overwrite)\b/i;

type ActionBind = {
  actionId: string;
  bodyId: string;
  runId: string;
  connectionId: number;
};

type StoredFacts = {
  bodyId: string;
  runId: string;
  connectionId: number;
  windowId?: string;
  facts: Facts;
};

export type FactStore = {
  rememberAction(bind: ActionBind): void;
  accept(input: { bodyId: string; connectionId: number; sensor: string; data: unknown }): boolean;
  factsFor(bodyId: string, runId: string, capability: string): Facts | undefined;
  forgetRun(runId: string): void;
  clearBody(bodyId: string): void;
  clearAll(): void;
  actionRun(actionId: string): string | undefined;
};

export function skillPutsFacts(args: unknown): boolean {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return false;
  return FACT_KEYS.some((key) => Object.hasOwn(args, key));
}

export function effectFor(capability: string): string | undefined {
  return EFFECT_BY_CAPABILITY[capability];
}

export function neededFacts(capability: string): readonly FactKey[] {
  return NEEDED_FACTS[capability] ?? [];
}

export function missingFact(capability: string, facts: Facts | undefined): boolean {
  const needed = neededFacts(capability);
  if (needed.length === 0) return false;
  if (!facts) return true;
  return needed.some((key) => typeof facts[key] !== 'string' || facts[key] === '');
}

export function labelRaisesRisk(facts: Facts | undefined): boolean {
  const name = facts?.controlName;
  if (name === undefined) return false;
  if (name.trim() === '') return true;
  return RISKY_LABEL.test(name);
}

function utf8Size(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

function asFacts(data: unknown): { actionId: string; bodyId?: string; facts: Facts } | undefined {
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return undefined;
  const record = data as Record<string, unknown>;
  if (typeof record['actionId'] !== 'string' || record['actionId'] === '') return undefined;
  const facts: Facts = {};
  for (const key of BODY_FACT_KEYS) {
    const value = record[key];
    if (value === undefined) continue;
    if (typeof value !== 'string') return undefined;
    facts[key] = value;
  }
  if (typeof record['windowId'] === 'string' && facts.window === undefined) facts.window = record['windowId'];
  return {
    actionId: record['actionId'],
    ...(typeof record['bodyId'] === 'string' ? { bodyId: record['bodyId'] } : {}),
    facts,
  };
}

export function createFactStore(options: { runs: Runs; now: () => number }): FactStore {
  const actions = new Map<string, ActionBind>();
  const byBody = new Map<string, StoredFacts>();
  const times = new Map<string, number[]>();

  const allow = (bodyId: string): boolean => {
    const now = options.now();
    const recent = times.get(bodyId) ?? [];
    while (recent.length > 0 && now - recent[0]! >= OBSERVE_WINDOW_MS) recent.shift();
    if (recent.length >= OBSERVE_LIMIT) {
      times.set(bodyId, recent);
      return false;
    }
    recent.push(now);
    times.set(bodyId, recent);
    return true;
  };

  return {
    rememberAction(bind) {
      actions.set(bind.actionId, bind);
    },
    accept(input) {
      let encoded: string;
      try {
        encoded = JSON.stringify(input.data) ?? '';
      } catch {
        return false;
      }
      if (utf8Size(encoded) > OBSERVE_DATA_LIMIT) return false;
      if (!allow(input.bodyId)) return false;
      if (input.sensor !== 'app' && input.sensor !== 'window') return false;
      const parsed = asFacts(input.data);
      if (!parsed) return false;
      if (parsed.bodyId !== undefined && parsed.bodyId !== input.bodyId) return false;
      const bind = actions.get(parsed.actionId);
      if (!bind) return false;
      if (bind.bodyId !== input.bodyId || bind.connectionId !== input.connectionId) return false;
      if (!options.runs.isActive(bind.runId)) return false;
      byBody.set(input.bodyId, {
        bodyId: input.bodyId,
        runId: bind.runId,
        connectionId: input.connectionId,
        ...(parsed.facts.window !== undefined ? { windowId: parsed.facts.window } : {}),
        facts: parsed.facts,
      });
      return true;
    },
    factsFor(bodyId, runId, capability) {
      const effect = effectFor(capability);
      if (!effect) return undefined;
      if (capability === 'desktop.create_note') return { effect };
      const stored = byBody.get(bodyId);
      if (!stored || stored.runId !== runId || !options.runs.isActive(runId)) return undefined;
      return { ...stored.facts, effect };
    },
    forgetRun(runId) {
      for (const [actionId, bind] of actions) {
        if (bind.runId === runId) actions.delete(actionId);
      }
      for (const [bodyId, stored] of byBody) {
        if (stored.runId === runId) byBody.delete(bodyId);
      }
    },
    clearBody(bodyId) {
      byBody.delete(bodyId);
      times.delete(bodyId);
      for (const [actionId, bind] of actions) {
        if (bind.bodyId === bodyId) actions.delete(actionId);
      }
    },
    clearAll() {
      byBody.clear();
      times.clear();
      actions.clear();
    },
    actionRun(actionId) {
      return actions.get(actionId)?.runId;
    },
  };
}
