// The brain's single clock. It is the wall time read at startup plus elapsed
// monotonic time, so changing the PC clock cannot move it. A new start reads
// the wall clock again; never compare times from two different starts.

export type ClockSources = {
  /** Ordinary wall clock, in milliseconds since the Unix epoch. */
  wallMs: () => number;
  /** Monotonic milliseconds. The epoch does not matter. */
  monoMs: () => number;
};

export type BrainClock = {
  /** Whole milliseconds since the Unix epoch on this start. Never goes backwards. */
  now: () => number;
  /** Ordinary wall time, for the human-readable stamp stored beside each log entry. */
  wallNow: () => number;
};

const systemSources = (): ClockSources => ({
  wallMs: () => Date.now(),
  monoMs: () => performance.now(),
});

/** Creates the brain clock. Tests pass fake sources; the brain uses the system clocks. */
export function createBrainClock(sources: Partial<ClockSources> = {}): BrainClock {
  const wallMs = sources.wallMs ?? systemSources().wallMs;
  const monoMs = sources.monoMs ?? systemSources().monoMs;
  const wall0 = wallMs();
  const mono0 = monoMs();
  let last = Math.floor(wall0);

  return {
    now() {
      const next = Math.floor(wall0 + (monoMs() - mono0));
      if (next > last) last = next;
      return last;
    },
    wallNow() {
      return wallMs();
    },
  };
}
