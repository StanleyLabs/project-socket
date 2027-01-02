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

function appearsIn(command: string, value: string): boolean {
  const needle = stripEnds(value);
  if (needle === '') return false;
  return stripEnds(command).includes(needle) || command.toLowerCase().includes(needle);
}

export function checkSkillReply(reply: unknown, command: string): SkillCheck {
  const parsed = skillReplySchema.safeParse(reply);
  if (!parsed.success) return { ok: false, reason: 'schema' };
  if (parsed.data.skill === 'none') return { ok: true, skill: 'none' };
  const { name, text } = parsed.data;
  if (CONTROL.test(name) || CONTROL.test(text)) return { ok: false, reason: 'control' };
  if (text.length > NOTE_TEXT_LIMIT) return { ok: false, reason: 'too_long' };
  if (!appearsIn(command, name) || !appearsIn(command, text)) return { ok: false, reason: 'not_sure' };
  return { ok: true, skill: 'make_note', name, text };
}
