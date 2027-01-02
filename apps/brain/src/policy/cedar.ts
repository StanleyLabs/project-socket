// Cedar adapter. This is the only brain file that imports Cedar.
//
// Action arguments are left out of the request for now. Cedar has no null or
// decimal numbers, and Phase 2 will pass checked facts instead.
import { readFileSync } from 'node:fs';
import { checkParsePolicySet, isAuthorized } from '@cedar-policy/cedar-wasm/nodejs';

const REASON_LIMIT = 500;

export type CedarRequest = {
  policies: string;
  bodyId: string;
  bodyKind: string;
  capability: string;
  approved: boolean;
  facts?: Record<string, string>;
};

/** Tests inject a fake authorizer. Production uses Cedar. */
export type Authorize = (request: CedarRequest) => unknown;

export type LoadedPolicy = {
  readonly policies: string | null;
  readonly loadError: string | null;
  readonly authorize: Authorize;
};

export type CedarAsk =
  | { result: 'allow' }
  | { result: 'deny' }
  | { result: 'blocked'; reason: string };

export type LoadPolicyOptions = {
  authorize?: Authorize;
};

function short(reason: string): string {
  return reason.length <= REASON_LIMIT ? reason : reason.slice(0, REASON_LIMIT);
}

function blocked(reason: string): CedarAsk {
  return { result: 'blocked', reason: short(reason) };
}

function errorText(value: unknown): string {
  if (value instanceof Error && value.message) return value.message;
  if (typeof value === 'string' && value.length > 0) return value;
  return 'unknown error';
}

function messageOf(value: unknown): string {
  if (value === null || typeof value !== 'object' || !('message' in value)) return '';
  const message = value.message;
  return typeof message === 'string' ? message : '';
}

function cedarAuthorize(request: CedarRequest): unknown {
  return isAuthorized({
    principal: { type: 'Agent', id: 'agent' },
    action: { type: 'Action', id: request.capability },
    resource: { type: 'Body', id: request.bodyId },
    context: { approved: request.approved, bodyKind: request.bodyKind, ...(request.facts ?? {}) },
    policies: { staticPolicies: request.policies },
    entities: [],
  });
}

function readPolicyFile(filePath: string): { policies: string } | { error: string } {
  let text: string;
  try {
    text = readFileSync(filePath, 'utf8');
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
    if (code === 'ENOENT') return { error: `policy file missing: ${filePath}` };
    return { error: `policy file unreadable: ${errorText(error)}` };
  }
  if (text.trim() === '') return { error: `policy file empty: ${filePath}` };

  const parsed = checkParsePolicySet({ staticPolicies: text });
  if (parsed.type !== 'success') {
    const detail = parsed.errors.map((entry) => entry.message).join('; ') || 'broken policy';
    return { error: `policy file broken: ${detail}` };
  }
  return { policies: text };
}

function diagnosticErrors(answer: Record<string, unknown>): unknown[] | null {
  const response = answer['response'];
  if (response === null || typeof response !== 'object') return null;
  const diagnostics = (response as Record<string, unknown>)['diagnostics'];
  if (diagnostics === null || typeof diagnostics !== 'object') return null;
  const errors = (diagnostics as Record<string, unknown>)['errors'];
  return Array.isArray(errors) ? errors : null;
}

function interpret(answer: unknown): CedarAsk {
  if (answer === null || typeof answer !== 'object') {
    return blocked('Cedar returned an unexpected answer');
  }
  const record = answer as Record<string, unknown>;
  if (record['type'] === 'failure') {
    const errors = Array.isArray(record['errors']) ? record['errors'] : [];
    const detail =
      errors
        .map((entry) => messageOf(entry))
        .filter((message) => message.length > 0)
        .join('; ') || 'Cedar failure';
    return blocked(`Cedar failure: ${detail}`);
  }
  if (record['type'] !== 'success') {
    return blocked('Cedar returned an unexpected answer');
  }

  const errors = diagnosticErrors(record);
  if (errors === null) return blocked('Cedar returned an unexpected answer');
  if (errors.length > 0) {
    const detail =
      errors
        .map((entry) => {
          if (entry === null || typeof entry !== 'object') return '';
          return messageOf((entry as Record<string, unknown>)['error']);
        })
        .filter((message) => message.length > 0)
        .join('; ') || 'Cedar evaluation error';
    return blocked(`Cedar evaluation error: ${detail}`);
  }

  const response = record['response'] as Record<string, unknown>;
  const decision = response['decision'];
  if (decision === 'allow') return { result: 'allow' };
  if (decision === 'deny') return { result: 'deny' };
  return blocked('Cedar returned an unexpected decision');
}

/** Reads and parses the policy file once. Never throws. A bad file blocks every later ask. */
export function loadPolicy(filePath: string, options: LoadPolicyOptions = {}): LoadedPolicy {
  try {
    const read = readPolicyFile(filePath);
    if ('error' in read) {
      return { policies: null, loadError: short(read.error), authorize: options.authorize ?? cedarAuthorize };
    }
    return {
      policies: read.policies,
      loadError: null,
      authorize: options.authorize ?? cedarAuthorize,
    };
  } catch (error) {
    return {
      policies: null,
      loadError: short(`policy file broken: ${errorText(error)}`),
      authorize: options.authorize ?? cedarAuthorize,
    };
  }
}

/** Asks Cedar once. Any error, unexpected answer or load failure is blocked. */
export function askCedar(
  policy: LoadedPolicy,
  request: { bodyId: string; bodyKind: string; capability: string; approved: boolean; facts?: Record<string, string> },
): CedarAsk {
  if (policy.loadError !== null || policy.policies === null) {
    return blocked(policy.loadError ?? 'policy file missing');
  }
  try {
    return interpret(
      policy.authorize({
        policies: policy.policies,
        bodyId: request.bodyId,
        bodyKind: request.bodyKind,
        capability: request.capability,
        approved: request.approved,
        ...(request.facts !== undefined ? { facts: request.facts } : {}),
      }),
    );
  } catch (error) {
    return blocked(`Cedar threw: ${errorText(error)}`);
  }
}
