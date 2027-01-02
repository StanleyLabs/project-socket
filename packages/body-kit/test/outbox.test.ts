import { describe, expect, it } from 'vitest';
import type { BodyToBrain } from 'protocol';
import { createOutbox } from '../src/outbox.ts';

function progress(actionId: string, label: string): BodyToBrain {
  return { t: 'progress', actionId, label, state: 'active' };
}

function result(actionId: string): BodyToBrain {
  return { t: 'result', actionId, ok: true };
}

function ping(id: number): BodyToBrain {
  return { t: 'ping', id };
}

function hello(): BodyToBrain {
  return {
    t: 'hello',
    protocolVersion: 1,
    bodyId: 'sim-1',
    kind: 'sim',
    capabilities: [],
  };
}

function userStop(): BodyToBrain {
  return { t: 'user_stop', source: 'key' };
}

function harness(options?: { backedUp?: boolean; open?: boolean }) {
  const sent: BodyToBrain[] = [];
  let backedUp = options?.backedUp ?? false;
  let open = options?.open ?? true;
  const outbox = createOutbox({
    send(message) {
      if (!open) return false;
      sent.push(message);
      return true;
    },
    backedUp() {
      return backedUp;
    },
  });
  return {
    outbox,
    sent,
    setBackedUp(value: boolean) {
      backedUp = value;
    },
    setOpen(value: boolean) {
      open = value;
    },
  };
}

describe('sim outbox', () => {
  it('keeps at most one waiting progress per action after 10,000 updates', () => {
    const h = harness({ backedUp: true });
    for (let index = 0; index < 10_000; index += 1) {
      h.outbox.enqueue(progress('act-1', `step-${index}`));
      h.outbox.enqueue(progress('act-2', `other-${index}`));
    }
    h.outbox.flush();
    expect(h.sent).toEqual([]);
    expect(h.outbox.waitingProgress()).toEqual([
      progress('act-1', 'step-9999'),
      progress('act-2', 'other-9999'),
    ]);
    h.setBackedUp(false);
    h.outbox.flush();
    expect(h.sent).toEqual([progress('act-1', 'step-9999'), progress('act-2', 'other-9999')]);
  });

  it('sends user_stop, then results, then pings, then everything else', () => {
    const h = harness();
    h.outbox.enqueue(hello());
    h.outbox.enqueue(progress('act-2', 'working'));
    h.outbox.enqueue(ping(1));
    h.outbox.enqueue(result('act-1'));
    h.outbox.enqueue(userStop());
    h.outbox.flush();
    expect(h.sent.map((message) => message.t)).toEqual(['user_stop', 'result', 'ping', 'hello', 'progress']);
  });

  it('drops waiting progress for an action when its result is sent', () => {
    const h = harness({ backedUp: true });
    h.outbox.enqueue(progress('act-1', 'working'));
    h.outbox.enqueue(progress('act-2', 'other'));
    h.outbox.enqueue(result('act-1'));
    h.setBackedUp(false);
    h.outbox.flush();
    expect(h.sent).toEqual([result('act-1'), progress('act-2', 'other')]);
    expect(h.outbox.waitingProgress()).toEqual([]);
  });

  it('lets a result queued behind progress go next', () => {
    const h = harness({ backedUp: true });
    for (let index = 0; index < 50; index += 1) h.outbox.enqueue(progress('act-2', `n-${index}`));
    h.outbox.enqueue(result('act-1'));
    h.setBackedUp(false);
    h.outbox.flush();
    expect(h.sent[0]).toEqual(result('act-1'));
    expect(h.sent[1]).toEqual(progress('act-2', 'n-49'));
  });

  it('never drops results or user_stop while connected', () => {
    const h = harness({ open: false });
    h.outbox.enqueue(result('act-1'));
    h.outbox.enqueue(userStop());
    h.outbox.enqueue(result('act-2'));
    h.outbox.flush();
    expect(h.sent).toEqual([]);
    h.setOpen(true);
    h.outbox.flush();
    expect(h.sent).toEqual([userStop(), result('act-1'), result('act-2')]);
  });

  it('does not let progress hold back other messages when the brain reads slowly', () => {
    const h = harness({ backedUp: true });
    for (let index = 0; index < 100; index += 1) h.outbox.enqueue(progress('act-2', `n-${index}`));
    h.outbox.enqueue(ping(3));
    h.outbox.enqueue(hello());
    h.outbox.enqueue(result('act-1'));
    h.outbox.enqueue(userStop());
    h.outbox.flush();
    expect(h.sent.map((message) => message.t)).toEqual(['user_stop', 'result', 'ping', 'hello']);
    expect(h.outbox.waitingProgress()).toEqual([progress('act-2', 'n-99')]);
  });

  it('sends a result and a stop before a flood of observe', () => {
    const h = harness();
    for (let index = 0; index < 40; index += 1) {
      h.outbox.enqueue({ t: 'observe', sensor: 'window', at: 1, data: { actionId: 'act-1', n: index } });
    }
    h.outbox.enqueue(result('act-1'));
    h.outbox.enqueue(userStop());
    h.outbox.flush();
    expect(h.sent[0]).toEqual(userStop());
    expect(h.sent[1]).toEqual(result('act-1'));
    expect(h.sent.slice(2).every((message) => message.t === 'observe')).toBe(true);
  });

  it('clears everything on disconnect and keeps nothing for the next connection', () => {
    const h = harness({ backedUp: true });
    h.outbox.enqueue(userStop());
    h.outbox.enqueue(result('act-1'));
    h.outbox.enqueue(ping(1));
    h.outbox.enqueue(hello());
    h.outbox.enqueue(progress('act-1', 'working'));
    h.outbox.disconnect();
    h.setBackedUp(false);
    h.outbox.flush();
    expect(h.sent).toEqual([]);
    expect(h.outbox.waitingProgress()).toEqual([]);
    h.outbox.enqueue(ping(2));
    h.outbox.flush();
    expect(h.sent).toEqual([ping(2)]);
  });
});
