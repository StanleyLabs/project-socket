---
name: Phase 0 Skeleton
overview: Build the repo skeleton, body protocol, brain server, action log, event bus, runs, Cedar permission check and a fake body, in small tasks of at most five files each. Matches docs/PLAN.md of December 30, 2026. No model, voice or UI code.
todos:
  - id: t01-docs
    content: "Task 1: Bring AGENTS.md in line with docs/PLAN.md"
    status: completed
  - id: t02-workspace
    content: "Task 2: Update tools, then workspace, typecheck, lint and test commands"
    status: completed
  - id: t03-license-ci
    content: "Task 3: License and CI"
    status: completed
  - id: t04-platform-checks
    content: "Task 4: Test first - Cedar, SQLite lock and Zod on all three platforms"
    status: completed
  - id: t05-protocol-messages
    content: "Task 5: Protocol message schemas"
    status: completed
  - id: t06-protocol-decode
    content: "Task 6: Safe message decoding"
    status: completed
  - id: t07-protocol-schema
    content: "Task 7: Shared protocol files for Python"
    status: completed
  - id: t08-data-folder
    content: "Task 8: Config, data folder lock and brain number"
    status: completed
  - id: t09-clock-log
    content: "Task 9: Brain clock and action log"
    status: completed
  - id: t10-event-bus
    content: "Task 10: Typed event bus"
    status: completed
  - id: t11-connection-machine
    content: "Task 11: Body connection state machine"
    status: completed
  - id: t12-server-handshake
    content: "Task 12: Server - handshake, liveness and duplicate bodies"
    status: completed
  - id: t13-server-messages
    content: "Task 13: Server - message routing and progress limit"
    status: completed
  - id: t14-policy
    content: "Task 14: Cedar permission check"
    status: completed
  - id: t15-action-machine
    content: "Task 15: Action state machine"
    status: completed
  - id: t16-runs
    content: "Task 16: Runs"
    status: completed
  - id: t17-dispatcher
    content: "Task 17: Dispatcher - send, refuse, expire and log failure"
    status: completed
  - id: t18-stop
    content: "Task 18: Dispatcher - stop and resume"
    status: completed
  - id: t19-overdue-disconnect
    content: "Task 19: Dispatcher - overdue results and disconnects"
    status: completed
  - id: t20-brain-startup
    content: "Task 20: Brain startup"
    status: completed
  - id: t21-sim-machine
    content: "Task 21: Sim executor state machine"
    status: completed
  - id: t22-sim-executor
    content: "Task 22: Sim executor"
    status: completed
  - id: t23-sim-clock
    content: "Task 23: Sim clock measurement and brain number check"
    status: completed
  - id: t24-sim-outbox
    content: "Task 24: Sim outbox - progress never delays a result"
    status: completed
  - id: t25-sim-client
    content: "Task 25: Sim client"
    status: completed
  - id: t26-e2e
    content: "Task 26: End-to-end - done-when lines"
    status: completed
  - id: t27-e2e-failures
    content: "Task 27: End-to-end - failures"
    status: completed
  - id: t28-demo
    content: "Task 28: pnpm demo"
    status: completed
  - id: t29-third-party
    content: "Task 29: Third-party list"
    status: completed
isProject: false
---

# Phase 0: Skeleton

This replaces the earlier Phase 0 task list. [docs/PLAN.md](docs/PLAN.md) is the source of truth. If this file and the plan disagree, stop and ask.

If any task is already built, check it against its section here, change only what is missing, and mark it done.

Approving this file also approves **the dependencies and the defaults under Decisions**. Commit locally after each task. Push only when asked.

## What changed from the earlier list

- **Runs:** every action belongs to a run, and a stop ends every run.
- **Progress:** bodies can report `progress`, and a flood of it never delays `stop` or a result.
- **Brain number:** bodies refuse an older copy of the brain. `welcome` carries the number.
- **Clocks:** bodies measure their clock difference with `ping` and `pong`, and refuse actions until they have.
- **One brain per data folder:** a second one refuses to start.
- **Duplicate bodies:** the first connection stays and the second is refused. This reverses the earlier default.
- **Overdue results:** the brain stops that body instead of only marking the action `unknown`.
- **New tasks:** platform checks, shared protocol files for Python, and `pnpm demo`.

