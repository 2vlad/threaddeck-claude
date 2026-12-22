import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { normalizeConfig } from "../src/state.mjs";
import { ROOT, createSandbox } from "./helpers.mjs";

/** Runs a module snippet with `state.mjs` bound to the sandbox directories. */
function runScript(sandbox, source) {
  return new Promise((resolve, reject) => {
    const code = `import * as state from ${JSON.stringify(new URL("src/state.mjs", `file://${ROOT}`).href)};\n${source}`;
    const child = spawn(process.execPath, ["--input-type=module", "-e", code], {
      env: { ...process.env, THREADDECK_STATE_DIR: sandbox.stateDir, THREADDECK_CONFIG_DIR: sandbox.configDir },
      stdio: ["ignore", "pipe", "inherit"],
    });
    let stdout = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.on("error", reject);
    child.on("close", (exitCode) => (exitCode === 0 ? resolve(stdout.trim()) : reject(new Error(`exit ${exitCode}`))));
  });
}

test("parallel hook processes do not lose sessions", async (t) => {
  const sandbox = createSandbox(t);
  const ids = Array.from({ length: 24 }, (_, i) => `session-${i}`);
  const results = await Promise.all(ids.map((session_id) => sandbox.hook("UserPromptSubmit", { session_id })));
  assert.ok(results.every(({ code }) => code === 0));
  assert.deepEqual(Object.keys(sandbox.readSessions()).sort(), [...ids].sort());
  assert.deepEqual(fs.readdirSync(sandbox.stateDir), ["sessions.json"], "no leftover locks or temporary files");
});

test("the lock makes read-modify-write atomic across processes, even with a stale lock", async (t) => {
  const sandbox = createSandbox(t);
  fs.mkdirSync(sandbox.stateDir, { recursive: true });
  const lock = path.join(sandbox.stateDir, "sessions.lock");
  fs.writeFileSync(lock, "1\ntoken\nanother-host");
  const old = new Date(Date.now() - 6_000);
  fs.utimesSync(lock, old, old);
  const increment = `for (let i = 0; i < 40; i++) state.updateState((s) => {
    s.sessions.counter = { n: (s.sessions.counter?.n ?? 0) + 1 };
  });`;
  await Promise.all(Array.from({ length: 8 }, () => runScript(sandbox, increment)));
  assert.equal(sandbox.readSessions().counter.n, 320);
});

test("a lock left by a dead process on this host is reclaimed at once", async (t) => {
  const sandbox = createSandbox(t);
  const pid = await runScript(sandbox, "console.log(process.pid)");
  fs.mkdirSync(sandbox.stateDir, { recursive: true });
  fs.writeFileSync(path.join(sandbox.stateDir, "sessions.lock"), `${pid}\ntoken\n${os.hostname()}`);
  const elapsed = await runScript(sandbox, "const t = Date.now(); state.updateState(() => {}); console.log(Date.now() - t)");
  // Anything longer means that it waited for the 5 s age limit.
  assert.ok(Number(elapsed) < 4_000, `took ${elapsed} ms`);
});

test("a lock held by a live process is respected", async (t) => {
  const sandbox = createSandbox(t);
  fs.mkdirSync(sandbox.stateDir, { recursive: true });
  const lock = path.join(sandbox.stateDir, "sessions.lock");
  fs.writeFileSync(lock, `${process.pid}\ntoken\n${os.hostname()}`);
  const output = await runScript(
    sandbox,
    `try { state.withLock("sessions", () => console.log("entered"), 300) } catch (err) { console.log(err.message) }`,
  );
  assert.equal(output, "Timed out waiting for sessions.lock");
  assert.ok(fs.existsSync(lock));
});

test("files are private", { skip: process.platform === "win32" }, async (t) => {
  const sandbox = createSandbox(t);
  await sandbox.hook("UserPromptSubmit");
  await sandbox.run(["privacy", "masked"]);
  const mode = (...parts) => fs.statSync(path.join(...parts)).mode & 0o777;
  assert.equal(mode(sandbox.stateDir, "sessions.json"), 0o600);
  assert.equal(mode(sandbox.configDir, "config.json"), 0o600);
  assert.equal(mode(sandbox.stateDir), 0o700);
  assert.equal(mode(sandbox.configDir), 0o700);
});

test("a damaged session registry is rebuilt", async (t) => {
  const sandbox = createSandbox(t);
  fs.mkdirSync(sandbox.stateDir, { recursive: true });
  fs.writeFileSync(path.join(sandbox.stateDir, "sessions.json"), "{oops");
  await sandbox.hook("UserPromptSubmit");
  assert.deepEqual(Object.keys(sandbox.readSessions()), ["s1"]);
});

test("config defaults and validation", () => {
  const config = normalizeConfig(undefined);
  assert.equal(config.relayUrl, "https://relay.vladisdoing.uk");
  assert.equal(config.hostLabel, os.hostname().replace(/\.local$/, ""));
  assert.equal(config.privacyMode, "titles");
  assert.equal(config.keepDoneSeconds, 180);
  assert.equal(config.staleWorkingSeconds, 1800);
  assert.equal(config.staleWaitingSeconds, 21600);
  assert.equal(config.skipInsideBb, true);
  assert.equal(normalizeConfig({ custom: 1 }).custom, 1);
  // A typo in the privacy mode must not silently publish titles.
  assert.throws(() => normalizeConfig({ privacyMode: "mask" }), /privacyMode/);
  assert.throws(() => normalizeConfig({ keepDoneSeconds: "3m" }), /keepDoneSeconds/);
  assert.throws(() => normalizeConfig([]), /JSON object/);
});
