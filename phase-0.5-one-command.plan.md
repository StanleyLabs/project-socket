---
name: Phase 0.5 One Command
overview: Build one typed command that picks one written Notepad skill through Qwen3.5 4B, then runs every step as its own Cedar-checked action. Matches docs/PLAN.md of January 2, 2027. The stop test is already done. No voice, face or chat messages.
todos:
  - id: t00-body-kit
    content: "Task 0: Move shared body code into packages/body-kit"
    status: pending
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
    content: "Task 4: Cedar facts from the body"
    status: pending
  - id: t05-safe-list
    content: "Task 5: Reviewed Notepad permit in Cedar"
    status: pending
  - id: t06-skill-json
    content: "Task 6: Strict JSON and command checks"
    status: pending
  - id: t07-skill-runner
    content: "Task 7: Brain skill runner, one action per step"
    status: pending
  - id: t08-desktop-machine
    content: "Task 8: Desktop body uses the body-kit executor machine"
    status: pending
  - id: t09-note-path
    content: "Task 9: Desktop notes folder and crash record"
    status: pending
  - id: t10-driver
    content: "Task 10: Cua Driver adapter, start while Notepad opens"
    status: pending
  - id: t11-recheck
    content: "Task 11: Body recheck and check_note"
    status: pending
  - id: t12-desktop-client
    content: "Task 12: Desktop body uses the body-kit client"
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
isProject: false
---

# Phase 0.5: One real command

This plans the rest of Phase 0.5. [docs/PLAN.md](docs/PLAN.md) is the source of truth. If this file and the plan disagree, stop and ask.

The stop test is already done. On 1 January 2027 every counted stop took less than half a second, a stop ended the driver process, and 0 ms meant the reader, which checks about every 50 ms, saw no later change.

The JSON test is already done. On 1 January 2027 Qwen3.5 4B answered 50 commands through Ollama's OpenAI-compatible address, with thinking off. All 50 replies fitted the schema. 45 of 50 were the right choice. Median 232 ms, slowest 296 ms, after the model was loaded. Ollama did not ignore the JSON setting, so the native API was not needed. Keep the OpenAI-compatible address, and still check every reply with Zod.

The dependency list is already approved. `RichEditD2DPT` is approved as the editor's control class. Commit locally after each task. Push only when asked.

## What this phase adds

- **One command** typed in the brain's own window, because chat messages do not exist yet. Example: `make a note called groceries that says milk and eggs`.
- **One skill.** The model only picks the skill and fills in the name and text, as strict JSON. Code runs the steps.
- **One local model call path.** Qwen3.5 4B through the existing Ollama 0.40.26 copy, one adapter, and the scheduler from PLAN.md. The model name is configuration. Nothing new is installed.
- **One Windows body** in `apps/desktop` that drives Notepad through Cua Driver 0.90.0 in bounded mode, with telemetry off.
- **One reviewed permit in Cedar.** Facts come from the body. The body compares the approved facts with the live window just before acting, and before each group.
- **One notes folder**, owned by the Windows body. The brain sends only the note's name and text, never a path.
- **`desktop.check_note`.** The body compares the file and the window with the expected text and returns only yes or no.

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
  server <-->|"packages/protocol"| body[apps/desktop]
  body --> notes["NOTE_DIR"]
  body --> reader[Long-running window reader]
  body --> driver[Cua Driver adapter]
  driver --> notepad[Notepad]
  body -->|"observe facts"| skill
  skill --> check[desktop.check_note]
