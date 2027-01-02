// Strict skill reply checks. The command stays in the user message.
import { z } from 'zod';

export const NOTE_TEXT_LIMIT = 2_000;

export const skillReplySchema = z.strictObject({
  skill: z.enum(['make_note', 'none']),
  name: z.string(),
  text: z.string(),
});

export type SkillReply = z.infer<typeof skillReplySchema>;

export type SkillCheck =
  | { ok: true; skill: 'none' }
  | { ok: true; skill: 'make_note'; name: string; text: string }
  | { ok: false; reason: 'schema' | 'not_sure' | 'too_long' | 'control' };

const CONTROL = /[\u0000-\u001F\u007F-\u009F]/;
const FILLER = new Set(['please', 'a', 'an', 'the', 'create', 'new', 'note', 'make', 'my']);

type Token = { raw: string; key: string; start: number; end: number };

export function skillSystemPrompt(): string {
  return [
    'You pick one skill and fill in its fields.',
    'Reply with JSON only.',
    'Skills:',
    '- make_note: make a note. Fields: name, text.',
    '- none: the request is not one of these skills. Fields: name and text as empty strings.',
  ].join('\n');
}

export function skillUserMessage(command: string): string {
  return command;
}

function stripQuotes(value: string): string {
  let text = value;
  while (text.length > 0 && /^["'“‘]/.test(text)) text = text.slice(1);
  while (text.length > 0 && /["'”’]$/.test(text)) text = text.slice(0, -1);
  return text;
}

function matchKey(token: string): string {
  let text = token.toLowerCase();
  for (;;) {
    const next = stripQuotes(text).replace(/[.!?,:;]+$/g, '');
    if (next === text) return text;
    text = next;
  }
}

function tokensOf(value: string): Token[] {
  const tokens: Token[] = [];
  const pattern = /\S+/g;
  for (;;) {
    const match = pattern.exec(value);
    if (!match) break;
    const raw = match[0];
    const key = matchKey(raw);
    if (key === '') continue;
    tokens.push({ raw, key, start: match.index, end: match.index + raw.length });
  }
  return tokens;
}

function keysOf(tokens: Token[]): string[] {
  return tokens.map((token) => token.key);
}

function isInstruction(words: string[]): boolean {
  return words.length === 3 && words[0] === 'make' && words[1] === 'a' && words[2] === 'note';
}

function onlyFiller(words: string[]): boolean {
  return words.length > 0 && words.every((word) => FILLER.has(word));
}

function findSpans(haystack: string[], needle: string[]): Array<{ start: number; end: number }> {
  const spans: Array<{ start: number; end: number }> = [];
  if (needle.length === 0) return spans;
  for (let index = 0; index <= haystack.length - needle.length; index += 1) {
    if (needle.every((word, offset) => haystack[index + offset] === word)) {
      spans.push({ start: index, end: index + needle.length });
    }
  }
  return spans;
}

function spansApart(
  left: Array<{ start: number; end: number }>,
  right: Array<{ start: number; end: number }>,
): boolean {
  return left.some((first) => right.some((second) => first.end <= second.start || second.end <= first.start));
}

function dropSavedEnds(value: string, kind: 'name' | 'text'): string {
  let text = value;
  for (;;) {
    const quoted = stripQuotes(text).trim();
    const next =
      kind === 'name'
        ? quoted.replace(/[.:!?,:;]+$/g, '').trim()
        : /[.,]$/.test(quoted)
          ? quoted.slice(0, -1).trim()
          : quoted;
    if (next === text) return text;
    text = next;
  }
}

function savedSpan(
  command: string,
  tokens: Token[],
  span: { start: number; end: number },
  kind: 'name' | 'text',
): string {
  const first = tokens[span.start];
  const last = tokens[span.end - 1];
  if (!first || !last) return '';
  return dropSavedEnds(command.slice(first.start, last.end).trim(), kind);
}

function pickSpan(
  commandTokens: Token[],
  needle: string[],
  other: Array<{ start: number; end: number }>,
): { start: number; end: number } | undefined {
  const spans = findSpans(keysOf(commandTokens), needle);
  return spans.find((span) => other.some((item) => span.end <= item.start || item.end <= span.start));
}

export function checkSkillReply(reply: unknown, command: string): SkillCheck {
  const parsed = skillReplySchema.safeParse(reply);
  if (!parsed.success) return { ok: false, reason: 'schema' };
  if (parsed.data.skill === 'none') return { ok: true, skill: 'none' };
  const { name, text } = parsed.data;
  if (CONTROL.test(name) || CONTROL.test(text)) return { ok: false, reason: 'control' };
  if (text.length > NOTE_TEXT_LIMIT) return { ok: false, reason: 'too_long' };
  const commandTokens = tokensOf(command);
  const commandWords = keysOf(commandTokens);
  const nameWords = keysOf(tokensOf(name));
  const textWords = keysOf(tokensOf(text));
  if (isInstruction(commandWords) || commandWords.length === 0) return { ok: false, reason: 'not_sure' };
  if (nameWords.length === 0 || textWords.length === 0) return { ok: false, reason: 'not_sure' };
  if (isInstruction(nameWords) || isInstruction(textWords)) return { ok: false, reason: 'not_sure' };
  if (onlyFiller(nameWords) || onlyFiller(textWords)) return { ok: false, reason: 'not_sure' };
  const nameSpans = findSpans(commandWords, nameWords);
  const textSpans = findSpans(commandWords, textWords);
  if (!spansApart(nameSpans, textSpans)) return { ok: false, reason: 'not_sure' };
  const nameSpan = pickSpan(commandTokens, nameWords, textSpans);
  const textSpan = pickSpan(commandTokens, textWords, nameSpans);
  if (!nameSpan || !textSpan) return { ok: false, reason: 'not_sure' };
  const savedName = savedSpan(command, commandTokens, nameSpan, 'name');
  const savedText = savedSpan(command, commandTokens, textSpan, 'text');
  if (savedName === '' || savedText === '') return { ok: false, reason: 'not_sure' };
  if (CONTROL.test(savedName) || CONTROL.test(savedText)) return { ok: false, reason: 'control' };
  if (savedText.length > NOTE_TEXT_LIMIT) return { ok: false, reason: 'too_long' };
  return { ok: true, skill: 'make_note', name: savedName, text: savedText };
}
