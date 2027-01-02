// A language model for tests. It never talks to Ollama or a paid API.

export type ReplySchema = {
  safeParse(value: unknown): { success: boolean; data?: unknown };
};

export type ModelRequest = {
  system: string;
  user: string;
  schema?: ReplySchema;
};

export type LanguageModel = {
  complete(request: ModelRequest, signal: AbortSignal): Promise<string>;
};

export type FakeModel = LanguageModel & {
  calls: ModelRequest[];
  inFlight: number;
  maxInFlight: number;
  hold(): void;
  release(): void;
};

function abortError(): Error {
  const error = new Error('The model call was cancelled.');
  error.name = 'AbortError';
  return error;
}

export function createFakeModel(reply: string | ((request: ModelRequest) => string)): FakeModel {
  const calls: ModelRequest[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  let holding = false;
  let waiter: (() => void) | undefined;

  const model: FakeModel = {
    calls,
    get inFlight() {
      return inFlight;
    },
    get maxInFlight() {
      return maxInFlight;
    },
    hold() {
      holding = true;
    },
    release() {
      holding = false;
      const resume = waiter;
      waiter = undefined;
      resume?.();
    },
    async complete(request, signal) {
      calls.push(request);
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        if (signal.aborted) throw abortError();
        if (holding) {
          await new Promise<void>((resolve, reject) => {
            const onAbort = () => {
              waiter = undefined;
              reject(abortError());
            };
            waiter = () => {
              signal.removeEventListener('abort', onAbort);
              resolve();
            };
            signal.addEventListener('abort', onAbort, { once: true });
          });
        }
        if (signal.aborted) throw abortError();
        return typeof reply === 'function' ? reply(request) : reply;
      } finally {
        inFlight -= 1;
      }
    },
  };
  return model;
}
