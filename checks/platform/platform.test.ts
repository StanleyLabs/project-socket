import { fork, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getCedarSDKVersion, isAuthorized, type AuthorizationAnswer } from '@cedar-policy/cedar-wasm/nodejs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

describe('Cedar', () => {
  const permitRead = 'permit(principal, action == Action::"read", resource);';
  const broken = 'permit(principal, action, resource';

  function ask(action: string, policies: string): AuthorizationAnswer {
    return isAuthorized({
      principal: { type: 'Agent', id: 'agent' },
      action: { type: 'Action', id: action },
      resource: { type: 'Body', id: 'sim' },
      context: {},
      policies: { staticPolicies: policies },
      entities: [],
    });
  }

  function decision(answer: AuthorizationAnswer) {
    if (answer.type !== 'success') throw new Error(JSON.stringify(answer.errors));
    expect(answer.response.diagnostics.errors).toEqual([]);
    return answer.response.decision;
  }

  it('loads', () => {
    expect(getCedarSDKVersion()).toMatch(/^4\./);
  });

  it('allows when a policy permits', () => {
    expect(decision(ask('read', permitRead))).toBe('allow');
  });

  it('denies when there are no policies', () => {
    expect(decision(ask('read', ''))).toBe('deny');
  });

  it('denies when no policy matches', () => {
    expect(decision(ask('delete', permitRead))).toBe('deny');
  });

  it.each([
    ['alone', broken],
    ['beside a valid permit', `${permitRead}\n${broken}`],
  ])('reports a broken policy %s', (_name, policies) => {
    const answer = ask('read', policies);
    expect(answer.type).toBe('failure');
    if (answer.type === 'failure') expect(answer.errors.length).toBeGreaterThan(0);
  });
});

describe('SQLite lock', () => {
  const holderScript = fileURLToPath(new URL('./hold-lock.mjs', import.meta.url));
  const SQLITE_BUSY = 5;

  const outcomeSchema = z.discriminatedUnion('locked', [
    z.object({ locked: z.literal(true), elapsedMs: z.number() }),
    z.object({
      locked: z.literal(false),
      elapsedMs: z.number(),
      errcode: z.number().optional(),
      message: z.string(),
    }),
  ]);

  type Holder = { child: ChildProcess; exited: Promise<void>; outcome: z.infer<typeof outcomeSchema> };

  let folder: string;
  let file: string;
  let children: { child: ChildProcess; exited: Promise<void> }[];

  beforeEach(() => {
    folder = mkdtempSync(path.join(tmpdir(), 'platform-check-'));
    file = path.join(folder, 'lock.db');
    children = [];
  });

  afterEach(async () => {
    for (const { child } of children) child.kill('SIGKILL');
    await Promise.all(children.map(({ exited }) => exited));
    rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
  });

  async function tryLock(): Promise<Holder> {
    const child = fork(holderScript, [file], { execArgv: [] });
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
    children.push({ child, exited });
    const message = await new Promise<unknown>((resolve, reject) => {
      child.once('message', resolve);
      child.once('error', reject);
      child.once('exit', (code) => reject(new Error(`Lock holder exited early with code ${code}`)));
    });
    return { child, exited, outcome: outcomeSchema.parse(message) };
  }

  it('refuses a second process at once and is released when the holder is killed', async () => {
    const first = await tryLock();
    expect(first.outcome).toMatchObject({ locked: true });

    const second = await tryLock();
    expect(second.outcome).toMatchObject({ locked: false, errcode: SQLITE_BUSY });
    expect(second.outcome.elapsedMs).toBeLessThan(500);

    first.child.kill('SIGKILL');
    await first.exited;
    expect(first.child.signalCode).toBe('SIGKILL');

    const third = await tryLock();
    expect(third.outcome).toMatchObject({ locked: true });
  }, 20_000);
});

describe('Zod JSON Schema import', () => {
  const schema = z.fromJSONSchema({
    type: 'object',
    properties: {
      text: { type: 'string' },
      count: { type: 'integer' },
    },
    required: ['text', 'count'],
    additionalProperties: false,
  });

  function issueCodes(args: unknown) {
    const result = schema.safeParse(args);
    return result.success ? [] : result.error.issues.map((issue) => issue.code);
  }

  it('accepts valid arguments', () => {
    const args = { text: 'hello', count: 2 };
    expect(schema.parse(args)).toEqual(args);
  });

  it('rejects a wrong type', () => {
    expect(issueCodes({ text: 'hello', count: 'two' })).toEqual(['invalid_type']);
  });

  it('rejects a missing field', () => {
    const result = schema.safeParse({ text: 'hello' });
    expect(result.error?.issues.map((issue) => issue.path)).toEqual([['count']]);
  });

  it('rejects an extra field', () => {
    expect(issueCodes({ text: 'hello', count: 2, extra: true })).toEqual(['unrecognized_keys']);
  });
});
