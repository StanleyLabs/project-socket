// Fake Cua Driver for tests. Same start and stop shape as the real adapter.
export type AllowedWindow = {
  pid: number;
  windowId: number;
};

export type Driver = {
  start(window?: AllowedWindow): Promise<void>;
  stop(): void;
  gone(): boolean;
  typed(): string[];
  typeText(text: string): Promise<void>;
  pressKey(key: string): Promise<void>;
  pid(): number | undefined;
  program(): string;
  startTime(): number | undefined;
};

export function createFakeDriver(): Driver {
  let running = false;
  let allowed: AllowedWindow | undefined;
  let startedAt: number | undefined;
  const lines: string[] = [];

  return {
    async start(window) {
      if (!window || !Number.isInteger(window.pid) || !Number.isInteger(window.windowId)) {
        throw new Error('Starting the driver without a window is an error.');
      }
      allowed = window;
      running = true;
      startedAt = Date.now();
    },
    stop() {
      running = false;
    },
    gone() {
      return !running;
    },
    typed() {
      return [...lines];
    },
    async typeText(text) {
      if (!running || !allowed) throw new Error('The driver is not running.');
      lines.push(text);
    },
    async pressKey(key) {
      if (!running || !allowed) throw new Error('The driver is not running.');
      lines.push(`key:${key}`);
    },
    pid() {
      return running ? 1 : undefined;
    },
    program() {
      return 'fake-driver';
    },
    startTime() {
      return startedAt;
    },
  };
}
