// Per-body progress cap. Time comes from the injected brain clock.
export const PROGRESS_LIMIT = 20;
export const PROGRESS_WINDOW_MS = 1_000;

export type ProgressLimit = {
  allow(bodyId: string): boolean;
  drop(bodyId: string): void;
};

export function createProgressLimit(clock: { now(): number }): ProgressLimit {
  const times = new Map<string, number[]>();

  return {
    allow(bodyId) {
      const now = clock.now();
      const recent = times.get(bodyId) ?? [];
      while (recent.length > 0 && now - recent[0]! >= PROGRESS_WINDOW_MS) recent.shift();
      if (recent.length >= PROGRESS_LIMIT) {
        times.set(bodyId, recent);
        return false;
      }
      recent.push(now);
      times.set(bodyId, recent);
      return true;
    },
    drop(bodyId) {
      times.delete(bodyId);
    },
  };
}