## How it fits together

```mermaid
flowchart LR
  caller[Test caller] --> dispatcher[Dispatcher]
  dispatcher --> runs[Runs]
  dispatcher --> machine[Action machine]
  dispatcher --> policy["Policy (Cedar)"]
  dispatcher --> log["Action log (SQLite)"]
  dispatcher --> server["WebSocket server on 127.0.0.1"]
  server <-->|"packages/protocol"| client[Sim client]
  client --> executor[Sim executor]
  dispatcher -.->|"facts only"| bus[Event bus]
  server -.->|"facts and progress"| bus
```

- Only the dispatcher can send `act`. It checks the run, body, arguments, policy and expiry, writes the log entry, then sends.
- From the last check to the send there is no `await`, so a stop can never slip in between.
- Every action ends in exactly one outcome: `succeeded`, `failed`, `refused`, `expired`, `stopped` or `unknown`. The first outcome is final.
- Solid lines are direct calls. Nothing that affects an action or a stop travels over the event bus.

## Rules for the code

**State machines**

- XState defines three lifecycles: an action, a body connection and the sim executor.
- Machines live in files ending `.machine.ts`. Only those files and their tests import `xstate`.
- Each exports plain functions built on `initialTransition()` and `transition()`. They return the next state and a list of effects, and the caller runs the effects.
- No I/O, timers, clock reads, `after`, `invoke` or spawned actors inside a machine. When time matters, the caller passes it in the event.

**Event bus**

- It carries only what already happened: `bodyConnected`, `bodyDisconnected`, `actionSent`, `actionFinished`, `stopRequested` and `progressReported`.
- Commands are never published. `act`, `stop`, permission checks, log writes, results and disconnects are direct calls.
- Write the log first, then publish. `progressReported` is the exception, because progress is not logged.
- Subscribers run after the publishing code has finished, are never awaited, and receive read-only data.

**Time**

- The brain has one clock: the wall time read at startup plus elapsed monotonic time. `expiresAt` and `pong` both use it, so changing the PC's clock cannot affect an action.
- Tests inject the clock and all timers.

## State machines

A plain-language description is in [docs/state-machines.md](docs/state-machines.md).

**Action**

```mermaid
stateDiagram-v2
  [*] --> requested
  requested --> ready: checks passed
  requested --> refused: check failed
  requested --> expired: past expiry
  requested --> stopped: stop or disconnect
  ready --> sent: log saved
  ready --> refused: log write failed
  ready --> expired: past expiry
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
  stopping --> unknown: 500 ms passed or disconnect
```

- Events: `checksPassed`, `checkFailed`, `pastExpiry`, `logSaved`, `logWriteFailed`, `sendFailed`, `notSent`, `result`, `overdue`, `stop`, `stopTimeout`, `disconnect`.
- The action becomes `sent` after the log write and just before the network send, and that step returns a `send` effect. If that send throws, `sendFailed` makes the outcome `unknown`, not `refused`, with code `send_failed` unless the event names another code. If the server reports `notSent`, the outcome is `refused` with code `not_sent`, because the body never got it.
- Every ended action returns exactly one `finish` effect, with its outcome and any code and detail. `checkFailed` always carries a code. `logWriteFailed` defaults to `log_unavailable`. Other ending events may carry an optional code and detail.
- A result with `ok` false becomes `expired` or `stopped` only for those exact codes. Any other code, or no code, is `failed`.
- A result in `requested` or `ready` changes nothing and returns `unexpectedResult`.
- Final states ignore every event except a result. A later result is logged as `duplicate_result` if one was already counted, otherwise as `late_result`. The machine returns `lateResult` or `duplicateResult` for those cases.
- A `late_result` never changes the outcome, but it does confirm that the work has ended.
- `overdue` matters only in `sent`. `stopTimeout` matters only in `stopping`. A second `stop` changes nothing.

**Body connection**

