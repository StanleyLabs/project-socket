// Runs make_note as one dispatcher request per step. The skill sends only the
// name and text. The dispatcher adds facts from observe.
import type { BrainClock } from '../clock.ts';
import type { ActionResult, RequestResult } from '../actions/dispatcher.ts';
import type { FactStore, Facts } from '../facts.ts';

export const OBSERVE_WAIT_MS = 2_000;
export const ACTION_AHEAD_MS = 30_000;
const POLL_MS = 20;
const BODY_ID = 'desktop';

export type MakeNoteResult =
  | { ok: true; path?: string }
  | { ok: false; reason: 'refused' | 'failed' | 'check_failed' | 'missing_observe' | 'stopped'; path?: string };

export type MakeNoteBrain = {
  startRun(): string;
  endRun(runId: string): void;
  request(runId: string, bodyId: string, capability: string, args: unknown, expiresAt: number): RequestResult;
  facts: FactStore;
  clock: BrainClock;
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function hasAppFacts(facts: Facts | undefined): boolean {
  return Boolean(facts?.program && facts.packageFamily && facts.publisher);
}

function hasWindowFacts(facts: Facts | undefined): boolean {
  return Boolean(
    hasAppFacts(facts) && facts?.window && facts.controlType && facts.controlName && facts.controlClass,
  );
}

async function waitForFacts(
  brain: MakeNoteBrain,
  runId: string,
  capability: string,
  ready: (facts: Facts | undefined) => boolean,
): Promise<boolean> {
  const deadline = Date.now() + OBSERVE_WAIT_MS;
  for (;;) {
    if (ready(brain.facts.factsFor(BODY_ID, runId, capability))) return true;
    if (Date.now() >= deadline) return false;
    await sleep(POLL_MS);
  }
}

function stopped(result: ActionResult): boolean {
  return result.outcome === 'stopped' || result.code === 'run_ended' || result.code === 'stopped';
}

export async function runMakeNote(brain: MakeNoteBrain, name: string, text: string): Promise<MakeNoteResult> {
  const runId = brain.startRun();
  let notePath: string | undefined;

  const finish = (result: MakeNoteResult): MakeNoteResult => {
    try {
      brain.endRun(runId);
    } catch {
      // Ending a run that stop already ended must not hide the skill result.
    }
    return notePath !== undefined ? { ...result, path: notePath } : result;
  };

  const step = async (capability: string, args: unknown): Promise<ActionResult> => {
    const pending = brain.request(runId, BODY_ID, capability, args, brain.clock.now() + ACTION_AHEAD_MS);
    return pending.outcome;
  };

  try {
    const created = await step('desktop.create_note', { name });
    if (created.detail) notePath = created.detail;
    if (stopped(created)) return finish({ ok: false, reason: 'stopped' });
    if (created.outcome === 'refused') return finish({ ok: false, reason: 'refused' });
    if (created.outcome !== 'succeeded') return finish({ ok: false, reason: 'failed' });
    if (!(await waitForFacts(brain, runId, 'desktop.open_note', hasAppFacts))) {
      return finish({ ok: false, reason: 'missing_observe' });
    }

    const opened = await step('desktop.open_note', { name });
    if (stopped(opened)) return finish({ ok: false, reason: 'stopped' });
    if (opened.outcome === 'refused') return finish({ ok: false, reason: 'refused' });
    if (opened.outcome !== 'succeeded') return finish({ ok: false, reason: 'failed' });
    if (!(await waitForFacts(brain, runId, 'desktop.type_note', hasWindowFacts))) {
      return finish({ ok: false, reason: 'missing_observe' });
    }

    const typed = await step('desktop.type_note', { name, text });
    if (stopped(typed)) return finish({ ok: false, reason: 'stopped' });
    if (typed.outcome === 'refused') return finish({ ok: false, reason: 'refused' });
    if (typed.outcome !== 'succeeded') return finish({ ok: false, reason: 'failed' });

    const saved = await step('desktop.save_note', { name });
    if (stopped(saved)) return finish({ ok: false, reason: 'stopped' });
    if (saved.outcome === 'refused') return finish({ ok: false, reason: 'refused' });
    if (saved.outcome !== 'succeeded') return finish({ ok: false, reason: 'failed' });

    const checked = await step('desktop.check_note', { name, text });
    if (stopped(checked)) return finish({ ok: false, reason: 'stopped' });
    if (checked.outcome === 'refused') return finish({ ok: false, reason: 'refused' });
    if (checked.outcome !== 'succeeded' || (checked.detail !== undefined && checked.detail !== 'yes')) {
      return finish({ ok: false, reason: 'check_failed' });
    }
    return finish({ ok: true });
  } catch {
    return finish({ ok: false, reason: 'failed' });
  }
}
