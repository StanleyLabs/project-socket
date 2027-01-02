// Fake Cua Driver process for tests. Speaks the same MCP line protocol.
import { appendFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const mode = process.env['FAKE_DRIVER_MODE'] ?? 'ok';
const delayMs = Number(process.env['FAKE_DRIVER_DELAY_MS'] ?? '40');
const startDelayMs = Number(process.env['FAKE_DRIVER_START_DELAY_MS'] ?? '0');
const chunkSize = Math.max(1, Number(process.env['FAKE_DRIVER_CHUNK'] ?? '2'));
const chunkMs = Number(process.env['FAKE_DRIVER_CHUNK_MS'] ?? '30');
const logFile = process.env['FAKE_DRIVER_LOG'] ?? '';
const pidFile = process.env['FAKE_DRIVER_PID_FILE'] ?? '';

if (pidFile) writeFileSync(pidFile, `${process.pid}\n`);

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function record(piece, tool) {
  if (!logFile || piece === '') return;
  appendFileSync(logFile, `${JSON.stringify({ at: Date.now(), piece, tool })}\n`);
}

function textOfSteps(args) {
  const steps = Array.isArray(args?.steps) ? args.steps : [];
  const pieces = [];
  for (const step of steps) {
    const tool = step?.tool;
    const text = step?.args?.text;
    if (tool === 'type_text' && typeof text === 'string') pieces.push(text);
    if (tool === 'press_key' && typeof step?.args?.key === 'string') pieces.push(`key:${step.args.key}`);
  }
  return pieces;
}

async function typePieces(pieces, tool) {
  for (const piece of pieces) {
    if (piece.startsWith('key:')) {
      record(piece, tool);
      continue;
    }
    for (let index = 0; index < piece.length; index += chunkSize) {
      const chunk = piece.slice(index, index + chunkSize);
      record(chunk, tool);
      if (chunkMs > 0) await sleep(chunkMs);
    }
  }
}

async function answer(id, result) {
  if (delayMs > 0) await sleep(delayMs);
  send({ jsonrpc: '2.0', id, result });
}

async function handleCall(id, params) {
  const name = typeof params?.name === 'string' ? params.name : '';
  const args = params?.arguments ?? {};
  if (mode === 'hang') return;
  if (mode === 'crash') {
    process.exit(1);
    return;
  }
  if (mode === 'refuse') {
    if (delayMs > 0) await sleep(delayMs);
    send({ jsonrpc: '2.0', id, error: { code: -32000, message: 'refused' } });
    return;
  }
  if (name === 'type_text' && typeof args.text === 'string') {
    await typePieces([args.text], name);
  } else if (name === 'run_steps') {
    await typePieces(textOfSteps(args), name);
  } else if (name === 'press_key' && typeof args.key === 'string') {
    record(`key:${args.key}`, name);
  }
  if (mode === 'isError') {
    await answer(id, {
      content: [{ type: 'text', text: 'driver reported isError' }],
      isError: true,
    });
    return;
  }
  await answer(id, {
    content: [{ type: 'text', text: 'ok' }],
    isError: false,
  });
}

async function handle(message) {
  if (message?.method === 'initialize') {
    if (startDelayMs > 0) await sleep(startDelayMs);
    await answer(message.id, {
      protocolVersion: '2024-11-05',
      capabilities: {},
      serverInfo: { name: 'fake-cua-driver', version: '1' },
    });
    return;
  }
  if (message?.method === 'notifications/initialized') return;
  if (message?.method === 'tools/call' && typeof message.id === 'number') {
    await handleCall(message.id, message.params);
  }
}

const input = createInterface({ input: process.stdin });
input.on('line', (line) => {
  const trimmed = line.trim();
  if (trimmed === '') return;
  let message;
  try {
    message = JSON.parse(trimmed);
  } catch {
    return;
  }
  void handle(message);
});
