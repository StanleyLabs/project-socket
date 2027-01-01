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

// sim.unlisted and every other capability have no rule, so Cedar denies them.
