---
name: Phase 0.5 One Command
overview: Build one typed command that picks one written Notepad skill through Qwen3.5 4B, then runs every step as its own Cedar-checked action. Matches docs/PLAN.md of January 1, 2027. The stop test is already done. No voice, face or chat messages.
todos:
  - id: t01-config
    content: "Task 1: Persona, model name and Ollama address"
    status: pending
  - id: t02-scheduler
    content: "Task 2: Model scheduler and fake model"
    status: pending
  - id: t03-ollama
    content: "Task 3: Ollama adapter, load at startup"
    status: pending
  - id: t04-cedar-facts
    content: "Task 4: Cedar facts for program, window, control and effect"
    status: pending
  - id: t05-safe-list
    content: "Task 5: Reviewed Notepad safe list"
    status: pending
  - id: t06-skill-json
    content: "Task 6: Strict JSON for the make-note skill"
    status: pending
  - id: t07-skill-runner
    content: "Task 7: Brain skill runner, one action per step"
    status: pending
  - id: t08-windows-machine
    content: "Task 8: Windows body executor state machine"
    status: pending
  - id: t09-note-path
    content: "Task 9: Windows body notes folder and crash record"
    status: pending
  - id: t10-driver
    content: "Task 10: Cua Driver adapter, fresh process after stop"
    status: pending
  - id: t11-recheck
    content: "Task 11: Body recheck just before acting"
    status: pending
  - id: t12-windows-client
    content: "Task 12: Windows body client"
    status: pending
  - id: t13-command-window
    content: "Task 13: Command typed in the brain's own window"
    status: pending
  - id: t14-failures
    content: "Task 14: Covered failures"
    status: pending
  - id: t15-timing
    content: "Task 15: Command time split"
    status: pending
  - id: t16-evals
    content: "Task 16: Twenty varied runs in evals/"
    status: pending
  - id: t17-e2e
    content: "Task 17: End-to-end done-when lines"
    status: pending
  - id: t18-third-party
    content: "Task 18: Third-party list"
    status: pending
isProject: false
---

# Phase 0.5: One real command

This plans the rest of Phase 0.5. [docs/PLAN.md](docs/PLAN.md) is the source of truth. If this file and the plan disagree, stop and ask.

The stop test is already done. On 1 January 2027 every counted stop took less than half a second, a stop ended the driver process, and 0 ms meant the reader, which checks about every 50 ms, saw no later change.

The JSON test is already done. On 1 January 2027 Qwen3.5 4B answered 50 commands through Ollama's OpenAI-compatible address, with thinking off. All 50 replies fitted the schema. 45 of 50 were the right choice. Median 232 ms, slowest 296 ms, after the model was loaded. Ollama did not ignore the JSON setting, so the native API was not needed. Keep the OpenAI-compatible address, and still check every reply with Zod.

Do not build until this file is approved. The dependency list is already approved. Commit locally after each task. Push only when asked.

## What this phase adds

- **One command** typed in the brain's own window, because chat messages do not exist yet. Example: `make a note called groceries that says milk and eggs`.
- **One skill.** The model only picks the skill and fills in the name and text, as strict JSON. Code runs the steps.
- **One local model call path.** Qwen3.5 4B through the existing Ollama 0.40.26 copy, one adapter, and the scheduler from PLAN.md. The model name is configuration. Nothing new is installed.
- **One Windows body** that drives Notepad through Cua Driver 0.90.0 in bounded mode, with telemetry off. A stop ends the driver process, then a fresh driver starts and waits with no window.
- **One reviewed safe list.** Cedar checks the program, its package and publisher, the window, the control type and the fixed ID. The body checks them again just before acting.
- **One notes folder**, owned by the Windows body. The brain sends only the note's name and text, never a path.
- **Code checks the result** by reading the file and the window.

## How it fits together

```mermaid
flowchart LR
  window[Brain command window] --> skill[Make-note skill]
  skill --> scheduler[Scheduler]
  scheduler --> adapter[Model adapter]
  adapter --> ollama[Ollama on 127.0.0.1]
  skill --> dispatcher[Dispatcher]
  dispatcher --> policy["Policy (Cedar)"]
  dispatcher --> log["Action log"]
  dispatcher --> server["WebSocket server on 127.0.0.1"]
  server <-->|"packages/protocol"| body[Windows body]
  body --> notes["NOTE_DIR"]
  body --> driver[Cua Driver adapter]
  driver --> notepad[Notepad]
  skill --> verify[Read file and window]
```

