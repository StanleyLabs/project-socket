// macOS helper for the foreground throwaway. Reads windows, opens notes,
// watches real input, and never stores which keys the person pressed.
import AppKit
import ApplicationServices
import Foundation

let nudgePx = 8.0

func emit(_ obj: [String: Any]) {
  if let data = try? JSONSerialization.data(withJSONObject: obj, options: []),
     let line = String(data: data, encoding: .utf8) {
    print(line)
    fflush(stdout)
  }
}

func axCopy(_ el: AXUIElement, _ attr: String) -> AnyObject? {
  var value: AnyObject?
  let err = AXUIElementCopyAttributeValue(el, attr as CFString, &value)
  return err == .success ? value : nil
}

func axString(_ el: AXUIElement, _ attr: String) -> String {
  (axCopy(el, attr) as? String) ?? ""
}

func axBool(_ el: AXUIElement, _ attr: String) -> Bool {
  (axCopy(el, attr) as? Bool) ?? false
}

func frontInfo() -> [String: Any] {
  guard let app = NSWorkspace.shared.frontmostApplication else {
    return ["ok": false]
  }
  let pid = app.processIdentifier
  let appEl = AXUIElementCreateApplication(pid)
  var windowId = 0
  var title = ""
  if let win = axCopy(appEl, kAXFocusedWindowAttribute as String) {
    title = axString(win as! AXUIElement, kAXTitleAttribute as String)
  }
  let opts = CGWindowListOption(arrayLiteral: .optionOnScreenOnly, .excludeDesktopElements)
  if let list = CGWindowListCopyWindowInfo(opts, kCGNullWindowID) as? [[String: Any]] {
    for row in list {
      let owner = row[kCGWindowOwnerPID as String] as? Int ?? 0
      let layer = row[kCGWindowLayer as String] as? Int ?? 0
      if owner == Int(pid) && layer == 0 {
        windowId = row[kCGWindowNumber as String] as? Int ?? 0
        if title.isEmpty { title = row[kCGWindowName as String] as? String ?? "" }
        break
      }
    }
  }
  return [
    "ok": true,
    "hwnd": windowId,
    "pid": Int(pid),
    "title": title,
    "program": app.localizedName ?? app.bundleIdentifier ?? "",
    "bundle": app.bundleIdentifier ?? "",
  ]
}

func focusInfo() -> [String: Any] {
  let system = AXUIElementCreateSystemWide()
  guard let focused = axCopy(system, kAXFocusedUIElementAttribute as String) else {
    return ["ok": false]
  }
  let el = focused as! AXUIElement
  var pid: pid_t = 0
  AXUIElementGetPid(el, &pid)
  let role = axString(el, kAXRoleAttribute as String)
  let sub = axString(el, kAXSubroleAttribute as String)
  let password = sub == (kAXSecureTextFieldSubrole as String) || role.lowercased().contains("password")
  return [
    "ok": true,
    "name": axString(el, kAXTitleAttribute as String).isEmpty
      ? axString(el, kAXDescriptionAttribute as String)
      : axString(el, kAXTitleAttribute as String),
    "type": role,
    "class": sub,
    "password": password,
    "pid": Int(pid),
  ]
}

func findWindow(titlePart: String) -> [String: Any] {
  let opts = CGWindowListOption(arrayLiteral: .optionOnScreenOnly, .excludeDesktopElements)
  guard let list = CGWindowListCopyWindowInfo(opts, kCGNullWindowID) as? [[String: Any]] else {
    return ["ok": false]
  }
  for row in list {
    let title = row[kCGWindowName as String] as? String ?? ""
    let owner = row[kCGWindowOwnerName as String] as? String ?? ""
    if title.localizedCaseInsensitiveContains(titlePart) || owner.localizedCaseInsensitiveContains(titlePart) {
      return [
        "ok": true,
        "hwnd": row[kCGWindowNumber as String] as? Int ?? 0,
        "pid": row[kCGWindowOwnerPID as String] as? Int ?? 0,
        "title": title.isEmpty ? owner : title,
      ]
    }
  }
  return ["ok": false]
}

func readText(pid: Int) -> String {
  let app = AXUIElementCreateApplication(pid_t(pid))
  guard let winAny = axCopy(app, kAXFocusedWindowAttribute as String) else { return "" }
  let window = winAny as! AXUIElement
  func walk(_ el: AXUIElement) -> String? {
    let role = axString(el, kAXRoleAttribute as String)
    if role == (kAXTextAreaRole as String) || role == (kAXTextFieldRole as String) {
      let value = axString(el, kAXValueAttribute as String)
      if !value.isEmpty { return value }
    }
    guard let kids = axCopy(el, kAXChildrenAttribute as String) as? [AXUIElement] else { return nil }
    for child in kids {
      if let found = walk(child) { return found }
    }
    return nil
  }
  return walk(window) ?? ""
}

