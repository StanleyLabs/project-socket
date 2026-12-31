import path from 'node:path';
import { z } from 'zod';

export type Config = {
  dataDir: string;
  /** 0 means any free port. */
  port: number;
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

export function readConfig(env: Record<string, string | undefined> = process.env): Config {
  const { DATA_DIR, PORT } = parse(configSchema, { DATA_DIR: env['DATA_DIR'], PORT: env['PORT'] });
  return { dataDir: DATA_DIR, port: PORT };
}