- `awaitingHello`: a valid `hello` is answered with `welcome` and leads to `awaitingPing`. A bad one, or none within 5 seconds, leads to `closed`.
- `awaitingPing`: the first `ping` is answered with `pong` and leads to `open`. None within 5 seconds leads to `closed`. Messages arrive in order, so the body always has its clock measurement before its first action.
- `open`: accepts actions. A stop or an overdue result leads to `stopping`.
- `stopping`: no new actions. Every open action confirmed leads back to `open`. 500 ms passing leads to `held`.
- `held`: no new actions. Only disconnecting leaves this state, even if the results arrive later.
- `closed`: final. A reconnect starts a new machine. Any state goes here on disconnect or a missed liveness check.

**Sim executor**

- `idle`, `running` and `stopping`, with the queue held in the machine's data.
- `stopping` lasts until the work has really ended. Only then does the body send that action's result, so a `stopped` result is real confirmation.

## Stop rules

1. In one step with no `await`: end every run, bar new actions on every body, and send `stop` to every connected body. Only then write the log and publish.
2. A stop never goes through the permission check. A failure sending to one body does not affect the others.
3. Sending resumes separately for each body, once **every open action on it has a confirmed result**. A body with no open actions resumes immediately.
4. If 500 ms passes first, the unconfirmed actions become `unknown` and the body becomes `held`.
5. A second stop is always sent on, including to a `stopping` or `held` body. It does not restart the 500 ms wait.
6. An action that is `unknown` still counts as open until a late result arrives or the body reconnects.
7. A body stops itself first when it receives `user_stop` locally, then tells the brain. `user_stop` from any body stops every body.
8. A malformed `stop` or `user_stop` still counts as a stop.
9. A body ends all old work, including anything left from before a crash, before it says `hello` again.

**Overdue results.** If a sent action has no result by its expiry plus 1 second, it becomes `unknown`. The brain sends `stop` to that body only, moves it to `stopping`, and ends every run with an open action on it. Other bodies are not affected.

**Failed log writes** block new actions but never a stop:

- New requests are refused with `log_unavailable`. Unsaved entries stay in memory, up to a fixed limit, and are retried before the next request is accepted.
- SQLite fails immediately if the log is locked, instead of waiting. Its writes run on the brain's main thread, so a stalled disk could still delay the brain. That is why each body must also be able to stop by itself.

## Failure handling

- **Body disconnects mid-action.** Sent actions become `unknown` and unsent ones `stopped`. The body aborts what is running and clears its queue. Nothing replays on reconnect. Tests: 19, 25, 27.
- **Result arrives twice.** The first counts. If the body receives the same `actionId` twice, it does not run it again, and resends the stored result if it has one. Tests: 15, 17, 22, 27.
- **Result from the wrong body.** The server reports it. The dispatcher logs and ignores it. Tests: 17, 27.
- **Action expires in transit.** The body checks expiry on arrival, while queued and while running, and returns code `expired`. Tests: 17, 22, 27.
- **Body's clock is wrong.** It corrects for the measured difference. With no measurement, or one older than 15 seconds, it refuses the action. Tests: 23, 26.
- **An old brain appears.** The body disconnects from any brain with a lower number than the highest it has accepted. Tests: 23, 26.
- **Message fails validation.** The brain drops it and logs the body, the failing field paths and the size, never the content. A bad first message closes the connection. Tests: 6, 12, 13, 25.
- **No policy allows the action.** The outcome is `refused`, it is logged, and nothing reaches the body. A Cedar error also means refused. Tests: 14, 17, 26.

## Before task 2: update tools

Skip whatever is already done.

- Node: `winget upgrade --id OpenJS.NodeJS.24`, to 24.22.3. Windows may ask for administrator permission.
- pnpm: `npm install -g pnpm@12.31.0`.
- Check both versions in a new terminal.
- This changes pnpm for every project on this PC. Installing in an older pnpm project may rewrite its lockfile, so commit those first.

## Tasks

`pnpm-lock.yaml` changes with any install and is not counted. Each `package.json` declares its approved dependencies when it is created. From task 2 on, every task ends with typecheck, lint and tests passing, then a commit.

### 1. AGENTS.md (done)
- **Goal:** compare AGENTS.md with PLAN.md and add only what is missing: the state machine and event bus rules above, the XState exception beside the single-adapter rule, runs, the stop rules, the brain number, and that log writes never block a stop.
- **Files:** `AGENTS.md`, `docs/PLAN.md`
- **Test:** none, docs only. Show the diff.
- **Depends on:** nothing

