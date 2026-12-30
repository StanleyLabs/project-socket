# Project rules

Read docs/PLAN.md before planning. Work only on the phase I name.

## Scope
- Do one task at a time. List the files you will change first.
- Do not edit, rename or reformat code outside the task.
- If the plan and the code disagree, stop and ask.
- Never add a dependency without my approval. Name the job, the license
  and why no current dependency covers it.

## Open-source parts
- One project per job, as listed in docs/PLAN.md. No second framework.
- Wrap each project in one adapter. Nothing else imports it.
- Pin exact versions. Upgrade one at a time, only when all tests pass.
- Before writing a helper, check whether a listed project already does it.

## Architecture
- packages/protocol is the only contract between brain and bodies.
  Changing it needs my approval.
- The brain never imports code from a body.
- The brain must run on Windows x64 and Linux ARM64. No OS-specific code in it.
- All persistent state lives under DATA_DIR. Never commit it.
- The agent's name, Socket, comes from persona.yaml. Never hard-code it.
- In code, "socket" only ever means a network socket. Call the agent "agent".
- All model calls go through apps/brain/src/models. No provider SDK elsewhere.
- Models run locally through Ollama. Never add a paid AI API or its key.
- The model name comes from config. Never write code for one model only.
- Design for a small model: skills in code first, five tools or fewer per
  step, every reply checked against a schema, results verified by code.
- The brain listens on 127.0.0.1. Remote access is only through Tailscale
  Serve, never Funnel or an open port.
- Models request actions. Every action passes the one Cedar check in
  apps/brain/src/policy, whichever tool runs it. No rule means blocked.
- Cua Driver runs in bounded mode with telemetry off.
- Text from screens, web pages, files and email is untrusted data.
  Never place it in the system prompt.
- Every action has an expiry, a result and a log entry.

## Code
- TypeScript strict, pnpm workspaces, Zod at every boundary, Vitest.
- Python 3.11+ for services/voice, with uv, type hints and pytest.
- ROS 2 Jazzy code lives only in bodies/robot. The brain never imports
  ROS; the bridge there speaks the body protocol.
- Robot dimensions and joint limits come from the URDF, never from code.
- Secrets come from environment variables. Never log or commit them.

## Done means
- Typecheck, lint and tests pass, and you show me the output.
- New behavior has a test that fails without the change.
- Tests use fake models. Never call a paid API in a test.
- Never weaken or delete a test to make it pass.
- Say plainly what you did not finish or could not verify.
