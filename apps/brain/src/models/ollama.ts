// The only file that talks to Ollama. Calls go through the Vercel AI SDK.
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { generateText, Output } from 'ai';
import { z } from 'zod';
import type { LanguageModel, ModelRequest } from './fake-model.ts';

export const MODEL_TIMEOUT_MS = 8_000;
const LOAD_TIMEOUT_MS = 120_000;

const replySchema = z.strictObject({
  skill: z.enum(['make_note', 'none']),
  name: z.string(),
  text: z.string(),
});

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

function errorText(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const cause = error.cause;
  if (cause instanceof Error) return `${error.message} ${cause.message}`;
  if (typeof cause === 'string') return `${error.message} ${cause}`;
  return error.message;
}

function isNotRunning(error: unknown): boolean {
  return /ECONNREFUSED|fetch failed|not running|ECONNRESET|ENOTFOUND|Cannot connect|bad port/i.test(errorText(error));
}

function isTimeout(error: unknown): boolean {
  const text = error instanceof Error ? `${error.name} ${error.message}` : String(error);
  return /timeout|timed out|aborted|AbortError/i.test(text);
}

function checkReply(text: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    throw new Error('The model reply is not the schema.');
  }
  const result = replySchema.safeParse(parsed);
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

  const call = async (request: ModelRequest, signal: AbortSignal, limitMs: number, structured: boolean) => {
    try {
      const result = await generateText({
        model: languageModel,
        system: request.system,
        prompt: request.user,
        abortSignal: signal,
        timeout: limitMs,
        maxRetries: 0,
        temperature: 0,
        ...(structured ? { output: Output.object({ schema: replySchema }) } : {}),
        providerOptions: { ollama: { reasoningEffort: 'none' } },
      });
      return result.text;
    } catch (error) {
      if (isNotRunning(error)) throw new Error('Ollama is not running.');
      if (signal.aborted || isTimeout(error)) throw new Error('The model call timed out after 8 seconds.');
      throw error;
    }
  };

  return {
    async load() {
      const signal = new AbortController().signal;
      await call({ system: 'Load the model.', user: 'ready' }, signal, LOAD_TIMEOUT_MS, false);
    },
    async complete(request, signal) {
      const text = await call(request, signal, timeoutMs, true);
      return checkReply(text);
    },
  };
}
