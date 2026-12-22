import assert from "node:assert/strict";
import { test } from "node:test";
import { pairedSandbox, tones, waitFor } from "./helpers.mjs";

test("every hook transition reaches the Relay", async (t) => {
  const { relay, sandbox } = await pairedSandbox(t);
  const steps = [
    ["UserPromptSubmit", {}, "working/working"],
    ["PermissionRequest", { tool_name: "Bash" }, "waiting/approval"],
    ["PostToolUse", { tool_name: "Bash" }, "working/working"],
    ["Stop", { last_assistant_message: "Which option?" }, "waiting/choice"],
    ["StopFailure", { error: "server_error" }, "alert/run_failed"],
  ];
  await sandbox.hook("SessionStart", { source: "startup" });
  for (const [event, fields, expected] of steps) {
    await sandbox.hook(event, fields);
    const board = await relay.waitForBoard(
      ({ threads: [thread] }) => thread && `${thread.tone}/${thread.code}` === expected,
      `${event} -> ${expected}`,
    );
    assert.equal(board.hostLabel, "laptop");
    assert.equal(board.threads[0].id, "s1");
    assert.equal(board.threads[0].title, "demo-app");
    assert.ok(Math.abs(board.threads[0].since - Date.now() / 1000) < 60, "`since` is in seconds");
  }
  await sandbox.hook("SessionEnd", { reason: "other" });
  await relay.waitForBoard((board) => board.threads.length === 0, "the tile is removed");
  assert.ok(relay.requests.filter((r) => r.route === "PUT /v1/board").every((r) => r.token === "tok_1"));
});

test("tool events that change nothing cause no traffic", async (t) => {
  const { relay, sandbox } = await pairedSandbox(t);
  // Start the daemon first: after its initial push it sleeps for 90 s, so every later
  // request comes from a hook.
  sandbox.run(["daemon"]);
  await waitFor(() => relay.boards.length === 2, "pushes by `pair` and the daemon");
  await sandbox.hook("UserPromptSubmit");
  await waitFor(() => relay.boards.length === 3, "the push by UserPromptSubmit");
  for (let i = 0; i < 3; i++) {
    await sandbox.hook("PreToolUse", { tool_name: "Read" });
    await sandbox.hook("PostToolUse", { tool_name: "Read" });
  }
  await sandbox.hook("Stop", { last_assistant_message: "Done." });
  await relay.waitForBoard((board) => tones(board)[0] === "done", "the push by Stop");
  assert.equal(relay.boards.length, 4, "nothing was sent between the two");
});

test("parallel sessions end up on one board, most urgent first", async (t) => {
  const { relay, sandbox } = await pairedSandbox(t);
  const ids = ["a", "b", "c", "d", "e", "f"];
  await Promise.all(ids.map((session_id) => sandbox.hook("UserPromptSubmit", { session_id })));
  await Promise.all([
    sandbox.hook("Stop", { session_id: "e", last_assistant_message: "VERIFY FAIL" }),
    sandbox.hook("PermissionRequest", { session_id: "f", tool_name: "Bash" }),
  ]);
  const board = await relay.waitForBoard(
    ({ threads }) => threads.length === 6 && threads[0].tone === "alert" && threads[1].tone === "waiting",
    "merged board",
  );
  assert.deepEqual(board.threads.slice(0, 2).map(({ id }) => id), ["e", "f"]);
});
