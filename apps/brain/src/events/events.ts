// Facts the event bus may carry. Commands never use these types: act, stop,
// permission checks and log writes are direct calls.
import type { BodyToBrain, BrainToBody, ResultCode } from 'protocol';

type Hello = Extract<BodyToBrain, { t: 'hello' }>;
type Progress = Extract<BodyToBrain, { t: 'progress' }>;
type UserStop = Extract<BodyToBrain, { t: 'user_stop' }>;
type Act = Extract<BrainToBody, { t: 'act' }>;
type Result = Extract<BodyToBrain, { t: 'result' }>;

export type DeepReadonly<T> = T extends (...args: never[]) => unknown
  ? T
  : T extends readonly (infer Item)[]
    ? readonly DeepReadonly<Item>[]
    : T extends object
      ? { readonly [Key in keyof T]: DeepReadonly<T[Key]> }
      : T;

export type BrainEventMap = {
  bodyConnected: {
    bodyId: Hello['bodyId'];
    kind: Hello['kind'];
    capabilities: Hello['capabilities'];
  };
  bodyDisconnected: {
    bodyId: Hello['bodyId'];
  };
  actionSent: {
    /** Sequence number of the log entry written before this event. */
    seq: number;
    actionId: Act['actionId'];
    bodyId: Hello['bodyId'];
    runId: string;
    capability: Act['capability'];
    expiresAt: Act['expiresAt'];
  };
  actionFinished: {
    /** Sequence number of the log entry written before this event. */
    seq: number;
    actionId: Act['actionId'];
    bodyId: Hello['bodyId'];
    runId: string;
    outcome: 'succeeded' | 'failed' | 'refused' | 'expired' | 'stopped' | 'unknown';
    code?: ResultCode;
    detail?: Result['detail'];
  };
  stopRequested: {
    /** Sequence number of the log entry written before this event. */
    seq: number;
    source: UserStop['source'] | 'brain';
    /** The body the stop came from, if any. */
    requestedBy?: Hello['bodyId'];
    /**
     * Set only when the brain stops a single body.
     * If it is missing, everything was stopped.
     */
    stoppedBodyId?: Hello['bodyId'];
  };
  progressReported: {
    bodyId: Hello['bodyId'];
    actionId: Progress['actionId'];
    label: Progress['label'];
    state: Progress['state'];
    target?: Progress['target'];
  };
};

export type BrainEventName = keyof BrainEventMap;