func openNote(file: String) -> [String: Any] {
  let url = URL(fileURLWithPath: file)
  let name = url.lastPathComponent
  let cfg = NSWorkspace.OpenConfiguration()
  cfg.activates = true
  let group = DispatchGroup()
  var openedPid = 0
  group.enter()
  NSWorkspace.shared.open([url], withApplicationAt: URL(fileURLWithPath: "/System/Applications/TextEdit.app"), configuration: cfg) { app, _ in
    openedPid = Int(app?.processIdentifier ?? 0)
    group.leave()
  }
  _ = group.wait(timeout: .now() + 10)
  let deadline = Date().addingTimeInterval(15)
  while Date() < deadline {
    let found = findWindow(titlePart: name)
    if (found["ok"] as? Bool) == true { return found.merging(["ok": true, "exe": "/System/Applications/TextEdit.app"]) { _, new in new } }
    Thread.sleep(forTimeInterval: 0.05)
  }
  return ["ok": false, "error": "window did not appear for \(name)", "pid": openedPid]
}

func heldInfo() -> [String: Any] {
  var names: [String] = []
  var other = 0
  let flags = CGEventSource.flagsState(.hidSystemState)
  if flags.contains(.maskShift) { names.append("Shift") }
  if flags.contains(.maskControl) { names.append("Ctrl") }
  if flags.contains(.maskAlternate) { names.append("Alt") }
  if flags.contains(.maskCommand) { names.append("Cmd") }
  if CGEventSource.buttonState(.hidSystemState, button: .left) { names.append("Left mouse") }
  if CGEventSource.buttonState(.hidSystemState, button: .right) { names.append("Right mouse") }
  if CGEventSource.buttonState(.hidSystemState, button: .center) { names.append("Middle mouse") }
  for code in 0..<128 {
    if CGEventSource.keyState(.hidSystemState, key: CGKeyCode(code)) {
      // Count unnamed keys; do not record which key.
      if code != 56 && code != 60 && code != 59 && code != 62 && code != 58 && code != 61 && code != 55 && code != 54 {
        other += 1
      }
    }
  }
  return ["ok": true, "held": names, "otherDown": other]
}

func releaseHeld() {
  let source = CGEventSource(stateID: .hidSystemState)
  for code in 0..<128 {
    if CGEventSource.keyState(.combinedSessionState, key: CGKeyCode(code)) {
      if let up = CGEvent(keyboardEventSource: source, virtualKey: CGKeyCode(code), keyDown: false) {
        up.post(tap: .cghidEventTap)
      }
    }
  }
  let loc = NSEvent.mouseLocation
  if CGEventSource.buttonState(.combinedSessionState, button: .left),
     let up = CGEvent(mouseEventSource: source, mouseType: .leftMouseUp, mouseCursorPosition: loc, mouseButton: .left) {
    up.post(tap: .cghidEventTap)
  }
  if CGEventSource.buttonState(.combinedSessionState, button: .right),
     let up = CGEvent(mouseEventSource: source, mouseType: .rightMouseUp, mouseCursorPosition: loc, mouseButton: .right) {
    up.post(tap: .cghidEventTap)
  }
}

func settingsInfo() -> [String: Any] {
  let spell = UserDefaults.standard.bool(forKey: "NSAutomaticSpellingCorrectionEnabled")
  let textEdit = UserDefaults(suiteName: "com.apple.TextEdit")
  return [
    "ok": true,
    "automaticSpellingCorrection": spell,
    "textEditCorrectSpelling": textEdit?.object(forKey: "CorrectSpellingAutomatically") ?? NSNull(),
    "culture": Locale.current.identifier,
  ]
}

func focusWindow(pid: Int) -> Bool {
  guard let app = NSRunningApplication(processIdentifier: pid_t(pid)) else { return false }
  return app.activate(options: [.activateIgnoringOtherApps])
}

final class InputWatch {
  var tap: CFMachPort?
  var start: CGPoint?
  var reportedMove = false
  let injectedOnly: Bool

  init(injectedOnly: Bool) { self.injectedOnly = injectedOnly }

