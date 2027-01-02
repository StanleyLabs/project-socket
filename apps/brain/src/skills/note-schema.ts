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

function stripEnds(value: string): string {
  return value
    .trim()
    .replace(/^[\s\p{P}\p{S}]+/u, '')
    .replace(/[\s\p{P}\p{S}]+$/u, '')
    .toLowerCase();
}

function wordsOf(value: string): string[] {
  const stripped = stripEnds(value);
  if (stripped === '') return [];
  return stripped.split(/[^\p{L}\p{N}]+/u).filter((word) => word !== '');
}

function isInstruction(words: string[]): boolean {
  return words.length === 3 && words[0] === 'make' && words[1] === 'a' && words[2] === 'note';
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

export function checkSkillReply(reply: unknown, command: string): SkillCheck {
  const parsed = skillReplySchema.safeParse(reply);
  if (!parsed.success) return { ok: false, reason: 'schema' };
  if (parsed.data.skill === 'none') return { ok: true, skill: 'none' };
  const { name, text } = parsed.data;
  if (CONTROL.test(name) || CONTROL.test(text)) return { ok: false, reason: 'control' };
  if (text.length > NOTE_TEXT_LIMIT) return { ok: false, reason: 'too_long' };
  const commandWords = wordsOf(command);
  const nameWords = wordsOf(name);
  const textWords = wordsOf(text);
  if (isInstruction(commandWords) || commandWords.length === 0) return { ok: false, reason: 'not_sure' };
  if (nameWords.length === 0 || textWords.length === 0) return { ok: false, reason: 'not_sure' };
  if (isInstruction(nameWords) || isInstruction(textWords)) return { ok: false, reason: 'not_sure' };
  if (!spansApart(findSpans(commandWords, nameWords), findSpans(commandWords, textWords))) {
    return { ok: false, reason: 'not_sure' };
  }
  return { ok: true, skill: 'make_note', name, text };
}
