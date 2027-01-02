import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  MAX_MESSAGE_BYTES,
  MAX_MESSAGE_DEPTH,
  decodeBodyToBrain,
  decodeBrainToBody,
  type BodyToBrain,
  type BrainToBody,
  type DecodeError,
  type DecodeResult,
} from '../src/index.ts';
import { repeatCount } from '../../../checks/repeat-count.ts';

type Message = Record<string, unknown>;
type Decoder = (text: string) => DecodeResult<BodyToBrain | BrainToBody>;

const SECRET = 'hunter2-secret';
const bytes = (text: string) => Buffer.byteLength(text, 'utf8');
const json = (value: unknown) => JSON.stringify(value);

const objectSchema = (properties: Message, extra: Message = {}) => ({
  type: 'object',
  properties,
  additionalProperties: false,
  ...extra,
});
const capability = { name: 'sim.echo', description: 'Echo text', params: objectSchema({}), risk: 'safe' };
const hello = { t: 'hello', protocolVersion: 1, bodyId: 'body-1', kind: 'sim', capabilities: [capability] };
const withParams = (params: unknown) => ({ ...hello, capabilities: [{ ...capability, params }] });
const observe = { t: 'observe', sensor: 'battery', at: 1_800_000_000_000, data: { percent: 80 } };
const progress = {
  t: 'progress',
  actionId: 'a1',
  label: 'Working',
  state: 'active',
  target: { x: 10, y: 20, w: 100, h: 40 },
};
const face = { mood: 'idle', gaze: { x: 0, y: -0.5 }, openness: 1, level: 0.25, ears: { left: 0, right: 1 } };
const act = { t: 'act', actionId: 'a1', capability: 'sim.echo', args: { text: 'hi' }, expiresAt: 1_800_000_005_000 };

type Direction = {
  name: string;
  decode: Decoder;
  word: string;
  foreign: string;
  field: string;
  valid: Message;
  other: Message;
  /** A valid message whose open content is the given value. */
  open: (content: unknown) => Message;
  openField: string;
  messages: Message[];
};

const directions: Direction[] = [
  {
    name: 'body to brain',
    decode: decodeBodyToBrain,
    word: 'user_stop',
    foreign: 'stop',
    field: 'source',
    valid: { t: 'user_stop', source: 'key' },
    other: { t: 'ping', id: 1 },
    open: (data) => ({ ...observe, data }),
    openField: 'data',
    messages: [
      hello,
      { t: 'ping', id: 1 },
      observe,
      progress,
      { t: 'result', actionId: 'a1', ok: true },
      { t: 'result', actionId: 'a1', ok: false, code: 'stopped', detail: 'user_stop' },
      { t: 'user_stop', source: 'key' },
    ],
  },
  {
    name: 'brain to body',
    decode: decodeBrainToBody,
    word: 'stop',
    foreign: 'user_stop',
    field: 'reason',
    valid: { t: 'stop', reason: 'user' },
    other: { t: 'pong', id: 1, brainTime: 1_800_000_000_000 },
    open: (args) => ({ ...act, args }),
    openField: 'args',
    messages: [
      { t: 'welcome', brainNumber: 1 },
      { t: 'pong', id: 1, brainTime: 1_800_000_000_000 },
      { ...act, approvalId: 'ok-1' },
      { t: 'express', face },
      { t: 'stop', reason: 'user' },
    ],
  },
];

function errorOf(decode: Decoder, text: string): DecodeError {
  const result = decode(text);
  if (result.ok) throw new Error('Expected an error');
  expect(result.error.size).toBe(bytes(text));
  return result.error;
}