  func startTap() {
    let mask =
      (1 << CGEventType.keyDown.rawValue) |
      (1 << CGEventType.leftMouseDown.rawValue) |
      (1 << CGEventType.rightMouseDown.rawValue) |
      (1 << CGEventType.otherMouseDown.rawValue) |
      (1 << CGEventType.mouseMoved.rawValue)
    let info = Unmanaged.passUnretained(self).toOpaque()
    tap = CGEvent.tapCreate(
      tap: .cgSessionEventTap,
      place: .headInsertEventTap,
      options: .listenOnly,
      eventsOfInterest: CGEventMask(mask),
      callback: { _, type, event, refcon in
        let watch = Unmanaged<InputWatch>.fromOpaque(refcon!).takeUnretainedValue()
        watch.handle(type: type, event: event)
        return Unmanaged.passUnretained(event)
      },
      userInfo: info
    )
    guard let tap else {
      emit(["event": "error", "detail": "event tap failed; grant Accessibility"])
      return
    }
    let source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, tap, 0)
    CFRunLoopAddSource(CFRunLoopGetCurrent(), source, .commonModes)
    CGEvent.tapEnable(tap: tap, enable: true)
    start = CGEvent(source: nil)?.location
    emit(["event": "ready"])
    CFRunLoopRun()
  }

  func handle(type: CGEventType, event: CGEvent) {
    let pid = event.getIntegerValueField(.eventSourceUnixProcessID)
    let injected = pid != 0
    if injectedOnly {
      if injected && type == .keyDown { emit(["event": "injected"]) }
      return
    }
    if injected { return }
    if type == .keyDown {
      if event.getIntegerValueField(.keyboardEventKeycode) == 53 { emit(["event": "esc"]) }
      else { emit(["event": "person"]) }
      return
    }
    if type == .leftMouseDown || type == .rightMouseDown || type == .otherMouseDown {
      emit(["event": "person"])
      return
    }
    if type == .mouseMoved {
      let point = event.location
      if start == nil { start = point; return }
      if reportedMove { return }
      let dx = point.x - start!.x
      let dy = point.y - start!.y
      if (dx * dx) + (dy * dy) > nudgePx * nudgePx {
        reportedMove = true
        emit(["event": "person"])
      }
    }
  }
}

final class FrontWatch {
  let target: Int
  var last = 0
  init(target: Int) { self.target = target }

  func run() {
    emit(["event": "ready"])
    Timer.scheduledTimer(withTimeInterval: 0.02, repeats: true) { _ in
      let front = frontInfo()
      let hwnd = front["hwnd"] as? Int ?? 0
      if hwnd != 0 && hwnd != self.target && hwnd != self.last {
        self.last = hwnd
        emit(["event": "changed", "hwnd": hwnd])
      }
    }
    RunLoop.current.run()
  }
}

func runDecoy() {
  let app = NSApplication.shared
  app.setActivationPolicy(.regular)
  let window = NSWindow(
    contentRect: NSRect(x: 0, y: 0, width: 380, height: 160),
    styleMask: [.titled, .closable],
    backing: .buffered,
    defer: false
  )
  window.title = "Decoy"
  window.level = .floating
  window.center()
  let view = NSTextView(frame: window.contentView?.bounds ?? NSRect(x: 0, y: 0, width: 380, height: 160))
  view.string = "DO NOT TYPE HERE"
  view.isEditable = true
  window.contentView = view
  window.makeKeyAndOrderFront(nil)
  app.activate(ignoringOtherApps: true)
  emit([
    "event": "ready",
    "hwnd": window.windowNumber,
    "pid": Int(ProcessInfo.processInfo.processIdentifier),
  ])
  DispatchQueue.global(qos: .userInteractive).async {
    while let line = readLine() {
      if line == "stop" {
        DispatchQueue.main.async { window.close(); app.terminate(nil) }
        break
      }
      guard let data = line.data(using: .utf8),
            let msg = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { continue }
      let id = msg["id"]
      let cmd = msg["cmd"] as? String ?? ""
      if cmd == "read" {
        var text = ""
        DispatchQueue.main.sync { text = view.string }
        emit(["id": id as Any, "result": ["ok": true, "text": text]])
      } else {
        emit(["id": id as Any, "error": "unknown \(cmd)"])
      }
    }
  }
  app.run()
}

let args = CommandLine.arguments
let mode = args.count > 1 ? args[1] : "serve"

if mode == "watch-input" {
  InputWatch(injectedOnly: false).startTap()
  exit(0)
}
if mode == "watch-injected" {
  InputWatch(injectedOnly: true).startTap()
  exit(0)
}
if mode == "watch-front" {
  let hwnd = args.count > 2 ? Int(args[2]) ?? 0 : 0
  FrontWatch(target: hwnd).run()
  exit(0)
}
if mode == "decoy" {
  runDecoy()
  exit(0)
}

emit(["event": "ready"])
while let line = readLine() {
  if line == "stop" { break }
  guard let data = line.data(using: .utf8),
        let msg = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { continue }
  let id = msg["id"]
  let cmd = msg["cmd"] as? String ?? ""
  var result: [String: Any] = ["ok": false]
  switch cmd {
  case "front":
    result = frontInfo()
  case "focus":
    result = focusInfo()
  case "quick":
    result = ["ok": true, "front": frontInfo(), "focus": focusInfo()]
  case "open":
    result = openNote(file: msg["file"] as? String ?? "")
  case "focusWindow":
    result = ["ok": focusWindow(pid: msg["pid"] as? Int ?? 0)]
  case "read":
    result = ["ok": true, "text": readText(pid: msg["pid"] as? Int ?? 0)]
  case "held":
    result = heldInfo()
  case "release":
    releaseHeld()
    result = ["ok": true]
  case "settings":
    result = settingsInfo()
  case "notepad":
    result = ["ok": true, "exe": "/System/Applications/TextEdit.app"]
  default:
    emit(["id": id as Any, "error": "unknown \(cmd)"])
    continue
  }
  emit(["id": id as Any, "result": result])
}
