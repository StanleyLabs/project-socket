import { z } from 'zod';

export const PROTOCOL_VERSION = 1;

/** Whole milliseconds since the Unix epoch, on the brain's clock. */
const time = z.int();
const pingId = z.int().min(0);
const id = z.string().min(1).max(128);
const capabilityName = z.string().min(1).max(64);
const text = z.string().max(500);

// ---------------------------------------------------------------------------
// JsonSchema: the strict subset of JSON Schema allowed in Capability.params.
// ---------------------------------------------------------------------------

type Common = { description?: string | undefined };

type StringSchema = Common & {
  type: 'string';
  minLength?: number | undefined;
  maxLength?: number | undefined;
  enum?: string[] | undefined;
};

type NumberSchema = Common & {
  type: 'number' | 'integer';
  minimum?: number | undefined;
  maximum?: number | undefined;
};

type BooleanSchema = Common & { type: 'boolean' };

type ArraySchema = Common & {
  type: 'array';
  items: JsonSchemaNode;
  minItems?: number | undefined;
  maxItems?: number | undefined;
};

/** The top level of a capability's params is always an object. */
export type JsonSchema = Common & {
  type: 'object';
  properties: Record<string, JsonSchemaNode>;
  required?: string[] | undefined;
  additionalProperties: false;
};

/** Any schema allowed inside a capability's params. */
export type JsonSchemaNode = JsonSchema | StringSchema | NumberSchema | BooleanSchema | ArraySchema;

const description = text.optional();
const count = z.int().min(0).optional();

const ordered = (min: number | undefined, max: number | undefined) =>
  min === undefined || max === undefined || min <= max;
const orderError = (path: string) => ({ path: [path], message: 'A minimum may not be above its maximum' });

// JSON Schema counts length in code points.
const lengthOf = (text: string) => [...text].length;

const stringSchema = z
  .strictObject({
    type: z.literal('string'),
    description,
    minLength: count,
    maxLength: count,
    enum: z.array(z.string()).min(1).optional(),
  })
  .refine((s) => ordered(s.minLength, s.maxLength), orderError('minLength'))
  // z.fromJSONSchema() ignores length limits beside an enum, so every
  // allowed value has to satisfy them up front.
  .refine(
    (s) => (s.enum ?? []).every((v) => lengthOf(v) >= (s.minLength ?? 0) && lengthOf(v) <= (s.maxLength ?? Infinity)),
    { path: ['enum'], message: 'Every enum value must fit minLength and maxLength' },
  );

const numberSchema = z
  .strictObject({
    type: z.enum(['number', 'integer']),
    description,
    minimum: z.number().optional(),
    maximum: z.number().optional(),
  })
  .refine((s) => ordered(s.minimum, s.maximum), orderError('minimum'));

const booleanSchema = z.strictObject({
  type: z.literal('boolean'),
  description,
});

const arraySchema = z
  .strictObject({
    type: z.literal('array'),
    description,
    get items(): z.ZodType<JsonSchemaNode> {
      return nodeSchema;
    },
    minItems: count,
    maxItems: count,
  })
  .refine((s) => ordered(s.minItems, s.maxItems), orderError('minItems'));

const propertyMap = z.record(
  z.string(),
  z.lazy((): z.ZodType<JsonSchemaNode> => nodeSchema),
);

// Zod drops a "__proto__" key while parsing and z.fromJSONSchema() does not
// enforce it, so look for it in the raw input.
const properties = z
  .unknown()
  .refine((raw) => !(typeof raw === 'object' && raw !== null && Object.hasOwn(raw, '__proto__')), {
    message: 'A property may not be named __proto__',
  })
  .pipe(propertyMap);

const objectSchema = z
  .strictObject({
    type: z.literal('object'),
    description,
    properties,
    required: z.array(z.string()).optional(),
    additionalProperties: z.literal(false),
  })
  .refine((s) => (s.required ?? []).every((name) => Object.hasOwn(s.properties, name)), {
    path: ['required'],
    message: 'Every name in required must exist in properties',
  });

const nodeSchema: z.ZodType<JsonSchemaNode> = z.discriminatedUnion('type', [
  objectSchema,
  stringSchema,
  numberSchema,
  booleanSchema,
  arraySchema,
]);

const MAX_DEPTH = 8;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

