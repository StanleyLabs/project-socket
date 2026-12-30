import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { exportSchema } from '../scripts/export-schema.ts';
import {
  BodyToBrainSchema,
  BrainToBodySchema,
  decodeBodyToBrain,
  decodeBrainToBody,
  type BodyToBrain,
  type BrainToBody,
  type DecodeResult,
} from '../src/index.ts';

const read = (file: string) => readFileSync(new URL(`../schema/${file}`, import.meta.url), 'utf8');
const readJson = (file: string): unknown => JSON.parse(read(file));

const directions = ['bodyToBrain', 'brainToBody'] as const;
type Direction = (typeof directions)[number];

const zodSchemas: Record<Direction, z.ZodType> = { bodyToBrain: BodyToBrainSchema, brainToBody: BrainToBodySchema };
const decoders: Record<Direction, (text: string) => DecodeResult<BodyToBrain | BrainToBody>> = {
  bodyToBrain: decodeBodyToBrain,
  brainToBody: decodeBrainToBody,
};
const messageTypes: Record<Direction, string[]> = {
  bodyToBrain: ['hello', 'ping', 'observe', 'progress', 'result', 'user_stop'],
  brainToBody: ['welcome', 'pong', 'act', 'express', 'stop'],
};

/** Rules the exported JSON Schema leaves out. */
const extraRules = [
  'required_names_exist',
  'enum_fits_length',
  'min_not_above_max',
  'unique_capability_names',
  'schema_depth',
  'no_proto_property',
] as const;

const name = z.string().min(1);
const direction = z.enum(directions);
const answer = z.enum(['stop', 'error']);
const message = z.unknown();

const Examples = z.strictObject({
  messages: z
    .array(
      z.union([
        z.strictObject({ name, direction, valid: z.literal(true), message }),
        z.strictObject({ name, direction, valid: z.literal(false), extraRule: z.enum(extraRules).optional(), message }),
      ]),
    )
    .min(1),
  damaged: z
    .array(
      z.strictObject({
        name,
        text: z.string(),
        expected: z.strictObject({ bodyToBrain: answer, brainToBody: answer }),
      }),
    )
    .min(1),
});

type JsonSchemaDoc = z.core.JSONSchema.JSONSchema;
const Document = z.looseObject({ $schema: z.string(), $defs: z.record(z.string(), z.unknown()) });

const examples = () => Examples.parse(readJson('examples.json'));

/** Validates with the committed JSON Schema alone. */
function jsonSchemaValidators(): Record<Direction, z.ZodType> {
  const doc = Document.parse(readJson('protocol.schema.json'));
  const load = (d: Direction) =>
    z.fromJSONSchema({ $schema: doc.$schema, $defs: doc.$defs, $ref: `#/$defs/${d}` } as JsonSchemaDoc);
  return { bodyToBrain: load('bodyToBrain'), brainToBody: load('brainToBody') };
}

describe('protocol.schema.json', () => {
  it('matches the Zod source', () => {
    expect(readJson('protocol.schema.json')).toStrictEqual(JSON.parse(JSON.stringify(exportSchema())));
  });

  it('holds the default export of each direction unchanged', () => {
    const doc = Document.parse(readJson('protocol.schema.json'));
    for (const d of directions) {
      const { $schema, $defs, ...rest } = z.toJSONSchema(zodSchemas[d]);
      expect(doc.$schema).toBe($schema);
      expect(doc.$defs[d]).toStrictEqual(rest);
      for (const [key, value] of Object.entries($defs ?? {})) expect(doc.$defs[key]).toStrictEqual(value);
    }
  });

  it('accepts a valid message from either direction at its root', () => {
    const root = z.fromJSONSchema(readJson('protocol.schema.json') as JsonSchemaDoc);
    expect(root.safeParse({ t: 'ping', id: 1 }).success).toBe(true);
    expect(root.safeParse({ t: 'welcome', brainNumber: 1 }).success).toBe(true);
    expect(root.safeParse({ t: 'nope' }).success).toBe(false);
  });
});

describe('example messages', () => {
  it('have unique names', () => {
    const { messages, damaged } = examples();
    const names = [...messages, ...damaged].map((e) => e.name);
    expect(new Set(names).size).toBe(names.length);
  });

  it('include a valid example of every message type', () => {
    const { messages } = examples();
    for (const d of directions) {
      const seen = messages
        .filter((e) => e.direction === d && e.valid)
        .map((e) => (e.message as { t: string }).t);
      expect([...new Set(seen)].sort()).toEqual([...messageTypes[d]].sort());
    }
  });

  it('give the expected answer', () => {
    for (const e of examples().messages) {
      const parsed = zodSchemas[e.direction].safeParse(e.message);
      expect(parsed.success, e.name).toBe(e.valid);
      if (parsed.success) expect(parsed.data, e.name).toStrictEqual(e.message);
      expect(decoders[e.direction](JSON.stringify(e.message)).ok, e.name).toBe(e.valid);
    }
  });

  it('mark exactly the invalid examples that JSON Schema alone accepts', () => {
    const validators = jsonSchemaValidators();
    for (const e of examples().messages) {
      const marked = !e.valid && e.extraRule !== undefined;
      expect(validators[e.direction].safeParse(e.message).success, e.name).toBe(e.valid || marked);
    }
  });

  it('cover every rule that JSON Schema leaves out', () => {
    const covered = new Set(examples().messages.flatMap((e) => (!e.valid && e.extraRule ? [e.extraRule] : [])));
    expect([...covered].sort()).toEqual([...extraRules].sort());
  });
});

describe('damaged examples', () => {
  it('give the expected answer in each direction', () => {
    for (const e of examples().damaged) {
      for (const d of directions) {
        const result = decoders[d](e.text);
        const actual = result.ok ? 'valid' : result.error.isStop ? 'stop' : 'error';
        expect(actual, `${e.name} (${d})`).toBe(e.expected[d]);
      }
    }
  });

  it('include both answers in each direction', () => {
    const { damaged } = examples();
    for (const d of directions) {
      expect([...new Set(damaged.map((e) => e.expected[d]))].sort()).toEqual(['error', 'stop']);
    }
  });
});

it('README lists every rule that JSON Schema leaves out', () => {
  const readme = read('README.md');
  for (const rule of extraRules) expect(readme).toContain(rule);
});
