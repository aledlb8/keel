import assert from "node:assert/strict";
import { afterEach, beforeEach, it, mock } from "node:test";
import { readFile } from "node:fs/promises";

// Exercise the exact JS embedded in the Rust binary, with no bundler transform.
const source = await readFile(new URL("../../src-tauri/src/pi_hooks.mjs", import.meta.url), "utf8");
const module = await import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`);
const keelStatus = module.default as (pi: unknown) => void;

type Handler = (event: unknown, ctx: unknown) => unknown;
const posted: { session_id: string; hook_event_name: string }[] = [];
let bodies: string[] = [];
const originalPort = process.env.KEEL_HOOK_PORT;
const originalToken = process.env.KEEL_HOOK_TOKEN;

/** A stand-in for Pi's ExtensionAPI: just enough to fire events. */
function fakePi() {
  const handlers = new Map<string, Handler>();
  let session = "pi-session-1";
  const ctx = { sessionManager: { getSessionId: () => session } };
  return {
    api: { on: (name: string, handler: Handler) => { handlers.set(name, handler); return () => {}; } },
    handlers,
    fire: async (name: string, event: unknown = { type: name }) => {
      handlers.get(name)?.(event, ctx);
      // Deliveries are queued in order; let the queue drain.
      await new Promise((resolve) => setTimeout(resolve, 0));
    },
    switchTo: (id: string) => { session = id; },
  };
}

beforeEach(() => {
  posted.length = 0;
  bodies = [];
  process.env.KEEL_HOOK_PORT = "12345";
  process.env.KEEL_HOOK_TOKEN = "test-capability";
  mock.method(globalThis, "fetch", async (url: unknown, init: RequestInit) => {
    assert.equal(String(url), "http://127.0.0.1:12345/test-capability/pi");
    const body = JSON.parse(String(init.body));
    assert.equal(body.sender_pid, process.pid);
    bodies.push(String(init.body));
    posted.push({ session_id: body.session_id, hook_event_name: body.hook_event_name });
    return new Response("{}");
  });
});
afterEach(() => {
  if (originalPort === undefined) delete process.env.KEEL_HOOK_PORT;
  else process.env.KEEL_HOOK_PORT = originalPort;
  if (originalToken === undefined) delete process.env.KEEL_HOOK_TOKEN;
  else process.env.KEEL_HOOK_TOKEN = originalToken;
  mock.restoreAll();
});

it("registers nothing outside a Keel shell", () => {
  delete process.env.KEEL_HOOK_TOKEN;
  const pi = fakePi();
  keelStatus(pi.api);
  assert.equal(pi.handlers.size, 0);
});

it("reports a turn from start to its settled end, in order", async () => {
  const pi = fakePi();
  keelStatus(pi.api);
  await pi.fire("session_start", { type: "session_start", reason: "startup" });
  await pi.fire("agent_start");
  await pi.fire("tool_execution_end", { type: "tool_execution_end", toolName: "bash", result: "secret output" });
  await pi.fire("ui_prompt_start", { type: "ui_prompt_start", kind: "confirm", title: "Allow rm?" });
  await pi.fire("ui_prompt_end");
  await pi.fire("agent_before_settle", { type: "agent_before_settle", outcome: "completed" });
  await pi.fire("agent_settled");
  assert.deepEqual(posted.map((event) => event.hook_event_name), [
    "SessionStart", "UserPromptSubmit", "PostToolUse", "PermissionRequest", "PostToolUse", "Stop",
  ]);
  assert.ok(posted.every((event) => event.session_id === "pi-session-1"));
  assert.ok(bodies.every((body) => !body.includes("secret") && !body.includes("rm?")),
    "nothing but lifecycle identity leaves Pi");
});

it("tells an interrupted turn from a failed one", async () => {
  const pi = fakePi();
  keelStatus(pi.api);
  await pi.fire("agent_start");
  await pi.fire("agent_before_settle", { type: "agent_before_settle", outcome: "aborted" });
  await pi.fire("agent_settled");
  await pi.fire("agent_start");
  await pi.fire("agent_before_settle", { type: "agent_before_settle", outcome: "error" });
  await pi.fire("agent_settled");
  // A new turn starts clean: no outcome carried over.
  await pi.fire("agent_start");
  await pi.fire("agent_settled");
  assert.deepEqual(posted.map((event) => event.hook_event_name), [
    "UserPromptSubmit", "StopCancelled", "UserPromptSubmit", "StopFailure", "UserPromptSubmit", "Stop",
  ]);
});

it("reports an aborted run as cancelled, though Pi skips the settle boundary for it", async () => {
  const pi = fakePi();
  keelStatus(pi.api);
  await pi.fire("agent_start");
  // Pi 1.4's run loop breaks out before agent_before_settle on an abort.
  await pi.fire("agent_settled", { type: "agent_settled", aborted: true });
  assert.deepEqual(posted.map((event) => event.hook_event_name), ["UserPromptSubmit", "StopCancelled"]);
});

it("says nothing about a dialog shown while no run is going", async () => {
  const pi = fakePi();
  keelStatus(pi.api);
  await pi.fire("ui_prompt_start", { type: "ui_prompt_start", kind: "select", title: "Model" });
  await pi.fire("ui_prompt_end");
  await pi.fire("agent_start");
  await pi.fire("agent_settled", { type: "agent_settled", aborted: false });
  await pi.fire("ui_prompt_start", { type: "ui_prompt_start", kind: "select", title: "Model" });
  await pi.fire("ui_prompt_end");
  assert.deepEqual(posted.map((event) => event.hook_event_name), ["UserPromptSubmit", "Stop"]);
});

it("follows a new session and says when one ends", async () => {
  const pi = fakePi();
  keelStatus(pi.api);
  await pi.fire("session_shutdown");
  pi.switchTo("pi-session-2");
  await pi.fire("session_start", { type: "session_start", reason: "new" });
  assert.deepEqual(posted, [
    { session_id: "pi-session-1", hook_event_name: "SessionEnd" },
    { session_id: "pi-session-2", hook_event_name: "SessionStart" },
  ]);
});
