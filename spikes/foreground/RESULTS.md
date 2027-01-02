# Foreground throwaway results

PC, Windows, Cua Driver 0.90.0, 2 Jan 2027. Product code was not changed.

## Typing method

`type_text`, paced `type_text`, and desktop `type_text` all wrote `Hello $5, it's café 😀` through accessibility. They sent 0 injected keys.

`press_key` sent real keys (`global_input`, 45 injected keys) and landed the same string, including capitals, `$5`, an apostrophe, `é`, and an emoji.

Chosen method: **`press_key`**.

On this rerun each key probe took about 5.5–6.1 s, including watcher and stop-sign startup.

## Saves

10 of 10 passed. Each note typed `Milk and eggs from the shop.` with `press_key`, saved with Ctrl+S, and matched on disk.

Driver save answer, every time: `Sent, effect not verified: pressed ctrl+s` in the foreground, route `global_input`. The file on disk is the check.

## Speed by group size

Sentence: `Milk and eggs from the shop.` Group size 8 is the starting point.

| Group size | Time | Text matched | About one second |
| --- | --- | --- | --- |
| 8 | 3921 ms | yes | no |
| 16 | 3843 ms | yes | no |
| 32 | 3861 ms | yes | no |

Group size barely changed the time. Keep 8. The earlier run, before the stop rewrite, was 256 / 258 / 235 ms. Those faster numbers are from the old typing path.

## Interrupts

10 of 10. A decoy window opened at a random cut. No characters landed in the decoy. The driver did not pull Notepad back.

| # | Cut | Extra in decoy | Pulled back | Stop ms | Chars after |
| --- | --- | --- | --- | --- | --- |
| 1 | 65 | 0 | no | 13 | 0 |
| 2 | 20 | 0 | no | 9 | 0 |
| 3 | 85 | 0 | no | 9 | 0 |
| 4 | 68 | 0 | no | 30 | 0 |
| 5 | 57 | 0 | no | 8 | 0 |
| 6 | 47 | 0 | no | 9 | 0 |
| 7 | 51 | 0 | no | 9 | 0 |
| 8 | 73 | 0 | no | 13 | 0 |
| 9 | 112 | 0 | no | not recorded | 0 |
| 10 | 32 | 0 | no | 16 | 0 |

## Autocorrect

Typed `recieve `. Notepad changed it to `receive `. Autocorrect is on.

## Self-check

Killing the watcher while he typed ended the driver. The note held `the agen`.

Killing the test while he typed ended driver 21072.

## Live stops

One stop rule: any real key, including Esc, any real click, a real mouse move beyond a nudge, or a front-window change. One Esc is enough.

Stop time is from the input to the driver's real exit. Characters after are those that arrived after the stop.

| Trial | Stop ms | Chars after | Why |
| --- | --- | --- | --- |
| Esc 1 | 17 | 0 | input |
| Esc 2 | 15 | 0 | input |
| Esc 3 | 16 | 0 | input |
| Esc 4 | 17 | 0 | input |
| Esc 5 | 17 | 0 | input |
| Letter 1 | 15 | 0 | input |
| Letter 2 | 17 | 0 | input |
| Letter 3 | 16 | 0 | input |
| Mouse move 1 | 36 | 0 | input |
| Mouse move 2 | 26 | 0 | input |
| Mouse move 3 | 23 | 0 | input |
| Click another window 1 | 27 | 0 | input |
| Click another window 2 | 31 | 0 | input |
| Click another window 3 | 26 | 0 | input |

All 14 counted trials passed. One letter-key attempt did not count: no key was pressed, and he typed the whole note.

## Invalid old results

The first takeover result, 541 ms, is invalid.

The first Esc results, including 522 ms, are invalid. Esc did not stop him then.

A later Esc trial that stopped with an empty note and `why: front` did not count. That was a false front-window event from the stop sign.

## Not done here

The Mac throwaway was not run.
