import { describe, expect, it } from 'vitest';
import {
  NOTE_TEXT_LIMIT,
  checkSkillReply,
  skillSystemPrompt,
  skillUserMessage,
} from '../src/skills/note-schema.ts';

const COMMAND = 'make a note called groceries that says milk and eggs';
const GOOD = { skill: 'make_note', name: 'groceries', text: 'milk and eggs' };

describe('note schema', () => {
  it('parses the groceries example', () => {
    expect(checkSkillReply(GOOD, COMMAND)).toEqual({
      ok: true,
      skill: 'make_note',
      name: 'groceries',
      text: 'milk and eggs',
    });
  });

  it('rejects extra fields', () => {
    expect(checkSkillReply({ ...GOOD, path: 'C:\\notes\\groceries.txt' }, COMMAND)).toEqual({
      ok: false,
      reason: 'schema',
    });
  });

  it('accepts none as unknown', () => {
    expect(checkSkillReply({ skill: 'none', name: '', text: '' }, 'open chrome')).toEqual({
      ok: true,
      skill: 'none',
    });
  });

  it('keeps the command out of the system prompt', () => {
    const system = skillSystemPrompt();
    expect(system).toMatch(/make_note/);
    expect(system).not.toContain(COMMAND);
    expect(skillUserMessage(COMMAND)).toBe(COMMAND);
  });

  it('is not sure when the name or text was not in the typed command', () => {
    expect(checkSkillReply({ ...GOOD, name: 'packing' }, COMMAND)).toEqual({ ok: false, reason: 'not_sure' });
    expect(checkSkillReply({ ...GOOD, text: 'bread' }, COMMAND)).toEqual({ ok: false, reason: 'not_sure' });
  });

  it('matches name and text ignoring case, spaces and punctuation at the ends', () => {
    expect(
      checkSkillReply(
        { skill: 'make_note', name: ' Groceries. ', text: '"milk and eggs"' },
        'Make a note called groceries that says milk and eggs!',
      ),
    ).toEqual({
      ok: true,
      skill: 'make_note',
      name: ' Groceries. ',
      text: '"milk and eggs"',
    });
  });

  it('accepts the groceries command when the text comes first', () => {
    expect(
      checkSkillReply(GOOD, 'put milk and eggs in a note called groceries'),
    ).toEqual({
      ok: true,
      skill: 'make_note',
      name: 'groceries',
      text: 'milk and eggs',
    });
  });

  it('is not sure when make a note is typed alone', () => {
    expect(checkSkillReply(GOOD, 'make a note')).toEqual({ ok: false, reason: 'not_sure' });
    expect(checkSkillReply(GOOD, 'Make a note!')).toEqual({ ok: false, reason: 'not_sure' });
  });

  it('is not sure when the name or text is the instruction itself', () => {
    expect(
      checkSkillReply({ skill: 'make_note', name: 'make a note', text: 'milk and eggs' }, COMMAND),
    ).toEqual({ ok: false, reason: 'not_sure' });
    expect(
      checkSkillReply({ skill: 'make_note', name: 'groceries', text: 'make a note' }, COMMAND),
    ).toEqual({ ok: false, reason: 'not_sure' });
  });

  it('requires whole words in order, from different parts of the command', () => {
    expect(checkSkillReply({ ...GOOD, name: 'groc' }, COMMAND)).toEqual({ ok: false, reason: 'not_sure' });
    expect(checkSkillReply({ ...GOOD, text: 'eggs and milk' }, COMMAND)).toEqual({ ok: false, reason: 'not_sure' });
    expect(
      checkSkillReply(
        { skill: 'make_note', name: 'milk', text: 'milk and eggs' },
        'make a note called milk that says milk and eggs',
      ),
    ).toEqual({
      ok: true,
      skill: 'make_note',
      name: 'milk',
      text: 'milk and eggs',
    });
  });

  it('refuses text over 2,000 characters', () => {
    const text = 'a'.repeat(NOTE_TEXT_LIMIT + 1);
    expect(checkSkillReply({ skill: 'make_note', name: 'groceries', text }, `note groceries ${text}`)).toEqual({
      ok: false,
      reason: 'too_long',
    });
  });

  it('refuses a control character', () => {
    expect(checkSkillReply({ ...GOOD, text: 'milk\nand eggs' }, COMMAND)).toEqual({
      ok: false,
      reason: 'control',
    });
  });
});
