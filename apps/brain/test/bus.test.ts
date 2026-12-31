import { spawn } from 'node:child_process';
import { createServer, type AddressInfo, type Socket } from 'node:net';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { BodyToBrain, BrainToBody, Capability, ResultCode } from 'protocol';
import { createEventBus, type EventBus } from '../src/events/bus.ts';
import type { BrainEventMap, BrainEventName, DeepReadonly } from '../src/events/events.ts';

type Hello = Extract<BodyToBrain, { t: 'hello' }>;
type Progress = Extract<BodyToBrain, { t: 'progress' }>;
type UserStop = Extract<BodyToBrain, { t: 'user_stop' }>;
type Act = Extract<BrainToBody, { t: 'act' }>;

const busSrc = pathToFileURL(fileURLToPath(new URL('../src/events/bus.ts', import.meta.url))).href;

function onceEvent(emitter: { once(event: string, listener: () => void): void }, event: string): Promise<void> {
  return new Promise((resolve) => {
    emitter.once(event, () => resolve());
  });
}

const capability: Capability = {
  name: 'sim.echo',
  description: 'Echo the arguments',
  params: { type: 'object', properties: {}, additionalProperties: false },
  risk: 'safe',
};

const connected: BrainEventMap['bodyConnected'] = {
  bodyId: 'body-1',
  kind: 'sim' satisfies Hello['kind'],
  capabilities: [capability],
};

const disconnected: BrainEventMap['bodyDisconnected'] = { bodyId: 'body-1' };

const sent: BrainEventMap['actionSent'] = {
  seq: 4,
  actionId: 'act-1',
  bodyId: 'body-1',
  runId: 'run-1',
  capability: 'sim.echo' satisfies Act['capability'],
  expiresAt: 1_800_000_000_000 satisfies Act['expiresAt'],
};

const finished: BrainEventMap['actionFinished'] = {
  seq: 5,
  actionId: 'act-1',
  bodyId: 'body-1',
  runId: 'run-1',
  outcome: 'failed',
  code: 'error' satisfies ResultCode,
  detail: 'the body reported a failure',
};

const stopped: BrainEventMap['stopRequested'] = {
  seq: 6,
  source: 'key' satisfies UserStop['source'],
  requestedBy: 'body-1',
};

const progress: BrainEventMap['progressReported'] = {
  bodyId: 'body-1',
  actionId: 'act-1',
  label: 'Press 1' satisfies Progress['label'],
  state: 'active' satisfies Progress['state'],
  target: { x: -10, y: 20, w: 30, h: 40 } satisfies NonNullable<Progress['target']>,
};

const buses: EventBus[] = [];

function openBus(onError: (error: unknown, name: BrainEventName) => void | Promise<void> = () => {}): EventBus {
  const bus = createEventBus({ onError });
  buses.push(bus);
  return bus;
}

afterEach(() => {
  for (const bus of buses) bus.close();
  buses.length = 0;
});

function waitUntil(check: () => boolean, label: string, ms = 2000): Promise<void> {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (check()) {
        resolve();
        return;
      }
      if (Date.now() - start > ms) {
        reject(new Error(`Timed out waiting for ${label}`));
        return;
      }
      setImmediate(tick);
    };
    tick();
  });
}