### 2. Workspace and checks (done)
- **Goal:** `pnpm typecheck`, `pnpm lint` and `pnpm test` work, with Node and pnpm versions pinned. Lint enforces:
  - `ws`, Cedar, `node:sqlite` and `node:events` are each imported only in their own adapter; the data folder lock and the action log are the two places for `node:sqlite`
  - `xstate` is imported only in `*.machine.ts` and `*.machine.test.ts`
  - machine files use no timers, clock, `after`, `invoke` or spawned actors
  - the brain never imports from `bodies/`
  - unhandled promises are errors
- **Files:** `package.json`, `pnpm-workspace.yaml`, `tsconfig.json`, `eslint.config.js`, `.gitignore`
- **Test:** all three commands pass; temporary files that break each lint rule fail, and are then removed. `pnpm test` may pass with no tests until task 4.
- **Depends on:** 1

### 3. License and CI (done)
- **Goal:** add the Apache 2.0 license, since the repo is already public without one. Run typecheck, lint and tests on GitHub for Windows x64, Linux ARM64 and macOS.
- **Files:** `LICENSE`, `.github/workflows/ci.yml`
- **Test:** all three jobs pass on GitHub. This needs a push, so ask first. A macOS job cancelled because GitHub had no machine may be replaced by a passing run on a real Mac at the same commit. A failed macOS job never may.
- **Depends on:** 2

### 4. Test first: platform checks (done)
- **Goal:** prove the riskiest pieces on Windows x64, Linux ARM64 and macOS before building on them. Keep the checks, so an upgrade that breaks one is caught.
- **Files:** `checks/platform/package.json`, `checks/platform/platform.test.ts`, `checks/platform/hold-lock.mjs`, `pnpm-workspace.yaml`, `eslint.config.js`
- **Test:**
  - Cedar loads, allows, denies by default, and reports a broken policy instead of allowing
  - a second process cannot open a locked SQLite file, fails at once, and can open it after the first process is killed
  - `z.fromJSONSchema()` accepts good arguments and rejects wrong types, missing fields and extra fields
  - from now on, `pnpm test` fails if it finds no tests
- **Depends on:** 3. If any platform fails, stop and update PLAN.md first.

These checks passed on Windows x64, Linux ARM64 and macOS in CI run 52878474798. Linux x64 had already passed on December 30, 2026.

### 5. Protocol messages (done)
- **Goal:** Zod schemas and inferred types for every message in PLAN.md, including `ping`, `pong`, `welcome` and `progress`.
- **Files:** `packages/protocol/package.json`, `packages/protocol/src/messages.ts`, `packages/protocol/src/index.ts`, `packages/protocol/test/messages.test.ts`
- **Test:** every message round-trips; missing fields, wrong types, unknown `t`, unknown result codes, a `label` over 120 characters and out-of-range face values are rejected; negative `target` positions are accepted.
- **Depends on:** 4

### 6. Safe decoding (done)
- **Goal:** one decoder per direction that takes raw text and returns a message or a safe error, and never throws. An error says when the message was meant as a `stop` or `user_stop`, even if the text is damaged.
- **Files:** `packages/protocol/src/decode.ts`, `packages/protocol/src/index.ts`, `packages/protocol/test/decode.test.ts`
- **Test:** bad JSON, wrong shape and oversized input each return an error with no raw content; a `user_stop` with a bad `source` and a cut-off `stop` are both recognised as stops; very deeply nested input returns a safe error and never crashes.
- **Depends on:** 5

### 7. Shared protocol files (done)
- **Goal:** export JSON Schema files with `z.toJSONSchema()`, and commit them beside a set of valid and invalid example messages. The Python voice service and robot code will test against the same files later. No Python in this phase. Use the default export, because `io: "input"` loses the contents of `properties` in `JsonSchema`. List the rules JSON Schema cannot express or the export leaves out, so the Python side checks them itself: names in `required` exist in `properties`, `enum` values fit their length limits, a minimum is not above its maximum, unique capability names, `JsonSchema` depth, and the ban on `__proto__` properties.
- **Files:** `packages/protocol/scripts/export-schema.ts`, `packages/protocol/schema/protocol.schema.json`, `packages/protocol/schema/examples.json`, `packages/protocol/test/schema.test.ts`, `packages/protocol/package.json`
- **Test:** fails if the committed schema no longer matches the Zod source, or if any example gives the wrong answer.
- **Depends on:** 6

