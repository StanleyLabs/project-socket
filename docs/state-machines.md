# State machines

This page explains the state machines in plain words. If it disagrees with
docs/PLAN.md, the plan is right and this page needs fixing. Update it in the
same commit as any change to a machine.

## Body connection

Code: `apps/brain/src/server/connection.machine.ts`

It tracks the connection between the brain and one body, such as the desktop
app, a phone or the robot. Each connection gets its own copy. Its main job is
to answer one question: is it safe to send this body a new action right now?

```mermaid
stateDiagram-v2
  [*] --> awaitingHello
  awaitingHello --> awaitingPing: hello
  awaitingHello --> closed: any first message except a valid hello, or helloTimeout
  awaitingPing --> open: first ping
  awaitingPing --> closed: pingTimeout
  open --> stopping: stop or overdue result, with actions unfinished
  stopping --> open: last action confirmed before 500 ms
  stopping --> held: 500 ms reached first
  held --> closed: disconnect or livenessMissed
  closed --> [*]
```

Any state also goes to `closed` on a disconnect or a missed liveness check.

The machine has no timers. The server sends `helloTimeout` and `pingTimeout`
after 5 seconds, and `stopTimeout` after 500 ms. If the last result arrives at
exactly 500 ms or later, the body is held.

In `awaitingHello`, `badHello`, `ping` and `result` all count as a bad first
message.

| State | Meaning | New actions? |
|---|---|---|
| `awaitingHello` | Connected, but has not said who it is | No |
| `awaitingPing` | Welcomed. Its first ping lets it measure its clock against the brain's | No |
| `open` | Working normally | Yes |
| `stopping` | Told to stop. Waiting up to 500 ms for unfinished actions to report back | No |
| `held` | The 500 ms ran out, so the brain cannot be sure it stopped. It must reconnect | No |
| `closed` | Finished. Reconnecting starts a new copy | No |

Good to know:

- If a stop arrives in `open` with nothing running, it is still sent and the
  body stays `open`.
- In `awaitingPing`, a stop is sent and the state stays the same. In
  `awaitingHello`, nothing is sent.
- A second stop is sent again, but does not restart the 500 ms.
- An overdue result triggers `stopping` for that body only.
- Late results never move a body out of `held`.
- The machine only decides. It returns a list of effects, such as "send stop"
  or "close", and the server carries them out.

### Example: saying "stop" while Socket is typing

1. The body goes from `open` to `stopping`, and the stop is sent.
2. If it confirms after 80 ms, it returns to `open`.
3. If nothing comes back within 500 ms, it becomes `held` and gets nothing new
   until it reconnects.

### See it in Stately

Open https://stately.ai/editor, choose New machine, and load
`connection.machine.ts`. Use it for viewing only. Do not export code from it
back into the project.

## Action

Code: `apps/brain/src/actions/action.machine.ts`

It tracks one action from the moment it is requested until it has exactly one
outcome. Each action gets its own copy. Its main job is to answer: has this
action ended, and if so, how?

```mermaid
stateDiagram-v2
  [*] --> requested
  requested --> ready: checksPassed
  requested --> refused: checkFailed
  requested --> expired: pastExpiry
  requested --> stopped: stop or disconnect
  ready --> sent: logSaved
  ready --> refused: logWriteFailed
  ready --> expired: pastExpiry
  ready --> stopped: stop or disconnect
  sent --> succeeded: result ok
  sent --> failed: result failed
  sent --> expired: result code expired
  sent --> stopped: result code stopped
  sent --> unknown: overdue, disconnect, or sendFailed
  sent --> refused: notSent
  sent --> stopping: stop
  stopping --> succeeded: result ok
  stopping --> failed: result failed
  stopping --> expired: result code expired
  stopping --> stopped: result code stopped
  stopping --> unknown: stopTimeout or disconnect
```

The machine has no timers. The caller sends `overdue` when a sent action is
past its expiry plus 1 second, and `stopTimeout` after 500 ms of stopping.

| State | Meaning |
|---|---|
| `requested` | Waiting for the checks |
| `ready` | Checks passed. Waiting for the log write |
| `sent` | Log saved. The caller should send it to the body |
| `stopping` | Stop was asked after it was sent. Waiting for the body to confirm |
| `succeeded` | The body reported success |
| `failed` | The body reported failure |
| `refused` | It was never delivered, because a check failed, the log write failed, or the body never got it |
| `expired` | It ran out of time |
| `stopped` | It was stopped before send, or the body confirmed it stopped |
| `unknown` | It was sent, but its effect cannot be confirmed |

