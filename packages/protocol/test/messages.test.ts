import { describe, expect, expectTypeOf, it } from 'vitest';
import { z } from 'zod';
import {
  BodyToBrainSchema,
  BrainToBodySchema,
  JsonSchemaSchema,
  PROTOCOL_VERSION,
  type BodyToBrain,
  type BrainToBody,
  type Capability,
  type FaceState,
  type JsonSchema,
  type Risk,
} from '../src/index.ts';

type Message = Record<string, unknown>;

const noParams = { type: 'object', properties: {}, additionalProperties: false };
const capability = { name: 'sim.echo', description: 'Echo text', params: noParams, risk: 'safe' };
const face = {
  mood: 'idle',
  gaze: { x: 0, y: -0.5 },
  openness: 1,
  level: 0.25,
  ears: { left: 0, right: 1 },
};
const target = { x: 10, y: 20, w: 100, h: 40 };

const hello = { t: 'hello', protocolVersion: 1, bodyId: 'body-1', kind: 'sim', capabilities: [capability] };
const ping = { t: 'ping', id: 1 };
const observe = { t: 'observe', sensor: 'battery', at: 1_800_000_000_000, data: { percent: 80 } };
const progress = { t: 'progress', actionId: 'a1', label: 'Working', state: 'active', target };
const success = { t: 'result', actionId: 'a1', ok: true };
const failure = { t: 'result', actionId: 'a1', ok: false, code: 'expired', detail: 'Too late' };
const userStop = { t: 'user_stop', source: 'key' };

const welcome = { t: 'welcome', brainNumber: 1 };
const pong = { t: 'pong', id: 1, brainTime: 1_800_000_000_000 };
const act = { t: 'act', actionId: 'a1', capability: 'sim.echo', args: { text: 'hi' }, expiresAt: 1_800_000_005_000 };
const express = { t: 'express', face };
const stop = { t: 'stop', reason: 'user' };

function without(message: Message, key: string): Message {
  return Object.fromEntries(Object.entries(message).filter(([k]) => k !== key));
}

const optionalFields = new Set(['target', 'code', 'detail', 'approvalId']);

const directions: { name: string; schema: z.ZodType; messages: Message[]; foreign: Message }[] = [
  {
    name: 'body to brain',
    schema: BodyToBrainSchema,
    messages: [hello, ping, observe, progress, without(progress, 'target'), success, failure, userStop],
    foreign: stop,
  },
  {
    name: 'brain to body',
    schema: BrainToBodySchema,
    messages: [welcome, pong, act, { ...act, approvalId: 'ok-1' }, express, stop],
    foreign: userStop,
  },
];

const accepts = (schema: z.ZodType, value: unknown) => schema.safeParse(value).success;

describe.each(directions)('$name', ({ schema, messages, foreign }) => {
  const cases = messages.map((m, i) => [`${String(m.t)} #${i}`, m] as const);

  it.each(cases)('%s round-trips through JSON', (_name, message) => {
    const decoded: unknown = JSON.parse(JSON.stringify(message));
    expect(schema.parse(decoded)).toStrictEqual(message);
  });

  it.each(cases)('%s rejects each missing required field', (_name, message) => {
    for (const key of Object.keys(message)) {
      if (optionalFields.has(key)) continue;
      expect(accepts(schema, without(message, key)), key).toBe(false);
    }
  });

  it.each(cases)('%s rejects a wrong type in each field', (_name, message) => {
    for (const [key, value] of Object.entries(message)) {
      if (key === 'data' || key === 'args') continue;
      const wrong = typeof value === 'string' ? 42 : 'wrong';
      expect(accepts(schema, { ...message, [key]: wrong }), key).toBe(false);
    }
  });

  it.each(cases)('%s rejects an unknown field', (_name, message) => {
    expect(accepts(schema, { ...message, extra: 1 })).toBe(false);
  });

  it('rejects an unknown message type', () => {
    expect(accepts(schema, { t: 'nope' })).toBe(false);
  });

  it('rejects a message meant for the other direction', () => {
    expect(accepts(schema, foreign)).toBe(false);
  });

  it.each([null, 'text', 7, []])('rejects the non-object %j', (value) => {
    expect(accepts(schema, value)).toBe(false);
  });
});