### 8. Config and data folder (done)
- **Goal:** read `DATA_DIR` and `PORT` from the environment. Open the data folder with an exclusive lock held until the brain exits, and create or read the brain number, starting at 1. Take the lock on `lock.db` first, then hold an exclusive lock on `brain.db` as well. `lock.db` holds no information. If it is damaged, refuse to start; if it is missing and `brain.db` is valid, create it again.
- **Files:** `apps/brain/package.json`, `apps/brain/src/config.ts`, `apps/brain/src/data-folder.ts`, `apps/brain/test/config.test.ts`, `apps/brain/test/data-folder.test.ts`
- **Test:** a missing `DATA_DIR` stops startup; a second process is refused at once with a clear message and changes no files; the lock is released after a crash; the number survives a restart. On Linux and macOS, a second process is still refused after `lock.db` is deleted. After 50 force-quits at random moments, including during the very first start, the next brain starts by itself with the right number. Leftover `-journal`, `-wal` and `-shm` files are refused only beside `brain.db` and `lock.db`.
- **Depends on:** 4

### 9. Brain clock and action log (done)
- **Goal:** the single brain clock, and an append-only event log at `DATA_DIR/actions.db`. Leftovers beside `actions.db`, such as `actions.db-journal`, are normal after a crash, and this task must recover from them.
- **Files:** `apps/brain/src/clock.ts`, `apps/brain/src/log/action-log.ts`, `apps/brain/test/clock.test.ts`, `apps/brain/test/action-log.test.ts`
- **Test:** changing the system time does not move the brain clock; entries survive reopening; actions sent but unfinished before a restart become `unknown`; a locked log fails immediately; leftover `actions.db-journal`, `-wal` and `-shm` files are recovered.
- **Depends on:** 8

### 10. Event bus (done)
- **Goal:** the typed bus described above, wrapping Node's `EventEmitter`, with a callback that reports subscriber errors.
- **Files:** `apps/brain/src/events/events.ts`, `apps/brain/src/events/bus.ts`, `apps/brain/test/bus.test.ts`
- **Test:** a subscriber that throws, rejects or never finishes does not affect the publisher or another subscriber; events arrive in order; unsubscribing works; a subscriber cannot change the data others receive.
- **Depends on:** 8

### 11. Connection machine (done)
- **Goal:** the body connection lifecycle as a pure machine.
- **Files:** `apps/brain/src/server/connection.machine.ts`, `apps/brain/test/connection.machine.test.ts`
- **Test:** every event in every state, generated from the full list, including a second stop while `stopping` or `held`, and confirmation arriving after `held`.
- **Depends on:** 8

### 12. Server: handshake (done)
- **Goal:** listen on 127.0.0.1 only. Run `hello`, `welcome`, `ping` and `pong`, track each body with the connection machine, and detect dead connections. If a `bodyId` is already connected, keep the first, refuse the second with a clear reason, and check the first at once, dropping it if it does not answer within 1 second. Each WebSocket connection refuses anything over 1 MB and closes.
- **Files:** `apps/brain/src/server/server.ts`, `apps/brain/src/server/bodies.ts`, `apps/brain/test/handshake.test.ts`, `apps/brain/test/duplicate-body.test.ts`
- **Test:** a body opens only after its first `ping`; anything but `hello` first closes the connection; a wrong protocol version is logged and closed; browser origins are refused; a dead first connection is dropped so the next try succeeds.
- **Depends on:** 6, 9, 10, 11

### 13. Server: messages (done)
- **Goal:** pass results, `user_stop` and disconnects to the dispatcher by direct callback. Publish `progress` within a limit of 20 a second per body, and drop the rest.
- **Files:** `apps/brain/src/server/server.ts`, `apps/brain/src/server/progress-limit.ts`, `apps/brain/test/messages.test.ts`
- **Test:** a malformed `user_stop` still stops; invalid messages are logged without content and dropped; `progress` for a finished action or another body's action is ignored; results are still handled during a flood; a body that keeps sending invalid messages is disconnected; a wrong-body result arrives on `onResult` marked not open.
- **Depends on:** 12

