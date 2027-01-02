// Long-running Windows UI Automation reader. Stop never waits for a read.
import { spawn, type ChildProcess } from 'node:child_process';
import type { LiveFacts, Reader } from './fake-reader.ts';

export type { LiveFacts, Reader };

const SCRIPT = `
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
$ErrorActionPreference = 'Stop'
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line -or $line -eq 'stop') { break }
  try {
    $root = [System.Windows.Automation.AutomationElement]::RootElement
    $wins = $root.FindAll([System.Windows.Automation.TreeScope]::Children, [System.Windows.Automation.Condition]::TrueCondition)
    $found = $null
    foreach ($w in $wins) {
      if ($w.Current.ClassName -eq 'Notepad') { $found = $w; break }
    }
    if ($null -eq $found) { [Console]::Out.WriteLine('{"ok":false}'); continue }
    $edit = $found.FindFirst([System.Windows.Automation.TreeScope]::Descendants, (New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ClassNameProperty, 'RichEditD2DPT')))
    $text = ''
    if ($null -ne $edit) {
      try { $text = $edit.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).Current.Value } catch { $text = $edit.Current.Name }
    }
    $out = @{
      ok = $true
      pid = $found.Current.ProcessId
      window = [string]$found.Current.NativeWindowHandle
      windowClass = $found.Current.ClassName
      windowTitle = $found.Current.Name
      controlType = $(if ($null -ne $edit) { $edit.Current.ControlType.ProgrammaticName } else { '' })
      controlName = $(if ($null -ne $edit) { $edit.Current.Name } else { '' })
      controlClass = $(if ($null -ne $edit) { $edit.Current.ClassName } else { '' })
      text = $text
    }
    [Console]::Out.WriteLine(($out | ConvertTo-Json -Compress))
  } catch {
    [Console]::Out.WriteLine('{"ok":false}')
  }
}
`;

export function createReader(): Reader {
  let child: ChildProcess | undefined;
  let buffer = '';
  let pending: ((line: string) => void) | undefined;

  const ensure = () => {
    if (child) return;
    child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', SCRIPT], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    child.stdout?.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      const newline = buffer.indexOf('\n');
      if (newline < 0) return;
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      pending?.(line);
      pending = undefined;
    });
  };

  return {
    async read(timeoutMs) {
      ensure();
      const line = await new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => {
          pending = undefined;
          reject(new Error('The reader did not answer in 500 ms.'));
        }, timeoutMs);
        pending = (value) => {
          clearTimeout(timer);
          resolve(value);
        };
        child?.stdin?.write('read\n');
      });
      const parsed = JSON.parse(line) as Partial<LiveFacts> & { ok?: boolean };
      if (!parsed.ok) throw new Error('The reader could not see the Notepad window.');
      return {
        pid: Number(parsed.pid ?? 0),
        window: String(parsed.window ?? ''),
        windowClass: String(parsed.windowClass ?? ''),
        windowTitle: String(parsed.windowTitle ?? ''),
        controlType: String(parsed.controlType ?? ''),
        controlName: String(parsed.controlName ?? ''),
        controlClass: String(parsed.controlClass ?? ''),
        packageFamily: String(parsed.packageFamily ?? ''),
        publisher: String(parsed.publisher ?? ''),
        program: String(parsed.program ?? 'Notepad.exe'),
        programPath: String(parsed.programPath ?? ''),
        text: String(parsed.text ?? ''),
      };
    },
    stop() {
      const current = child;
      child = undefined;
      pending = undefined;
      if (!current) return;
      try {
        current.stdin?.write('stop\n');
      } catch {
        // The process may already be gone.
      }
      current.kill();
    },
  };
}
