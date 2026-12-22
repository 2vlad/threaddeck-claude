import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { createSandbox, isAlive, pairedSandbox, startMockRelay, tones, waitFor } from "./helpers.mjs";

test("the daemon sends heartbeats, expires done tiles, and exits when idle", async (t) => {
  const { relay, sandbox } = await pairedSandbox(t, {
    config: { keepDoneSeconds: 1 },
    env: { THREADDECK_HEARTBEAT_MS: "150", THREADDECK_EMPTY_GRACE_MS: "500" },
  });
  await sandbox.hook("UserPromptSubmit");
  const pid = await waitFor(() => sandbox.daemonPid(), "daemon start");
  assert.ok(isAlive(pid));
  const status = JSON.parse((await sandbox.run(["status", "--json"])).stdout);
  assert.deepEqual(status.daemon, { alive: true, pid });

  const seen = relay.boards.length;
  await waitFor(() => relay.boards.length >= seen + 4, "heartbeats without hook events");
  assert.deepEqual(tones(relay.lastBoard()), ["working"]);

  await sandbox.hook("PostToolUse", { tool_name: "Bash" });
  assert.equal(sandbox.daemonPid(), pid, "a second daemon is not started");

  await sandbox.hook("Stop", { last_assistant_message: "Done." });
  await relay.waitForBoard((board) => tones(board)[0] === "done", "done tile");
  const emptyBoard = await relay.waitForBoard((board) => board.threads.length === 0, "done tile expires");

  await waitFor(() => !isAlive(pid), "the daemon exits");
  assert.ok(Date.now() - emptyBoard.at >= 400, "after the grace period");
  assert.equal(sandbox.daemonPid(), null, "daemon.pid is removed");

  await sandbox.hook("UserPromptSubmit");
  const nextPid = await waitFor(() => sandbox.daemonPid(), "a new session starts a new daemon");
  assert.notEqual(nextPid, pid);
});

test("a session that starts during the grace period keeps the daemon", async (t) => {
  const { relay, sandbox } = await pairedSandbox(t, {
    env: { THREADDECK_HEARTBEAT_MS: "100", THREADDECK_EMPTY_GRACE_MS: "3000" },
  });
  await sandbox.hook("UserPromptSubmit");
  const pid = await waitFor(() => sandbox.daemonPid(), "daemon start");
  await sandbox.hook("SessionEnd");
  const empty = await relay.waitForBoard((board) => board.threads.length === 0, "empty board");
  await sandbox.hook("UserPromptSubmit", { session_id: "s2" });
  await waitFor(() => Date.now() > empty.at + 3_500, "the grace period passes");
  assert.equal(sandbox.daemonPid(), pid);
  assert.ok(isAlive(pid));
  assert.deepEqual(relay.lastBoard().threads.map(({ id }) => id), ["s2"]);
});

test("a leftover daemon.pid does not prevent a new daemon", async (t) => {
  const { sandbox } = await pairedSandbox(t);
  const pidFile = path.join(sandbox.stateDir, "daemon.pid");
  fs.writeFileSync(pidFile, `${process.pid}\n`); // Alive, but not a daemon: a reused PID.
  const old = new Date(Date.now() - 3_600_000);
  fs.utimesSync(pidFile, old, old);
  await sandbox.hook("UserPromptSubmit");
  const pid = await waitFor(() => sandbox.daemonPid() !== process.pid && sandbox.daemonPid(), "daemon takeover");
  assert.ok(isAlive(pid));
});

test("simultaneous starts leave exactly one daemon, which stops on SIGTERM", async (t) => {
  const { sandbox } = await pairedSandbox(t);
  let finished = 0;
  const runs = Array.from({ length: 5 }, () => sandbox.run(["daemon"]).then(() => finished++));
  await waitFor(() => finished === 4, "four of five exit at once");
  const pid = sandbox.daemonPid();
  assert.ok(isAlive(pid));
  process.kill(pid, "SIGTERM");
  await Promise.all(runs);
  assert.equal(sandbox.daemonPid(), null);
});

test("nothing is sent or started before pairing; pair publishes running sessions", async (t) => {
  const relay = await startMockRelay(t);
  const sandbox = createSandbox(t, { config: { relayUrl: relay.url } });
  await sandbox.hook("UserPromptSubmit");
  assert.equal(relay.requests.length, 0);
  assert.equal(sandbox.daemonPid(), null);
  assert.equal((await sandbox.run(["sync"])).code, 1);

  await sandbox.run(["pair", "--no-qr"]);
  assert.deepEqual(tones(relay.lastBoard()), ["working"]);
  await waitFor(() => sandbox.daemonPid(), "daemon start");
});

test("a brief Relay outage is retried without waiting for the heartbeat", async (t) => {
  const { relay, sandbox } = await pairedSandbox(t);
  relay.failWith = 503;
  await sandbox.hook("UserPromptSubmit");
  await waitFor(() => relay.requests.filter((r) => r.route === "PUT /v1/board").length >= 2, "failed attempts");
  relay.failWith = null;
  await relay.waitForBoard((board) => board.threads.length === 1, "retried board");
});