Good to know:

- Saving the log entry moves `ready` to `sent` and returns a `send` effect.
  The caller then sends. If that send throws, `sendFailed` makes the outcome
  `unknown`, with code `send_failed` unless the event names another code. If
  the server reports `notSent`, the outcome is `refused` with code `not_sent`,
  because the body never got it.
- Every ended action returns exactly one `finish` effect, with its outcome
  and any code and detail. `checkFailed` must carry a code. `logWriteFailed`
  defaults to `log_unavailable`.
- A result with `ok` false is `expired` or `stopped` only for those exact
  codes. Any other code, or no code, is `failed`.
- A result in `requested` or `ready` changes nothing and returns
  `unexpectedResult`.
- After the end, a result never changes the outcome. The first one is
  `lateResult` if no result was counted before, and it means the work has
  ended. Any after that is `duplicateResult`.
- `overdue` matters only in `sent`. `stopTimeout` matters only in `stopping`.
  A second stop in `stopping` changes nothing.
- The machine only decides. It returns effects such as `send` or `finish`,
  and the caller carries them out.

### Example: stopping while the body is still working

1. The action goes from `sent` to `stopping`.
2. If the body reports `stopped`, the outcome is `stopped`.
3. If 500 ms pass first, the outcome is `unknown`. A later result does not
   change that, but `lateResult` confirms the work has ended.

### See it in Stately

Open https://stately.ai/editor, choose New machine, and load
`action.machine.ts`. Use it for viewing only. Do not export code from it
back into the project.

## Sim executor

Code: `packages/body-kit/src/executor.machine.ts`

It tracks the fake body's work queue. One copy runs the actions for one
connection. Its main job is to answer: which action is running, which are
waiting, and when is it safe to say `hello` again after a disconnect?

```mermaid
stateDiagram-v2
  [*] --> idle
  idle --> running: act accepted
  running --> idle: workEnded and no valid queued act
  running --> running: workEnded and next act starts
  running --> stopping: stop or disconnect while work runs
  stopping --> idle: workEnded
```

The machine has no timers. The caller sends `tick` with the current time, and
every `act` and `workEnded` also carries `now`. An action has expired when
`now` is equal to or later than `expiresAt`.

| State | Meaning |
|---|---|
| `idle` | Nothing is running |
| `running` | One action is running. Others wait in a queue of at most 100 |
| `stopping` | Stop or disconnect. Waiting until the running work has really ended |

Good to know:

- One action runs at a time. A full queue answers a new action with code
  `error`.
- An action that has expired on arrival or in the queue gets `expired` and
  never starts.
- If the running action expires, the machine returns `abort` once. If the
  work then finishes successfully, the result is success. Otherwise the
  result is `expired`, and only after `workEnded`.
- On stop, queued actions get `stopped` at once. The running action is
  aborted once. Its result waits for `workEnded`. Success is still success.
- A new action during stopping gets `stopped` and never starts.
- `abort` is sent at most once per action. The first reason decides the
  result code, unless the work finished successfully.
- When work ends, expired queued actions get their results first, then the
  next valid one starts, in the same step.
- `workEnded` for any action other than the running one is ignored.
- The same `actionId` never runs twice. It is ignored while queued or
  running. After a stored result, that result is sent again. The last 1000
  endings are remembered.
- On disconnect, running work is aborted, the queue is cleared, and nothing
  is sent. New actions are ignored until `ready`. `ready` is returned only
  when the work has really ended. Interrupted IDs are remembered as ended.
  After `ready`, the next connection works normally.
- Every accepted action gets exactly one result, except after a disconnect.
- The machine only decides. It returns effects such as `start`, `abort`,
  `result` or `ready`, and the caller carries them out.

### Example: stopping while one action is running and two are waiting

1. The two waiting actions get `stopped` at once, and the running one is
   aborted.
2. If that work then reports success, the result is success.
3. If it does not, the result is `stopped`, and only after the work has
   ended.

### See it in Stately

Open https://stately.ai/editor, choose New machine, and load
`executor.machine.ts`. Use it for viewing only. Do not export code from it
back into the project.
