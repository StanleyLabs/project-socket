import { describe, expect, it } from 'vitest';
import { createBodyClock } from '../src/brain-clock.ts';

function clockAt(startMono = 0) {
  let mono = startMono;
  const clock = createBodyClock({ monoMs: () => mono });
  return {
    clock,
    advance: (ms: number) => {
      mono += ms;
    },
    set: (value: number) => {
      mono = value;
    },
  };
}

describe('body clock', () => {
  it('has no measurement until a waiting ping is answered', () => {
    const { clock } = clockAt();
    expect(clock.hasFreshMeasurement()).toBe(false);
    expect(clock.latestNow()).toBeNull();
    expect(clock.acceptPong(1, 1_800_000_000_000)).toBe('ignored');
    clock.pingSent(1);
    expect(clock.acceptPong(2, 1_800_000_000_000)).toBe('ignored');
    expect(clock.hasFreshMeasurement()).toBe(false);
  });

  it('estimates brain time from brainTime plus half the round trip, using the monotonic clock', () => {
    const { clock, advance } = clockAt(10);
    clock.pingSent(1);
    advance(100);
    expect(clock.acceptPong(1, 1_000_000)).toBe('accepted');
    expect(clock.estimatedNow()).toBe(1_000_050);
    expect(clock.latestNow()).toBe(1_000_100);
    advance(20);
    expect(clock.estimatedNow()).toBe(1_000_070);
    expect(clock.latestNow()).toBe(1_000_120);
  });

  it('treats an action as expired when the latest possible brain time has reached expiresAt', () => {
    const { clock, advance } = clockAt();
    clock.pingSent(1);
    advance(100);
    clock.acceptPong(1, 1_000);
    expect(clock.latestNow()).toBe(1_100);
    expect(clock.isExpired(1_101)).toBe(false);
    expect(clock.isExpired(1_100)).toBe(true);
    advance(5);
    expect(clock.isExpired(1_105)).toBe(true);
  });

  it('still measures correctly when the body clock is an hour fast or slow, because wall time is unused', () => {
    const fast = clockAt(3_600_000);
    fast.clock.pingSent(7);
    fast.advance(40);
    expect(fast.clock.acceptPong(7, 5_000)).toBe('accepted');
    expect(fast.clock.estimatedNow()).toBe(5_020);
    expect(fast.clock.latestNow()).toBe(5_040);

    const slow = clockAt(0);
    slow.clock.pingSent(8);
    slow.advance(40);
    expect(slow.clock.acceptPong(8, 5_000)).toBe('accepted');
    expect(slow.clock.estimatedNow()).toBe(5_020);
  });

  it('keeps the measurement on the monotonic clock if time jumps after measuring', () => {
    const { clock, advance, set } = clockAt(100);
    clock.pingSent(1);
    advance(50);
    clock.acceptPong(1, 9_000);
    const before = clock.latestNow();
    set(100 + 50 + 3_600_000);
    expect(clock.latestNow()).toBe((before ?? 0) + 3_600_000);
    expect(clock.hasFreshMeasurement()).toBe(false);
  });

  it('treats a measurement older than 15 seconds as missing', () => {
    const { clock, advance } = clockAt();
    clock.pingSent(1);
    advance(10);
    clock.acceptPong(1, 1_000);
    expect(clock.hasFreshMeasurement()).toBe(true);
    advance(15_000);
    expect(clock.hasFreshMeasurement()).toBe(true);
    advance(1);
    expect(clock.hasFreshMeasurement()).toBe(false);
  });

  it('ignores a reply slower than 1 second and a pong whose ping is no longer waiting', () => {
    const { clock, advance } = clockAt();
    clock.pingSent(1);
    advance(1_001);
    expect(clock.acceptPong(1, 1_000)).toBe('ignored');
    expect(clock.hasFreshMeasurement()).toBe(false);

    clock.pingSent(2);
    advance(20);
    expect(clock.acceptPong(2, 2_000)).toBe('accepted');
    expect(clock.acceptPong(2, 2_100)).toBe('ignored');
    expect(clock.estimatedNow()).toBe(2_010);
  });
});