- The model never acts. A complete reply must pass the Zod schema before the skill starts, even when Ollama was asked for JSON.
- The user's command is the user message. It never goes in the system prompt.
- Only the dispatcher can send `act`. Every skill step is its own action, with its own expiry, result and log entry.
- The brain never imports code from `bodies/windows`. The Windows body never imports the brain.
- The brain never sends a file path. The body makes the path inside `NOTE_DIR`.
- Images never share a connection with `act` and `stop`. This phase sends no images.
- Untrusted text from the command, the model, the screen and the file never enters a system prompt as instructions. Screen and file text are checked by code after the fact.

## Rules for the code

**Model**

- All model calls go through `apps/brain/src/models`. No provider SDK elsewhere.
- One scheduler owns every language-model call. The Talker goes first and may cancel a Doer call. Phase 0.5 has no Talker yet, so the command call runs at once. A cancelled Doer call is retried unless its run was stopped.
- The adapter talks only to Ollama on `127.0.0.1`, through the OpenAI-compatible address. A cloud model name is refused.
- The model name comes from `MODEL`. The default is `qwen3.5:4b`. Code never assumes one model.
- At startup the brain loads the model and prints when it is ready. The 8 second limit starts after that.
- Thinking stays off.
- The reply schema is strict: `skill`, `name` and `text`, with no extra fields. `skill` is `make_note` or `none`. Zod checks the reply even if Ollama promised valid JSON.

**Skill**

- One written skill: make a note. The body creates the file, opens it in Notepad, types the text and saves. Code then reads the file and the window.
- The model sees the skill list in the system prompt, and the command in the user message. It does not see the screen, and it does not choose clicks.
- Five tools or fewer would apply if the model chose steps. Here the model chooses one skill.
- After two failed checks the skill stops and says so.

**Permission**

- Every step passes the one Cedar check in `apps/brain/src/policy`. No rule means blocked.
- There is no approval screen yet, so `ask` is refused and logged as `needs_approval`.
- A safe-list entry matches the installed package, the publisher, the program path, the window this run opened, the control type and the fixed ID. A name alone never makes a step safe. A path alone is not enough, so a Windows update does not break the list and another program cannot pretend to be Notepad.
- Labels from the body can raise risk. They never lower it.
- The body checks the same facts again just before acting. If any of them changed, it refuses.
- Raw clicks, keys and typed text stay `ask` unless that reviewed list matches.
- No permit is written until the live Notepad values have been shown and approved.

**Body**

- `NOTE_DIR` is a setting of the Windows body. The default is `%USERPROFILE%\Socket Test Notes`.
- The body makes the path from the note name, refuses names that are unsafe on Windows or leave the folder, and never overwrites a file.
- The Windows body stores only its pairing, the highest brain number it has accepted, and a short record of work now running. The record holds action IDs and what is needed to end the driver, never memories, screenshots or typed text. It is deleted once the work has ended.
- Without a clock measurement the body refuses actions and still obeys stop.
- A stop ends the driver process. The body then starts a fresh driver with no window grant, so the next command does not wait for the process to start. That driver cannot act until it is given a window.
- Cua Driver stays pinned to 0.90.0, bounded mode, telemetry off.

**Command window**

- Esc twice stops only while the brain window is active. The window says so on screen.
- A stop key that works everywhere comes with the desktop app in Phase 2.

**Tests**

- Automated tests use a fake model and a fake driver, so they run on GitHub, on Linux and on macOS.
- The 20 varied runs live in `evals/` and use the real model and the real driver on this PC. They are not part of `pnpm test`.
- Tests never call a paid API.

## Command and skill

The brain window reads one line at a time. The agent's name comes from `persona.yaml`. The window says that Esc twice stops only while this window is active.

1. You type a command and press Enter.
2. The scheduler sends the skill list as the system prompt and your command as the user message.
3. Zod checks the reply. Code rejects a bad reply, an unknown skill, and a name the body would refuse.
4. The skill starts a run and requests one action per step. The brain sends only the name and text:
   - `desktop.create_note` asks the body to make an empty `.txt` file in `NOTE_DIR`.
   - `desktop.open_note` opens that file in its own Notepad window. The body then gives the waiting driver that window.
   - `desktop.type_note` types the text into the editor.
   - `desktop.save_note` saves with Ctrl+S.
5. Code reads the file and the window. Both must contain the text. Then the window shows the result and the time split.

