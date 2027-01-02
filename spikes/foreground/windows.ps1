# Windows helper for the foreground throwaway. Reads windows, opens notes,
# watches real input, and never stores which keys the person pressed.
param(
  [Parameter(Position = 0)][string]$Mode = 'serve',
  [Parameter(Position = 1)][string]$Arg1 = '',
  [Parameter(Position = 2)][string]$Arg2 = '',
  [Parameter(Position = 3)][string]$Arg3 = ''
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
Add-Type -AssemblyName System.Web.Extensions
Add-Type -AssemblyName System.Windows.Forms

$refs = @(
  'UIAutomationClient', 'UIAutomationTypes', 'WindowsBase',
  'System.Web.Extensions', 'System.Core', 'System.Windows.Forms', 'System.Drawing'
)

Add-Type -ReferencedAssemblies $refs -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Automation;
using System.Windows.Forms;
using System.Web.Script.Serialization;

public static class FgWin {
  public delegate IntPtr HookProc(int nCode, IntPtr wParam, IntPtr lParam);
  public delegate void WinEventProc(IntPtr hWinEventHook, uint eventType, IntPtr hwnd, int idObject, int idChild, uint dwEventThread, uint dwmsEventTime);

  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int c);
  [DllImport("user32.dll")] static extern bool BringWindowToTop(IntPtr h);
  [DllImport("user32.dll")] static extern bool AttachThreadInput(uint a, uint b, bool f);
  [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] static extern bool AllowSetForegroundWindow(int pid);
  [DllImport("user32.dll")] static extern short GetAsyncKeyState(int v);
  [DllImport("user32.dll")] static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
  [DllImport("user32.dll")] static extern void mouse_event(uint flags, uint dx, uint dy, uint data, UIntPtr extra);
  [DllImport("user32.dll")] static extern IntPtr SetWindowsHookEx(int id, HookProc fn, IntPtr mod, uint thread);
  [DllImport("user32.dll")] static extern bool UnhookWindowsHookEx(IntPtr hook);
  [DllImport("user32.dll")] static extern IntPtr CallNextHookEx(IntPtr hook, int nCode, IntPtr wParam, IntPtr lParam);
  [DllImport("kernel32.dll")] static extern IntPtr GetModuleHandle(string name);
  [DllImport("user32.dll")] static extern IntPtr SetWinEventHook(uint min, uint max, IntPtr lib, WinEventProc cb, uint pid, uint thread, uint flags);
  [DllImport("user32.dll")] static extern bool UnhookWinEvent(IntPtr hook);
  [DllImport("user32.dll")] static extern bool GetCursorPos(out POINT pt);
  [DllImport("user32.dll")] static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] static extern bool IsWindow(IntPtr h);

  const int WH_KEYBOARD_LL = 13;
  const int WH_MOUSE_LL = 14;
  const int WM_KEYDOWN = 0x0100;
  const int WM_SYSKEYDOWN = 0x0104;
  const int WM_MOUSEMOVE = 0x0200;
  const int WM_LBUTTONDOWN = 0x0201;
  const int WM_RBUTTONDOWN = 0x0204;
  const int WM_MBUTTONDOWN = 0x0207;
  const uint LLKHF_INJECTED = 0x10;
  const uint LLMHF_INJECTED = 0x01;
  const uint KEYUP = 2;
  const uint MOUSEEVENTF_LEFTUP = 0x0004;
  const uint MOUSEEVENTF_RIGHTUP = 0x0010;
  const uint MOUSEEVENTF_MIDDLEUP = 0x0040;
  const uint EVENT_SYSTEM_FOREGROUND = 3;
  const uint WINEVENT_OUTOFCONTEXT = 0;
  const uint WM_CLOSE = 0x0010;
  const int NUDGE_PX = 8;

  [StructLayout(LayoutKind.Sequential)] struct POINT { public int X; public int Y; }
  [StructLayout(LayoutKind.Sequential)] struct KBDLLHOOKSTRUCT {
    public uint vkCode; public uint scanCode; public uint flags; public uint time; public UIntPtr extra;
  }
  [StructLayout(LayoutKind.Sequential)] struct MSLLHOOKSTRUCT {
    public POINT pt; public uint mouseData; public uint flags; public uint time; public UIntPtr extra;
  }

  static readonly JavaScriptSerializer Json = new JavaScriptSerializer();
  static StreamWriter Out;
  static HookProc kbKeep;
  static HookProc msKeep;
  static WinEventProc frontKeep;
  static IntPtr kbHook;
  static IntPtr msHook;
  static IntPtr frontHook;
  static POINT startPt;
  static bool haveStart;
  static bool reportedMove;
  static long watchHwnd;
  static int injectedKeys;
  static Form decoyForm;
  static TextBox decoyBox;
  static Form signForm;
  static int driverPid;
  static int parentPid;
  static int stopOnce;
  static System.Windows.Forms.Timer beat;

  static void Emit(object o) {
    lock (Json) {
      Out.WriteLine(Json.Serialize(o));
      Out.Flush();
    }
  }

  static Dictionary<string, object> D(params object[] kv) {
    var d = new Dictionary<string, object>();
    for (int i = 0; i < kv.Length; i += 2) d[(string)kv[i]] = kv[i + 1];
    return d;
  }

  static string Title(IntPtr h) {
    var s = new StringBuilder(512);
    GetWindowText(h, s, 512);
    return s.ToString();
  }

  static uint PidOf(IntPtr h) {
    uint pid;
    GetWindowThreadProcessId(h, out pid);
    return pid;
  }

  static string ProgramOf(uint pid) {
    try { return Path.GetFileName(Process.GetProcessById((int)pid).MainModule.FileName); }
    catch { return ""; }
  }

  public static Dictionary<string, object> Front() {
    IntPtr h = GetForegroundWindow();
    if (h == IntPtr.Zero) return D("ok", false);
    uint pid = PidOf(h);
    return D("ok", true, "hwnd", h.ToInt64(), "pid", (int)pid, "title", Title(h), "program", ProgramOf(pid));
  }

  public static Dictionary<string, object> Focus() {
    try {
      var el = AutomationElement.FocusedElement;
      if (el == null) return D("ok", false);
      bool password = false;
      try { password = el.Current.IsPassword; } catch { }
      return D(
        "ok", true,
        "name", el.Current.Name ?? "",
        "type", el.Current.ControlType.ProgrammaticName ?? "",
        "class", el.Current.ClassName ?? "",
        "password", password,
        "pid", el.Current.ProcessId
      );
    } catch (Exception e) {
      return D("ok", false, "error", e.Message);
    }
  }

  public static string ReadText(long hwnd) {
    var root = AutomationElement.FromHandle(new IntPtr(hwnd));
    var edit = root.FindFirst(TreeScope.Descendants, new PropertyCondition(AutomationElement.ClassNameProperty, "RichEditD2DPT"));
    if (edit == null) {
      edit = root.FindFirst(TreeScope.Descendants, new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Document));
    }
    if (edit == null) return "";
    try { return edit.GetCurrentPattern(ValuePattern.Pattern) as ValuePattern != null
      ? ((ValuePattern)edit.GetCurrentPattern(ValuePattern.Pattern)).Current.Value
      : edit.Current.Name; }
    catch { return edit.Current.Name ?? ""; }
  }

  public static Dictionary<string, object> FindWindow(string titlePart) {
    Dictionary<string, object> found = null;
    var root = AutomationElement.RootElement;
    var wins = root.FindAll(TreeScope.Children, Condition.TrueCondition);
    foreach (AutomationElement w in wins) {
      string title = "";
      try { title = w.Current.Name ?? ""; } catch { continue; }
      if (title.IndexOf(titlePart, StringComparison.OrdinalIgnoreCase) < 0) continue;
      found = D("ok", true, "hwnd", w.Current.NativeWindowHandle, "pid", w.Current.ProcessId, "title", title);
      break;
    }
    return found ?? D("ok", false);
  }

  public static bool FocusWindow(long hwnd) {
    IntPtr h = new IntPtr(hwnd);
    AllowSetForegroundWindow(-1);
    ShowWindow(h, 9);
    uint unused;
    uint other = GetWindowThreadProcessId(GetForegroundWindow(), out unused);
    uint self = GetCurrentThreadId();
    if (other != 0 && other != self) AttachThreadInput(self, other, true);
    BringWindowToTop(h);
    bool ok = SetForegroundWindow(h);
    if (other != 0 && other != self) AttachThreadInput(self, other, false);
    return ok || GetForegroundWindow() == h;
  }

  public static Dictionary<string, object> Held() {
    var names = new List<string>();
    int other = 0;
    if (Down(0x10) || Down(0xA0) || Down(0xA1)) names.Add("Shift");
    if (Down(0x11) || Down(0xA2) || Down(0xA3)) names.Add("Ctrl");
    if (Down(0x12) || Down(0xA4) || Down(0xA5)) names.Add("Alt");
    if (Down(0x5B) || Down(0x5C)) names.Add("Win");
    if (Down(0x01)) names.Add("Left mouse");
    if (Down(0x02)) names.Add("Right mouse");
    if (Down(0x04)) names.Add("Middle mouse");
    for (int vk = 8; vk <= 254; vk++) {
      if (vk == 0x10 || vk == 0xA0 || vk == 0xA1) continue;
      if (vk == 0x11 || vk == 0xA2 || vk == 0xA3) continue;
      if (vk == 0x12 || vk == 0xA4 || vk == 0xA5) continue;
      if (vk == 0x5B || vk == 0x5C) continue;
      if (Down(vk)) other++;
    }
    return D("ok", true, "held", names.ToArray(), "otherDown", other);
  }

  static bool Down(int vk) { return (GetAsyncKeyState(vk) & 0x8000) != 0; }

  public static void ReleaseHeld() {
    for (int vk = 1; vk <= 254; vk++) {
      if (Down(vk)) keybd_event((byte)vk, 0, KEYUP, UIntPtr.Zero);
    }
    mouse_event(MOUSEEVENTF_LEFTUP, 0, 0, 0, UIntPtr.Zero);
    mouse_event(MOUSEEVENTF_RIGHTUP, 0, 0, 0, UIntPtr.Zero);
    mouse_event(MOUSEEVENTF_MIDDLEUP, 0, 0, 0, UIntPtr.Zero);
  }

  static void KillDriver() {
    if (driverPid <= 0) return;
    try {
      var proc = Process.GetProcessById(driverPid);
      if (!proc.HasExited) proc.Kill();
    } catch { }
  }

  static bool ParentGone() {
    if (parentPid <= 0) return false;
    try {
      var proc = Process.GetProcessById(parentPid);
      return proc.HasExited;
    } catch {
      return true;
    }
  }

  static void StopNow(string why) {
    if (Interlocked.Exchange(ref stopOnce, 1) != 0) return;
    KillDriver();
    Emit(D("event", "stop", "why", why));
  }

  static IntPtr KeyboardHook(int nCode, IntPtr wParam, IntPtr lParam) {
    if (nCode >= 0) {
      int msg = wParam.ToInt32();
      if (msg == WM_KEYDOWN || msg == WM_SYSKEYDOWN) {
        var info = (KBDLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(KBDLLHOOKSTRUCT));
        bool injected = (info.flags & LLKHF_INJECTED) != 0;
        if (injected) Interlocked.Increment(ref injectedKeys);
        else StopNow("input");
      }
    }
    return CallNextHookEx(kbHook, nCode, wParam, lParam);
  }

  static IntPtr MouseHook(int nCode, IntPtr wParam, IntPtr lParam) {
    if (nCode >= 0) {
      var info = (MSLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(MSLLHOOKSTRUCT));
      bool injected = (info.flags & LLMHF_INJECTED) != 0;
      if (!injected) {
        int msg = wParam.ToInt32();
        if (msg == WM_LBUTTONDOWN || msg == WM_RBUTTONDOWN || msg == WM_MBUTTONDOWN) {
          StopNow("input");
        } else if (msg == WM_MOUSEMOVE) {
          if (!haveStart) { startPt = info.pt; haveStart = true; }
          else if (!reportedMove) {
            int dx = info.pt.X - startPt.X;
            int dy = info.pt.Y - startPt.Y;
            if ((dx * dx) + (dy * dy) > NUDGE_PX * NUDGE_PX) {
              reportedMove = true;
              StopNow("input");
            }
          }
        }
      }
    }
    return CallNextHookEx(msHook, nCode, wParam, lParam);
  }

  public static void WatchInput() {
    Out = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false)) { AutoFlush = true };
    kbKeep = KeyboardHook;
    msKeep = MouseHook;
    IntPtr mod = GetModuleHandle(null);
    kbHook = SetWindowsHookEx(WH_KEYBOARD_LL, kbKeep, mod, 0);
    msHook = SetWindowsHookEx(WH_MOUSE_LL, msKeep, mod, 0);
    if (kbHook == IntPtr.Zero || msHook == IntPtr.Zero) {
      Emit(D("event", "error", "detail", "hook failed"));
      return;
    }
    GetCursorPos(out startPt);
    haveStart = true;
    Emit(D("event", "ready"));
    Application.Run();
    UnhookWindowsHookEx(kbHook);
    UnhookWindowsHookEx(msHook);
  }

  static void FrontChanged(IntPtr hWinEventHook, uint eventType, IntPtr hwnd, int idObject, int idChild, uint dwEventThread, uint dwmsEventTime) {
    IntPtr front = GetForegroundWindow();
    if (front != IntPtr.Zero && front.ToInt64() != watchHwnd) StopNow("front");
  }

  static void Beat(object sender, EventArgs e) {
    if (ParentGone()) {
      KillDriver();
      try { Application.Exit(); } catch { }
      return;
    }
    if (watchHwnd != 0) {
      IntPtr front = GetForegroundWindow();
      if (front != IntPtr.Zero && front.ToInt64() != watchHwnd) StopNow("front");
    }
    Emit(D("event", "alive"));
  }

  public static void WatchControl(int driver, int parent, long hwnd) {
    Out = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false)) { AutoFlush = true };
    driverPid = driver;
    parentPid = parent;
    watchHwnd = hwnd;
    stopOnce = 0;
    kbKeep = KeyboardHook;
    msKeep = MouseHook;
    frontKeep = FrontChanged;
    IntPtr mod = GetModuleHandle(null);
    kbHook = SetWindowsHookEx(WH_KEYBOARD_LL, kbKeep, mod, 0);
    msHook = SetWindowsHookEx(WH_MOUSE_LL, msKeep, mod, 0);
    frontHook = SetWinEventHook(EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_FOREGROUND, IntPtr.Zero, frontKeep, 0, 0, WINEVENT_OUTOFCONTEXT);
    if (kbHook == IntPtr.Zero || msHook == IntPtr.Zero) {
      Emit(D("event", "error", "detail", "hook failed"));
      KillDriver();
      return;
    }
    GetCursorPos(out startPt);
    haveStart = true;
    reportedMove = false;
    beat = new System.Windows.Forms.Timer();
    beat.Interval = 100;
    beat.Tick += Beat;
    beat.Start();
    Emit(D("event", "ready"));
    Emit(D("event", "alive"));
    Application.Run();
    if (beat != null) beat.Stop();
    UnhookWindowsHookEx(kbHook);
    UnhookWindowsHookEx(msHook);
    if (frontHook != IntPtr.Zero) UnhookWinEvent(frontHook);
  }

  public class SignForm : Form {
    protected override bool ShowWithoutActivation { get { return true; } }
  }

  public static void RunSign() {
    Out = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false)) { AutoFlush = true };
    Application.EnableVisualStyles();
    signForm = new SignForm();
    signForm.Text = "Stop";
    signForm.FormBorderStyle = FormBorderStyle.None;
    signForm.StartPosition = FormStartPosition.Manual;
    signForm.TopMost = true;
    signForm.ShowInTaskbar = false;
    signForm.BackColor = System.Drawing.Color.FromArgb(180, 20, 20);
    signForm.Width = 720;
    signForm.Height = 120;
    var screen = Screen.PrimaryScreen.WorkingArea;
    signForm.Left = screen.Left + (screen.Width - signForm.Width) / 2;
    signForm.Top = screen.Top + 24;
    var label = new Label();
    label.Text = "Press any key to stop";
    label.ForeColor = System.Drawing.Color.White;
    label.Font = new System.Drawing.Font("Segoe UI", 28, System.Drawing.FontStyle.Bold);
    label.Dock = DockStyle.Fill;
    label.TextAlign = System.Drawing.ContentAlignment.MiddleCenter;
    signForm.Controls.Add(label);
    signForm.Shown += (s, e) => Emit(D("event", "ready"));
    var reader = new Thread(() => {
      string line;
      while ((line = Console.ReadLine()) != null) {
        if (line == "stop") {
          try { signForm.BeginInvoke(new Action(() => signForm.Close())); } catch { }
          break;
        }
      }
    });
    reader.IsBackground = true;
    reader.Start();
    Application.Run(signForm);
  }

  public static bool CloseNote(long hwnd) {
    IntPtr h = new IntPtr(hwnd);
    if (!IsWindow(h)) return true;
    PostMessage(h, WM_CLOSE, IntPtr.Zero, IntPtr.Zero);
    return true;
  }

  static IntPtr InjectedHook(int nCode, IntPtr wParam, IntPtr lParam) {
    if (nCode >= 0) {
      int msg = wParam.ToInt32();
      if (msg == WM_KEYDOWN || msg == WM_SYSKEYDOWN) {
        var info = (KBDLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(KBDLLHOOKSTRUCT));
        if ((info.flags & LLKHF_INJECTED) != 0) Emit(D("event", "injected"));
      }
    }
    return CallNextHookEx(kbHook, nCode, wParam, lParam);
  }

  public static void WatchInjected() {
    Out = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false)) { AutoFlush = true };
    kbKeep = InjectedHook;
    kbHook = SetWindowsHookEx(WH_KEYBOARD_LL, kbKeep, GetModuleHandle(null), 0);
    if (kbHook == IntPtr.Zero) {
      Emit(D("event", "error", "detail", "hook failed"));
      return;
    }
    Emit(D("event", "ready"));
    Application.Run();
    UnhookWindowsHookEx(kbHook);
  }

  public static void WatchFront(long hwnd) {
    Out = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false)) { AutoFlush = true };
    watchHwnd = hwnd;
    frontKeep = FrontChanged;
    frontHook = SetWinEventHook(EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_FOREGROUND, IntPtr.Zero, frontKeep, 0, 0, WINEVENT_OUTOFCONTEXT);
    Emit(D("event", "ready"));
    Application.Run();
    if (frontHook != IntPtr.Zero) UnhookWinEvent(frontHook);
  }

  public static int TakeInjected() {
    return Interlocked.Exchange(ref injectedKeys, 0);
  }

  public static void RunDecoy() {
    Out = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false)) { AutoFlush = true };
    Application.EnableVisualStyles();
    decoyForm = new Form();
    decoyForm.Text = "Decoy";
    decoyForm.Width = 380;
    decoyForm.Height = 180;
    decoyForm.StartPosition = FormStartPosition.CenterScreen;
    decoyForm.TopMost = true;
    decoyBox = new TextBox();
    decoyBox.Multiline = true;
    decoyBox.Dock = DockStyle.Fill;
    decoyBox.Text = "DO NOT TYPE HERE";
    decoyForm.Controls.Add(decoyBox);
    decoyForm.Shown += (s, e) => {
      FocusWindow(decoyForm.Handle.ToInt64());
      decoyBox.Focus();
      Emit(D("event", "ready", "hwnd", decoyForm.Handle.ToInt64(), "pid", Process.GetCurrentProcess().Id));
    };
    var reader = new Thread(() => {
      string line;
      while ((line = Console.ReadLine()) != null) {
        if (line == "stop") {
          try { decoyForm.BeginInvoke(new Action(() => decoyForm.Close())); } catch { }
          break;
        }
        try {
          var msg = Json.DeserializeObject(line) as Dictionary<string, object>;
          if (msg == null) continue;
          object id = msg.ContainsKey("id") ? msg["id"] : null;
          string cmd = msg.ContainsKey("cmd") ? Convert.ToString(msg["cmd"]) : "";
          if (cmd == "read") {
            string text = "";
            decoyForm.Invoke(new Action(() => { text = decoyBox.Text ?? ""; }));
            Emit(D("id", id, "result", D("ok", true, "text", text)));
          } else {
            Emit(D("id", id, "error", "unknown " + cmd));
          }
        } catch (Exception ex) {
          Emit(D("event", "error", "detail", ex.Message));
        }
      }
    });
    reader.IsBackground = true;
    reader.Start();
    Application.Run(decoyForm);
  }
}
'@

