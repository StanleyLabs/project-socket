// The only file that talks to Ollama. Calls go through the Vercel AI SDK.
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { generateText, Output } from 'ai';
import type { LanguageModel, ModelRequest, ReplySchema } from './fake-model.ts';

export const MODEL_TIMEOUT_MS = 8_000;
const LOAD_TIMEOUT_MS = 120_000;

export type OllamaModel = LanguageModel & {
  load(): Promise<void>;
};

export type OllamaModelOptions = {
  url: string;
  model: string;
  timeoutMs?: number;
};

function assertLocalOllamaUrl(url: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('OLLAMA_URL must be an http://127.0.0.1 address.');
  }
  if (parsed.protocol !== 'http:' || parsed.hostname !== '127.0.0.1') {
    throw new Error('OLLAMA_URL must be an http://127.0.0.1 address.');
  }
  return parsed;
}

function errorText(error: unknown, seen = new Set<unknown>()): string {
  if (error === null || error === undefined) return '';
  if (typeof error === 'string') return error;
  if (typeof error === 'number' || typeof error === 'boolean' || typeof error === 'bigint') return String(error);
  if (typeof error === 'symbol') return error.toString();
  if (typeof error === 'function') return 'function';
  if (typeof error !== 'object') return '';
  if (seen.has(error)) return '';
  seen.add(error);
  const record = error as Record<string, unknown>;
  const parts = [
    typeof record['name'] === 'string' ? record['name'] : '',
    typeof record['message'] === 'string' ? record['message'] : '',
    typeof record['statusCode'] === 'number' ? String(record['statusCode']) : '',
    typeof record['status'] === 'number' ? String(record['status']) : '',
    typeof record['responseBody'] === 'string' ? record['responseBody'] : '',
    errorText(record['cause'], seen),
    errorText(record['data'], seen),
    errorText(record['error'], seen),
  ];
  return parts.filter((part) => part !== '').join(' ');
}

function isNotRunning(error: unknown): boolean {
  return /ECONNREFUSED|fetch failed|not running|ECONNRESET|ENOTFOUND|Cannot connect|bad port/i.test(errorText(error));
}

function isMissingModel(error: unknown): boolean {
  return /not found|404|does not exist|missing/i.test(errorText(error));
}

function cancelledError(): Error {
  const error = new Error('The model call was cancelled.');
  error.name = 'AbortError';
  return error;
}

function checkReply(text: string, schema: ReplySchema): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    throw new Error('The model reply is not the schema.');
  }
  const result = schema.safeParse(parsed);
  if (!result.success) throw new Error('The model reply is not the schema.');
  return JSON.stringify(result.data);
}

export function createOllamaModel(options: OllamaModelOptions): OllamaModel {
  const parsed = assertLocalOllamaUrl(options.url);
  const timeoutMs = options.timeoutMs ?? MODEL_TIMEOUT_MS;
  const provider = createOpenAICompatible({
    name: 'ollama',
    baseURL: `${parsed.origin}/v1`,
    apiKey: 'ollama',
    supportsStructuredOutputs: true,
    transformRequestBody(body) {
      return { ...body, think: false, reasoning_effort: 'none' };
    },
  });
  const languageModel = provider(options.model);

  const call = async (request: ModelRequest, signal: AbortSignal, limitMs: number) => {
    const timeout = AbortSignal.timeout(limitMs);
    const combined = AbortSignal.any([signal, timeout]);
    try {
      const result = await generateText({
        model: languageModel,
        system: request.system,
        prompt: request.user,
        abortSignal: combined,
        timeout: limitMs,
        maxRetries: 0,
        temperature: 0,
        ...(request.schema ? { output: Output.object({ schema: request.schema as never }) } : {}),
        providerOptions: { ollama: { reasoningEffort: 'none' } },
      });
      return result.text;
    } catch (error) {
      if (signal.aborted) throw cancelledError();
      if (isNotRunning(error)) throw new Error('Ollama is not running.');
      if (isMissingModel(error)) throw new Error(`The model ${options.model} is missing.`);
      if (timeout.aborted || /timeout|timed out/i.test(errorText(error))) {
        throw new Error(`The model call timed out after ${Math.round(limitMs / 1000)} seconds.`);
      }
      throw error;
    }
  };

  return {
    async load() {
      const signal = new AbortController().signal;
      await call({ system: 'Load the model.', user: 'ready' }, signal, LOAD_TIMEOUT_MS);
    },
    async complete(request, signal) {
      const text = await call(request, signal, timeoutMs);
      if (!request.schema) return text;
      return checkReply(text, request.schema);
    },
  };
}