### 14. Permission check (done)
- **Goal:** one `decide()` returning `safe`, `ask` or `blocked`. It asks Cedar with `approved: false`, then `approved: true`. The final risk is the stricter of Cedar's answer and the body's declared risk.
- **Files:** `apps/brain/policies/default.cedar`, `apps/brain/src/policy/cedar.ts`, `apps/brain/src/policy/decide.ts`, `apps/brain/test/decide.test.ts`
- **Test:** no rule gives `blocked`; a body's `ask` is never lowered to `safe`; a broken policy file gives `blocked`.
- **Depends on:** 8

### 15. Action machine (done)
- **Goal:** the action lifecycle as a pure machine.
- **Files:** `apps/brain/src/actions/action.machine.ts`, `apps/brain/test/action.machine.test.ts`
- **Test:** every event in all ten states, generated from the full list so none can be missed, including late and duplicate results in each final state.
- **Docs:** Add this machine to docs/state-machines.md.
- **Depends on:** 8

### 16. Runs (done)
- **Goal:** start and end runs, and answer whether a run is still active. Only active runs are kept, so an unknown run counts as ended.
- **Files:** `apps/brain/src/actions/runs.ts`, `apps/brain/test/runs.test.ts`
- **Test:** ending all runs; ending only the runs with open actions on one body; an ended or unknown run is never active again.
- **Depends on:** 8

### 17. Dispatcher: send, refuse, expire
- **Goal:** the single path for actions. It feeds events to the action machine and runs the effects. It logs, then publishes.
- **Files:** `apps/brain/src/actions/dispatcher.ts`, `apps/brain/src/actions/args.ts`, `apps/brain/test/dispatcher.test.ts`, `apps/brain/test/log-failure.test.ts`. `apps/brain/src/events/events.ts` may widen `actionFinished.code` so refusal codes fit.
- **Test:** with a fake body link and fake clock:
  - success, ended run, unknown capability, bad arguments, no policy, needs approval, already expired, late and duplicate results, wrong-body results logged and ignored
  - a failed log write sends nothing, blocks later requests, and clears once writing works again
  - a subscriber that throws, rejects or never finishes does not change an outcome
- **Depends on:** 13, 14, 15, 16
- **Checks, in order:** unsaved log, run, body missing or not open, capability, args, 64 KB act size, policy, expiry. `ask` is `needs_approval`. `expiresAt` must be a whole number, at most 10 minutes ahead; equal to now has already expired.
- **Log:** `flush()` writes at most 20 waiting entries. If any remain, new requests are `log_unavailable`. At most 1000 unsaved entries; extras are dropped and counted. An `invalid` log error is reported and does not block; an invalid `sent` entry is `internal_error`. Detail starts with the code. Empty names become `(empty)`; capability names and IDs are shortened to the log limits.
- **Results:** keep unknown actions until a late result or disconnect. Remember the last 1000 other finished actions. At most 10 late, duplicate, wrong-body or unrecognised results a minute per body, and 50 a minute across all bodies.

### 18. Dispatcher: stop and resume (done)
- **Goal:** the stop rules above.
- **Files:** `apps/brain/src/actions/dispatcher.ts`, `apps/brain/src/server/bodies.ts`, `apps/brain/src/server/server.ts`, `apps/brain/test/stop.test.ts`, `apps/brain/test/stop-resume.test.ts`
- **Test:**
  - stop with one action running and two waiting; stop racing a result; `user_stop` reaching all bodies
  - the next step of a stopped run is refused, even after the body has resumed; a new run works
  - `stop` reaches every body, in the same step, when every log write fails or one body's send throws
  - no new action until the last open result is confirmed; one body resuming does not release another
  - after 500 ms the body is `held`, a late result does not release it, and reconnecting does
- **Depends on:** 17

