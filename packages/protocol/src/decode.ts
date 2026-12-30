import type { z } from 'zod';
import { BodyToBrainSchema, BrainToBodySchema, type BodyToBrain, type BrainToBody } from './messages.ts';

/** Largest message accepted, in UTF-8 bytes. */
export const MAX_MESSAGE_BYTES = 64 * 1024;
/** Deepest nesting accepted, counting the message object as level 1. */
export const MAX_MESSAGE_DEPTH = 64;

const MAX_PATHS = 20;

export type DecodeErrorReason =
  | 'invalid_input'
  | 'too_large'
  | 'invalid_json'
  | 'too_deep'
  | 'invalid_message'
  | 'internal';

/** Safe to log: holds nothing taken from the message. */
export type DecodeError = {
  reason: DecodeErrorReason;
  /** Failing fields, such as "capabilities.0.risk". Names chosen by the sender appear as "*". */
  paths: string[];
  /** Size of the received text in UTF-8 bytes. */
  size: number;
  /** Whether the rejected message was meant as a stop for this direction. */
  isStop: boolean;
};

export type DecodeResult<M> = { ok: true; message: M } | { ok: false; error: DecodeError };

/** Decodes text the brain received from a body. Never throws. */
export function decodeBodyToBrain(text: string): DecodeResult<BodyToBrain> {
  return decode(text, BodyToBrainSchema, 'user_stop');
}

/** Decodes text a body received from the brain. Never throws. */
export function decodeBrainToBody(text: string): DecodeResult<BrainToBody> {
  return decode(text, BrainToBodySchema, 'stop');
}

type StopWord = 'stop' | 'user_stop';

const fail = (reason: DecodeErrorReason, size: number, isStop: boolean, paths: string[] = []) =>
  ({ ok: false, error: { reason, paths, size, isStop } }) as const;

const isContainer = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

function decode<M>(text: string, schema: z.ZodType<M>, word: StopWord): DecodeResult<M> {
  if (typeof text !== 'string') return fail('invalid_input', 0, false);
  let size = 0;
  let isStop: boolean | undefined;
  try {
    size = utf8Length(text);
    if (size > MAX_MESSAGE_BYTES) return fail('too_large', size, looksLikeStop(text, word));

    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      return fail('invalid_json', size, looksLikeStop(text, word));
    }

    isStop = isContainer(value) && !Array.isArray(value) && Object.hasOwn(value, 't') && value.t === word;
    if (tooDeep(value)) return fail('too_deep', size, isStop);

    const result = schema.safeParse(value);
    if (result.success) return { ok: true, message: result.data };
    return fail('invalid_message', size, isStop, safePaths(result.error.issues));
  } catch {
    return fail('internal', size, isStop ?? safeLooksLikeStop(text, word));
  }
}

function safeLooksLikeStop(text: string, word: StopWord): boolean {
  try {
    return looksLikeStop(text, word);
  } catch {
    return false;
  }
}

// Counted by hand so the package needs nothing beyond plain JavaScript.
function utf8Length(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x80) bytes += 1;
    else if (c < 0x800) bytes += 2;
    else if (c >= 0xd800 && c <= 0xdbff && (text.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
      bytes += 4;
      i++;
    } else bytes += 3;
  }
  return bytes;
}

