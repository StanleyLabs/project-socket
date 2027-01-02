// Fake Cua Driver for tests. Same start and stop shape as the real adapter.
export type AllowedWindow = {
  pid: number;
  windowId: number;
};

export type DriverStep = {
  tool: string;
  args: Record<string, unknown>;
};

export type Driver = {
  start(window?: AllowedWindow): Promise<void>;
  stop(): void;
  gone(): boolean;
  typed(): string[];
  typeText(text: string): Promise<void>;
  pressKey(key: string): Promise<void>;
  runSteps(steps: DriverStep[]): Promise<void>;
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
    start(window) {
      if (!window || !Number.isInteger(window.pid) || !Number.isInteger(window.windowId)) {
        return Promise.reject(new Error('Starting the driver without a window is an error.'));
      }
      allowed = window;
      running = true;
      startedAt = Date.now();
      return Promise.resolve();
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
    typeText(text) {
      if (!running || !allowed) return Promise.reject(new Error('The driver is not running.'));
      lines.push(text);
      return Promise.resolve();
    },
    pressKey(key) {
      if (!running || !allowed) return Promise.reject(new Error('The driver is not running.'));
      lines.push(`key:${key}`);
      return Promise.resolve();
    },
    runSteps(steps) {
      if (!running || !allowed) return Promise.reject(new Error('The driver is not running.'));
      for (const step of steps) {
        if (step.tool === 'type_text' && typeof step.args['text'] === 'string') lines.push(step.args['text']);
        if (step.tool === 'press_key' && typeof step.args['key'] === 'string') lines.push(`key:${step.args['key']}`);
      }
      return Promise.resolve();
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