describe('event types', () => {
  it('accepts exactly the six planned events and rejects anything else', () => {
    const bus = openBus();
    bus.publish('bodyConnected', connected);
    bus.publish('bodyDisconnected', disconnected);
    bus.publish('actionSent', sent);
    bus.publish('actionFinished', finished);
    bus.publish('stopRequested', stopped);
    bus.publish('progressReported', progress);

    // @ts-expect-error publishing an unknown event is a type error
    bus.publish('actionStarted', sent);
    // @ts-expect-error actionSent does not carry args
    bus.publish('actionSent', { ...sent, args: { text: 'secret' } });
    // @ts-expect-error bodyConnected needs the hello fields
    bus.publish('bodyConnected', { bodyId: 'body-1' });
  });

  it('gives each handler read-only data, including seq on sent, finished and stop', async () => {
    const bus = openBus();
    const seen: { name: string; seq: number; runId?: string; assignThrew: boolean }[] = [];
    bus.subscribe('actionSent', (data) => {
      let assignThrew = false;
      try {
        // @ts-expect-error published data is read-only
        data.seq = 99;
      } catch {
        assignThrew = true;
      }
      seen.push({ name: 'actionSent', seq: data.seq, assignThrew });
    });
    bus.subscribe('actionFinished', (data) => {
      let assignThrew = false;
      try {
        // @ts-expect-error published data is read-only
        data.outcome = 'succeeded';
      } catch {
        assignThrew = true;
      }
      seen.push({ name: 'actionFinished', seq: data.seq, runId: data.runId, assignThrew });
    });
    bus.subscribe('stopRequested', (data) => {
      let assignThrew = false;
      try {
        // @ts-expect-error published data is read-only
        data.source = 'voice';
      } catch {
        assignThrew = true;
      }
      seen.push({ name: 'stopRequested', seq: data.seq, assignThrew });
    });
    bus.publish('actionSent', sent);
    bus.publish('actionFinished', finished);
    bus.publish('stopRequested', stopped);
    await waitUntil(() => seen.length === 3, 'read-only delivery');
    expect(seen).toEqual([
      { name: 'actionSent', seq: 4, assignThrew: true },
      { name: 'actionFinished', seq: 5, runId: 'run-1', assignThrew: true },
      { name: 'stopRequested', seq: 6, assignThrew: true },
    ]);
  });
});

