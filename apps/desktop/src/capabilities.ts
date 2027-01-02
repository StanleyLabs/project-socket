// Desktop note capabilities. Fact fields are added by the brain dispatcher.
import type { Capability, JsonSchema } from 'protocol';

const fact = { type: 'string' as const };

const factProperties = {
  effect: fact,
  program: fact,
  packageFamily: fact,
  publisher: fact,
  window: fact,
  windowClass: fact,
  windowTitle: fact,
  controlType: fact,
  controlName: fact,
  controlClass: fact,
};

function params(properties: JsonSchema['properties'], required: string[]): JsonSchema {
  return { type: 'object', properties: { ...properties, ...factProperties }, required, additionalProperties: false };
}

export const DESKTOP_CAPABILITIES: Capability[] = [
  {
    name: 'desktop.create_note',
    description: 'Create an empty note file.',
    params: params({ name: { type: 'string' } }, ['name']),
    risk: 'safe',
  },
  {
    name: 'desktop.open_note',
    description: 'Open the note in its own Notepad window.',
    params: params({ name: { type: 'string' } }, ['name']),
    risk: 'safe',
  },
  {
    name: 'desktop.type_note',
    description: 'Type the note text into the editor.',
    params: params({ name: { type: 'string' }, text: { type: 'string' } }, ['name', 'text']),
    risk: 'safe',
  },
  {
    name: 'desktop.save_note',
    description: 'Save the open note.',
    params: params({ name: { type: 'string' } }, ['name']),
    risk: 'safe',
  },
  {
    name: 'desktop.check_note',
    description: 'Check the note file and window. Returns yes or no.',
    params: params({ name: { type: 'string' }, text: { type: 'string' } }, ['name', 'text']),
    risk: 'safe',
  },
];

export function findDesktopCapability(name: string): Capability | undefined {
  return DESKTOP_CAPABILITIES.find((item) => item.name === name);
}

export function checkDesktopArgs(capability: Capability, args: unknown): { ok: true; args: Record<string, unknown> } | { ok: false } {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return { ok: false };
  const record = args as Record<string, unknown>;
  const allowed = new Set(Object.keys(capability.params.properties));
  if (Object.keys(record).some((key) => !allowed.has(key))) return { ok: false };
  for (const key of capability.params.required ?? []) {
    if (typeof record[key] !== 'string') return { ok: false };
  }
  return { ok: true, args: record };
}
