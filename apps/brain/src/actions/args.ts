// Argument checks for one capability. z.fromJSONSchema() stays in this file.
// Details name fields, never values.
import { z } from 'zod';
import type { JsonSchema } from 'protocol';

export type ArgsCheck = { ok: true; args: unknown } | { ok: false; detail: string };

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

export function hasProtoKey(value: unknown, seen = new Set<unknown>()): boolean {
  if (!isObject(value) || seen.has(value)) return false;
  seen.add(value);
  if (Object.hasOwn(value, '__proto__')) return true;
  if (Array.isArray(value)) return value.some((item) => hasProtoKey(item, seen));
  return Object.values(value).some((child) => hasProtoKey(child, seen));
}

export function toPlainJson(args: unknown): { ok: true; args: unknown } | { ok: false } {
  try {
    const text = JSON.stringify(args);
    if (text === undefined) return { ok: false };
    return { ok: true, args: JSON.parse(text) as unknown };
  } catch {
    return { ok: false };
  }
}

export function compileCapabilitySchema(params: JsonSchema): z.ZodType {
  return z.fromJSONSchema(params);
}

function fieldDetail(issues: readonly { path: readonly PropertyKey[] }[]): string {
  const names: string[] = [];
  for (const issue of issues) {
    const path = issue.path.map((part) => (typeof part === 'number' ? String(part) : String(part))).join('.');
    const name = path === '' ? '(root)' : path;
    if (!names.includes(name)) names.push(name);
    if (names.length === 20) break;
  }
  return names.join(', ') || '(root)';
}

/** Checks a JSON copy of args. Call hasProtoKey before this. */
export function checkArgs(schema: z.ZodType, args: unknown): ArgsCheck {
  const parsed = schema.safeParse(args);
  if (parsed.success) return { ok: true, args: parsed.data };
  return { ok: false, detail: fieldDetail(parsed.error.issues) };
}