const arrays = (levels: number) => '['.repeat(levels) + ']'.repeat(levels);
const objects = (levels: number) => '{"a":'.repeat(levels) + '1' + '}'.repeat(levels);
const escape = (text: string) => [...text].map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`).join('');

/** Puts raw JSON text into the open field of a valid message. */
function withRaw(d: Direction, raw: string): string {
  return json(d.open('@@')).replace('"@@"', () => raw);
}

/** A valid message padded with spaces to an exact size. */
function padded(message: Message, size: number): string {
  const text = json(message);
  return text + ' '.repeat(size - bytes(text));
}

it('exports the agreed limits', () => {
  expect(MAX_MESSAGE_BYTES).toBe(65_536);
  expect(MAX_MESSAGE_DEPTH).toBe(64);
});

it('types each decoder by direction', () => {
  expectTypeOf(decodeBodyToBrain).returns.toEqualTypeOf<DecodeResult<BodyToBrain>>();
  expectTypeOf(decodeBrainToBody).returns.toEqualTypeOf<DecodeResult<BrainToBody>>();
});

describe.each(directions)('$name', (d) => {
  const { decode, word, foreign, field, valid, other } = d;
  const otherT = String(other.t);
  const isStop = (text: string) => errorOf(decode, text).isStop;
  const filler = 'x'.repeat(MAX_MESSAGE_BYTES);

  describe('valid messages', () => {
    it.each(d.messages.map((m) => [String(m.t), m] as const))('decodes %s', (_t, message) => {
      expect(decode(json(message))).toStrictEqual({ ok: true, message });
    });

    it('never treats a valid message as a stop because of its text', () => {
      const message = d.open({ t: word, [word]: word, text: `{"t":"${word}"}`, list: [{ t: word }] });
      expect(decode(json(message))).toStrictEqual({ ok: true, message });
    });

    it('accepts a message of exactly the size limit', () => {
      expect(decode(padded(other, MAX_MESSAGE_BYTES))).toStrictEqual({ ok: true, message: other });
    });
  });

  describe('errors', () => {
    it.each<[string, string, string]>([
      ['empty text', '', 'invalid_json'],
      ['bad JSON', `{"t":"${otherT}", ${SECRET}`, 'invalid_json'],
      ['wrong shape', json({ t: otherT, id: SECRET }), 'invalid_message'],
      ['oversized input', json(d.open(SECRET + filler)), 'too_large'],
      ['deep input', arrays(20_000), 'too_deep'],
    ])('%s gives a safe error', (_name, text, reason) => {
      const error = errorOf(decode, text);
      expect(error).toMatchObject({ reason, isStop: false });
      expect(Object.keys(error).sort()).toEqual(['isStop', 'paths', 'reason', 'size']);
      expect(json(error)).not.toContain(SECRET);
    });

    it('names the failing field paths', () => {
      expect(errorOf(decode, json({ ...other, id: SECRET })).paths).toEqual(['id']);
      expect(errorOf(decode, json({ t: SECRET })).paths).toEqual(['t']);
      expect(errorOf(decode, json([SECRET])).paths).toEqual(['(root)']);
    });

    it('names every failing field of every message', () => {
      for (const message of d.messages) {
        for (const key of Object.keys(message)) {
          if (key === d.openField) continue;
          const broken = { ...message, [key]: { [SECRET]: SECRET } };
          expect(errorOf(decode, json(broken)).paths, `${String(message.t)}.${key}`).toContain(key);
        }
      }
    });

    it('hides unknown field names', () => {
      const error = errorOf(decode, json({ ...other, [SECRET]: SECRET }));
      expect(error.paths).toEqual(['(root)']);
      expect(json(error)).not.toContain(SECRET);
    });

    it('hides the content of a damaged stop', () => {
      for (const text of [json({ t: word, [field]: [SECRET], [SECRET]: 1 }), `{"t":"${word}","${SECRET}`]) {
        const error = errorOf(decode, text);
        expect(error.isStop).toBe(true);
        expect(json(error)).not.toContain(SECRET);
      }
    });

    it('counts size in UTF-8 bytes', () => {
      for (const text of ['é', '€', '😀', '\ud800', '\udc00x', '\ud800😀']) errorOf(decode, text);
      const wide = json(d.open('€'.repeat(30_000)));
      expect(wide.length).toBeLessThan(MAX_MESSAGE_BYTES);
      expect(errorOf(decode, wide).reason).toBe('too_large');
      expect(errorOf(decode, padded(other, MAX_MESSAGE_BYTES + 1)).reason).toBe('too_large');
    });
  });

  describe('stops in JSON that parses', () => {
    it.each<[string, Message]>([
      ['a missing field', { t: word }],
      ['a wrong type', { t: word, [field]: 42 }],
      ['a null field', { t: word, [field]: null }],
      ['an extra field', { ...valid, extra: true }],
      ['an overlong field', { t: word, [field]: 'a'.repeat(501) }],
    ])('recognises a stop with %s', (_name, message) => {
      expect(isStop(json(message))).toBe(true);
    });

    it('recognises an escaped stop', () => {
      expect(isStop(`{"${escape('t')}":"${escape(word)}"}`)).toBe(true);
    });

    it.each<[string, unknown]>([
      ['the other direction', { t: foreign }],
      ['a nested t', { t: otherT, extra: { t: word } }],
      ['a nested t without a top-level t', { extra: { t: word } }],
      ['the word in another field', { t: otherT, id: word }],
      ['the word as a key', { [word]: true }],
      ['a prefix', { t: word.slice(0, -1) }],
      ['a longer word', { t: `${word}ped` }],
      ['upper case', { t: word.toUpperCase() }],
      ['a list value', { t: [word] }],
      ['a bare string', word],
      ['a top-level list', [{ t: word }]],
      ['null', null],
    ])('does not treat %s as a stop', (_name, value) => {
      expect(isStop(json(value))).toBe(false);
    });

    it('uses the last of repeated t keys', () => {
      expect(isStop(`{"t":"${word}","t":"nope"}`)).toBe(false);
      expect(isStop(`{"t":"nope","t":"${word}"}`)).toBe(true);
    });
  });

  describe('stops in damaged text', () => {
    it.each<[string, string]>([
      ['cut off after the word', `{"t":"${word}`],
      ['cut off after the quote', `{"t":"${word}"`],
      ['cut off later', `{"t":"${word}","${field}":"`],
      ['t after other fields', `{"${field}":"x","t":"${word}",`],
      ['a trailing comma', `{"t":"${word}",}`],
      ['trailing garbage', `${json(valid)}garbage`],
      ['leading garbage', `garbage ${json(valid)}`],
      ['whitespace', `{\n  "t" \t:\r\n "${word}"`],
      ['no quotes', `{t:${word},`],
      ['single quotes', `{'t':'${word}'`],
      ['mixed quotes', `{t:'${word}"`],
      ['a missing closing quote', `{"t":"${word},"x":1}`],
      ['escapes', `{"${escape('t')}":"${escape(word)}"`],
      ['a cut-off escape', `{"t":"${escape(word.slice(0, 2)).slice(0, -2)}`],
      ['a conflict, stop first', `{"t":"${word}","t":"${otherT}"`],
      ['a conflict, stop last', `{"t":"${otherT}","t":"${word}"`],
      ['a conflict with a cut-off word', `{"t":"${otherT}","t":"${word.slice(0, 2)}`],
      ['a nested t', `{"t":"${otherT}","x":{"t":"${word}"`],
      ['the other direction first', `{"t":"${foreign}","t":"${word}"`],
    ])('recognises %s', (_name, text) => {
      expect(isStop(text)).toBe(true);
    });

    it('recognises the word cut off at any letter', () => {
      for (let n = 1; n <= word.length; n++) {
        expect(isStop(`{"t":"${word.slice(0, n)}`), word.slice(0, n)).toBe(true);
      }
    });

    it('recognises a valid stop cut off anywhere from its first letter on', () => {
      const text = json(valid);
      for (let n = '{"t":"'.length + 1; n < text.length; n++) {
        expect(isStop(text.slice(0, n)), text.slice(0, n)).toBe(true);
      }
    });

    it.each<[string, string]>([
      ['an empty value', '{"t":"'],
      ['no value', '{"t":'],
      ['only the key', '{"t"'],
      ['another message', `{"t":"${otherT}","id":`],
      ['another message cut off', `{"t":"${otherT.slice(0, 2)}`],
      ['the other direction', `{"t":"${foreign}",`],
      ['the other direction cut off', `{"t":"${foreign.slice(0, 2)}`],
      ['a closed prefix', `{"t":"${word.slice(0, -1)}",`],
      ['a longer word', `{"t":"${word}ped",`],
      ['a longer word cut off', `{"t":"${word}p`],
      ['a longer word with an escape', `{"t":"${word}${escape('p')}"`],
      ['a longer key', `{"at":"${word}",`],
      ['a longer bare key', `{target:${word}`],
      ['a key starting with t', `{"tt":"${word}",`],
      ['the word elsewhere', `{"id":"${word}",`],
      ['the bare word', word],
      ['the word before a colon', `{"${word}":"t",`],
      ['a cut-off word elsewhere', `{"id":"${word.slice(0, 2)}`],
    ])('treats %s as an ordinary error', (_name, text) => {
      expect(isStop(text)).toBe(false);
    });
  });

  describe('oversized messages', () => {
    it.each<[string, string]>([
      ['begins as a stop', json({ t: word, [field]: filler })],
      ['begins as a damaged stop', `{"t":"${word}","x":"${filler}`],
      ['ends as a stop', json({ [field]: filler, t: word })],
      ['is padded with spaces', padded(valid, MAX_MESSAGE_BYTES + 1)],
      ['is cut off partway through the word', `{"x":"${filler}","t":"${word.slice(0, 2)}`],
      ['has conflicting signs', `{"t":"${word}","x":"${filler}","t":"${otherT}"}`],
    ])('recognises one that %s', (_name, text) => {
      expect(errorOf(decode, text)).toMatchObject({ reason: 'too_large', isStop: true, paths: [] });
    });

    it('treats other oversized messages as ordinary errors', () => {
      expect(isStop(json({ t: otherT, x: filler }))).toBe(false);
      expect(isStop(json({ t: foreign, x: filler }))).toBe(false);
      expect(isStop(filler + word)).toBe(false);
    });

    const smallSize = 128 * 1024;
    const megabyte = 1024 * 1024;
    const fill = (unit: string, size: number) => unit.repeat(Math.ceil(size / unit.length));
    const almost = word.slice(0, -1);

    function timeSmall(text: string): number {
      const started = performance.now();
      for (let i = 0; i < 8; i++) decode(text);
      return performance.now() - started;
    }

    function timeLarge(text: string): number {
      const started = performance.now();
      decode(text);
      return performance.now() - started;
    }

    // Warm up, then alternate so a pause hits both. Keep the fastest of the repeats.
    function timesOf(small: string, large: string): { small: number; large: number } {
      timeSmall(small);
      timeLarge(large);
      let bestSmall = Infinity;
      let bestLarge = Infinity;
      const runs = repeatCount(7, 2);
      for (let run = 0; run < runs; run++) {
        bestSmall = Math.min(bestSmall, timeSmall(small));
        bestLarge = Math.min(bestLarge, timeLarge(large));
      }
      return { small: bestSmall, large: bestLarge };
    }

    function expectLinear(small: string, large: string): void {
      const times = timesOf(small, large);
      expect(times.large).toBeLessThanOrEqual(times.small * 4);
      expect(times.large).toBeLessThanOrEqual(1000);
    }

    it.each<[string, (size: number) => string]>([
      ['quotes', (size) => fill('"', size)],
      ['backslashes', (size) => fill('\\', size)],
      ['escaped quotes', (size) => fill('\\"', size)],
      ['colons', (size) => fill(':', size)],
      ['"t": fragments', (size) => fill('"t":', size)],
      ['"t":" fragments', (size) => fill('"t":"', size)],
      ['bare t: fragments', (size) => fill('t:', size)],
      ['fragments starting the word', (size) => fill(`t:${word.charAt(0)}x`, size)],
      ['escaped fragments', (size) => fill(`"${escape('t')}":"${escape(almost)}x`, size)],
      ['near misses', (size) => fill(`"t":"${almost}x",`, size)],
      ['longer words', (size) => fill(`"t":"${word}x",`, size)],
      ['spaces before a colon', (size) => `${fill(' ', size)}:`],
      ['spaces after a colon', (size) => `"t":${fill(' ', size)}`],
      ['wide characters', (size) => '€:t:'.repeat(Math.ceil(size / 6))],
    ])('searches %s in time proportional to its size', (_name, build) => {
      const small = build(smallSize);
      const large = build(megabyte);
      expect(decode(small)).toMatchObject({ ok: false, error: { reason: 'too_large', isStop: false } });
      expect(decode(large)).toMatchObject({ ok: false, error: { reason: 'too_large', isStop: false } });
      expectLinear(small, large);
    });

    it('finds a stop at the end of 1 MB of fragments', () => {
      const small = `${fill('"t":', smallSize)}"t":"${word}`;
      const large = `${fill('"t":', megabyte)}"t":"${word}`;
      expect(decode(small)).toMatchObject({ ok: false, error: { isStop: true } });
      expect(decode(large)).toMatchObject({ ok: false, error: { isStop: true } });
      expectLinear(small, large);
    });
  });

  describe('nesting', () => {
    it.each([
      ['arrays', arrays],
      ['objects', objects],
    ] as const)('limits %s inside open content', (_name, nest) => {
      expect(decode(withRaw(d, nest(MAX_MESSAGE_DEPTH - 1))).ok).toBe(true);
      expect(errorOf(decode, withRaw(d, nest(MAX_MESSAGE_DEPTH))).reason).toBe('too_deep');
      expect(errorOf(decode, withRaw(d, nest(9_000))).reason).toBe('too_deep');
    });

    it('does not count brackets inside strings', () => {
      expect(decode(json(d.open('[{'.repeat(1_000)))).ok).toBe(true);
    });

    it('decides stops by the top-level t', () => {
      expect(isStop(`{"x":${arrays(20_000)},"t":"${word}"}`)).toBe(true);
      expect(isStop(`{"t":"${otherT}","x":{"t":"${word}","y":${arrays(20_000)}}}`)).toBe(false);
    });

    it('handles unclosed and oversized nesting', () => {
      expect(errorOf(decode, '['.repeat(30_000)).reason).toBe('invalid_json');
      expect(errorOf(decode, arrays(100_000)).reason).toBe('too_large');
    });
  });

  describe('never throws', () => {
    it('for odd text', () => {
      const odd = [
        '', ' ', '\0', '\ufeff{}', '"', '\\', '"\\u', '{"t":"\\u00', '{"t":"\\', ':', '1e999', '-0',
        '{"__proto__":{"t":"x"}}', '{"constructor":{"prototype":{}}}', '{"t":{"toString":1}}', 'undefined', 'NaN',
      ];
      for (const text of odd) expect(decode(text).ok, text).toBe(false);
    });

    it('for random text', () => {
      let seed = 12345;
      const next = (n: number) => {
        seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
        return Math.floor((seed / 2_147_483_648) * n);
      };
      const pieces = ['{', '}', '[', ']', '"', "'", ':', ',', ' ', 't', '\\', '\\u00', '7', word, word.slice(0, 2), '"t":'];
      const samples = repeatCount(500, 50);
      for (let i = 0; i < samples; i++) {
        const length = next(80);
        const structured = Array.from({ length }, () => pieces[next(pieces.length)]).join('');
        const raw = Array.from({ length }, () => String.fromCharCode(next(0x10000))).join('');
        for (const text of [structured, raw]) {
          const result = decode(text);
          if (!result.ok) expect(result.error.size).toBe(bytes(text));
        }
      }
    });

    it('for input that is not text', () => {
      const hostile = { toString: () => { throw new Error('no'); }, get length(): number { throw new Error('no'); } };
      const inputs: unknown[] = [undefined, null, 7, {}, [], Symbol('x'), new Uint8Array([123]), hostile, () => ''];
      for (const input of inputs) {
        expect(decode(input as string)).toStrictEqual({
          ok: false,
          error: { reason: 'invalid_input', paths: [], size: 0, isStop: false },
        });
      }
    });
  });
});