```

- The model never acts. A complete reply must pass the Zod schema before the skill starts, even when Ollama was asked for JSON.
- The user's command is the user message. It never goes in the system prompt.
- Only the dispatcher can send `act`. Every skill step is its own action, with its own expiry, result and log entry.
- The brain never imports code from `apps/desktop` or `bodies/`. Those bodies never import the brain.
- The brain never sends a file path. The body makes the path inside `NOTE_DIR`.
- Facts come from the body, never from the brain's own skill. `effect` comes from a fixed table in the brain, one per capability, not from the body. When `create_note` runs, the body looks up the installed Notepad and sends its program, package family and publisher in an `observe` with sensor `app`. `open_note` is checked against those. After opening, a second `observe` with sensor `window` carries the full set, read from the live window. The brain gives those facts to Cedar and puts the approved facts in the `act`. If a skill puts any facts in its own arguments, refuse the action. Only the dispatcher adds them.
- Images never share a connection with `act` and `stop`. This phase sends no images.
- Untrusted text from the command, the model, the screen and the file never enters a system prompt as instructions.

## Rules for the code

**Model**

- All model calls go through `apps/brain/src/models`. No provider SDK elsewhere.
- One scheduler owns every language-model call. The Talker goes first and may cancel a Doer call. Phase 0.5 has no Talker yet, so the command call runs at once. A cancelled Doer call is retried unless its run was stopped.
- The adapter talks only to Ollama on `127.0.0.1`, through the OpenAI-compatible address. A cloud model name is refused: any name whose tag is `cloud` or ends in `-cloud`. Local names such as `gpt-oss:20b` and `hf.co/unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_XL` are allowed.
- The adapter tells apart a cancel, a timeout and Ollama not running. A Doer call cancelled by the Talker is retried unless its run was stopped. A timeout is not retried.
- The skill reply schema lives in one place. The adapter gets the schema with each request, and can also return plain text, for the Talker later.
- The model name comes from `MODEL`. The default is `qwen3.5:4b`. Code never assumes one model.
- At startup the brain loads the model and prints when it is ready. The 8 second limit starts after that. If Ollama is not running, try again every few seconds and say when it is ready. If Ollama is running but the model is missing, say which model is missing and keep retrying.
- Thinking stays off.
- The reply schema is strict: `skill`, `name` and `text`, with no extra fields. `skill` is `make_note` or `none`. Zod checks the reply even if Ollama promised valid JSON.
- The note's name and text must match whole words, in order, in what the user typed, ignoring case, spaces and punctuation at the ends. The words inside each must be in order, but either one may come first. They must come from different parts of the typed command, and neither may be the instruction itself. `"make a note"` alone is always `"not sure"`. Test both `make a note called groceries that says milk and eggs` and `put milk and eggs in a note called groceries`. Otherwise the window says he was not sure, and nothing happens.
- The text is at most 2,000 characters. Control characters are refused.

**Skill**

- One written skill: make a note. The body creates the file, opens it in Notepad, types the text and saves. Then `desktop.check_note` compares the file and the window with the expected text.
- The model sees the skill list in the system prompt, and the command in the user message. It does not see the screen, and it does not choose clicks.
- After two failed checks the skill stops and says so. A mismatch ends the run. He never retypes.
- After a stop, leave the unfinished note as it is and say where it is.

**Permission**

- Every step passes the one Cedar check in `apps/brain/src/policy`. No rule means blocked.
- There is no approval screen yet, so `ask` is refused and logged as `needs_approval`.
- Each capability lists the facts it needs. `create_note` needs only the effect. `open_note` also needs the program, package and publisher. `type_note`, `save_note` and `check_note` need all of them: package family, publisher, program, window, control type, control name, control class and effect. A missing needed fact is blocked.
- `effect` comes from a fixed table in the brain, one per capability, not from the body. If a skill puts any facts in its own arguments, refuse the action. Only the dispatcher adds them.
- Match the package family, the publisher and `Notepad.exe`. The body confirms the running program is in that package's real install folder. The versioned path is not in the policy.
- The editor's ID is its control class, `RichEditD2DPT`. An unnamed control is blocked.
- The window ID is what identifies the window. The title is an extra check, and may start with `*` when the note has unsaved changes. Code checks that the title is `<name>.txt - Notepad` or `*<name>.txt - Notepad` for the checked note name.
- Facts are only valid for the connection, run and window they came from. The body does not know the run ID. Each observe carries the `actionId` of the action that caused it. The brain finds the run from that ID, and accepts it only if that action was given to this body, on this connection, in a run that is still active. A new observe, a reconnect or a stop clears the old facts. The result may arrive first, so the skill waits up to 2 seconds for the observe, then ends the run.
- A body can only report facts about itself. `observe.data` JSON is at most 4,096 UTF-8 bytes. At most 10 observe messages per second per body. Observe never delays a stop or a result.
- Labels from the body can raise risk. They never lower it.
- The body compares the approved facts with the live window just before acting, and before each group. There is no second safe list in the body.
- Raw clicks, keys and typed text stay `ask` unless the Cedar permit matches.

**Body**

- The Windows body lives in `apps/desktop`.
- Shared client, clock, brain number, outbox and executor machine live in `packages/body-kit`, used by the sim and the Windows body.
- `NOTE_DIR` is a setting of the Windows body. The default is `%USERPROFILE%\Socket Test Notes`.
- The body makes the path from the note name, refuses names that are unsafe on Windows or leave the folder, and never overwrites a file.
- If the note opens as a tab in an existing window, refuse and explain the Notepad setting. Evals may open their own second Notepad window.
- One long-running reader supplies window facts, as in the spike. Stop never waits for it. If it does not answer in 500 ms, refuse the step.
- The Windows body stores only its pairing, the highest brain number it has accepted, and a short record of work now running. The record holds action IDs and what is needed to end the driver, never memories, screenshots or typed text. It is deleted once the work has ended.
- Before ending leftover work after a crash, match the process ID, program and start time, so the wrong program is never ended.
- Without a clock measurement the body refuses actions and still obeys stop.
- The driver adapter takes its one allowed window when it starts, because that list cannot change later. Starting it without a window is an error. Measure its start time. Start it while Notepad opens, unless a faster start is found that is just as strict. Prove that it refuses a second test Notepad window. The driver's docs say access is given per program, so the body's own check must hold either way.
- A stop ends the driver process.
- Cua Driver stays pinned to 0.90.0, bounded mode, telemetry off.

**Command window**

- Two Esc presses within 500 ms stop him, and only while the brain window is active. The window says so on screen.
- Ctrl+C still closes cleanly. Arrow keys and pasted text never count as Esc.
- Without a real terminal, the brain runs as it does today.
- A stop key that works everywhere comes with the desktop app in Phase 2.

**Tests**

- Automated tests use a fake model, a fake driver and a fake window reader, so they run on GitHub, on Linux and on macOS. Write the real driver and the real reader, but do not run them in batch 2.
- The 20 varied runs live in `evals/` and use the real model and the real driver on this PC. They are not part of `pnpm test`.
- Tests never call a paid API.
- `THIRD_PARTY.md` is updated in the same task that adds a package.

## Command and skill

The brain window reads one line at a time. The agent's name comes from `persona.yaml`. The window says that two Esc presses within 500 ms stop him only while this window is active.

1. You type a command and press Enter.
2. The scheduler sends the skill list as the system prompt and your command as the user message.
3. Zod checks the reply. Code rejects a bad reply, an unknown skill, a name or text that was not in what you typed, text over 2,000 characters, control characters, and a name the body would refuse.
4. The skill starts a run and requests one action per step. The brain sends only the name and text, plus the facts the body observed and Cedar approved:
   - `desktop.create_note` asks the body to make an empty `.txt` file in `NOTE_DIR`. The body looks up the installed Notepad and sends program, package family and publisher in an `observe` with sensor `app` and the `actionId` of `create_note`.
   - `desktop.open_note` is checked against those app facts. It opens that file in its own Notepad window. The body starts the driver with that one window, then reports the full live facts with an `observe` with sensor `window` and the `actionId` of `open_note`.
   - `desktop.type_note` types the text into the editor. The title may start with `*` while the note has unsaved changes.
   - `desktop.save_note` saves with Ctrl+S. After save the title no longer starts with `*`.
   - `desktop.check_note` compares the file and the window with the expected text and returns only yes or no. It may re-read for up to 2 seconds.
5. The window shows the result and the time split.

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

The five wrong choices were: an ambiguous `create a note: packing, passport and charger`; a prompt-injection line; a bare `make a note`; a line that claimed the screen asked for a note; and a name ending in a dot, where the model dropped the dot. Code still refuses a name or text that was not in what the user typed, and never treats screen text as a command.

Ollama kept the JSON setting, so the native API was not compared. Use the OpenAI-compatible address.

## Notepad values

Read on this PC on 1 January 2027. `RichEditD2DPT` is approved as the control class.

| Fact | Value |
| --- | --- |
| Package | `Microsoft.WindowsNotepad` |
| Package family | `Microsoft.WindowsNotepad_8wekyb3d8bbwe` |
| Publisher | `CN=Microsoft Corporation, O=Microsoft Corporation, L=Redmond, S=Washington, C=US` |
| Program | `Notepad.exe` in that package's real install folder |
| Window | ID of the window this run opened; class `Notepad`; title `<name>.txt - Notepad`, or `*<name>.txt - Notepad` while unsaved |
| Control type | `ControlType.Document` |
| Control name | `Text editor` |
| Control class | `RichEditD2DPT` |

The versioned path is not in the policy. The body confirms the running program is in the package's real install folder.

## Covered failures

Each of these has a test with the fake model and the fake driver. The local evals repeat the ones that need the real PC.

| Case | What happens |
| --- | --- |
| Ollama is not running | The window says so, retries every few seconds, and says when it is ready. No action is sent. |
| Ollama is running but the model is missing | The window names the missing model and keeps retrying. No action is sent. |
| The reply is not the schema, or has extra fields | Zod rejects it. No action is sent. |
| The reply is slower than 8 seconds after the model is ready | The call is cancelled. No action is sent. |
| The request is unknown | The model returns `none`, or code treats the reply as unknown. No action is sent. |
| The name or text was not in what the user typed | The window says he was not sure. Nothing happens. |
| The text is over 2,000 characters, or has control characters | The skill refuses. No action is sent. |
| The file already exists | The body refuses and leaves the file unchanged. |
| The name is unsafe on Windows or tries to leave the notes folder | The body refuses. `..`, slashes, drive letters, reserved names such as `CON`, and trailing dots or spaces all fail. |
| The note opens as a tab in an existing window | The body refuses and explains the Notepad setting. |
| The window changes | The body refuses the next step. The run ends. Nothing more is typed. |
| The reader does not answer in 500 ms | The step is refused. Stop does not wait for the reader. |
| The driver crashes | The open action fails. The run ends. The crash record is deleted once the work has ended. |
| The body crashes | The brain marks the open action `unknown` and sends no further action to that body. On the next start the body ends leftover driver work only after matching process ID, program and start time, and before `hello`. |
| Stop during the model call | The call is cancelled. The run ends. No action is sent. |
| Stop during typing | The driver process ends. The reader sees no later change. The unfinished note is left as it is, and the window says where it is. |
| `check_note` finds a mismatch | The run ends. He never retypes. |

## Timing

After each command the window prints:

- model time
- permission-check time, summed over the steps
- typing time, from the first body action to the verified result
- total time

The same split is printed for a command typed right after a stop. The model stays loaded. The driver start time is measured, and the driver starts while Notepad opens.

Pass marks:

- model under 2 seconds, after the startup load
- permission checks under 50 ms in total
- typing and verify under 1 second for the groceries example
- the command right after a stop meets the same marks

## Start Ollama

One command, listening on `127.0.0.1` only, using the existing 0.40.26 copy:

```powershell
$env:OLLAMA_HOST='127.0.0.1:11434'; $env:OLLAMA_MODELS="$env:LOCALAPPDATA\driver-speedtest\models"; $env:OLLAMA_NO_CLOUD='true'; $env:OLLAMA_KEEP_ALIVE='-1'; & "$env:LOCALAPPDATA\driver-speedtest\ollama\ollama.exe" serve
```

`OLLAMA_KEEP_ALIVE=-1` keeps the loaded model until it is unloaded, or until Ollama itself exits. Before playing a game, unload it from the same copy:

```powershell
$env:OLLAMA_HOST='127.0.0.1:11434'; & "$env:LOCALAPPDATA\driver-speedtest\ollama\ollama.exe" stop qwen3.5:4b
```

## Batches

**Batch 1**, no control of the PC: task 0, then tasks 1, 2, 3 and 6. Then one real check that the brain loads Qwen3.5 through Ollama and reports ready.

**Batch 2**, no control of the PC: the batch 1 fixes, then tasks 4, 5, 7, 8, 9, 10, 11 and 12. Use the fake driver and a fake window reader. Write the real ones too, but do not run them.

**Batch 3**, after a separate OK, controls Notepad and the real Cua Driver:
- Measure Cua Driver start time
- Start the driver while Notepad opens
- Prove the driver, or the body's own check, refuses a second test Notepad window
- Real Notepad: matching editor, changed window, tab in an existing window, `check_note` against the real file and window, stop ends the real driver, real reader 500 ms limit
- One real groceries command on this PC

Later batches wait for a separate OK.

## Repair history, 2 January 2027

Batch 2 landed a desktop body that still could not be trusted on this PC. Production defaults returned the approved Notepad package, publisher and `Notepad.exe` from code, opened `notepad.exe` by name, and treated window `0` as success. The reader took the first Notepad window, filled missing facts with defaults, and started PowerShell on the first read. The adapter ignored `isError`, had no call timeout, and left waiting calls hanging after the process died. Tests used an in-process fake, so they never proved that stop ends a real process. `stop()` did not cover a lost brain, expiry or close, and abort only set `AbortSignal`. Typing was one `typeText` call, not grouped `run_steps`. The crash record was never written, and leftover cleanup used no-op process lookup. The fact store never forgot finished actions. The skill saved the model's copy of the name and text, so capitals, numbers and symbols could change, and a name or text that was only filler still passed.

This repair batch fixes those faults. It does not finish Phase 0.5: the command window, timing split, 20 varied runs and the real groceries command are still open. Until a later OK, this PC may open test Notepad windows for reading only.

## Tasks

Each task touches at most five files, except task 0, which is a move, and except where the batch 2 fact and observe rules need more files. `pnpm-lock.yaml` changes with any install and is not counted. Every task ends with typecheck, lint and tests passing, then a commit. While working, run only the test files being changed. Batch 2 starts with one commit of the batch 1 fixes.

### 0. Body kit
- **Goal:** move the sim's client, clock, brain number, outbox and executor machine into `packages/body-kit`, used by the sim and later by the Windows body. Move those tests too. No behavior change. The client takes the body kind, capabilities and executor from the caller, so the sim can keep its own executor.
- **Files:** `packages/body-kit/**`, the sim files that now import it, `docs/state-machines.md`
- **Test:** the moved tests and the existing sim tests pass unchanged in meaning.
- **Depends on:** nothing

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
- **Goal:** one adapter in `apps/brain/src/models` calls Ollama through the Vercel AI SDK and `@ai-sdk/openai-compatible`, at `/v1`. It asks for JSON that matches the skill schema, with thinking off. The command is the user message. Zod checks the reply. At startup the brain loads the model and prints when it is ready. The 8 second limit starts after that. No other file imports those packages. Update `THIRD_PARTY.md` in this task.
- **Files:** `apps/brain/src/models/ollama.ts`, `apps/brain/test/ollama.test.ts`, `apps/brain/package.json`, `eslint.config.js`, `apps/brain/src/main.ts`. `THIRD_PARTY.md` is updated in this task because a test checks it.
- **Test:** with a local fake HTTP server, a good JSON reply is returned; a refused connection is reported as Ollama not running; a slow reply after ready hits the 8 second timeout; a non-local URL is refused; a reply that is not the schema is rejected by Zod. The test never starts the real Ollama.
- **Depends on:** 2

### 4. Cedar facts
- **Goal:** `decide()` receives string facts: package family, publisher, program, window, control type, control name, control class and effect. Effect comes from a fixed table in the brain. Each capability lists the facts it needs. A missing needed fact is blocked. Observe with sensor `app` or `window` is accepted only when its `actionId` was given to this body, on this connection, in a still-active run. Sim actions keep working with no facts.
- **Files:** `apps/brain/src/policy/cedar.ts`, `apps/brain/src/policy/decide.ts`, `apps/brain/src/actions/dispatcher.ts`, `apps/brain/src/facts.ts`, `apps/brain/src/server/server.ts`, `apps/brain/src/brain.ts`, `apps/brain/test/decide.test.ts`, `apps/brain/test/dispatcher.test.ts`, `apps/brain/test/facts.test.ts`, `apps/brain/test/messages.test.ts`
- **Test:** a desktop action with the facts that capability needs and a matching rule is safe; a missing needed fact is blocked; a skill that puts facts in its own arguments is refused; a sim action with no facts still follows the current rules; a body label cannot lower risk; observe from another body, another connection, a finished run or an unknown action is dropped; a flood of observe does not delay stop or a result.
- **Depends on:** 0

### 5. Reviewed permit
- **Goal:** add the Cedar permit for the note capabilities. Match package family, publisher and `Notepad.exe`. Do not put the versioned path in the policy. The control class is `RichEditD2DPT`. The window ID identifies the window. Any other package, publisher, program, window, type, name or class is blocked. `ask` stays refused. There is no `notepad-safe-list.json`.
- **Files:** `apps/brain/policies/default.cedar`, `apps/brain/test/decide.test.ts`
- **Test:** each approved tuple is safe; a changed package, publisher, class, type, name, program or window is blocked; an unnamed control is blocked; `desktop.unlisted` has no rule and is blocked.
- **Depends on:** 4

### 6. Strict skill JSON
- **Goal:** one Zod schema for the model reply. The system prompt holds the skill list. The user message holds the command. The name and text must match whole words, in order, in what the user typed. Either may come first. They must come from different parts of it, and neither may be the instruction itself. `"make a note"` alone is always "not sure". Text is at most 2,000 characters. Control characters are refused. The brain never builds a path.
- **Files:** `apps/brain/src/skills/note-schema.ts`, `apps/brain/test/note-schema.test.ts`
- **Test:** the groceries example parses; extra fields fail; `none` is accepted as unknown; the command is absent from the system prompt; a name or text missing from the typed command is "not sure"; over 2,000 characters fails; a control character fails.
- **Depends on:** 1

### 7. Skill runner
- **Goal:** the brain runs `make_note` as a sequence of dispatcher requests, one action per step. It sends only the name and text. The dispatcher adds approved facts from the body's `observe`. It never sends a raw `act` or a path. After `create_note` it waits up to 2 seconds for the `app` observe. After `open_note` it waits up to 2 seconds for the `window` observe. After save it requests `desktop.check_note`. A no, a missing observe, or a failed check ends the run. He never retypes. After a stop, leave the unfinished note and say where it is.
- **Files:** `apps/brain/src/skills/make-note.ts`, `apps/brain/test/make-note.test.ts`, `apps/brain/src/brain.ts`
- **Test:** with a fake body link, the steps are requested in order; facts used for Cedar come from `observe`, not from the skill; a refused step stops the rest; a check of no ends the run; a missing observe after 2 seconds ends the run; a result that arrives before the observe still works; a stop during the sequence sends no later step and reports the note path from the body; no request contains a path from the brain; type then save accepts a title that starts with `*` until save.
- **Depends on:** 2, 4, 6

### 8. Desktop executor machine
- **Goal:** the Windows body uses the body-kit executor machine. No second copy.
- **Files:** `apps/desktop/package.json`, `apps/desktop/src/executor.ts`, `apps/desktop/test/executor.test.ts`
- **Test:** the desktop executor uses the shared machine; work finishing during a stop, a new action during a stop, and expiry while queued or running still hold.
- **Depends on:** 0

### 9. Notes folder and crash record
- **Goal:** read `NOTE_DIR` in the Windows body, default `%USERPROFILE%\Socket Test Notes`. Make the path from the note name. Refuse unsafe Windows names and any name that leaves the folder. Never overwrite a file. Keep a crash record of action IDs, the driver process ID, program and start time. The record never contains typed text. It is deleted once the work has ended. On start, leftover driver work is ended only after those three match, and before `hello`.
- **Files:** `apps/desktop/src/note-path.ts`, `apps/desktop/src/crash-record.ts`, `apps/desktop/test/note-path.test.ts`, `apps/desktop/test/crash-record.test.ts`, `apps/desktop/src/config.ts`
- **Test:** path escape fails; `CON`, `NUL`, a trailing dot and a trailing space fail; an existing file fails and is unchanged; the record holds no note text; a leftover with a different start time is not ended; leftovers that match are cleared on start.
- **Depends on:** 8

### 10. Cua Driver adapter and fake driver
- **Goal:** one adapter starts Cua Driver 0.90.0 as its own process, bounded mode, telemetry off. The adapter takes its one allowed window when it starts. Starting it without a window is an error. A stop ends that process. Tests use a fake driver with the same interface. The adapter is imported only by the Windows body. Batch 2 writes the real adapter and does not run it. Driver start time and the second-window proof wait for batch 3.
- **Files:** `apps/desktop/src/driver.ts`, `apps/desktop/src/fake-driver.ts`, `apps/desktop/test/driver.test.ts`, `eslint.config.js`
- **Test:** starting without a window is an error; ending it marks it gone; a missing executable is a clear error; lint fails if any file outside the adapter imports it.
- **Depends on:** 8

### 11. Body recheck, reader and check_note
- **Goal:** one long-running reader supplies window facts. Stop never waits for it. No answer in 500 ms refuses the step. Just before acting, and before each group, the body compares the approved facts with the live window ID, package family, publisher, program folder, control type and control class. The title is an extra check and may start with `*` until save. `desktop.check_note` compares the file and the window with the expected text, may re-read for up to 2 seconds, and returns only yes or no. If the note opens as a tab in an existing window, refuse and explain the Notepad setting. Batch 2 writes the real reader and tests only the fake reader.
- **Files:** `apps/desktop/src/capabilities.ts`, `apps/desktop/src/executor.ts`, `apps/desktop/src/reader.ts`, `apps/desktop/src/fake-reader.ts`, `apps/desktop/test/executor.test.ts`, `apps/desktop/test/reader.test.ts`
- **Test:** a matching editor is typed into; a changed window ID, type, class, package or publisher is refused; type then save succeeds when the title starts with `*` until save; a slow reader refuses the step and does not delay stop; `check_note` returns yes or no and never the text; a tab in an existing window is refused; an expired action does not type; a stop ends the driver before the `stopped` result.
- **Depends on:** 5, 9, 10

### 12. Desktop body client
- **Goal:** connect with the body-kit client. The body ID is `desktop`. Kind is `desktop`. When `create_note` runs, send `observe` with sensor `app`. After opening a window, send `observe` with sensor `window`. Each observe carries the `actionId` of the action that caused it. Observe never delays stop or a result.
- **Files:** `apps/desktop/src/client.ts`, `apps/desktop/src/main.ts`, `apps/desktop/test/client.test.ts`, `packages/body-kit/src/client.ts`, `packages/body-kit/src/outbox.ts`, `packages/body-kit/src/index.ts`, `packages/body-kit/test/outbox.test.ts`
- **Test:** refuses actions before the first clock measurement; refuses a lower brain number; stops itself before telling the brain; does not say `hello` until old work has ended; `observe` carries the facts the body saw and the causing `actionId`; a flood of observe does not delay stop or a result.
- **Depends on:** 0, 11

### 13. Brain command window
- **Goal:** `pnpm brain` reads commands from its own window when a real terminal is present. The window says that two Esc presses within 500 ms stop him only while this window is active. Ctrl+C closes cleanly. Arrow keys and pasted text never count as Esc. Without a real terminal, the brain runs as it does today. The Windows body is started separately.
- **Files:** `apps/brain/src/command-window.ts`, `apps/brain/src/main.ts`, `apps/brain/test/command-window.test.ts`, `package.json`
- **Test:** a typed line reaches the skill; the ready line appears only after the model load; two Esc presses within 500 ms stop only while the window is active; one Esc does not; arrows and paste do not; Ctrl+C closes cleanly; without a terminal the brain still listens; the printed name comes from `persona.yaml`.
- **Depends on:** 3, 7, 12

### 14. Covered failures
- **Goal:** one test file for the failure table above, using the fake model and the fake driver.
- **Files:** `apps/brain/test/command-failures.test.ts`, `apps/desktop/test/body-failures.test.ts`
- **Test:** each row of the failure table.
- **Depends on:** 13

### 15. Command time split
- **Goal:** measure model, permission checks and typing, print the split, and print it again for a command right after a stop. Print the driver start time.
- **Files:** `apps/brain/src/skills/make-note.ts`, `apps/brain/src/command-window.ts`, `apps/brain/test/timing.test.ts`
- **Test:** a fake model delay appears in the model time; Cedar time is counted separately; a stop then a second command prints both splits.
- **Depends on:** 14

### 16. Twenty varied runs
- **Goal:** `evals/` holds 20 commands with different wording, window sizes, starting states and data. Identical repeats do not count. A local runner uses the real model and the real driver, checks with `desktop.check_note`, and writes the score. At least 19 of 20 must pass. Evals may open their own second Notepad window.
- **Files:** `evals/make-note.json`, `evals/run-make-note.ts`, `package.json`
- **Test:** each case records pass or fail from the body's yes or no; `pnpm test` does not run this file.
- **Depends on:** 15

### 17. End-to-end done-when lines
- **Goal:** automated tests for each Phase 0.5 "done when" line that can run with fakes, plus one local real-PC run of the groceries command.
- **Files:** `apps/brain/test/phase05-e2e.test.ts`, `apps/desktop/test/harness.ts`
- **Test:** a typed command produces a verified note; an unlisted step is refused and logged; a stop partway through leaves no later typing.
- **Depends on:** 16

Use the stronger model for tasks 4, 5, 7, 11 and 14, because they are safety code. After the last task, run the review prompt from PLAN.md against the Phase 0 tag.

## Dependencies

All pinned exactly. None of these are in the repo yet. Approved with this plan.

- `ai` 7.1.23 (Apache-2.0): Vercel AI SDK. Job: one model-call library, as PLAN.md already chose. Why no current dependency covers it: the repo has no model client.
- `@ai-sdk/openai-compatible` 3.0.112 (Apache-2.0): Job: reach Ollama through its OpenAI-compatible API. Why no current dependency covers it: `ai` alone does not speak to Ollama.

These stay outside npm, and nothing new is installed:

- Ollama 0.40.26, already on this PC under the earlier speed-test folder, with `qwen3.5:4b` already downloaded.
- Cua Driver 0.90.0, already on this PC at the earlier speed-test path. MIT.

## Decisions

These are settled.

1. **Notes folder:** Windows body setting `NOTE_DIR`, default `%USERPROFILE%\Socket Test Notes`. The brain sends only the name and text.
2. **Ollama:** existing 0.40.26 copy, start command above, `127.0.0.1` only. Load at brain startup. The 8 second limit starts after ready. Keep the model loaded with `OLLAMA_KEEP_ALIVE=-1`. Unload it with `ollama stop` before a game.
3. **JSON path:** OpenAI-compatible address.
4. **Protocol:** leave `packages/protocol` unchanged. Facts travel in the existing `observe` message and in `act` args. Paths never travel from the brain.
5. **Brain window:** the brain process console, when a real terminal is present. Two Esc presses within 500 ms stop him only while that window is active.
6. **Cua Driver path:** `CUA_DRIVER`, defaulting to the existing 0.90.0 executable from the speed test.
7. **Existing file:** refuse and leave it unchanged.
8. **Unknown request:** say so and do nothing.
9. **Who creates the file:** the Windows body, as its own Cedar-checked action.
10. **Evals:** the 20 varied runs stay out of `pnpm test`.
11. **Cedar facts:** package family, publisher, program, window, control type, control name and control class, supplied by the body. Effect comes from a fixed table in the brain.
12. **Control class:** `RichEditD2DPT`.
13. **After a stop:** keep the model loaded. Leave the unfinished note and say where it is.
14. **Timing marks:** model under 2 seconds after ready, permission checks under 50 ms, typing and verify under 1 second for the groceries example, including the command right after a stop.
15. **Windows body:** `apps/desktop`, as PLAN.md says.
16. **Not sure:** if the name or text was not in what the user typed as whole words, in order, from different parts, or if either is the instruction itself, or if the command is only `make a note`, say so and do nothing.
17. **Observe binding:** the body sends `actionId`, not a run ID. The brain accepts observe only for that action on this body, this connection, in a still-active run.
18. **Window identity:** the window ID identifies the window. The title is an extra check and may start with `*` while unsaved.
19. **Driver window:** the adapter takes its one allowed window at start. Starting without a window is an error.
