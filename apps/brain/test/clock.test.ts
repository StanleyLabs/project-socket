import { describe, expect, it } from 'vitest';
import { createBrainClock } from '../src/clock.ts';

function injected(startWall: number, startMono: number) {
  let wall = startWall;
  let mono = startMono;
  const clock = createBrainClock({
    wallMs: () => wall,
    monoMs: () => mono,
  });
  return {
    clock,
    setWall: (value: number) => {
      wall = value;
    },
    setMono: (value: number) => {
      mono = value;
    },
  };
}

describe('brain clock', () => {
  it('starts at the wall time, in whole milliseconds', () => {
    const { clock } = injected(1_800_000_000_000.9, 12.7);
    expect(clock.now()).toBe(1_800_000_000_000);
    expect(Number.isInteger(clock.now())).toBe(true);
  });

  it('advances with monotonic time', () => {
    const { clock, setMono } = injected(1_000_000, 50);
    setMono(80.9);
    expect(clock.now()).toBe(1_000_030);
  });

  it('does not move when the wall clock jumps forward', () => {
    const { clock, setWall, setMono } = injected(1_000_000, 10);
    setWall(1_000_000 + 3_600_000);
    expect(clock.now()).toBe(1_000_000);
    setMono(25);
    expect(clock.now()).toBe(1_000_015);
  });

  it('does not move when the wall clock jumps backward', () => {
    const { clock, setWall, setMono } = injected(5_000_000, 100);
    setMono(140);
    expect(clock.now()).toBe(5_000_040);
    setWall(5_000_000 - 3_600_000);
    expect(clock.now()).toBe(5_000_040);
  });

  it('never goes backwards within one start', () => {
    const { clock, setMono } = injected(2_000_000, 0);
    const seen = [clock.now()];
    for (const mono of [1, 1, 4.2, 3, 10, 9.9, 11]) {
      setMono(mono);
      seen.push(clock.now());
    }
    for (let i = 1; i < seen.length; i++) {
      expect(seen[i]).toBeGreaterThanOrEqual(seen[i - 1] ?? 0);
    }
    expect(seen.at(-1)).toBe(2_000_011);
  });

  it('keeps wallNow on the ordinary clock, for the human-readable log time', () => {
    const { clock, setWall } = injected(1_700_000_000_000, 0);
    expect(clock.wallNow()).toBe(1_700_000_000_000);
    setWall(1_700_000_123_456);
    expect(clock.wallNow()).toBe(1_700_000_123_456);
    expect(clock.now()).toBe(1_700_000_000_000);
  });

  it('treats two starts as independent clocks', () => {
    const first = injected(1_000_000, 0);
    first.setMono(50);
    expect(first.clock.now()).toBe(1_000_050);

    const second = injected(9_000_000, 0);
    expect(second.clock.now()).toBe(9_000_000);
    expect(second.clock.now()).not.toBe(first.clock.now());
  });

  it('uses the real clocks when none are injected', () => {
    const before = Date.now();
    const clock = createBrainClock();
    const now = clock.now();
    const after = Date.now();
    expect(Number.isInteger(now)).toBe(true);
    expect(now).toBeGreaterThanOrEqual(before - 5);
    expect(now).toBeLessThanOrEqual(after + 5);
  });
});
