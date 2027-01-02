import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createOllamaModel, MODEL_TIMEOUT_MS } from '../src/models/ollama.ts';

const SYSTEM = 'skills';
const USER = 'make a note called groceries that says milk and eggs';
const GOOD = JSON.stringify({ skill: 'make_note', name: 'groceries', text: 'milk and eggs' });

type FakeOllama = {
  url: string;
  requests: unknown[];
  close(): Promise<void>;
};

const servers: FakeOllama[] = [];

afterEach(async () => {
  for (const server of servers) await server.close();
  servers.length = 0;
});

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function startFakeOllama(handler: (body: unknown, res: ServerResponse) => void | Promise<void>): Promise<FakeOllama> {
  const requests: unknown[] = [];
  const server = createServer((req, res) => {
    void (async () => {
      const raw = await readBody(req);
      const body = raw === '' ? undefined : (JSON.parse(raw) as unknown);
      requests.push({ url: req.url, body });
      await handler(body, res);
    })().catch(() => {
      if (!res.headersSent) {
        res.statusCode = 500;
        res.end();
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const fake: FakeOllama = {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
  servers.push(fake);
  return fake;
}

function sendJson(res: ServerResponse, content: string): void {
  res.setHeader('content-type', 'application/json');
  res.end(
    JSON.stringify({
      id: 'chatcmpl-test',
      object: 'chat.completion',
      created: 1,
      model: 'qwen3.5:4b',
      choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
    }),
  );
}

describe('ollama adapter', () => {
  it('returns a good JSON reply from a local fake server', async () => {
    const fake = await startFakeOllama((_body, res) => sendJson(res, GOOD));
    const model = createOllamaModel({ url: fake.url, model: 'qwen3.5:4b' });
    await model.load();
    const reply = await model.complete({ system: SYSTEM, user: USER }, new AbortController().signal);
    expect(reply).toBe(GOOD);
    const chat = [...fake.requests].reverse().find((entry) => {
      const item = entry as { url?: string; body?: { messages?: Array<{ content?: string }> } };
      return item.url === '/v1/chat/completions' && item.body?.messages?.some((message) => message.content === USER);
    }) as { body: { messages: Array<{ role: string; content: string }>; reasoning_effort?: string } };
    expect(chat.body.messages).toEqual([
      { role: 'system', content: SYSTEM },
      { role: 'user', content: USER },
    ]);
    expect(chat.body.reasoning_effort).toBe('none');
  });

  it('reports a refused connection as Ollama not running', async () => {
    const fake = await startFakeOllama((_body, res) => sendJson(res, GOOD));
    const url = fake.url;
    await fake.close();
    servers.length = 0;
    const model = createOllamaModel({ url, model: 'qwen3.5:4b' });
    await expect(model.load()).rejects.toThrow(/Ollama is not running/);
  });

  it('hits the timeout after the model is ready', async () => {
    const fake = await startFakeOllama(async (_body, res) => {
      await new Promise((resolve) => setTimeout(resolve, MODEL_TIMEOUT_MS + 500));
      sendJson(res, GOOD);
    });
    const model = createOllamaModel({ url: fake.url, model: 'qwen3.5:4b' });
    await expect(model.complete({ system: SYSTEM, user: USER }, new AbortController().signal)).rejects.toThrow(
      /8 second|timed out|timeout/i,
    );
  }, MODEL_TIMEOUT_MS + 5_000);

  it('refuses a non-local URL', () => {
    expect(() => createOllamaModel({ url: 'http://192.168.0.2:11434', model: 'qwen3.5:4b' })).toThrow(/OLLAMA_URL|127\.0\.0\.1/);
  });

  it('rejects a reply that is not the schema', async () => {
    const fake = await startFakeOllama((_body, res) => sendJson(res, JSON.stringify({ skill: 'make_note', extra: true })));
    const model = createOllamaModel({ url: fake.url, model: 'qwen3.5:4b' });
    await expect(model.complete({ system: SYSTEM, user: USER }, new AbortController().signal)).rejects.toThrow(/schema|JSON|reply/i);
  });
});