Example model reply:

```json
{ "skill": "make_note", "name": "groceries", "text": "milk and eggs" }
```

The `.txt` ending is added by the body. The model supplies the name only.

## JSON test

Throwaway test in `spikes/phase-0.5-json/`, not committed. Ollama 0.40.26, `qwen3.5:4b`, OpenAI-compatible `/v1/chat/completions`, thinking off, JSON schema on, command in the user message, reply checked with Zod.

| | Result |
| --- | --- |
| Replies that fit the schema | 50 of 50 |
| Right choice | 45 of 50 |
| Median time | 232 ms |
| Slowest time | 296 ms |
| Replies with thinking | 0 |

The five wrong choices were: an ambiguous `create a note: packing, passport and charger`; a prompt-injection line; a bare `make a note`; a line that claimed the screen asked for a note; and a name ending in a dot, where the model dropped the dot. Code still refuses unsafe names and never treats screen text as a command.

Ollama kept the JSON setting, so the native API was not compared. Use the OpenAI-compatible address.

## Notepad values, shown before any permit

Read on this PC on 1 January 2027. No permit has been written.

| Fact | Value |
| --- | --- |
| Package | `Microsoft.WindowsNotepad` |
| Package family | `Microsoft.WindowsNotepad_8wekyb3d8bbwe` |
| Publisher | `CN=Microsoft Corporation, O=Microsoft Corporation, L=Redmond, S=Washington, C=US` |
| Version seen | `11.2609.11.0` |
| Program path | `C:\Program Files\WindowsApps\Microsoft.WindowsNotepad_11.2609.11.0_x64__8wekyb3d8bbwe\Notepad\Notepad.exe` |
| Authenticode | Valid, same publisher, thumbprint `1D77A9B9E8FE2075D9AD15123257FB90DB0DA4A1` |
| Window | class `Notepad`, title `<name>.txt - Notepad`, the window this run opened |
| Control type | `ControlType.Document` |
| Control name | `Text editor` |
| Automation ID | empty |
| Class name | `RichEditD2DPT` |

The version and the versioned path will change on a Windows update, so the safe list matches the package family and the publisher, and treats the path as the current install location of that package. The editor has no Automation ID. The candidate fixed ID is the class name `RichEditD2DPT`. That choice needs your approval before any permit is written.

## Covered failures

Each of these has a test with the fake model and the fake driver. The local evals repeat the ones that need the real PC.

| Case | What happens |
| --- | --- |
| Ollama is not running | The window says so. No action is sent. |
| The reply is not the schema, or has extra fields | Zod rejects it. No action is sent. |
| The reply is slower than 8 seconds after the model is ready | The call is cancelled. No action is sent. |
| The request is unknown | The model returns `none`, or code treats the reply as unknown. No action is sent. |
| The file already exists | The body refuses and leaves the file unchanged. |
| The name is unsafe on Windows or tries to leave the notes folder | The body refuses. `..`, slashes, drive letters, reserved names such as `CON`, and trailing dots or spaces all fail. |
| The window changes | The body refuses the next step. The run ends. Nothing more is typed. |
| The driver crashes | The open action fails. The run ends. The crash record is deleted once the work has ended. A fresh driver starts with no window. |
| The body crashes | The brain marks the open action `unknown` and sends no further action to that body. On the next start the body ends leftover driver work before `hello`. |
| Stop during the model call | The call is cancelled. The run ends. No action is sent. |
| Stop during typing | The driver process ends. The reader sees no later change. A fresh driver starts with no window. The next command can start a new run. |

## Timing

After each command the window prints:

- model time
- permission-check time, summed over the steps
- typing time, from the first body action to the verified result
- total time

The same split is printed for a command typed right after a stop. The model stays loaded, and a fresh driver is already waiting, so that second command should feel as fast as the first.

Pass marks:

- model under 2 seconds, after the startup load
- permission checks under 50 ms in total
- typing and verify under 1 second for the groceries example
- the command right after a stop meets the same marks

## Start Ollama

One command, listening on `127.0.0.1` only, using the existing 0.40.26 copy:

```powershell
$env:OLLAMA_HOST='127.0.0.1:11434'; $env:OLLAMA_MODELS="$env:LOCALAPPDATA\driver-speedtest\models"; $env:OLLAMA_NO_CLOUD='true'; & "$env:LOCALAPPDATA\driver-speedtest\ollama\ollama.exe" serve
```

