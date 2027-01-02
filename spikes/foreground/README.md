# Foreground throwaway

This spike takes the real mouse and keyboard. It does not change product code.

On Windows it uses Notepad. On macOS it uses TextEdit.

## Run

From the repository root:

```text
node spikes/foreground/run.ts
```

Leave the keyboard and mouse alone except during a stop test. Any real key, click, or mouse move beyond a nudge stops him. One Esc is enough.

`--skip-human` runs only the parts that do not need you. `--self-check` kills the watcher and the test while he types. `--stop-trial NAME` runs one live stop.

On this PC, Cua Driver 0.90.0 is already at:

```text
%LOCALAPPDATA%\driver-speedtest\cua\cua-driver-rs-0.90.0-windows-x86_64-cli\cua-driver.exe
```

## MacBook: install Cua Driver 0.90.0 exactly

The public installer currently ships 0.91.1. Pin 0.90.0. Do not run `cua-driver update` or `cua-driver update --apply`.

```bash
export CUA_DRIVER_RS_VERSION=0.90.0
/bin/bash -c "$(curl -fsSL https://cua.ai/driver/install.sh)"
cua-driver --version
```

Expect `cua-driver 0.90.0`.

Turn automatic update checks off, and leave telemetry off:

```bash
cua-driver telemetry disable
export CUA_DRIVER_RS_TELEMETRY_ENABLED=false
export CUA_TELEMETRY=0
export CUA_DRIVER_RS_UPDATE_CHECK=false
```

If a daemon is running, also persist the update check off:

```bash
cua-driver serve
cua-driver config set update_check_enabled false
```

The spike looks for `/Applications/CuaDriver.app/Contents/MacOS/cua-driver`. Override with `CUA_DRIVER` if needed.

macOS will ask you to allow these for **CuaDriver**:

1. **Accessibility.** Needed to read windows and to send input. System Settings → Privacy & Security → Accessibility.
2. **Screen Recording** (Screen & System Audio Recording). Needed if a screenshot is taken. System Settings → Privacy & Security → Screen & System Audio Recording.

The helper’s own event tap also needs **Accessibility**. If the tap fails, macOS may also ask for **Input Monitoring**. Allow CuaDriver, Terminal, or the app that launched `swift`, whichever the prompt names.

Grant with:

```bash
cua-driver permissions grant
cua-driver permissions status --json
```

Expect `accessibility: true`. After a grant change, quit and reopen the responsible app.

Then, from the pulled repository:

```bash
node spikes/foreground/run.ts
```

The Mac needs Node 24, the same as this repository. The throwaway does not need the model.
