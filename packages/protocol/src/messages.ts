import { z } from 'zod';

export const PROTOCOL_VERSION = 1;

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

const description = z.string().optional();
const count = z.int().min(0).optional();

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
  // z.fromJSONSchema() ignores length limits beside an enum, so every
  // allowed value has to satisfy them up front.
  .refine(
    (s) => (s.enum ?? []).every((v) => lengthOf(v) >= (s.minLength ?? 0) && lengthOf(v) <= (s.maxLength ?? Infinity)),
    { path: ['enum'], message: 'Every enum value must fit minLength and maxLength' },
  );

const numberSchema = z.strictObject({
  type: z.enum(['number', 'integer']),
  description,
  minimum: z.number().optional(),
  maximum: z.number().optional(),
});

const booleanSchema = z.strictObject({
  type: z.literal('boolean'),
  description,
});

const arraySchema = z.strictObject({
  type: z.literal('array'),
  description,
  get items(): z.ZodType<JsonSchemaNode> {
    return nodeSchema;
  },
  minItems: count,
  maxItems: count,
});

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

export const JsonSchemaSchema: z.ZodType<JsonSchema> = objectSchema;

// ---------------------------------------------------------------------------
// Shared types
// ---------------------------------------------------------------------------

export const RiskSchema = z.enum(['safe', 'ask', 'blocked']);
export type Risk = z.infer<typeof RiskSchema>;

export const CapabilitySchema = z.strictObject({
  name: z.string(),
  description: z.string(),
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
    actionId: z.string(),
    ok: z.literal(true),
    detail: z.string().optional(),
  }),
  z.strictObject({
    t: z.literal('result'),
    actionId: z.string(),
    ok: z.literal(false),
    code: ResultCodeSchema.optional(),
    detail: z.string().optional(),
  }),
]);

export const BodyToBrainSchema = z.discriminatedUnion('t', [
  z.strictObject({
    t: z.literal('hello'),
    // Any version parses, so the brain can log a mismatch and explain it.
    protocolVersion: z.number(),
    bodyId: z.string(),
    kind: z.enum(['desktop', 'phone', 'screen', 'robot', 'sim']),
    capabilities: z.array(CapabilitySchema),
  }),
  z.strictObject({ t: z.literal('ping'), id: z.number() }),
  z.strictObject({ t: z.literal('observe'), sensor: z.string(), at: z.number(), data: z.unknown() }),
  z.strictObject({
    t: z.literal('progress'),
    actionId: z.string(),
    label: z.string().max(120),
    state: z.enum(['next', 'active', 'done', 'failed']),
    target: z.strictObject({ x: z.number(), y: z.number(), w: z.number(), h: z.number() }).optional(),
  }),
  ResultSchema,
  z.strictObject({ t: z.literal('user_stop'), source: z.enum(['voice', 'key', 'mouse', 'button']) }),
]);
export type BodyToBrain = z.infer<typeof BodyToBrainSchema>;

// ---------------------------------------------------------------------------
// Brain to body
// ---------------------------------------------------------------------------

export const BrainToBodySchema = z.discriminatedUnion('t', [
  z.strictObject({ t: z.literal('welcome'), brainNumber: z.number() }),
  z.strictObject({ t: z.literal('pong'), id: z.number(), brainTime: z.number() }),
  z.strictObject({
    t: z.literal('act'),
    actionId: z.string(),
    capability: z.string(),
    args: z.unknown(),
    expiresAt: z.number(),
    approvalId: z.string().optional(),
  }),
  z.strictObject({ t: z.literal('express'), face: FaceStateSchema }),
  z.strictObject({ t: z.literal('stop'), reason: z.string() }),
]);
export type BrainToBody = z.infer<typeof BrainToBodySchema>;