describe('event bus', () => {
  it('returns from publish before any subscriber runs', async () => {
    const bus = openBus();
    let ran = false;
    bus.subscribe('bodyConnected', () => {
      ran = true;
    });
    bus.publish('bodyConnected', connected);
    expect(ran).toBe(false);
    await waitUntil(() => ran, 'the subscriber');
  });

  it('delivers every event in publish order, across event names', async () => {
    const bus = openBus();
    const seen: string[] = [];
    bus.subscribe('actionSent', () => {
      seen.push('sent-a');
    });
    bus.subscribe('actionSent', () => {
      seen.push('sent-b');
    });
    bus.subscribe('actionFinished', () => {
      seen.push('finished');
    });
    bus.subscribe('progressReported', () => {
      seen.push('progress');
    });
    bus.publish('actionSent', sent);
    bus.publish('actionFinished', finished);
    bus.publish('progressReported', progress);
    await waitUntil(() => seen.length === 4, 'ordered delivery');
    expect(seen).toEqual(['sent-a', 'sent-b', 'finished', 'progress']);
  });

  it('lets a network message sent after the first event run before event 500', async () => {
    const bus = openBus();
    const server = createServer();
    server.listen(0, '127.0.0.1');
    await onceEvent(server, 'listening');
    const { port } = server.address() as AddressInfo;
    const accepted = new Promise<Socket>((resolve) => {
      server.once('connection', resolve);
    });

    const child = spawn(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { createConnection } from 'node:net';
         const socket = createConnection({ port: ${port}, host: '127.0.0.1' }, () => {
           process.stdout.write('ready\\n');
           process.stdin.once('data', () => {
             socket.end('stop');
           });
         });
        `,
      ],
      { stdio: ['pipe', 'pipe', 'inherit'] },
    );

    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Timed out waiting for the sender to connect')), 3000);
        child.stdout?.on('data', (chunk: Buffer) => {
          if (chunk.toString().includes('ready')) {
            clearTimeout(timer);
            resolve();
          }
        });
        child.once('exit', (code) => {
          clearTimeout(timer);
          reject(new Error(`The sender exited before connecting (${code})`));
        });
      });
      const socket = await accepted;

      let deliveredCount = 0;
      let networkAt: number | undefined;
      socket.on('readable', () => {
        if (socket.read() !== null) networkAt = deliveredCount;
      });
      bus.subscribe('progressReported', () => {
        deliveredCount += 1;
        if (deliveredCount === 1) child.stdin?.write('go');
        const until = performance.now() + 1;
        while (performance.now() < until) {
          // Each event occupies the brain for about 1 ms.
        }
      });
      for (let i = 0; i < 1000; i++) {
        bus.publish('progressReported', { ...progress, label: `step ${i}` });
      }

      await waitUntil(() => deliveredCount === 1000 && networkAt !== undefined, 'network and 1000 events', 10000);
      expect(networkAt).toBeLessThan(500);

      socket.destroy();
    } finally {
      child.kill();
      server.close();
      await onceEvent(server, 'close');
    }
  }, 15000);

  it('still delivers to later subscribers when one throws', async () => {
    const errors: { error: unknown; name: BrainEventName }[] = [];
    const bus = openBus((error, name) => {
      errors.push({ error, name });
    });
    const seen: string[] = [];
    bus.subscribe('bodyDisconnected', () => {
      throw new Error('first listener failed');
    });
    bus.subscribe('bodyDisconnected', () => {
      seen.push('second');
    });
    bus.publish('bodyDisconnected', disconnected);
    await waitUntil(() => seen.length === 1 && errors.length === 1, 'throw isolation');
    expect(seen).toEqual(['second']);
    expect(errors[0]?.name).toBe('bodyDisconnected');
    expect(errors[0]?.error).toBeInstanceOf(Error);
  });

  it('still delivers to later subscribers when one rejects', async () => {
    const errors: { error: unknown; name: BrainEventName }[] = [];
    const bus = openBus((error, name) => {
      errors.push({ error, name });
    });
    const seen: string[] = [];
    bus.subscribe('actionFinished', () => Promise.reject(new Error('rejected')));
    bus.subscribe('actionFinished', () => {
      seen.push('second');
    });
    bus.publish('actionFinished', finished);
    await waitUntil(() => seen.length === 1 && errors.length === 1, 'reject isolation');
    expect(seen).toEqual(['second']);
    expect(errors[0]?.name).toBe('actionFinished');
  });

  it('does not wait for a subscriber whose promise never settles', async () => {
    const bus = openBus();
    const seen: string[] = [];
    bus.subscribe('stopRequested', () => new Promise(() => {}));
    bus.subscribe('stopRequested', () => {
      seen.push('second');
    });
    bus.publish('stopRequested', stopped);
    await waitUntil(() => seen.length === 1, 'hang isolation');
    expect(seen).toEqual(['second']);
  });

  it('does not let a throwing or rejecting error callback affect delivery', async () => {
    const seen: string[] = [];
    const throwing = openBus(() => {
      throw new Error('onError threw');
    });
    throwing.subscribe('bodyConnected', () => {
      throw new Error('subscriber threw');
    });
    throwing.subscribe('bodyConnected', () => {
      seen.push('after-throw');
    });
    throwing.publish('bodyConnected', connected);

    const rejecting = openBus(() => Promise.reject(new Error('onError rejected')));
    rejecting.subscribe('bodyDisconnected', () => {
      throw new Error('subscriber threw');
    });
    rejecting.subscribe('bodyDisconnected', () => {
      seen.push('after-reject');
    });
    rejecting.publish('bodyDisconnected', disconnected);

    await waitUntil(() => seen.length === 2, 'error callback isolation');
    expect(seen).toEqual(['after-throw', 'after-reject']);
  });

  it('copies data at publish and freezes it, so later edits reach nobody', async () => {
    const bus = openBus();
    const payload: BrainEventMap['bodyConnected'] = {
      bodyId: 'body-1',
      kind: 'sim',
      capabilities: [{ ...capability, params: { ...capability.params, properties: {} } }],
    };
    const received: DeepReadonly<BrainEventMap['bodyConnected']>[] = [];
    const mutation = { bodyIdThrew: false, pushThrew: false };
    bus.subscribe('bodyConnected', (data) => {
      received.push(data);
      try {
        (data as BrainEventMap['bodyConnected']).bodyId = 'mutated-by-subscriber';
      } catch {
        mutation.bodyIdThrew = true;
      }
      try {
        (data.capabilities as Capability[]).push(capability);
      } catch {
        mutation.pushThrew = true;
      }
    });
    bus.subscribe('bodyConnected', (data) => {
      received.push(data);
    });

    bus.publish('bodyConnected', payload);
    payload.bodyId = 'mutated-by-publisher';
    payload.capabilities[0]!.name = 'changed';
    payload.capabilities.push(capability);

    await waitUntil(() => received.length === 2, 'copied delivery');
    expect(received[0]?.bodyId).toBe('body-1');
    expect(received[1]?.bodyId).toBe('body-1');
    expect(received[0]?.capabilities).toHaveLength(1);
    expect(received[0]?.capabilities[0]?.name).toBe('sim.echo');
    expect(received[0]).not.toBe(payload);
    expect(Object.isFrozen(received[0])).toBe(true);
    expect(Object.isFrozen(received[0]?.capabilities)).toBe(true);
    expect(Object.isFrozen(received[0]?.capabilities[0])).toBe(true);
    expect(mutation).toEqual({ bodyIdThrew: true, pushThrew: true });
  });

  it('unsubscribes safely twice and skips events already waiting', async () => {
    const bus = openBus();
    const seen: string[] = [];
    const stop = bus.subscribe('progressReported', () => {
      seen.push('gone');
    });
    bus.subscribe('progressReported', () => {
      seen.push('kept');
    });
    bus.publish('progressReported', progress);
    stop();
    stop();
    await waitUntil(() => seen.includes('kept'), 'remaining subscriber');
    expect(seen).toEqual(['kept']);
  });

  it('gives a new subscriber only events published after it joined', async () => {
    const bus = openBus();
    const first: string[] = [];
    const second: string[] = [];
    bus.subscribe('bodyConnected', () => {
      first.push('first');
      bus.subscribe('bodyConnected', () => {
        second.push('late');
      });
    });
    bus.publish('bodyConnected', connected);
    await waitUntil(() => first.length === 1, 'first event');
    expect(second).toEqual([]);
    bus.publish('bodyConnected', { ...connected, bodyId: 'body-2' });
    await waitUntil(() => second.length === 1, 'event after join');
    expect(first).toEqual(['first', 'first']);
    expect(second).toEqual(['late']);
  });

  it('lets a subscriber unsubscribe or publish while handling an event', async () => {
    const bus = openBus();
    const seen: string[] = [];
    const stop = bus.subscribe('actionSent', () => {
      seen.push('sent');
      stop();
      bus.publish('actionFinished', finished);
    });
    bus.subscribe('actionSent', () => {
      seen.push('sent-kept');
    });
    bus.subscribe('actionFinished', () => {
      seen.push('finished');
    });
    bus.publish('actionSent', sent);
    await waitUntil(() => seen.length === 3, 'nested publish');
    expect(seen).toEqual(['sent', 'sent-kept', 'finished']);
    bus.publish('actionSent', { ...sent, seq: 7 });
    await waitUntil(() => seen.length === 4, 'unsubscribed sender skipped');
    expect(seen).toEqual(['sent', 'sent-kept', 'finished', 'sent-kept']);
  });

  it('drops waiting events on close and ignores later publishes', async () => {
    const bus = openBus();
    const seen: string[] = [];
    bus.subscribe('bodyConnected', () => {
      seen.push('connected');
    });
    bus.publish('bodyConnected', connected);
    bus.publish('bodyDisconnected', disconnected);
    bus.close();
    bus.publish('progressReported', progress);
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    expect(seen).toEqual([]);
  });

  it('lets nobody receive more after a subscriber closes the bus mid-event', async () => {
    const bus = openBus();
    const seen: string[] = [];
    bus.subscribe('bodyConnected', () => {
      seen.push('first');
      bus.close();
    });
    bus.subscribe('bodyConnected', () => {
      seen.push('second');
    });
    bus.subscribe('bodyDisconnected', () => {
      seen.push('disconnected');
    });
    bus.publish('bodyConnected', connected);
    bus.publish('bodyDisconnected', disconnected);
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    expect(seen).toEqual(['first']);
  });

  it('does not keep the process running while idle', async () => {
    const child = spawn(
      process.execPath,
      [
        '--experimental-strip-types',
        '--input-type=module',
        '-e',
        `import { createEventBus } from ${JSON.stringify(busSrc)};
         const bus = createEventBus({ onError() {} });
         bus.subscribe('bodyConnected', () => {});
        `,
      ],
      { stdio: 'ignore' },
    );
    const timer = setTimeout(() => child.kill(), 3000);
    const code = await new Promise<number | null>((resolve) => {
      child.once('exit', (exitCode) => resolve(exitCode));
    });
    clearTimeout(timer);
    expect(code).toBe(0);
  });
});
