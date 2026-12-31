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

Added in task 15.

## Sim executor

Added in task 21.
