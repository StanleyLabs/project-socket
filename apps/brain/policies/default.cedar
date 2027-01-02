// Sim bodies only. Other body kinds match no rule and are denied.
// sim.echo and sim.wait are allowed without approval.
permit (
  principal,
  action in [Action::"sim.echo", Action::"sim.wait"],
  resource
)
when { context.bodyKind == "sim" };

// sim.send is allowed only with approval.
permit (
  principal,
  action == Action::"sim.send",
  resource
)
when { context.bodyKind == "sim" && context.approved };

// Reviewed Notepad permits. The versioned install path is not in this file.
// `has` keeps sim requests, which carry no facts, from raising evaluation errors.
permit (
  principal,
  action == Action::"desktop.create_note",
  resource
)
when {
  context.bodyKind == "desktop" &&
  context has effect &&
  context.effect == "create"
};

permit (
  principal,
  action == Action::"desktop.open_note",
  resource
)
when {
  context.bodyKind == "desktop" &&
  context has effect &&
  context.effect == "open" &&
  context has program &&
  context.program == "Notepad.exe" &&
  context has packageFamily &&
  context.packageFamily == "Microsoft.WindowsNotepad_8wekyb3d8bbwe" &&
  context has publisher &&
  context.publisher == "CN=Microsoft Corporation, O=Microsoft Corporation, L=Redmond, S=Washington, C=US"
};

permit (
  principal,
  action == Action::"desktop.type_note",
  resource
)
when {
  context.bodyKind == "desktop" &&
  context has effect &&
  context.effect == "type" &&
  context has program &&
  context.program == "Notepad.exe" &&
  context has packageFamily &&
  context.packageFamily == "Microsoft.WindowsNotepad_8wekyb3d8bbwe" &&
  context has publisher &&
  context.publisher == "CN=Microsoft Corporation, O=Microsoft Corporation, L=Redmond, S=Washington, C=US" &&
  context has window &&
  context.window != "" &&
  context has windowClass &&
  context.windowClass == "Notepad" &&
  context has controlType &&
  context.controlType == "ControlType.Document" &&
  context has controlName &&
  context.controlName == "Text editor" &&
  context has controlClass &&
  context.controlClass == "RichEditD2DPT"
};

permit (
  principal,
  action == Action::"desktop.save_note",
  resource
)
when {
  context.bodyKind == "desktop" &&
  context has effect &&
  context.effect == "save" &&
  context has program &&
  context.program == "Notepad.exe" &&
  context has packageFamily &&
  context.packageFamily == "Microsoft.WindowsNotepad_8wekyb3d8bbwe" &&
  context has publisher &&
  context.publisher == "CN=Microsoft Corporation, O=Microsoft Corporation, L=Redmond, S=Washington, C=US" &&
  context has window &&
  context.window != "" &&
  context has windowClass &&
  context.windowClass == "Notepad" &&
  context has controlType &&
  context.controlType == "ControlType.Document" &&
  context has controlName &&
  context.controlName == "Text editor" &&
  context has controlClass &&
  context.controlClass == "RichEditD2DPT"
};

permit (
  principal,
  action == Action::"desktop.check_note",
  resource
)
when {
  context.bodyKind == "desktop" &&
  context has effect &&
  context.effect == "check" &&
  context has program &&
  context.program == "Notepad.exe" &&
  context has packageFamily &&
  context.packageFamily == "Microsoft.WindowsNotepad_8wekyb3d8bbwe" &&
  context has publisher &&
  context.publisher == "CN=Microsoft Corporation, O=Microsoft Corporation, L=Redmond, S=Washington, C=US" &&
  context has window &&
  context.window != "" &&
  context has windowClass &&
  context.windowClass == "Notepad" &&
  context has controlType &&
  context.controlType == "ControlType.Document" &&
  context has controlName &&
  context.controlName == "Text editor" &&
  context has controlClass &&
  context.controlClass == "RichEditD2DPT"
};

// sim.unlisted, desktop.unlisted and every other capability have no rule, so Cedar denies them.