// Iterative, so deep input cannot overflow the stack.
function tooDeep(root: unknown): boolean {
  if (!isContainer(root)) return false;
  const pending: { node: Record<string, unknown>; depth: number }[] = [{ node: root, depth: 1 }];
  for (let next = pending.pop(); next; next = pending.pop()) {
    if (next.depth > MAX_MESSAGE_DEPTH) return true;
    for (const child of Object.values(next.node)) {
      if (isContainer(child)) pending.push({ node: child, depth: next.depth + 1 });
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// Stops in text that was not parsed. Any "t" that looks like a stop counts.
// ---------------------------------------------------------------------------

// Works on character codes with no regular expressions. Each colon is visited
// once, the scans around it stop at the next colon, and matching the word
// reads a fixed number of characters. The cost is proportional to the length.

const BACKSLASH = 0x5c;

// The same characters JavaScript's \s matches.
function isSpace(c: number): boolean {
  if (c <= 0x20) return c === 0x20 || (c >= 0x09 && c <= 0x0d);
  if (c < 0xa0) return false;
  return (
    c === 0xa0 || c === 0x1680 || (c >= 0x2000 && c <= 0x200a) || c === 0x2028 || c === 0x2029 ||
    c === 0x202f || c === 0x205f || c === 0x3000 || c === 0xfeff
  );
}

const isQuote = (c: number) => c === 0x22 || c === 0x27;

/** Letters, digits and underscore: characters that continue a word. */
function isWordChar(c: number): boolean {
  return (c >= 0x61 && c <= 0x7a) || (c >= 0x41 && c <= 0x5a) || (c >= 0x30 && c <= 0x39) || c === 0x5f;
}

function hexDigit(c: number): number {
  if (c >= 0x30 && c <= 0x39) return c - 0x30;
  const lower = c | 0x20;
  return lower >= 0x61 && lower <= 0x66 ? lower - 0x57 : -1;
}

/** The code of a \uXXXX escape at i, or -1 if there is none. */
function escapedAt(text: string, i: number): number {
  if (text.charCodeAt(i) !== BACKSLASH || text.charCodeAt(i + 1) !== 0x75) return -1;
  let code = 0;
  for (let k = i + 2; k < i + 6; k++) {
    const digit = hexDigit(text.charCodeAt(k));
    if (digit < 0) return -1;
    code = code * 16 + digit;
  }
  return code;
}

function looksLikeStop(text: string, word: StopWord): boolean {
  const first = word.charCodeAt(0);
  for (let colon = 1; colon < text.length; colon++) {
    if (text.charCodeAt(colon) !== 0x3a) continue;
    // Most candidates fail on the character right after the colon.
    const next = text.charCodeAt(colon + 1);
    if (next !== first && next !== BACKSLASH && !isQuote(next) && !isSpace(next)) continue;
    if (keyIsT(text, colon) && valueIsStop(text, colon, word)) return true;
  }
  return false;
}

function keyIsT(text: string, colon: number): boolean {
  let i = colon - 1;
  while (isSpace(text.charCodeAt(i))) i--;
  if (isQuote(text.charCodeAt(i))) i--;
  const c = text.charCodeAt(i);
  if (c === 0x74) i -= 1;
  else if (c === 0x34 && i >= 5 && text.startsWith('\\u0074', i - 5)) i -= 6;
  else return false;
  return !isWordChar(text.charCodeAt(i));
}

/** Whether the text ends inside an escape that could have been `expected`. */
function cutOffEscape(text: string, i: number, expected: number): boolean {
  if (text.length - i >= 6) return false;
  return `\\u${expected.toString(16).padStart(4, '0')}`.startsWith(text.slice(i));
}

function valueIsStop(text: string, colon: number, word: StopWord): boolean {
  let i = colon + 1;
  while (isSpace(text.charCodeAt(i))) i++;
  if (isQuote(text.charCodeAt(i))) i++;
  for (let n = 0; n < word.length; n++) {
    const expected = word.charCodeAt(n);
    const c = text.charCodeAt(i);
    if (c === expected) i += 1;
    else if (c === BACKSLASH && escapedAt(text, i) === expected) i += 6;
    // Cut off partway through the word.
    else return n > 0 && (i === text.length || (c === BACKSLASH && cutOffEscape(text, i, expected)));
  }
  const next = escapedAt(text, i);
  return !isWordChar(next >= 0 ? next : text.charCodeAt(i));
}

// ---------------------------------------------------------------------------
// Field paths
// ---------------------------------------------------------------------------

// Every field name the protocol defines. Anything else is hidden.
const knownFields = new Set([
  't', 'protocolVersion', 'bodyId', 'kind', 'capabilities', 'name', 'description', 'params', 'risk',
  'id', 'sensor', 'at', 'data', 'actionId', 'label', 'state', 'target', 'x', 'y', 'w', 'h',
  'ok', 'code', 'detail', 'source',
  'brainNumber', 'brainTime', 'capability', 'args', 'expiresAt', 'approvalId',
  'face', 'mood', 'gaze', 'openness', 'level', 'ears', 'left', 'right', 'reason',
  'type', 'properties', 'required', 'additionalProperties', 'minLength', 'maxLength', 'enum',
  'minimum', 'maximum', 'items', 'minItems', 'maxItems',
]);

function safePaths(issues: readonly { path: readonly PropertyKey[] }[]): string[] {
  const paths = new Set<string>();
  for (const issue of issues) {
    paths.add(safePath(issue.path));
    if (paths.size === MAX_PATHS) break;
  }
  return [...paths];
}

function safePath(path: readonly PropertyKey[]): string {
  if (path.length === 0) return '(root)';
  const parts: string[] = [];
  let inSchema = false;
  let senderName = false;
  for (const part of path) {
    if (senderName) {
      parts.push('*');
      senderName = false;
    } else if (typeof part === 'number' && Number.isSafeInteger(part) && part >= 0) {
      parts.push(String(part));
    } else if (typeof part === 'string' && knownFields.has(part)) {
      parts.push(part);
      if (part === 'data' || part === 'args') break;
      if (part === 'params') inSchema = true;
      // The key after "properties" is chosen by the sender.
      senderName = inSchema && part === 'properties';
    } else {
      parts.push('*');
      break;
    }
  }
  return parts.join('.');
}
