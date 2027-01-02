import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

export const DEFAULT_MODEL = 'qwen3.5:4b';
export const DEFAULT_OLLAMA_URL = 'http://127.0.0.1:11434';

const defaultPersonaPath = fileURLToPath(new URL('../../../persona.yaml', import.meta.url));

export type Config = {
  dataDir: string;
  /** 0 means any free port. */
  port: number;
  name: string;
  model: string;
  ollamaUrl: string;
};

/** True for paths written like \\server\share. The same rule applies on every system. */
export function isNetworkPath(target: string): boolean {
  return /^[\\/]{2}/.test(target);
}

export const networkPathMessage = (target: string) =>
  `DATA_DIR "${target}" is a network path. File locks are unreliable there, so choose a folder on a local disk.`;

function isAbsolute(target: string): boolean {
  if (!path.isAbsolute(target)) return false;
  // A root such as "\" on Windows still depends on the current drive.
  return path.normalize(path.parse(target).root) === path.parse(path.resolve(target)).root;
}

const dataDirSchema = z
  .string({ error: 'DATA_DIR is not set. Set it to the absolute path of the data folder.' })
  .superRefine((value, ctx) => {
    let message: string | undefined;
    if (value.trim() === '') message = 'DATA_DIR is empty. Set it to the absolute path of the data folder.';
    else if (isNetworkPath(value)) message = networkPathMessage(value);
    else if (!isAbsolute(value)) message = `DATA_DIR "${value}" must be an absolute path.`;
    if (message) ctx.addIssue({ code: 'custom', message });
  });

const portRange = 'PORT must be a whole number from 0 to 65535, where 0 means any free port.';
const portSchema = z
  .string({ error: `PORT is not set. ${portRange}` })
  .regex(/^\d{1,5}$/, { error: portRange, abort: true })
  .transform(Number)
  .pipe(z.int().min(0).max(65535, { error: portRange }));

const configSchema = z.object({ DATA_DIR: dataDirSchema, PORT: portSchema });

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new Error(result.error.issues.map((issue) => issue.message).join('\n'));
  return result.data;
}

/** Returns the path unchanged, or throws if it cannot be a data folder. */
export function checkDataDir(value: string): string {
  return parse(dataDirSchema, value);
}

function unquote(value: string): string {
  if (
    (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
    (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
  ) {
    return value.slice(1, -1);
  }
  return value;
}

/** Reads the agent name from persona.yaml. Other fields are ignored for now. */
export function readPersonaName(personaPath: string = defaultPersonaPath): string {
  let text: string;
  try {
    text = readFileSync(personaPath, 'utf8');
  } catch {
    throw new Error(`persona.yaml is missing. Put it at ${personaPath}.`);
  }
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    const match = /^name:\s*(.+)$/.exec(line);
    if (!match) continue;
    const name = unquote(match[1]!.trim());
    if (name === '') throw new Error('persona.yaml has an empty name.');
    return name;
  }
  throw new Error('persona.yaml has no name.');
}

function modelTag(model: string): string {
  const colon = model.lastIndexOf(':');
  return colon === -1 ? '' : model.slice(colon + 1);
}

function isCloudModel(model: string): boolean {
  const tag = modelTag(model);
  if (tag === 'cloud' || tag.endsWith('-cloud')) return true;
  return model === 'cloud' || model.endsWith('-cloud');
}

function readModel(value: string | undefined): string {
  const model = value === undefined || value.trim() === '' ? DEFAULT_MODEL : value.trim();
  if (model.includes('://') || isCloudModel(model)) {
    throw new Error(`MODEL "${model}" is a cloud model. Use a local Ollama model name.`);
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/.test(model)) {
    throw new Error(`MODEL "${model}" is not a local Ollama model name.`);
  }
  return model;
}

function readOllamaUrl(value: string | undefined): string {
  const raw = value === undefined || value.trim() === '' ? DEFAULT_OLLAMA_URL : value.trim();
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error('OLLAMA_URL must be an http://127.0.0.1 address.');
  }
  if (parsed.protocol !== 'http:' || parsed.hostname !== '127.0.0.1' || parsed.username !== '' || parsed.password !== '') {
    throw new Error('OLLAMA_URL must be an http://127.0.0.1 address.');
  }
  if (parsed.pathname !== '/' && parsed.pathname !== '') {
    throw new Error('OLLAMA_URL must be an http://127.0.0.1 address.');
  }
  return raw.replace(/\/$/, '');
}

export function readConfig(
  env: Record<string, string | undefined> = process.env,
  personaPath: string = defaultPersonaPath,
): Config {
  const { DATA_DIR, PORT } = parse(configSchema, { DATA_DIR: env['DATA_DIR'], PORT: env['PORT'] });
  return {
    dataDir: DATA_DIR,
    port: PORT,
    name: readPersonaName(personaPath),
    model: readModel(env['MODEL']),
    ollamaUrl: readOllamaUrl(env['OLLAMA_URL']),
  };
}