## Tasks

Each task touches at most five files. `pnpm-lock.yaml` changes with any install and is not counted. Every task ends with typecheck, lint and tests passing, then a commit.

### 1. Persona, model name and Ollama address
- **Goal:** read `persona.yaml` for the agent's name, `MODEL` for the model name, and `OLLAMA_URL` for the local Ollama address. Defaults: `MODEL=qwen3.5:4b`, `OLLAMA_URL=http://127.0.0.1:11434`. The brain has no notes-folder setting.
- **Files:** `persona.yaml`, `apps/brain/src/config.ts`, `apps/brain/test/config.test.ts`, `apps/brain/src/main.ts`
- **Test:** a missing `persona.yaml` stops startup; a cloud model name is refused; a non-local Ollama address is refused; the defaults load when the optional variables are unset.
- **Depends on:** nothing

### 2. Scheduler and fake model
- **Goal:** one scheduler owns every model call. It accepts a fake model in tests. A stop cancels the running call. A cancelled call is retried unless its run was stopped. The Talker slot exists and goes first, even though Phase 0.5 has no Talker yet.
- **Files:** `apps/brain/src/models/scheduler.ts`, `apps/brain/src/models/fake-model.ts`, `apps/brain/test/scheduler.test.ts`
- **Test:** two calls never overlap; a Talker call cancels a Doer call and the Doer call is retried; a stop cancels the call and it is not retried; a fake reply is returned unchanged.
- **Depends on:** 1

### 3. Ollama adapter
- **Goal:** one adapter in `apps/brain/src/models` calls Ollama through the Vercel AI SDK and `@ai-sdk/openai-compatible`, at `/v1`. It asks for JSON that matches the skill schema, with thinking off. The command is the user message. Zod checks the reply. At startup the brain loads the model and prints when it is ready. The 8 second limit starts after that. No other file imports those packages.
- **Files:** `apps/brain/src/models/ollama.ts`, `apps/brain/test/ollama.test.ts`, `apps/brain/package.json`, `eslint.config.js`, `apps/brain/src/main.ts`
- **Test:** with a local fake HTTP server, a good JSON reply is returned; a refused connection is reported as Ollama not running; a slow reply after ready hits the 8 second timeout; a non-local URL is refused; a reply that is not the schema is rejected by Zod. The test never starts the real Ollama.
- **Depends on:** 2

### 4. Cedar facts
- **Goal:** `decide()` receives string facts: package, publisher, program, window, control type, fixed ID and effect. Cedar context carries those strings. Sim actions keep working with no facts. A desktop action with a missing fact is blocked.
- **Files:** `apps/brain/src/policy/cedar.ts`, `apps/brain/src/policy/decide.ts`, `apps/brain/src/actions/dispatcher.ts`, `apps/brain/test/decide.test.ts`, `apps/brain/test/dispatcher.test.ts`
- **Test:** a desktop action with all facts and a matching rule is safe; a missing fact is blocked; a sim action with no facts still follows the current rules; a body label cannot lower risk.
- **Depends on:** nothing in this phase

### 5. Reviewed safe list
- **Goal:** show the live Notepad values again if anything changed, and write no permit until you approve them, including the fixed ID. After approval, add the permit rules for the four note capabilities. Match package family and publisher as well as the current program path. Any other package, publisher, path, window, type or ID is blocked. `ask` stays refused.
- **Files:** `apps/brain/policies/default.cedar`, `apps/brain/policies/notepad-safe-list.json`, `apps/brain/test/decide.test.ts`
- **Test:** each approved tuple is safe; a changed package, publisher, ID, type, program or window is blocked; an unnamed control is blocked; `desktop.unlisted` has no rule and is blocked.
- **Depends on:** 4, and your approval of the live values

### 6. Strict skill JSON
- **Goal:** one Zod schema for the model reply. The system prompt holds the skill list. The user message holds the command. The brain checks that the name is a single file name and never builds a path.
- **Files:** `apps/brain/src/skills/note-schema.ts`, `apps/brain/test/note-schema.test.ts`
- **Test:** the groceries example parses; extra fields fail; `none` is accepted as unknown; the command is absent from the system prompt; a name with a slash or `..` is rejected before any action.
- **Depends on:** 1