### 19. Dispatcher: overdue and disconnect
- **Goal:** the overdue rule above, and settling every open action when a body disconnects.
- **Files:** `apps/brain/src/actions/dispatcher.ts`, `apps/brain/test/overdue.test.ts`, `apps/brain/test/disconnect.test.ts`
- **Note:** the dispatcher uses `stopBody` for overdue actions, so the connection machine's own `overdue` event is not used yet.
- **Test:** an overdue action stops only its own body and ends only the runs on it; its late result confirms but does not change the outcome; disconnect mid-action and during a stop; nothing replays.
- **Depends on:** 18

### 20. Brain startup (done)
- **Goal:** `startBrain()` connects the parts and exposes only start run, end run, request, stop, subscribe and close. There is no way to send a raw `act`. While any dispatcher log entry is waiting, call `flush()` every 100 ms. Call `checkOverdue()` every 100 ms.
- **Files:** `apps/brain/src/brain.ts`, `apps/brain/src/main.ts`, `apps/brain/test/brain.test.ts`
- **Test:** starts on a free port with a temporary `DATA_DIR`; takes the lock before anything else; closes cleanly with no open handles. A saved outcome is published without waiting for the next request.
- **Depends on:** 19

### 21. Sim executor machine
- **Goal:** the fake body's lifecycle and queue as a pure machine.
- **Files:** `bodies/sim/package.json`, `bodies/sim/src/executor.machine.ts`, `bodies/sim/test/executor.machine.test.ts`
- **Test:** every event in every state, including work finishing during a stop, a new action arriving during a stop, and expiry while queued or running.
- **Docs:** Add this machine to docs/state-machines.md.
- **Depends on:** 6

### 22. Sim executor
- **Goal:** run the machine's effects with no network. Capabilities: `sim.echo` (safe), `sim.wait` (safe, reports progress), `sim.send` (ask), `sim.unlisted` (no rule). It records running work in its own state folder, so it can clear leftovers after a crash. The record holds only action IDs and what is needed to end the work, and is deleted once the work has ended.
- **Files:** `bodies/sim/src/capabilities.ts`, `bodies/sim/src/executor.ts`, `bodies/sim/test/executor.test.ts`
- **Test:** expired on arrival, while queued and while running; no `stopped` result until the work has ended; the same `actionId` twice; leftovers cleared on start; the record never contains action arguments and is gone once the work has ended.
- **Depends on:** 21

### 23. Sim clock and brain number
- **Goal:**
  - **Clock:** from each `pong`, estimate the brain's time as `brainTime` plus half the round trip. Keep it against the body's monotonic clock, never its wall clock. Treat an action as expired if it might be, counting the measurement's uncertainty.
  - **Brain number:** store the highest number accepted, saving it before accepting the brain. Refuse a lower one.
- **Files:** `bodies/sim/src/brain-clock.ts`, `bodies/sim/src/brain-number.ts`, `bodies/sim/test/brain-clock.test.ts`, `bodies/sim/test/brain-number.test.ts`
- **Test:** a clock an hour fast, an hour slow, and changed after measuring; no measurement; one over 15 seconds old; a slow reply over 1 second is ignored; a lower, equal and higher number; the number survives a restart.
- **Depends on:** 6

### 24. Sim outbox
- **Goal:** send `user_stop` first, then results, then everything else. Keep only the newest unsent `progress` for each action, and send none while the connection is backed up.
- **Files:** `bodies/sim/src/outbox.ts`, `bodies/sim/test/outbox.test.ts`
- **Test:** 10,000 `progress` updates leave at most one waiting per action; a result queued behind them goes next; results and `user_stop` are never dropped while connected.
- **Depends on:** 6

### 25. Sim client
- **Goal:** connect the parts to the brain using Node's built-in WebSocket client. Ping every 2 seconds, and treat 5 seconds without a reply as a disconnect. Add test switches to drop the connection, delay a message, send a result twice, withhold a result or change the clock. The connection refuses anything over 1 MB and closes, and the body stops its work when the connection closes.
- **Files:** `bodies/sim/src/client.ts`, `bodies/sim/src/main.ts`, `bodies/sim/test/client.test.ts`
- **Test:** sends `hello`, checks `welcome`, then pings; refuses actions before its first measurement; stops itself before telling the brain; disconnect aborts work; `hello` is not sent again until old work has ended; malformed `stop` still stops.
- **Depends on:** 22, 23, 24