describe('body to brain rules', () => {
  const ok = (value: unknown) => accepts(BodyToBrainSchema, value);

  it('starts at protocol version 1', () => {
    expect(PROTOCOL_VERSION).toBe(1);
  });

  it('leaves a version mismatch for the brain to report', () => {
    expect(ok({ ...hello, protocolVersion: 2 })).toBe(true);
  });

  it.each(['desktop', 'phone', 'screen', 'robot', 'sim'])('accepts body kind %s', (kind) => {
    expect(ok({ ...hello, kind })).toBe(true);
  });

  it.each(['safe', 'ask', 'blocked'])('accepts risk %s', (risk) => {
    expect(ok({ ...hello, capabilities: [{ ...capability, risk }] })).toBe(true);
  });

  it.each(['next', 'active', 'done', 'failed'])('accepts progress state %s', (state) => {
    expect(ok({ ...progress, state })).toBe(true);
  });

  it.each(['expired', 'stopped', 'invalid', 'unsupported', 'error'])('accepts result code %s', (code) => {
    expect(ok({ ...failure, code })).toBe(true);
  });

  it.each(['voice', 'key', 'mouse', 'button'])('accepts stop source %s', (source) => {
    expect(ok({ ...userStop, source })).toBe(true);
  });

  it.each<[string, unknown]>([
    ['unknown body kind', { ...hello, kind: 'toaster' }],
    ['unknown risk', { ...hello, capabilities: [{ ...capability, risk: 'maybe' }] }],
    ['unknown progress state', { ...progress, state: 'paused' }],
    ['unknown result code', { ...failure, code: 'oops' }],
    ['unknown stop source', { ...userStop, source: 'telepathy' }],
    ['a code on a successful result', { ...success, code: 'error' }],
    ['a label over 120 characters', { ...progress, label: 'a'.repeat(121) }],
    ['an unknown field in a capability', { ...hello, capabilities: [{ ...capability, extra: 1 }] }],
    ['an unknown field in target', { ...progress, target: { ...target, extra: 1 } }],
    ['a missing field in target', { ...progress, target: without(target, 'w') }],
    ['params outside the allowed subset', { ...hello, capabilities: [{ ...capability, params: {} }] }],
  ])('rejects %s', (_name, message) => {
    expect(ok(message)).toBe(false);
  });

  it('accepts a label of exactly 120 characters', () => {
    expect(ok({ ...progress, label: 'a'.repeat(120) })).toBe(true);
  });

  it('accepts negative target positions', () => {
    expect(ok({ ...progress, target: { ...target, x: -1920, y: -200 } })).toBe(true);
  });

  it('accepts any content in observe.data', () => {
    for (const data of [null, 'text', 3, [1, { any: true }], { anything: { goes: 1 } }]) {
      expect(BodyToBrainSchema.parse({ ...observe, data })).toStrictEqual({ ...observe, data });
    }
  });
});