describe('nested field paths', () => {
  const up = (value: unknown) => errorOf(decodeBodyToBrain, json(value));
  const down = (value: unknown) => errorOf(decodeBrainToBody, json(value));

  it('keeps known names and list positions', () => {
    expect(up({ ...progress, target: { ...progress.target, w: 0 } }).paths).toEqual(['target.w']);
    expect(up({ ...hello, capabilities: [capability, { ...capability, risk: SECRET }] }).paths).toEqual([
      'capabilities.1.risk',
    ]);
    expect(down({ t: 'express', face: { ...face, gaze: { x: 5, y: 0 } } }).paths).toEqual(['face.gaze.x']);
    expect(down({ t: 'express', face: { ...face, ears: { ...face.ears, [SECRET]: 1 } } }).paths).toEqual([
      'face.ears',
    ]);
  });

  it('keeps every nested name the protocol defines', () => {
    const cases: [Decoder, Message, string[], Message][] = [
      [decodeBodyToBrain, progress, ['target'], progress.target],
      [decodeBodyToBrain, hello, ['capabilities', '0'], capability],
      [decodeBrainToBody, { t: 'express', face }, ['face'], face],
      [decodeBrainToBody, { t: 'express', face }, ['face', 'gaze'], face.gaze],
      [decodeBrainToBody, { t: 'express', face }, ['face', 'ears'], face.ears],
    ];
    for (const [decode, message, at, node] of cases) {
      for (const key of Object.keys(node)) {
        const broken = JSON.parse(json(message)) as Message;
        let inner = broken;
        for (const part of at) inner = inner[part] as Message;
        inner[key] = [SECRET];
        expect(errorOf(decode, json(broken)).paths).toEqual([[...at, key].join('.')]);
      }
    }
  });

  it('hides property names chosen by the sender', () => {
    const params = objectSchema({ [SECRET]: { type: 'array', items: objectSchema({ [`${SECRET}2`]: { type: 'string', enum: [1] } }) } });
    const error = up(withParams(params));
    expect(error.paths).toEqual(['capabilities.0.params.properties.*.items.properties.*.enum.0']);
    expect(json(error)).not.toContain(SECRET);
  });

  it.each(['properties', 'items', 'type', '0', ''])('hides a property named "%s"', (name) => {
    const params = objectSchema({ [name]: objectSchema({ [SECRET]: { type: 'nope' } }) });
    expect(up(withParams(params)).paths).toEqual(['capabilities.0.params.properties.*.properties.*.type']);
  });

  it.each<[string, Message]>([
    ['description', { type: 'string', description: 1 }],
    ['minLength', { type: 'string', minLength: -1 }],
    ['maxLength', { type: 'string', maxLength: -1 }],
    ['enum', { type: 'string', enum: [] }],
    ['minimum', { type: 'number', minimum: SECRET }],
    ['maximum', { type: 'number', maximum: SECRET }],
    ['items', { type: 'array', items: 1 }],
    ['minItems', { type: 'array', items: { type: 'string' }, minItems: -1 }],
    ['maxItems', { type: 'array', items: { type: 'string' }, maxItems: -1 }],
    ['properties', objectSchema({}, { properties: 1 })],
    ['required', objectSchema({}, { required: [SECRET] })],
    ['additionalProperties', objectSchema({}, { additionalProperties: true })],
  ])('keeps the schema keyword %s', (keyword, schema) => {
    expect(up(withParams(objectSchema({ [SECRET]: schema }))).paths).toEqual([
      `capabilities.0.params.properties.*.${keyword}`,
    ]);
  });

  it('accepts the deepest valid schema', () => {
    let schema: unknown = { type: 'string', enum: ['a'] };
    for (let i = 0; i < 7; i++) schema = objectSchema({ v: schema }, { required: ['v'] });
    expect(decodeBodyToBrain(json(withParams(schema))).ok).toBe(true);
  });

  it('limits how many paths one error carries', () => {
    const error = up({ ...hello, capabilities: Array.from({ length: 5_000 }, () => ({})) });
    expect(error.paths.length).toBeGreaterThan(0);
    expect(error.paths.length).toBeLessThanOrEqual(20);
  });
});