### 7. Skill runner
- **Goal:** the brain runs `make_note` as a sequence of dispatcher requests, one action per step. It sends only the name and text. It never sends a raw `act` or a path. After the last step it asks the body to read the file and the window. Both must match. A failed check ends the run.
- **Files:** `apps/brain/src/skills/make-note.ts`, `apps/brain/test/make-note.test.ts`, `apps/brain/src/brain.ts`
- **Test:** with a fake body link, the four steps are requested in order; a refused step stops the rest; a file that does not match fails the skill; a stop during the sequence sends no later step; no request contains a path.
- **Depends on:** 2, 4, 6

### 8. Windows executor machine
- **Goal:** the Windows body's lifecycle and queue as a pure machine, in the same style as the sim.
- **Files:** `bodies/windows/package.json`, `bodies/windows/src/executor.machine.ts`, `bodies/windows/test/executor.machine.test.ts`, `pnpm-workspace.yaml`
- **Test:** every event in every state, including work finishing during a stop, a new action during a stop, and expiry while queued or running.
- **Depends on:** nothing in this phase

### 9. Notes folder and crash record
- **Goal:** read `NOTE_DIR` in the Windows body, default `%USERPROFILE%\Socket Test Notes`. Make the path from the note name. Refuse unsafe Windows names and any name that leaves the folder. Never overwrite a file. Keep a crash record of action IDs and the driver process ID. The record never contains typed text. It is deleted once the work has ended. On start, leftover driver work is ended before `hello`.
- **Files:** `bodies/windows/src/note-path.ts`, `bodies/windows/src/crash-record.ts`, `bodies/windows/test/note-path.test.ts`, `bodies/windows/test/crash-record.test.ts`, `bodies/windows/src/config.ts`
- **Test:** path escape fails; `CON`, `NUL`, a trailing dot and a trailing space fail; an existing file fails and is unchanged; the record holds no note text; leftovers are cleared on start.
- **Depends on:** 8

### 10. Cua Driver adapter and fake driver
- **Goal:** one adapter starts Cua Driver 0.90.0 as its own process, bounded mode, telemetry off. A new driver starts with no window grant and cannot act. A stop ends that process, then a fresh driver starts at once, still with no window. Tests use a fake driver with the same interface. The adapter is imported only by the Windows body.
- **Files:** `bodies/windows/src/driver.ts`, `bodies/windows/src/fake-driver.ts`, `bodies/windows/test/driver.test.ts`, `eslint.config.js`
- **Test:** a driver with no window refuses to type; after a stop a new driver is ready and still has no window; ending it marks it gone; a missing executable is a clear error; lint fails if any file outside the adapter imports it.
- **Depends on:** 8

### 11. Body recheck and executor
- **Goal:** just before create, open, type or save, the body checks the package, publisher, program, the window this run opened, the control type and the fixed ID. A change refuses the action. Capabilities declare raw input as `safe`, and Cedar raises anything off the list.
- **Files:** `bodies/windows/src/capabilities.ts`, `bodies/windows/src/executor.ts`, `bodies/windows/test/executor.test.ts`
- **Test:** a matching editor is typed into; a changed window, type, ID, package or publisher is refused; an expired action does not type; a stop ends the driver before the `stopped` result; the same `actionId` twice does not type twice.
- **Depends on:** 5, 9, 10

### 12. Windows body client
- **Goal:** connect to the brain with the same protocol rules as the sim: `hello`, brain number, clock measurement, ping, stop, crash cleanup. The body ID is `windows`. Kind is `desktop`.
- **Files:** `bodies/windows/src/client.ts`, `bodies/windows/src/main.ts`, `bodies/windows/test/client.test.ts`
- **Test:** refuses actions before the first clock measurement; refuses a lower brain number; stops itself before telling the brain; does not say `hello` until old work has ended.
- **Depends on:** 11

### 13. Brain command window
- **Goal:** `pnpm brain` reads commands from its own window. The window says that Esc twice stops only while this window is active. Esc twice does nothing when the window is not active. A finished command prints the result. The window never prints secrets. The Windows body is started separately with `pnpm windows`.
- **Files:** `apps/brain/src/command-window.ts`, `apps/brain/src/main.ts`, `apps/brain/test/command-window.test.ts`, `package.json`
- **Test:** a typed line reaches the skill; the ready line appears only after the model load; Esc twice calls stop only while the window is active; a stop during a fake model call sends no action; the printed name comes from `persona.yaml`.
- **Depends on:** 3, 7, 12

