# Long-running Windows helper for Notepad lookup, window reads and process start times.
# Does not type, click, or start Cua Driver.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
Add-Type -AssemblyName System.Web.Extensions
$json = New-Object System.Web.Script.Serialization.JavaScriptSerializer
$script:notepadPkg = $null
$script:notepadLoaded = $false

function Write-Reply($obj) {
  [Console]::Out.WriteLine($json.Serialize($obj))
  [Console]::Out.Flush()
}

function Get-NotepadPackage {
  if (-not $script:notepadLoaded) {
    $script:notepadPkg = Get-AppxPackage -Name 'Microsoft.WindowsNotepad' | Select-Object -First 1
    $script:notepadLoaded = $true
  }
  return $script:notepadPkg
}

function Find-PackageForPath([string]$programPath) {
  $pkg = Get-NotepadPackage
  if ($null -eq $pkg -or [string]::IsNullOrWhiteSpace($programPath) -or [string]::IsNullOrWhiteSpace($pkg.InstallLocation)) {
    return $null
  }
  $root = ([string]$pkg.InstallLocation).TrimEnd('\')
  $prefix = $root + '\'
  if ($programPath.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) {
    return $pkg
  }
  return $null
}

function Count-Tabs($root) {
  try {
    return $root.FindAll(
      [System.Windows.Automation.TreeScope]::Descendants,
      (New-Object System.Windows.Automation.PropertyCondition(
        [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
        [System.Windows.Automation.ControlType]::TabItem))
    ).Count
  } catch {
    return 0
  }
}

function Read-Window([int64]$windowId) {
  $hwnd = [IntPtr]$windowId
  $root = [System.Windows.Automation.AutomationElement]::FromHandle($hwnd)
  if ($null -eq $root) { throw 'window missing' }
  $procId = [int]$root.Current.ProcessId
  $proc = Get-Process -Id $procId -ErrorAction SilentlyContinue
  $programPath = ''
  $program = ''
  $startTime = $null
  if ($null -ne $proc) {
    if ($proc.Path) {
      $programPath = [string]$proc.Path
      $program = [string][IO.Path]::GetFileName($proc.Path)
    }
    $startTime = [int64][DateTimeOffset]::new($proc.StartTime.ToUniversalTime()).ToUnixTimeMilliseconds()
  }
  $pkg = Find-PackageForPath $programPath
  $edit = $root.FindFirst(
    [System.Windows.Automation.TreeScope]::Descendants,
    (New-Object System.Windows.Automation.PropertyCondition(
      [System.Windows.Automation.AutomationElement]::ClassNameProperty, 'RichEditD2DPT'))
  )
  $text = $null
  $controlType = $null
  $controlName = $null
  $controlClass = $null
  if ($null -ne $edit) {
    $controlType = [string]$edit.Current.ControlType.ProgrammaticName
    $controlName = [string]$edit.Current.Name
    $controlClass = [string]$edit.Current.ClassName
    try { $text = [string]$edit.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).Current.Value } catch { $text = [string]$edit.Current.Name }
  }
  $tabs = [int](Count-Tabs $root)
  $out = @{
    ok = $true
    pid = $procId
    window = [string]$windowId
    tab = [bool]($tabs -gt 1)
  }
  if ($root.Current.ClassName) { $out.windowClass = [string]$root.Current.ClassName }
  if ($root.Current.Name) { $out.windowTitle = [string]$root.Current.Name }
  if ($null -ne $controlType -and $controlType -ne '') { $out.controlType = $controlType }
  if ($null -ne $controlName -and $controlName -ne '') { $out.controlName = $controlName }
  if ($null -ne $controlClass -and $controlClass -ne '') { $out.controlClass = $controlClass }
  if ($null -ne $pkg) {
    if ($pkg.PackageFamilyName) { $out.packageFamily = [string]$pkg.PackageFamilyName }
    if ($pkg.Publisher) { $out.publisher = [string]$pkg.Publisher }
  }
  if ($program -ne '') { $out.program = $program }
  if ($programPath -ne '') { $out.programPath = $programPath }
  if ($null -ne $pkg -and $pkg.InstallLocation) { $out.installLocation = [string]$pkg.InstallLocation }
  if ($null -ne $text) { $out.text = [string]$text }
  if ($null -ne $startTime) { $out.startTime = $startTime }
  return $out
}

function Lookup-Notepad {
  $pkg = Get-NotepadPackage
  $out = @{ ok = $true }
  if ($null -eq $pkg) { return $out }
  if ($pkg.PackageFamilyName) { $out.packageFamily = [string]$pkg.PackageFamilyName }
  if ($pkg.Publisher) { $out.publisher = [string]$pkg.Publisher }
  if ($pkg.InstallLocation) {
    $out.installLocation = [string]$pkg.InstallLocation
    $exe = [string](Join-Path $pkg.InstallLocation 'Notepad\Notepad.exe')
    if (Test-Path $exe) {
      $out.path = $exe
      $out.program = [string][IO.Path]::GetFileName($exe)
    }
  }
  return $out
}

function Title-Matches([string]$title, [string]$fileName) {
  if ([string]::IsNullOrWhiteSpace($title) -or [string]::IsNullOrWhiteSpace($fileName)) { return $false }
  return $title -eq ($fileName + ' - Notepad') -or $title -eq ('*' + $fileName + ' - Notepad')
}

function Open-Note([string]$exe, [string]$file) {
  if (-not (Test-Path $exe)) { throw 'notepad path missing' }
  $before = @{}
  $root = [System.Windows.Automation.AutomationElement]::RootElement
  $wins = $root.FindAll([System.Windows.Automation.TreeScope]::Children, [System.Windows.Automation.Condition]::TrueCondition)
  foreach ($w in $wins) {
    if ($w.Current.ClassName -eq 'Notepad') { $before[[string]$w.Current.NativeWindowHandle] = $true }
  }
  Start-Process -FilePath $exe -ArgumentList "`"$file`""
  $name = [IO.Path]::GetFileName($file)
  $found = $null
  $sw = [Diagnostics.Stopwatch]::StartNew()
  while ($sw.ElapsedMilliseconds -lt 15000) {
    $wins = $root.FindAll([System.Windows.Automation.TreeScope]::Children, [System.Windows.Automation.Condition]::TrueCondition)
    $fresh = $null
    $old = $null
    foreach ($w in $wins) {
      if ($w.Current.ClassName -ne 'Notepad') { continue }
      if (-not (Title-Matches ([string]$w.Current.Name) $name)) { continue }
      $hwnd = [string]$w.Current.NativeWindowHandle
      if (-not $before.ContainsKey($hwnd)) {
        $fresh = $w
        break
      }
      if ($null -eq $old) { $old = $w }
    }
    if ($null -ne $fresh) { $found = $fresh; break }
    if ($null -ne $old) { $found = $old; break }
    Start-Sleep -Milliseconds 50
  }
  if ($null -eq $found) { throw 'window did not appear' }
  $hwnd = [string]$found.Current.NativeWindowHandle
  $tabs = Count-Tabs $found
  $tab = $before.ContainsKey($hwnd) -or $tabs -gt 1
  return @{
    ok = $true
    pid = $found.Current.ProcessId
    windowId = [int64]$found.Current.NativeWindowHandle
    tab = $tab
  }
}

function Read-ProcessInfo([int]$procId) {
  $proc = Get-Process -Id $procId -ErrorAction SilentlyContinue
  if ($null -eq $proc) { return @{ ok = $false } }
  $out = @{ ok = $true }
  if ($proc.Path) { $out.program = [string][IO.Path]::GetFileName($proc.Path) }
  elseif ($proc.ProcessName) { $out.program = [string]($proc.ProcessName + '.exe') }
  $out.startTime = [int64][DateTimeOffset]::new($proc.StartTime.ToUniversalTime()).ToUnixTimeMilliseconds()
  return $out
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
      'lookup' { $result = Lookup-Notepad }
      'titleMatch' { $result = @{ ok = $true; match = [bool](Title-Matches ([string]$msg['title']) ([string]$msg['name'])) } }
      'open' { $result = Open-Note ([string]$msg['path']) ([string]$msg['file']) }
      'read' { $result = Read-Window ([int64]$msg['windowId']) }
      'process' { $result = Read-ProcessInfo ([int]$msg['pid']) }
      default { throw ('unknown ' + $cmd) }
    }
    Write-Reply @{ id = $id; result = $result }
  } catch {
    Write-Reply @{ id = $id; error = $_.Exception.Message }
  }
}
