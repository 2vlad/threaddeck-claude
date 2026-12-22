import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { ROOT, createSandbox, isAlive, pairedSandbox, startMockRelay, waitFor } from "./helpers.mjs";

test("pair creates a channel, then re-pairs it", async (t) => {
  const relay = await startMockRelay(t);
  const sandbox = createSandbox(t, { config: { relayUrl: relay.url, hostLabel: "laptop" } });

  const first = await sandbox.run(["pair"]);
  assert.equal(first.code, 0, first.stderr);
  assert.match(first.stdout, /http:\/\/127\.0\.0\.1:\d+\/pair\?secret=pair_\d+&code=\d{6}/);
  assert.match(first.stdout, /code: +\d{3} \d{3}\n/);
  assert.match(first.stdout, /threaddeck:\/\/pair\?secret=pair_/);
  assert.match(first.stdout, /[▀▄█]{20}/);
  assert.doesNotMatch(first.stdout, /tok_1/, "the channel token is never printed");
  assert.deepEqual(relay.requests.find((r) => r.route === "POST /v1/channels").body, { hostLabel: "laptop" });
  assert.equal(sandbox.readConfig().channelToken, "tok_1");

  const second = await sandbox.run(["pair", "--no-qr", "--json"]);
  const result = JSON.parse(second.stdout);
  assert.equal(result.channelId, "chn_1");
  assert.match(result.pairCode, /^\d{6}$/);
  assert.ok(result.pairWebUrl && result.pairUrl && result.expiresAt);
  assert.doesNotMatch(second.stdout, /tok_1/);
  assert.equal(relay.requests.find((r) => r.route === "POST /v1/channels/re-pair").token, "tok_1");
  assert.equal(relay.channels.size, 1);

  relay.channels.delete("tok_1");
  relay.channels.set("spare", {});
  assert.equal((await sandbox.run(["pair", "--no-qr"])).code, 0, "a channel forgotten by the Relay is replaced");
  assert.equal(sandbox.readConfig().channelToken, "tok_2");
});

test("pairing failures are reported and keep the config", async (t) => {
  const { relay, sandbox } = await pairedSandbox(t);
  relay.failWith = 500;
  const result = await sandbox.run(["pair"]);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /HTTP 500/);
  assert.equal(sandbox.readConfig().channelToken, "tok_1");
});

test("the channel token is not sent over plain HTTP to another machine", async (t) => {
  const sandbox = createSandbox(t, { config: { relayUrl: "http://relay.example.com" } });
  const result = await sandbox.run(["pair"]);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /must use https/);
});

test("sync, privacy, and status", async (t) => {
  const { relay, sandbox } = await pairedSandbox(t);
  await sandbox.hook("UserPromptSubmit");

  const synced = await sandbox.run(["sync"]);
  assert.equal(synced.code, 0);
  assert.match(synced.stdout, /1 session/);

  assert.equal((await sandbox.run(["privacy", "masked"])).code, 0);
  assert.equal(relay.lastBoard().masked, true);
  assert.equal("title" in relay.lastBoard().threads[0], false);
  assert.equal((await sandbox.run(["privacy", "nope"])).code, 2);
  assert.equal(sandbox.readConfig().privacyMode, "masked");
  await sandbox.run(["privacy", "titles"]);
  assert.equal(relay.lastBoard().threads[0].title, "demo-app");

  const json = await sandbox.run(["status", "--json"]);
  const status = JSON.parse(json.stdout);
  assert.equal(status.paired, true);
  assert.equal(status.lastSync.ok, true);
  assert.equal(status.sessions[0].tone, "working");
  const text = await sandbox.run(["status"]);
  assert.match(text.stdout, /working +demo-app/);
  assert.doesNotMatch(json.stdout + text.stdout, /tok_1/);
});

test("reset clears the phone, the pairing, sessions, and the daemon", async (t) => {
  const { relay, sandbox } = await pairedSandbox(t, { config: { privacyMode: "masked" } });
  await sandbox.hook("UserPromptSubmit");
  const pid = await waitFor(() => sandbox.daemonPid(), "daemon start");
  assert.equal((await sandbox.run(["reset"])).code, 0);
  assert.deepEqual(relay.lastBoard().threads, []);
  assert.equal(isAlive(pid), false);
  assert.equal(sandbox.daemonPid(), null);
  assert.deepEqual(sandbox.readSessions(), {});
  const config = sandbox.readConfig();
  assert.equal(config.channelToken, null);
  assert.equal(config.relayUrl, relay.url, "settings survive");
  assert.equal(config.privacyMode, "masked");
});

test("reset recovers from a damaged config", async (t) => {
  const sandbox = createSandbox(t);
  fs.mkdirSync(sandbox.configDir, { recursive: true });
  fs.writeFileSync(path.join(sandbox.configDir, "config.json"), "{broken");
  assert.equal((await sandbox.run(["status"])).code, 1);
  assert.equal((await sandbox.run(["reset"])).code, 0);
  assert.equal((await sandbox.run(["status"])).code, 0);
});

test("doctor", async (t) => {
  const { relay, sandbox } = await pairedSandbox(t);
  const healthy = await sandbox.run(["doctor"]);
  assert.equal(healthy.code, 0, healthy.stdout);
  assert.match(healthy.stdout, /✓ Node\.js[\s\S]*✓ Relay[\s\S]*✓ Pairing/);

  relay.failWith = 503;
  if (process.platform !== "win32") fs.chmodSync(path.join(sandbox.configDir, "config.json"), 0o644);
  const broken = await sandbox.run(["doctor"]);
  assert.equal(broken.code, 1);
  assert.match(broken.stdout, /✗ Relay: .*503/);
  if (process.platform !== "win32") assert.match(broken.stdout, /✗ Config permissions/);
});

test("command-line errors", async (t) => {
  const sandbox = createSandbox(t);
  assert.equal((await sandbox.run(["wat"])).code, 2);
  assert.equal((await sandbox.run(["pair", "--wat"])).code, 2);
  assert.equal((await sandbox.run(["status", "extra"])).code, 2);
  assert.equal((await sandbox.run(["--help"])).code, 0);
});

test("manifests agree with each other and register every hook", () => {
  const read = (file) => JSON.parse(fs.readFileSync(path.join(ROOT, file), "utf8"));
  const pkg = read("package.json");
  const plugin = read(".claude-plugin/plugin.json");
  const [entry] = read(".claude-plugin/marketplace.json").plugins;
  assert.equal(plugin.version, pkg.version);
  assert.equal(entry.version, pkg.version);
  assert.equal(entry.name, plugin.name);
  assert.match(fs.readFileSync(path.join(ROOT, "src/state.mjs"), "utf8"), new RegExp(`VERSION = "${pkg.version}"`));
  assert.equal(pkg.dependencies, undefined);

  const { hooks } = read("hooks/hooks.json");
  assert.deepEqual(Object.keys(hooks), [
    "SessionStart",
    "UserPromptSubmit",
    "PreToolUse",
    "PostToolUse",
    "PostToolUseFailure",
    "PermissionRequest",
    "Notification",
    "Stop",
    "StopFailure",
    "SessionEnd",
  ]);
  for (const [event, [{ hooks: [hook] }]] of Object.entries(hooks)) {
    assert.equal(hook.command, `node "\${CLAUDE_PLUGIN_ROOT}/bin/threaddeck-claude.mjs" hook ${event}`);
  }
});
