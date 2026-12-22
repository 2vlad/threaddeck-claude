import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { buildBoard } from "../src/board.mjs";
import { applyHookEvent } from "../src/hooks.mjs";
import { describeWorkspace, readLastAssistantMessage } from "../src/session-info.mjs";
import { normalizeConfig, pruneSessions } from "../src/state.mjs";
import { createSandbox, startMockRelay, waitFor } from "./helpers.mjs";

/** In-memory session driver with an explicit clock. */
function createTimeline() {
  const state = { version: 1, sessions: Object.create(null) };
  let now = 1_000_000_000_000;
  return {
    state,
    send(event, fields = {}, afterMs = 1_000) {
      now += afterMs;
      applyHookEvent(state, event, { session_id: "s1", cwd: "/tmp/demo-app", ...fields }, now);
      return state.sessions[fields.session_id ?? "s1"];
    },
    prune(config, afterMs) {
      now += afterMs;
      pruneSessions(state, normalizeConfig(config), now);
      return state.sessions.s1;
    },
    now: () => now,
  };
}
const status = (session) => session && `${session.tone}/${session.code}`;

test("full session lifecycle", () => {
  const t = createTimeline();
  assert.equal(t.send("SessionStart", { source: "startup" }).tone, null);
  assert.equal(buildBoard(t.state, normalizeConfig({})).threads.length, 0, "a session without a prompt is not on the board");

  assert.equal(status(t.send("UserPromptSubmit", { prompt: "fix it" })), "working/working");
  const promptAt = t.now();
  assert.equal(t.state.sessions.s1.since, promptAt);

  assert.equal(status(t.send("PreToolUse", { tool_name: "Bash" })), "working/working");
  assert.equal(status(t.send("PermissionRequest", { tool_name: "Bash" })), "waiting/approval");
  assert.equal(t.state.sessions.s1.detail, "Bash");
  assert.equal(t.state.sessions.s1.since, t.now());

  assert.equal(status(t.send("PostToolUse", { tool_name: "Bash" })), "working/working");
  assert.equal(t.state.sessions.s1.since, promptAt, "an approval does not restart the turn timer");
  assert.equal(t.state.sessions.s1.detail, null);

  assert.equal(status(t.send("PostToolUseFailure", { tool_name: "mcp__db__run_query", error: "secret" })), "working/working");
  assert.equal(t.state.sessions.s1.detail, "run_query failed");

  const done = t.send("Stop", { last_assistant_message: "Fixed." });
  assert.equal(status(done), "done/done");
  assert.equal(done.doneAt, t.now());

  assert.equal(status(t.send("UserPromptSubmit")), "working/working");
  assert.equal(t.state.sessions.s1.doneAt, null);

  assert.equal(status(t.send("StopFailure", { error: "rate_limit", error_details: "429" })), "alert/run_failed");
  assert.equal(t.state.sessions.s1.detail, "rate limit");

  assert.equal(t.send("SessionEnd", { reason: "other" }), undefined);
});

test("Stop uses the classifier verdict", () => {
  const t = createTimeline();
  t.send("UserPromptSubmit");
  assert.equal(status(t.send("Stop", { last_assistant_message: "VERIFY FAIL" })), "alert/ci_failed");
  assert.equal(status(t.send("Stop", { last_assistant_message: "Continue?" })), "waiting/question");
});

test("notifications", () => {
  const t = createTimeline();
  const notify = (type) => status(t.send("Notification", { notification_type: type, message: "text" }));
  t.send("UserPromptSubmit");
  assert.equal(notify("auth_success"), "working/working");
  assert.equal(notify("permission_prompt"), "waiting/approval");
  assert.equal(status(t.send("PreToolUse")), "working/working");
  assert.equal(notify("elicitation_dialog"), "waiting/choice");
  assert.equal(notify("elicitation_response"), "working/working");
  assert.equal(notify("idle_prompt"), "waiting/question");
});

test("a delayed permission notification keeps the original wait", () => {
  const t = createTimeline();
  t.send("UserPromptSubmit");
  const { since } = t.send("PermissionRequest", { tool_name: "Edit" });
  const session = t.send("Notification", { notification_type: "permission_prompt" }, 6_000);
  assert.equal(session.since, since);
  assert.equal(session.detail, "Edit");
});

test("the routine idle notification does not replace a Stop verdict", () => {
  for (const [message, expected] of [["Done.", "done/done"], ["CI failed", "alert/ci_failed"], ["Please confirm", "waiting/approval"]]) {
    const t = createTimeline();
    t.send("UserPromptSubmit");
    t.send("Stop", { last_assistant_message: message });
    assert.equal(status(t.send("Notification", { notification_type: "idle_prompt" }, 60_000)), expected);
  }
});

test("a parallel subagent does not clear another agent's permission prompt", () => {
  const t = createTimeline();
  t.send("UserPromptSubmit");
  t.send("PermissionRequest", { tool_name: "Bash", agent_id: "a1" });
  assert.equal(status(t.send("PostToolUse", { tool_name: "Read", agent_id: "a2" })), "waiting/approval");
  assert.equal(status(t.send("PostToolUse", { tool_name: "Bash", agent_id: "a1" })), "working/working");
});