describe('brain to body rules', () => {
  const ok = (value: unknown) => accepts(BrainToBodySchema, value);
  const withFace = (change: Message) => ({ ...express, face: { ...face, ...change } });

  it('rejects an act without args', () => {
    expect(ok(without(act, 'args'))).toBe(false);
  });

  it('accepts any content in act.args', () => {
    for (const args of [null, 'text', 3, [1, { any: true }], { anything: { goes: 1 } }]) {
      expect(BrainToBodySchema.parse({ ...act, args })).toStrictEqual({ ...act, args });
    }
  });

  it.each(['idle', 'listening', 'thinking', 'speaking', 'happy', 'approval'])('accepts mood %s', (mood) => {
    expect(ok(withFace({ mood }))).toBe(true);
  });

  it('accepts face values at their limits', () => {
    expect(ok(withFace({ gaze: { x: -1, y: 1 }, openness: 0, level: 1, ears: { left: 1, right: 0 } }))).toBe(true);
  });

  it.each<[string, Message]>([
    ['unknown mood', { mood: 'angry' }],
    ['gaze.x below -1', { gaze: { x: -1.01, y: 0 } }],
    ['gaze.x above 1', { gaze: { x: 1.01, y: 0 } }],
    ['gaze.y below -1', { gaze: { x: 0, y: -1.01 } }],
    ['gaze.y above 1', { gaze: { x: 0, y: 1.01 } }],
    ['openness below 0', { openness: -0.01 }],
    ['openness above 1', { openness: 1.01 }],
    ['level below 0', { level: -0.01 }],
    ['level above 1', { level: 1.01 }],
    ['left ear below 0', { ears: { left: -0.01, right: 0 } }],
    ['left ear above 1', { ears: { left: 1.01, right: 0 } }],
    ['right ear below 0', { ears: { left: 0, right: -0.01 } }],
    ['right ear above 1', { ears: { left: 0, right: 1.01 } }],
    ['an unknown field in face', { extra: 1 }],
    ['an unknown field in gaze', { gaze: { x: 0, y: 0, z: 0 } }],
    ['an unknown field in ears', { ears: { left: 0, right: 0, middle: 0 } }],
  ])('rejects %s', (_name, change) => {
    expect(ok(withFace(change))).toBe(false);
  });
});

describe('JsonSchema', () => {
  const object = (properties: Message, required?: string[]) => ({
    type: 'object',
    properties,
    ...(required ? { required } : {}),
    additionalProperties: false,
  });
  const one = (schema: unknown) => object({ v: schema }, ['v']);
  const ok = (value: unknown) => accepts(JsonSchemaSchema, value);

  type Example = { name: string; params: unknown; good: unknown[]; bad: unknown[] };
  const field = (name: string, schema: unknown, good: unknown[], bad: unknown[]): Example => ({
    name,
    params: one(schema),
    good: good.map((v) => ({ v })),
    bad: [{}, { v: good[0], extra: 1 }, ...bad.map((v) => ({ v }))],
  });

  const examples: Example[] = [
    { name: 'no arguments', params: noParams, good: [{}], bad: [{ extra: 1 }, null, []] },
    {
      name: 'optional and required properties',
      params: { ...object({ a: { type: 'string' }, b: { type: 'boolean' } }, ['a']), description: 'Args' },
      good: [{ a: 'x' }, { a: 'x', b: true }],
      bad: [{ b: true }, { a: 'x', c: 1 }],
    },
    field('string length', { type: 'string', minLength: 2, maxLength: 4, description: 'Text' }, ['ab', 'abcd'], ['a', 'abcde', 3]),
    field('string enum', { type: 'string', enum: ['up', 'down'] }, ['up', 'down'], ['left', 1]),
    field('single-value enum', { type: 'string', enum: ['only'] }, ['only'], ['other']),
    field('enum within length limits', { type: 'string', enum: ['ab', 'abc'], minLength: 2, maxLength: 3 }, ['ab', 'abc'], ['a', 'abcd', 'xy']),
    field('number range', { type: 'number', minimum: -1.5, maximum: 2.5 }, [-1.5, 0.25, 2.5], [-1.6, 2.6, '1']),
    field('integer range', { type: 'integer', minimum: 1, maximum: 5 }, [1, 5], [0, 6, 2.5]),
    field('boolean', { type: 'boolean', description: 'Flag' }, [true, false], ['true', 0]),
    field('array', { type: 'array', items: { type: 'integer', minimum: 0 }, minItems: 1, maxItems: 2 }, [[0], [1, 2]], [[], [1, 2, 3], [-1], 'x']),
    field('nested object', object({ x: { type: 'number', maximum: 10 } }, ['x']), [{ x: 10 }], [{}, { x: 11 }, { x: 1, y: 2 }]),
    field(
      'array of objects holding arrays',
      { type: 'array', items: object({ tags: { type: 'array', items: { type: 'string', maxLength: 3 } } }, ['tags']) },
      [[{ tags: ['abc'] }]],
      [[{}], [{ tags: ['abcd'] }], [{ tags: [], extra: 1 }]],
    ),
  ];

  it.each(examples)('accepts $name and enforces its limits', ({ params, good, bad }) => {
    const parsed = JsonSchemaSchema.parse(params);
    expect(parsed).toStrictEqual(params);
    const validator = z.fromJSONSchema(parsed);
    for (const value of good) expect(accepts(validator, value), JSON.stringify(value)).toBe(true);
    for (const value of bad) expect(accepts(validator, value), JSON.stringify(value)).toBe(false);
  });

  it.each<[string, unknown]>([
    ['a non-object top level', { type: 'string' }],
    ['a boolean schema', true],
    ['a misspelled keyword', one({ type: 'string', maxLenght: 3 })],
    ['a misspelled top-level keyword', { ...noParams, requried: [] }],
    ['missing additionalProperties', { type: 'object', properties: {} }],
    ['additionalProperties true', { ...noParams, additionalProperties: true }],
    ['missing properties', { type: 'object', additionalProperties: false }],
    ['an unknown name in required', object({ a: { type: 'string' } }, ['b'])],
    ['an inherited name in required', object({}, ['toString'])],
    ['an unknown nested name in required', one(object({}, ['b']))],
    ['$ref', one({ $ref: '#/$defs/x' })],
    ['$ref beside a type', one({ type: 'string', $ref: '#' })],
    ['pattern', one({ type: 'string', pattern: '^a' })],
    ['anyOf', one({ anyOf: [{ type: 'string' }] })],
    ['anyOf beside a type', { ...noParams, anyOf: [noParams] }],
    ['a keyword from another type', one({ type: 'boolean', minLength: 1 })],
    ['enum on a number', one({ type: 'number', enum: [1, 2] })],
    ['a non-string enum value', one({ type: 'string', enum: [1] })],
    ['an empty enum', one({ type: 'string', enum: [] })],
    ['an enum value over maxLength', one({ type: 'string', enum: ['abcd'], maxLength: 3 })],
    ['an enum value under minLength', one({ type: 'string', enum: ['a', 'abc'], minLength: 2 })],
    ['an unsupported type', one({ type: 'null' })],
    ['a list of types', one({ type: ['string', 'number'] })],
    ['a missing type', one({ description: 'anything' })],
    ['an array without items', one({ type: 'array' })],
    ['a negative length', one({ type: 'string', minLength: -1 })],
    ['a fractional item count', one({ type: 'array', items: { type: 'string' }, maxItems: 1.5 })],
    ['a bad keyword deep inside', one({ type: 'array', items: one({ type: 'string', format: 'email' }) })],
    ['a property named __proto__', JSON.parse('{"type":"object","properties":{"__proto__":{"type":"string"}},"additionalProperties":false}')],
  ])('rejects %s', (_name, params) => {
    expect(ok(params)).toBe(false);
  });
});