// Checked on the raw input, so very deep or cyclic input never reaches the
// recursive parser. The top level counts as 1.
function withinDepth(raw: unknown, depth = 1): boolean {
  if (!isObject(raw)) return true;
  if (depth > MAX_DEPTH) return false;
  const children: unknown[] = isObject(raw.properties) ? Object.values(raw.properties) : [];
  children.push(raw.items);
  return children.every((child) => withinDepth(child, depth + 1));
}

export const JsonSchemaSchema: z.ZodType<JsonSchema> = z
  .unknown()
  .refine((raw) => withinDepth(raw), { message: `A schema may be at most ${MAX_DEPTH} levels deep` })
  .pipe(objectSchema);

// ---------------------------------------------------------------------------
// Shared types
// ---------------------------------------------------------------------------

export const RiskSchema = z.enum(['safe', 'ask', 'blocked']);
export type Risk = z.infer<typeof RiskSchema>;

export const CapabilitySchema = z.strictObject({
  name: capabilityName,
  description: text,
  params: JsonSchemaSchema,
  risk: RiskSchema,
});
export type Capability = z.infer<typeof CapabilitySchema>;

const unit = z.number().min(0).max(1);
const signedUnit = z.number().min(-1).max(1);

export const FaceStateSchema = z.strictObject({
  mood: z.enum(['idle', 'listening', 'thinking', 'speaking', 'happy', 'approval']),
  gaze: z.strictObject({ x: signedUnit, y: signedUnit }),
  openness: unit,
  level: unit,
  ears: z.strictObject({ left: unit, right: unit }),
});
export type FaceState = z.infer<typeof FaceStateSchema>;

// ---------------------------------------------------------------------------
// Body to brain
// ---------------------------------------------------------------------------

export const ResultCodeSchema = z.enum(['expired', 'stopped', 'invalid', 'unsupported', 'error']);
export type ResultCode = z.infer<typeof ResultCodeSchema>;

// Two variants, so the rule that only failures carry a code survives export.
const ResultSchema = z.discriminatedUnion('ok', [
  z.strictObject({
    t: z.literal('result'),
    actionId: id,
    ok: z.literal(true),
    detail: text.optional(),
  }),
  z.strictObject({
    t: z.literal('result'),
    actionId: id,
    ok: z.literal(false),
    code: ResultCodeSchema.optional(),
    detail: text.optional(),
  }),
]);

export const BodyToBrainSchema = z.discriminatedUnion('t', [
  z.strictObject({
    t: z.literal('hello'),
    // Any whole version parses, so the brain can log a mismatch and explain it.
    protocolVersion: z.int(),
    bodyId: id,
    kind: z.enum(['desktop', 'phone', 'screen', 'robot', 'sim']),
    capabilities: z
      .array(CapabilitySchema)
      .refine((list) => new Set(list.map((c) => c.name)).size === list.length, {
        message: 'Capability names must be unique',
      }),
  }),
  z.strictObject({ t: z.literal('ping'), id: pingId }),
  z.strictObject({ t: z.literal('observe'), sensor: id, at: time, data: z.unknown() }),
  z.strictObject({
    t: z.literal('progress'),
    actionId: id,
    label: z.string().max(120),
    state: z.enum(['next', 'active', 'done', 'failed']),
    target: z.strictObject({ x: z.number(), y: z.number(), w: z.number().positive(), h: z.number().positive() }).optional(),
  }),
  ResultSchema,
  z.strictObject({ t: z.literal('user_stop'), source: z.enum(['voice', 'key', 'mouse', 'button']) }),
]);
export type BodyToBrain = z.infer<typeof BodyToBrainSchema>;

// ---------------------------------------------------------------------------
// Brain to body
// ---------------------------------------------------------------------------

export const BrainToBodySchema = z.discriminatedUnion('t', [
  z.strictObject({ t: z.literal('welcome'), brainNumber: z.int().min(1) }),
  z.strictObject({ t: z.literal('pong'), id: pingId, brainTime: time }),
  z.strictObject({
    t: z.literal('act'),
    actionId: id,
    capability: capabilityName,
    args: z.unknown(),
    expiresAt: time,
    approvalId: id.optional(),
  }),
  z.strictObject({ t: z.literal('express'), face: FaceStateSchema }),
  z.strictObject({ t: z.literal('stop'), reason: text }),
]);
export type BrainToBody = z.infer<typeof BrainToBodySchema>;
