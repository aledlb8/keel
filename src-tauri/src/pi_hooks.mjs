// Loaded by Pi in its own process, as a user extension. Inert outside a
// Keel-owned shell. Sends only lifecycle identity: never prompts, tool
// arguments or output. Nothing starts here until Pi fires an event.
export default function keelStatus(pi) {
  const { KEEL_HOOK_PORT: port, KEEL_HOOK_TOKEN: token } = process.env;
  if (!port || !token || typeof pi?.on !== "function") return;
  // How the run that is settling ended, from the last boundary before it.
  let outcome = "completed";
  // Between agent_start and agent_settled. A prompt outside a run (a command's
  // dialog while idle) is not the agent waiting on you, and its end is not work.
  let running = false;
  let queue = Promise.resolve();
  const send = (name, ctx) => {
    let id;
    try {
      id = ctx?.sessionManager?.getSessionId?.();
    } catch {
      return;
    }
    if (typeof id !== "string" || !id) return;
    // In order, and never awaited by Pi: a slow loopback must not slow a turn.
    queue = queue.then(() => fetch(`http://127.0.0.1:${port}/${token}/pi`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session_id: id, hook_event_name: name, sender_pid: process.pid }),
      signal: AbortSignal.timeout(2000),
    })).catch(() => {});
  };
  pi.on("session_start", (_event, ctx) => send("SessionStart", ctx));
  pi.on("agent_start", (_event, ctx) => {
    outcome = "completed";
    running = true;
    send("UserPromptSubmit", ctx);
  });
  pi.on("tool_execution_end", (_event, ctx) => send("PostToolUse", ctx));
  // A blocking question or confirmation during a run: Pi waits on you.
  pi.on("ui_prompt_start", (_event, ctx) => {
    if (running) send("PermissionRequest", ctx);
  });
  pi.on("ui_prompt_end", (_event, ctx) => {
    if (running) send("PostToolUse", ctx);
  });
  pi.on("agent_before_settle", (event) => {
    if (event && typeof event.outcome === "string") outcome = event.outcome;
  });
  // Only once nothing will continue on its own: no retry, compaction or queue.
  // An abort skips agent_before_settle, so the settled event's own flag says it.
  pi.on("agent_settled", (event, ctx) => {
    running = false;
    const aborted = event?.aborted === true || outcome === "aborted";
    send(aborted ? "StopCancelled" : outcome === "error" ? "StopFailure" : "Stop", ctx);
  });
  pi.on("session_shutdown", (_event, ctx) => send("SessionEnd", ctx));
}