### 26. End-to-end: done-when lines
- **Goal:** real brain and real sim over a real connection, with one named test for each Phase 0 "done when" line in PLAN.md.
- **Files:** `bodies/sim/package.json`, `bodies/sim/test/e2e.test.ts`, `bodies/sim/test/harness.ts`
- **Test:** each case checks the outcome, the log entries and whether the sim actually ran the action. A `progress` flood runs while a stop is timed, and the stop is confirmed within 500 ms.
- **Depends on:** 20, 25

### 27. End-to-end: failures
- **Goal:** every item under Failure handling, plus the overdue rule, over a real connection.
- **Files:** `bodies/sim/test/e2e-failures.test.ts`, `bodies/sim/test/harness.ts`
- **Test:** as above, including killing the sim mid-action and restarting it, and two sims where only one is overdue.
- **Depends on:** 26

### 28. Demo (done)
- **Goal:** `pnpm demo` starts the brain and the sim, then shows a success, a refusal, an expiry, a stop and an overdue result as a readable timeline. No new dependency.
- **Files:** `scripts/demo.ts`, `package.json`
- **Test:** the command exits cleanly, and running it is part of CI's `pnpm test`.
- **Depends on:** 27

### 29. Third-party list (done)
- **Goal:** one list of every direct dependency with its version and license.
- **Files:** `THIRD_PARTY.md`
- **Test:** compare by hand with the lockfile's direct dependencies.
- **Depends on:** 28

Use the stronger model for tasks 8, 11 to 19 and 23, because they are safety code. After the last task, run the review prompt from PLAN.md against `5d52b6f`, because there is no earlier phase tag, then tag the phase.

## Dependencies

All pinned exactly.

- `zod` 4.6.7 (MIT): validation
- `@cedar-policy/cedar-wasm` 4.16.0 (Apache 2.0): permission rules
- `xstate` 5.33.5 (MIT): state machines. Not the v6 beta
- `ws` 8.23.4 (MIT): WebSocket server. Node has a built-in client but no server
- Development only: `vitest` 5.1.2 and its required `vite` 8.4.6, `eslint` 10.17.0, `typescript-eslint` 8.79.0, `@types/ws` 8.18.2, `@types/node` 24.19.5 (all MIT), and `typescript` 6.0.3 (Apache 2.0)

TypeScript is 6.0.3 because `typescript-eslint` 8.79.0 requires a version below 6.1, and its check for unhandled promises matters most in the dispatcher.

## Decisions

Defaults to use unless told otherwise. The first six are new.

1. **When is a body ready?** After its first `ping`, not straight after `hello`, so its first action is never refused for a missing clock measurement.
2. **What does an overdue result end?** Every run with an open action on that body. Runs using only other bodies continue.
3. **Does a disconnect end a run?** No. Its action becomes `unknown` and the caller decides. The Doer will need its own rule in Phase 3.
4. **First brain a body ever meets?** It accepts any number and remembers it.
5. **Moving the brain and retiring the old folder?** Phase 4. Phase 0 only stores, sends and checks the number.
6. **Limits:** 20 `progress` messages a second per body, 64 KB per message, and disconnect after 10 invalid messages in 10 seconds.
7. **`expiresAt`** is a finish deadline. The body aborts an action still running at that time.
8. **`ask` actions** are refused and logged as `needs_approval`, because there is no approval screen yet.
9. **Requests while a body is `stopping` or `held`** are refused with a clear reason, not queued.
10. **A `held` body** stays connected and held until it reconnects or is restarted. The brain does not disconnect it.
11. **If a log write fails**, the event is not published until the entry is saved. The caller still gets the outcome directly.
12. **Pairing:** none in Phase 0. It relies on 127.0.0.1 and refusing browser origins. Phase 1 must add pairing before the phone connects.
13. **The log stores full arguments** inside `DATA_DIR`. Decide on redaction before Phase 2 handles real screen content.
14. **Argument checks** use `z.fromJSONSchema()`, kept in `args.ts` alone. The alternative is a validator such as Ajv.
15. **Linux ARM64 and macOS** are tested on GitHub Actions, using only GitHub's own checkout and Node setup actions, pinned to exact commits.