function Write-Reply($obj) {
  [Console]::Out.WriteLine(($obj | ConvertTo-Json -Compress -Depth 8))
  [Console]::Out.Flush()
}

$json = New-Object System.Web.Script.Serialization.JavaScriptSerializer

function Get-NotepadExe {
  $pkg = Get-AppxPackage -Name 'Microsoft.WindowsNotepad' | Select-Object -First 1
  if ($null -eq $pkg) { throw 'Notepad package missing' }
  $exe = Join-Path $pkg.InstallLocation 'Notepad\Notepad.exe'
  if (-not (Test-Path $exe)) { throw "Notepad exe missing: $exe" }
  return $exe
}

function Open-NoteFile([string]$file) {
  $exe = Get-NotepadExe
  $name = [IO.Path]::GetFileName($file)
  Start-Process -FilePath $exe -ArgumentList "`"$file`""
  $deadline = [Diagnostics.Stopwatch]::StartNew()
  while ($deadline.ElapsedMilliseconds -lt 15000) {
    $found = [FgWin]::FindWindow($name)
    if ($found['ok'] -eq $true) {
      $hwnd = [int64]$found['hwnd']
      [void][FgWin]::FocusWindow($hwnd)
      return @{
        ok = $true
        hwnd = $hwnd
        pid = [int]$found['pid']
        title = [string]$found['title']
        exe = $exe
      }
    }
    Start-Sleep -Milliseconds 50
  }
  throw "window did not appear for $name"
}

function Close-NoteWindow([int64]$hwnd) {
  [void][FgWin]::CloseNote($hwnd)
  $deadline = [Diagnostics.Stopwatch]::StartNew()
  while ($deadline.ElapsedMilliseconds -lt 2000) {
    $save = [FgWin]::FindWindow('Notepad')
    $dont = [FgWin]::FindWindow("Don't save")
    if ($dont['ok'] -eq $true) { break }
    Start-Sleep -Milliseconds 50
  }
  try {
    $root = [System.Windows.Automation.AutomationElement]::RootElement
    $btn = $root.FindFirst(
      [System.Windows.Automation.TreeScope]::Descendants,
      (New-Object System.Windows.Automation.PropertyCondition(
        [System.Windows.Automation.AutomationElement]::NameProperty, "Don't save"))
    )
    if ($null -eq $btn) {
      $btn = $root.FindFirst(
        [System.Windows.Automation.TreeScope]::Descendants,
        (New-Object System.Windows.Automation.PropertyCondition(
          [System.Windows.Automation.AutomationElement]::NameProperty, "Don't Save"))
      )
    }
    if ($null -ne $btn) {
      $pat = $btn.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
      if ($null -ne $pat) { ([System.Windows.Automation.InvokePattern]$pat).Invoke() }
    }
  } catch { }
  return @{ ok = $true }
}

function Read-Settings {
  $out = @{ ok = $true; culture = [string](Get-Culture).Name }
  try {
    $np = Get-ItemProperty -Path 'HKCU:\Software\Microsoft\Notepad' -ErrorAction SilentlyContinue
    $notepad = @{}
    if ($null -ne $np) {
      foreach ($name in @('SpellCheckEnabled', 'AutocorrectEnabled', 'SpellCheck', 'Autocorrect', 'fSpellCheck', 'fAutocorrect')) {
        if ($null -ne $np.$name) { $notepad[$name] = $np.$name }
      }
    }
    $out.notepad = $notepad
    $out.notepadKeyPresent = [bool](Test-Path 'HKCU:\Software\Microsoft\Notepad')
  } catch { }
  try {
    $tipc = Get-ItemProperty -Path 'HKCU:\Software\Microsoft\input\TIPC' -ErrorAction SilentlyContinue
    if ($null -ne $tipc -and $null -ne $tipc.Enabled) { $out.textSuggestions = $tipc.Enabled }
  } catch { }
  $pkg = Join-Path $env:LOCALAPPDATA 'Packages\Microsoft.WindowsNotepad_8wekyb3d8bbwe\Settings\settings.dat'
  $out.notepadSettingsDat = [bool](Test-Path $pkg)
  return $out
}

if ($Mode -eq 'watch') {
  [FgWin]::WatchControl([int]$Arg1, [int]$Arg2, [int64]$Arg3)
  exit 0
}
if ($Mode -eq 'watch-injected') {
  [FgWin]::WatchInjected()
  exit 0
}
if ($Mode -eq 'decoy') {
  [FgWin]::RunDecoy()
  exit 0
}
if ($Mode -eq 'sign') {
  [FgWin]::RunSign()
  exit 0
}

Write-Reply @{ event = 'ready' }
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line -or $line -eq 'stop') { break }
  $id = $null
  try {
    $msg = $json.DeserializeObject($line)
    $id = $msg['id']
    $cmd = [string]$msg['cmd']
    $result = $null
    switch ($cmd) {
      'front' { $result = [FgWin]::Front() }
      'focus' { $result = [FgWin]::Focus() }
      'quick' {
        $result = @{ ok = $true; front = [FgWin]::Front(); focus = [FgWin]::Focus() }
      }
      'open' { $result = Open-NoteFile ([string]$msg['file']) }
      'focusWindow' { $result = @{ ok = [FgWin]::FocusWindow([int64]$msg['hwnd']) } }
      'read' { $result = @{ ok = $true; text = [FgWin]::ReadText([int64]$msg['hwnd']) } }
      'held' { $result = [FgWin]::Held() }
      'release' { [FgWin]::ReleaseHeld(); $result = @{ ok = $true } }
      'close' { $result = Close-NoteWindow ([int64]$msg['hwnd']) }
      'settings' { $result = Read-Settings }
      'injected' { $result = @{ ok = $true; count = [FgWin]::TakeInjected() } }
      'notepad' { $result = @{ ok = $true; exe = (Get-NotepadExe) } }
      default { throw "unknown $cmd" }
    }
    Write-Reply @{ id = $id; result = $result }
  } catch {
    Write-Reply @{ id = $id; error = $_.Exception.Message }
  }
}