describe('inferred types', () => {
  it('match the definitions in docs/PLAN.md', () => {
    expectTypeOf<Risk>().toEqualTypeOf<'safe' | 'ask' | 'blocked'>();
    expectTypeOf<Capability>().toEqualTypeOf<{ name: string; description: string; params: JsonSchema; risk: Risk }>();
    expectTypeOf<JsonSchema['type']>().toEqualTypeOf<'object'>();
    expectTypeOf<FaceState>().toEqualTypeOf<{
      mood: 'idle' | 'listening' | 'thinking' | 'speaking' | 'happy' | 'approval';
      gaze: { x: number; y: number };
      openness: number;
      level: number;
      ears: { left: number; right: number };
    }>();
    expectTypeOf<BodyToBrain['t']>().toEqualTypeOf<'hello' | 'ping' | 'observe' | 'progress' | 'result' | 'user_stop'>();
    expectTypeOf<BrainToBody['t']>().toEqualTypeOf<'welcome' | 'pong' | 'act' | 'express' | 'stop'>();
    expectTypeOf<Extract<BrainToBody, { t: 'act' }>>().toEqualTypeOf<{
      t: 'act';
      actionId: string;
      capability: string;
      args: unknown;
      expiresAt: number;
      approvalId?: string;
    }>();
  });
});
