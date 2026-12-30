// Writes schema/protocol.schema.json. Run with: pnpm --filter protocol export-schema
import { mkdirSync, writeFileSync } from 'node:fs';
import { z } from 'zod';
import { BodyToBrainSchema, BrainToBodySchema } from '../src/index.ts';

type JsonSchemaDoc = z.core.JSONSchema.JSONSchema;

/** One document holding both directions, each under $defs. */
export function exportSchema(): JsonSchemaDoc {
  // The default export. io: 'input' would lose the contents of properties in JsonSchema.
  const { $schema, $defs: upDefs, ...bodyToBrain } = z.toJSONSchema(BodyToBrainSchema);
  const { $schema: downDialect, $defs: downDefs, ...brainToBody } = z.toJSONSchema(BrainToBodySchema);

  // Zod's $ref values point at the root $defs, so both sets move there.
  const $defs: Record<string, JsonSchemaDoc> = { bodyToBrain, brainToBody };
  for (const [key, value] of [...Object.entries(upDefs ?? {}), ...Object.entries(downDefs ?? {})]) {
    if (Object.hasOwn($defs, key)) throw new Error(`Two exported definitions are named ${key}`);
    $defs[key] = value;
  }
  if ($schema === undefined || $schema !== downDialect) throw new Error('Unexpected JSON Schema dialect');

  return {
    $schema,
    $comment:
      'Generated from packages/protocol/src/messages.ts. This schema leaves out some rules. Read README.md in this folder before using it.',
    oneOf: [{ $ref: '#/$defs/bodyToBrain' }, { $ref: '#/$defs/brainToBody' }],
    $defs,
  };
}

if (import.meta.main) {
  const folder = new URL('../schema/', import.meta.url);
  mkdirSync(folder, { recursive: true });
  writeFileSync(new URL('protocol.schema.json', folder), `${JSON.stringify(exportSchema(), null, 2)}\n`);
}
