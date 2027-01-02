// Owns every language-model call. The Talker goes first and may cancel a Doer call.
import type { LanguageModel, ModelRequest } from './fake-model.ts';

export type ModelRole = 'talker' | 'doer';

export type SchedulerCall = {
  role: ModelRole;
  runId: string;
  request: ModelRequest;
};

type Job = SchedulerCall & {
  resolve: (value: string) => void;
  reject: (error: unknown) => void;
};

export type Scheduler = {
  complete(call: SchedulerCall): Promise<string>;
  stop(runId: string): void;
};

function stoppedError(): Error {
  return new Error('The model call was stopped.');
}

function isAbort(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

export function createScheduler(model: LanguageModel): Scheduler {
  const talkers: Job[] = [];
  const doers: Job[] = [];
  const stopped = new Set<string>();
  let running: { job: Job; abort: AbortController } | undefined;
  let pumping = false;

  const nextJob = (): Job | undefined => talkers.shift() ?? doers.shift();

  const pump = async () => {
    if (pumping) return;
    pumping = true;
    try {
      while (!running) {
        const job = nextJob();
        if (!job) return;
        if (stopped.has(job.runId)) {
          job.reject(stoppedError());
          continue;
        }
        const abort = new AbortController();
        running = { job, abort };
        try {
          const reply = await model.complete(job.request, abort.signal);
          if (stopped.has(job.runId)) job.reject(stoppedError());
          else job.resolve(reply);
        } catch (error) {
          if (stopped.has(job.runId)) {
            job.reject(stoppedError());
          } else if (isAbort(error) && job.role === 'doer') {
            doers.unshift(job);
          } else {
            job.reject(error);
          }
        } finally {
          running = undefined;
        }
      }
    } finally {
      pumping = false;
      if (!running && (talkers.length > 0 || doers.length > 0)) void pump();
    }
  };

  return {
    complete(call) {
      return new Promise((resolve, reject) => {
        if (stopped.has(call.runId)) {
          reject(stoppedError());
          return;
        }
        const job: Job = { ...call, resolve, reject };
        if (call.role === 'talker') {
          talkers.push(job);
          if (running?.job.role === 'doer') running.abort.abort();
        } else {
          doers.push(job);
        }
        void pump();
      });
    },
    stop(runId) {
      stopped.add(runId);
      if (running?.job.runId === runId) running.abort.abort();
      for (const queue of [talkers, doers]) {
        for (let index = queue.length - 1; index >= 0; index -= 1) {
          const job = queue[index]!;
          if (job.runId !== runId) continue;
          queue.splice(index, 1);
          job.reject(stoppedError());
        }
      }
    },
  };
}