test("background work after Stop: the main agent resumes, a subagent does not", () => {
  const t = createTimeline();
  t.send("UserPromptSubmit");
  t.send("Stop", { last_assistant_message: "Started a background job." });
  assert.equal(status(t.send("PreToolUse", { agent_id: "a1" })), "done/done");
  assert.equal(status(t.send("PreToolUse")), "working/working");
  assert.equal(t.state.sessions.s1.since, t.now());
  t.send("SessionEnd");
  assert.equal(t.send("PostToolUse", { agent_id: "a1" }), undefined, "an ended session stays gone");
});

test("compaction and resume keep the current status", () => {
  const t = createTimeline();
  t.send("UserPromptSubmit");
  assert.equal(status(t.send("SessionStart", { source: "compact" })), "working/working");
});

test("a session first seen mid-turn is registered", () => {
  assert.equal(status(createTimeline().send("PostToolUse", { tool_name: "Bash" })), "working/working");
});

test("invalid session ids and unknown events are ignored", () => {
  const t = createTimeline();
  for (const id of [undefined, "", "../x", "__proto__", 7, "x".repeat(65)]) {
    applyHookEvent(t.state, "UserPromptSubmit", { session_id: id }, 1);
  }
  t.send("SomethingNew");
  assert.deepEqual(Object.keys(t.state.sessions), []);
});

test("expiry of done, working, and waiting sessions", () => {
  const seconds = (n) => n * 1000;
  const t = createTimeline();
  t.send("UserPromptSubmit");
  t.send("Stop", { last_assistant_message: "Done." });
  assert.equal(status(t.prune({}, seconds(179))), "done/done");
  assert.equal(t.prune({}, seconds(1)).tone, null);
  assert.equal(t.send("Notification", { notification_type: "idle_prompt" }).tone, null, "an expired tile stays off the board");

  t.send("UserPromptSubmit");
  assert.equal(status(t.prune({}, seconds(1799))), "working/working");
  assert.equal(t.prune({}, seconds(1)), undefined);

  t.send("PermissionRequest");
  assert.equal(status(t.prune({}, seconds(21_599))), "waiting/approval");
  assert.equal(t.prune({}, seconds(1)), undefined);
});

test("titles come from the repository and branch", (t) => {
  const { dir, workspace } = createSandbox(t);
  assert.equal(describeWorkspace(workspace), "demo-app");

  const repo = path.join(dir, "shop");
  const nested = path.join(repo, "packages", "api");
  fs.mkdirSync(path.join(repo, ".git", "worktrees", "wt"), { recursive: true });
  fs.mkdirSync(nested, { recursive: true });
  fs.writeFileSync(path.join(repo, ".git", "HEAD"), "ref: refs/heads/main\n");
  assert.equal(describeWorkspace(nested), "shop");
  fs.writeFileSync(path.join(repo, ".git", "HEAD"), "ref: refs/heads/feat/cart\n");
  assert.equal(describeWorkspace(nested), "shop · feat/cart");

  const worktree = path.join(dir, "random-worktree-name");
  fs.mkdirSync(worktree);
  fs.writeFileSync(path.join(worktree, ".git"), `gitdir: ${path.join(repo, ".git", "worktrees", "wt")}\n`);
  fs.writeFileSync(path.join(repo, ".git", "worktrees", "wt", "commondir"), "../..\n");
  fs.writeFileSync(path.join(repo, ".git", "worktrees", "wt", "HEAD"), `ref: refs/heads/${"long-".repeat(20)}\n`);
  const title = describeWorkspace(worktree);
  assert.match(title, /^shop · long-.*…$/);
  assert.ok(title.length <= 32);

  assert.equal(describeWorkspace("/tmp/line\nbreak"), "line break");
});

test("the final message is recovered from the transcript when the hook omits it", async (t) => {
  const sandbox = createSandbox(t);
  const transcript = path.join(sandbox.dir, "transcript.jsonl");
  const write = (...entries) => fs.writeFileSync(transcript, entries.map((e) => `${JSON.stringify(e)}\n`).join(""));
  const user = (content) => ({ type: "user", message: { role: "user", content } });
  const assistant = (...content) => ({ type: "assistant", message: { role: "assistant", content } });
  const toolUse = { type: "tool_use", name: "Bash", input: {} };

  write(user("go"), assistant({ type: "text", text: "Which option?" }), assistant(toolUse), user([{ type: "tool_result", content: "x" }]));
  assert.equal(readLastAssistantMessage(transcript), "Which option?");
  await sandbox.hook("Stop", { last_assistant_message: "", transcript_path: transcript });
  assert.equal(status(sandbox.readSessions().s1), "waiting/choice");

  write(assistant({ type: "text", text: "Old answer?" }), user("next prompt"), assistant(toolUse));
  assert.equal(readLastAssistantMessage(transcript), null, "a previous turn is not reused");

  write(user("x".repeat(400_000)), assistant({ type: "text", text: "Tail." }));
  assert.equal(readLastAssistantMessage(transcript), "Tail.");
  assert.equal(readLastAssistantMessage(path.join(sandbox.dir, "missing.jsonl")), null);
});

