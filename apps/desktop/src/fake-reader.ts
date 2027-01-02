// Fake window reader for tests. Same read and stop shape as the real reader.
export type LiveFacts = {
  pid?: number;
  window?: string;
  windowClass?: string;
  windowTitle?: string;
  controlType?: string;
  controlName?: string;
  controlClass?: string;
  packageFamily?: string;
  publisher?: string;
  program?: string;
  programPath?: string;
  installLocation?: string;
  text?: string;
  tab?: boolean;
};

export type Reader = {
  read(timeoutMs: number): Promise<LiveFacts>;
  bind?(windowId: number): void;
  setFacts?(facts: LiveFacts): void;
  stop(): void;
};

export function createFakeReader(options: { facts: LiveFacts; delayMs?: number; tab?: boolean }): Reader & {
  setFacts(facts: LiveFacts): void;
} {
  let facts = { ...options.facts, ...(options.tab !== undefined ? { tab: options.tab } : {}) };
  let stopped = false;
  return {
    async read(timeoutMs) {
      if (stopped) throw new Error('The reader is stopped.');
      const delay = options.delayMs ?? 0;
      if (delay > timeoutMs) {
        await new Promise((resolve) => setTimeout(resolve, timeoutMs));
        throw new Error('The reader did not answer in 500 ms.');
      }
      if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
      if (stopped) throw new Error('The reader is stopped.');
      return { ...facts };
    },
    bind() {
      // The fake reader already knows its window.
    },
    setFacts(next) {
      facts = { ...next };
    },
    stop() {
      stopped = true;
    },
  };
}
