// The one permission check. Cedar only allows or denies; this layer turns two
// answers into safe, ask or blocked, then raises that to the body's declared risk.
import type { Risk } from 'protocol';
import { askCedar, type LoadedPolicy } from './cedar.ts';

export type DecideInput = {
  bodyId: string;
  bodyKind: string;
  capability: string;
  declaredRisk: string;
};

export type Decision = {
  risk: Risk;
  reason: string;
};

const RANK: Record<Risk, number> = { safe: 0, ask: 1, blocked: 2 };

function isRisk(value: string): value is Risk {
  return value === 'safe' || value === 'ask' || value === 'blocked';
}

function stricter(left: Risk, right: Risk): Risk {
  return RANK[left] >= RANK[right] ? left : right;
}

function fromCedar(withoutApproval: 'allow' | 'deny', withApproval: 'allow' | 'deny'): Decision {
  if (withoutApproval === 'allow' && withApproval === 'allow') {
    return { risk: 'safe', reason: 'allowed without approval' };
  }
  if (withoutApproval === 'deny' && withApproval === 'allow') {
    return { risk: 'ask', reason: 'needs approval' };
  }
  if (withoutApproval === 'allow' && withApproval === 'deny') {
    return { risk: 'blocked', reason: 'allowed without approval but denied with it' };
  }
  return { risk: 'blocked', reason: 'no matching rule' };
}

function raiseToDeclared(decision: Decision, declared: Risk): Decision {
  const risk = stricter(decision.risk, declared);
  if (risk === decision.risk) return decision;
  return { risk, reason: `body declared ${declared}` };
}

/**
 * Returns safe, ask or blocked, plus a short reason for the log.
 * Only this function sets approved. The caller cannot pass it in.
 */
export function decide(policy: LoadedPolicy, input: DecideInput): Decision {
  if (!isRisk(input.declaredRisk)) {
    return { risk: 'blocked', reason: 'unknown declared risk' };
  }

  const request = {
    bodyId: input.bodyId,
    bodyKind: input.bodyKind,
    capability: input.capability,
  };
  const withoutApproval = askCedar(policy, { ...request, approved: false });
  if (withoutApproval.result === 'blocked') {
    return { risk: 'blocked', reason: withoutApproval.reason };
  }
  const withApproval = askCedar(policy, { ...request, approved: true });
  if (withApproval.result === 'blocked') {
    return { risk: 'blocked', reason: withApproval.reason };
  }

  return raiseToDeclared(fromCedar(withoutApproval.result, withApproval.result), input.declaredRisk);
}
