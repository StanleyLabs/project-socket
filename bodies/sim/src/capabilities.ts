// Sim capabilities and argument checks. Nothing here talks to the network.
import { z } from 'zod';
import type { Capability, JsonSchema } from 'protocol';

const emptyParams: JsonSchema = { type: 'object', properties: {}, additionalProperties: false };

export const SIM_CAPABILITIES: Capability[] = [
  {
    name: 'sim.echo',
    description: 'Return the given text.',
    params: {
      type: 'object',
      properties: { text: { type: 'string', maxLength: 500 } },
      additionalProperties: false,
    },
    risk: 'safe',
  },
  {
    name: 'sim.wait',
    description: 'Wait for up to 60 seconds and report progress.',
    params: {
      type: 'object',
      properties: { ms: { type: 'integer', minimum: 0, maximum: 60_000 } },
      required: ['ms'],
      additionalProperties: false,
    },
    risk: 'safe',
  },
  {
    name: 'sim.send',
    description: 'Pretend to send a message.',
    params: emptyParams,
    risk: 'ask',
  },
  {
    name: 'sim.unlisted',
    description: 'A capability with no permission rule.',
    params: emptyParams,
    risk: 'safe',
  },
];

const byName = new Map(SIM_CAPABILITIES.map((item) => [item.name, item]));
const schemas = new Map<string, z.ZodType>();

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

function hasProtoKey(value: unknown, seen = new Set<unknown>()): boolean {
  if (!isObject(value) || seen.has(value)) return false;
  seen.add(value);
  if (Object.hasOwn(value, '__proto__')) return true;
  if (Array.isArray(value)) return value.some((item) => hasProtoKey(item, seen));
  return Object.values(value).some((child) => hasProtoKey(child, seen));
}

function schemaFor(capability: Capability): z.ZodType {
  const cached = schemas.get(capability.name);
  if (cached) return cached;
  const compiled = z.fromJSONSchema(capability.params);
  schemas.set(capability.name, compiled);
  return compiled;
}

export function findCapability(name: string): Capability | undefined {
  return byName.get(name);
}

export function checkCapabilityArgs(
  capability: Capability,
  args: unknown,
): { ok: true; args: unknown } | { ok: false } {
  try {
    if (hasProtoKey(args)) return { ok: false };
    const text = JSON.stringify(args);
    if (text === undefined) return { ok: false };
    const plain = JSON.parse(text) as unknown;
    if (hasProtoKey(plain)) return { ok: false };
    const parsed = schemaFor(capability).safeParse(plain);
    if (!parsed.success) return { ok: false };
    return { ok: true, args: parsed.data };
  } catch {
    return { ok: false };
  }
}
