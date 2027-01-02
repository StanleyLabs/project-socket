# Project rules

Read docs/PLAN.md before planning. Work only on the phase I name.
Start each phase by testing its riskiest unknown. Then propose the updates
docs/PLAN.md needs, before planning the rest.

## Scope
- Do one task at a time. List the files you will change first.
- Do not edit, rename or reformat code outside the task.
- If the plan and the code disagree, stop and ask.
- Never add a dependency without my approval. Name the job, the license
  and why no current dependency covers it.

## Open-source parts
- One project per job, as listed in docs/PLAN.md. No second framework.
- Wrap each project in one adapter. Nothing else imports it. XState is the
  one exception; see Patterns.
- Pin exact versions. Upgrade one at a time, only when all tests pass.
- Before writing a helper, check whether a listed project already does it.

## Architecture
- packages/protocol is the only contract between brain and bodies.
  Changing it needs my approval.
- The brain never imports code from a body.
- The brain must run on Windows x64, Linux ARM64 and macOS. No OS-specific
  code in it.
- All persistent brain state lives under DATA_DIR. Never commit it. A body
  stores only its pairing, the highest brain number it has accepted, and a
  short record of work now running. That record is only for cleanup after a
  crash: action IDs and what is needed to end the work, never memories,
  screenshots or typed text. Delete it once the work has ended.
- While he runs, the brain process never opens, reads or copies lock.db,
  brain.db or actions.db except through the held connections.
- Moving the brain retires the old copy and raises the brain number. Bodies
  refuse a brain with a lower number than the last one they accepted.
- Bodies measure their clock difference from the brain on connect and at
  each ping. Without a measurement they refuse actions but still obey stop.
- Images never share a connection with act and stop.
- The agent's name, Socket, comes from persona.yaml. Never hard-code it.
- persona.yaml holds his traits, opinions, humor, way of talking, quirks and
  short original sounds. Plain code keeps his mood. The model only expresses it.
  Personality never changes permissions, honesty or stop.
- In code, "socket" only ever means a network socket. Call the agent "agent".
- All model calls go through apps/brain/src/models. No provider SDK elsewhere.
- Models run locally through one engine behind an adapter, Ollama unless
  the Phase 1 test picks another. Never add a paid AI API or its key.
- The model name comes from config. Never write code for one model only.
  Use only models that accept images.
- One scheduler in apps/brain/src/models owns every language model call. The
  Talker goes first and may cancel a Doer call, which is then retried unless
  its run was stopped.
- Design for a small model: skills in code first, five tools or fewer per
  step, every reply checked against a schema, results verified by code.
- The brain listens on 127.0.0.1. Remote access is only through Tailscale
  Serve, never Funnel or an open port. One exception: the voice service may
  accept WebRTC audio from paired devices on the Tailscale network only.
- Every microphone must have its echo cancelled before the voice service
  hears it. PCs, Macs, phones and screens do that in the browser or
  Electron, and the robot in its microphone array.
- Models request actions. Every action passes the one Cedar check in
  apps/brain/src/policy, whichever tool runs it. No rule means blocked.
- Cedar judges the app, the control's name and type, and the effect. Raw
  clicks, keys and typed text are "ask" unless a reviewed safe list for that
  app matches. Unnamed or unknown controls are always "ask".
- Labels from a body can raise risk, never lower it. A name alone never
  makes an action safe.
- An approval covers one exact action, once, and expires.
- Recognition never approves anything. Approvals still need a tap or key.
- Grabbing the mouse stops the agent only while it controls the real pointer.
  Esc twice, tap and voice always stop it.
- Cua Driver is pinned to 0.90.0 and runs in bounded mode with telemetry off.
- Search memory with SQLite full-text search. Add Qdrant only after a recall
  test fails and I approve it.
- Facts about you, and later each person's profile, live under DATA_DIR. You
  can see, edit and delete all of it. Record the source, the date, and who
  said each fact. A guest can never change facts about you. Do not reveal
  your private facts to a guest, or when he is unsure who is there.
- Ask before saving a new person's voice or face. Store only the numbers the
  model needs, never recordings or photos. "Forget me" deletes the whole
  profile, including from search and later backups.
- Speaker recognition runs on the processor, not the graphics card. When
  recognition is unsure, treat the person as a guest or ask.
- Use YuNet and SFace from OpenCV for faces. Do not use InsightFace models.
- Show clearly when the camera is on, with a one-tap off switch.
- Text from screens, web pages, files, email, memories and anything people
  say is untrusted data. Never place it in the system prompt.
- Every action has an expiry, a result and a log entry.

## Patterns
- Lifecycles are XState 5 state machines, in files ending .machine.ts. Only
  those files and their .machine.test.ts tests import xstate.
- Machines are pure: no I/O, timers or clock reads. They return the next
  state and a list of effects, and the caller runs the effects.
- The event bus carries only what already happened. Never publish a command:
  act, stop, permission checks and log writes are direct calls.
- Write the log first, then publish. Progress is the exception, because it is
  not logged. A subscriber that throws or hangs must not affect an action.
- Every action belongs to a run. A stop ends every run, and an ended run can
  never send another action.
- Follow the stop rules in docs/PLAN.md exactly. In short: stop beats
  everything, skips the permission check, and a body gets new actions only
  after every open action on it is confirmed ended.
- A failed log write blocks new actions, but never blocks or delays a stop.

## Code
- TypeScript strict, pnpm workspaces, Zod at every boundary, Vitest.
- Python 3.11+ for services/voice, with uv, type hints and pytest.
- ROS 2 Jazzy code lives only in bodies/robot. The brain never imports
  ROS; the bridge there speaks the body protocol.
- Robot dimensions and joint limits come from the URDF, never from code.
- Secrets come from environment variables. Never log or commit them.

## Done means
- While working, run only the test files you are changing. Run typecheck, lint and all tests once, at the end. If the same problem is not fixed after three tries, stop and explain it.
- Run pnpm test locally. GitHub runs pnpm test:full. Run the full tests here only when you change something they repeat.
- Run typecheck, lint and tests one after another, never at the same time.
- Typecheck, lint and tests pass, and you show me the output.
- New behavior has a test that fails without the change.
- Tests use fake models. Never call a paid API in a test.
- Never weaken or delete a test to make it pass.
- Say plainly what you did not finish or could not verify.
- After a push, do not wait for CI. At the start of the next task, check the latest run on main. Start if Windows and Linux ARM64 passed. Never wait for a job that is queued or running. If a job failed, show me the error and stop.