test("masked mode sends no text at all", async (t) => {
  const relay = await startMockRelay(t);
  relay.channels.set("tok_x", { channelId: "chn_x", hostLabel: "h" });
  const sandbox = createSandbox(t, {
    config: { relayUrl: relay.url, channelId: "chn_x", channelToken: "tok_x", privacyMode: "masked", hostLabel: "laptop" },
  });
  await sandbox.hook("UserPromptSubmit", { prompt: "PROMPT-TEXT" });
  await sandbox.hook("PermissionRequest", { tool_name: "SecretTool" });
  const board = await relay.waitForBoard((b) => b.threads[0]?.tone === "waiting", "masked board");
  assert.equal(board.masked, true);
  for (const { threads } of relay.boards) {
    for (const thread of threads) assert.deepEqual(Object.keys(thread).sort(), ["code", "id", "since", "tone"]);
  }
  for (const { raw } of relay.requests) assert.doesNotMatch(raw, /demo-app|SecretTool|PROMPT-TEXT/);
});

test("titles mode sends the title and tool name, never the prompt or tool input", async (t) => {
  const relay = await startMockRelay(t);
  relay.channels.set("tok_x", { channelId: "chn_x", hostLabel: "h" });
  const sandbox = createSandbox(t, { config: { relayUrl: relay.url, channelId: "chn_x", channelToken: "tok_x" } });
  await sandbox.hook("UserPromptSubmit", { prompt: "PROMPT-TEXT" });
  await sandbox.hook("PermissionRequest", { tool_name: "Bash", tool_input: { command: "TOOL-INPUT" } });
  const board = await relay.waitForBoard((b) => b.threads[0]?.tone === "waiting", "board");
  assert.equal(board.masked, false);
  assert.equal(board.threads[0].title, "demo-app");
  assert.equal(board.threads[0].detail, "Bash");
  for (const { raw } of relay.requests) assert.doesNotMatch(raw, /PROMPT-TEXT|TOOL-INPUT/);
});

test("sessions inside BB are skipped unless included explicitly", async (t) => {
  const sandbox = createSandbox(t);
  const inBb = { BB_THREAD_ID: "thr_1" };
  assert.equal((await sandbox.hook("UserPromptSubmit", {}, { env: inBb })).code, 0);
  assert.deepEqual(sandbox.readSessions(), {});

  await sandbox.hook("UserPromptSubmit", { session_id: "s2" }, { env: { ...inBb, THREADDECK_INCLUDE_BB: "1" } });
  assert.deepEqual(Object.keys(sandbox.readSessions()), ["s2"]);

  sandbox.writeConfig({ skipInsideBb: false });
  await sandbox.hook("UserPromptSubmit", { session_id: "s3" }, { env: inBb });
  assert.deepEqual(Object.keys(sandbox.readSessions()), ["s2", "s3"]);
});

test("hooks fail open and stay silent", async (t) => {
  const sandbox = createSandbox(t);
  const silent = { code: 0, stdout: "", stderr: "" };
  assert.deepEqual(await sandbox.hook("UserPromptSubmit"), silent);
  assert.deepEqual(await sandbox.run(["hook", "Stop"], { input: "{not json" }), silent);
  assert.deepEqual(await sandbox.run(["hook", "Stop"], { input: "null" }), silent);
  assert.deepEqual(await sandbox.run(["hook"], { input: "" }), silent);

  sandbox.writeConfig({ relayUrl: "http://127.0.0.1:1", channelId: "c", channelToken: "t" });
  assert.deepEqual(await sandbox.hook("Stop", { last_assistant_message: "Done." }), silent, "Relay is down");

  fs.writeFileSync(path.join(sandbox.configDir, "config.json"), "{broken");
  assert.deepEqual(await sandbox.hook("Stop"), silent, "config is damaged");

  const asFile = path.join(sandbox.dir, "file");
  fs.writeFileSync(asFile, "");
  assert.deepEqual(await sandbox.hook("Stop", {}, { env: { THREADDECK_STATE_DIR: asFile } }), silent, "state dir is unusable");
});

test("a slow Relay does not slow the hook down", async (t) => {
  const relay = await startMockRelay(t);
  relay.channels.set("tok_x", { channelId: "chn_x", hostLabel: "h" });
  relay.delayMs = 2_500;
  const sandbox = createSandbox(t, { config: { relayUrl: relay.url, channelId: "chn_x", channelToken: "tok_x" } });
  const startedAt = Date.now();
  await sandbox.hook("UserPromptSubmit");
  const elapsed = Date.now() - startedAt;
  assert.ok(elapsed < relay.delayMs, `hook took ${elapsed} ms`);
  await waitFor(() => relay.boards.length > 0, "the board still arrives");
});