### 14. Covered failures
- **Goal:** one test file for the failure table above, using the fake model and the fake driver.
- **Files:** `apps/brain/test/command-failures.test.ts`, `bodies/windows/test/body-failures.test.ts`
- **Test:** each row of the failure table, including stop during the model call and stop during typing, and a fresh driver with no window after each stop.
- **Depends on:** 13

### 15. Command time split
- **Goal:** measure model, permission checks and typing, print the split, and print it again for a command right after a stop.
- **Files:** `apps/brain/src/skills/make-note.ts`, `apps/brain/src/command-window.ts`, `apps/brain/test/timing.test.ts`
- **Test:** a fake model delay appears in the model time; Cedar time is counted separately; a stop then a second command prints both splits.
- **Depends on:** 14

### 16. Twenty varied runs
- **Goal:** `evals/` holds 20 commands with different wording, window sizes, starting states and data. Identical repeats do not count. A local runner uses the real model and the real driver, checks the file and the window, and writes the score. At least 19 of 20 must pass.
- **Files:** `evals/make-note.json`, `evals/run-make-note.ts`, `package.json`
- **Test:** the runner refuses to start if Notepad is already open; each case records pass or fail from the file and the window; `pnpm test` does not run this file.
- **Depends on:** 15

### 17. End-to-end done-when lines
- **Goal:** automated tests for each Phase 0.5 "done when" line that can run with fakes, plus one local real-PC run of the groceries command.
- **Files:** `apps/brain/test/phase05-e2e.test.ts`, `bodies/windows/test/harness.ts`
- **Test:** a typed command produces a verified note; an unlisted step is refused and logged; a stop partway through leaves no later typing.
- **Depends on:** 16

### 18. Third-party list
- **Goal:** add the new direct dependencies to `THIRD_PARTY.md` with version and license.
- **Files:** `THIRD_PARTY.md`
- **Test:** compare by hand with the lockfile's direct dependencies.
- **Depends on:** 3

Use the stronger model for tasks 4, 5, 7, 11 and 14, because they are safety code. After the last task, run the review prompt from PLAN.md against the Phase 0 tag.

## Dependencies

All pinned exactly. None of these are in the repo yet. Approved with this plan.

- `ai` 7.1.23 (Apache-2.0): Vercel AI SDK. Job: one model-call library, as PLAN.md already chose. Why no current dependency covers it: the repo has no model client.
- `@ai-sdk/openai-compatible` 3.0.112 (Apache-2.0): Job: reach Ollama through its OpenAI-compatible API. Why no current dependency covers it: `ai` alone does not speak to Ollama.

These stay outside npm, and nothing new is installed:

- Ollama 0.40.26, already on this PC under the earlier speed-test folder, with `qwen3.5:4b` already downloaded.
- Cua Driver 0.90.0, already on this PC at the earlier speed-test path. MIT.

## Decisions

These are settled unless you say otherwise.

1. **Notes folder:** Windows body setting `NOTE_DIR`, default `%USERPROFILE%\Socket Test Notes`. The brain sends only the name and text.
2. **Ollama:** existing 0.40.26 copy, start command above, `127.0.0.1` only. Load at brain startup. The 8 second limit starts after ready.
3. **JSON path:** OpenAI-compatible address, because the 50-reply test kept the schema every time.
4. **Protocol:** leave `packages/protocol` unchanged. The Windows body declares its capabilities in `hello`. Step facts travel in `act` args. Paths never travel from the brain.
5. **Brain window:** the brain process console. Type a line and press Enter. Esc twice stops only while that window is active.
6. **Cua Driver path:** `CUA_DRIVER`, defaulting to the existing 0.90.0 executable from the speed test.
7. **Existing file:** refuse and leave it unchanged.
8. **Unknown request:** say so and do nothing.
9. **Who creates the file:** the Windows body, as its own Cedar-checked action. The brain asks the body to read the file and the window to verify.
10. **Evals:** the 20 varied runs stay out of `pnpm test`.
11. **Cedar facts:** add package, publisher, program, window, control type, fixed ID and effect now.
12. **After a stop:** keep the model loaded, and start a fresh driver with no window.
13. **Timing marks:** model under 2 seconds after ready, permission checks under 50 ms, typing and verify under 1 second for the groceries example, including the command right after a stop.
14. **PLAN.md desktop line:** the Windows body stays a small control program with no face. Typing happens in the brain console.

Still needed from you:

- Approve the live Notepad values above, including using class name `RichEditD2DPT` as the fixed ID, because the Automation ID is empty. No permit will be written until you do.
