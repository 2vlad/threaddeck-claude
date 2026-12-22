import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = fileURLToPath(new URL("..", import.meta.url));
export const BIN = path.join(ROOT, "bin", "threaddeck-claude.mjs");

export async function waitFor(check, message, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out: ${message}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** Isolated config/state directories plus a runner for the real CLI binary. */
export function createSandbox(t, { config, env = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "threaddeck-test-"));
  const stateDir = path.join(dir, "state");
  const configDir = path.join(dir, "config");
  const workspace = path.join(dir, "demo-app");
  const pidsDir = path.join(dir, "pids");
  fs.mkdirSync(workspace);
  fs.mkdirSync(pidsDir);

  // The tests themselves may run inside BB or with user overrides.
  const baseEnv = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("BB_") && !key.startsWith("THREADDECK_")),
  );
  Object.assign(
    baseEnv,
    {
      THREADDECK_STATE_DIR: stateDir,
      THREADDECK_CONFIG_DIR: configDir,
      THREADDECK_TEST_PIDS: pidsDir,
      NODE_OPTIONS: `--import=${new URL("track-process.mjs", import.meta.url).href}`,
    },
    env,
  );

  const sandbox = {
    dir,
    stateDir,
    configDir,
    workspace,
    run(args, { input, env: extraEnv = {} } = {}) {
      return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [BIN, ...args], { env: { ...baseEnv, ...extraEnv } });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (chunk) => (stdout += chunk));
        child.stderr.on("data", (chunk) => (stderr += chunk));
        child.on("error", reject);
        child.on("close", (code) => resolve({ code, stdout, stderr }));
        child.stdin.on("error", () => {});
        child.stdin.end(input ?? "");
      });
    },
    hook(event, fields = {}, options = {}) {
      const input = JSON.stringify({ session_id: "s1", cwd: workspace, hook_event_name: event, ...fields });
      return sandbox.run(["hook", event], { input, ...options });
    },
    writeConfig(value) {
      fs.mkdirSync(configDir, { recursive: true });
      fs.writeFileSync(path.join(configDir, "config.json"), JSON.stringify(value), { mode: 0o600 });
    },
    readConfig: () => JSON.parse(fs.readFileSync(path.join(configDir, "config.json"), "utf8")),
    readSessions() {
      try {
        return JSON.parse(fs.readFileSync(path.join(stateDir, "sessions.json"), "utf8")).sessions;
      } catch (err) {
        if (err.code === "ENOENT") return {};
        throw err;
      }
    },
    daemonPid() {
      try {
        return Number(fs.readFileSync(path.join(stateDir, "daemon.pid"), "utf8")) || null;
      } catch {
        return null;
      }
    },
  };
  if (config) sandbox.writeConfig(config);

  t.after(async () => {
    // After the rename no new process can register, so the list below is final.
    fs.renameSync(pidsDir, `${pidsDir}-closed`);
    const pids = fs.readdirSync(`${pidsDir}-closed`).map(Number);
    for (const pid of pids) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
    await waitFor(() => !pids.some(isAlive), "sandbox processes stop");
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  return sandbox;
}

export function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Local HTTP server with the Relay's channel and board contract. */
export async function startMockRelay(t) {
  const channels = new Map(); // token -> { channelId, hostLabel }
  const relay = { requests: [], boards: [], channels, failWith: null, delayMs: 0 };

  const server = http.createServer(async (req, res) => {
    // Development tools on this machine may probe new local ports; only our client counts.
    if (!req.headers["user-agent"]?.startsWith("threaddeck-claude/")) return res.writeHead(404).end();
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString("utf8");
    const body = raw ? JSON.parse(raw) : null;
    const token = req.headers.authorization?.match(/^Bearer (\S+)$/)?.[1] ?? null;
    const route = `${req.method} ${req.url}`;
    relay.requests.push({ route, token, body, raw });
    const send = (status, payload) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(payload));
    };
    if (relay.delayMs) await new Promise((resolve) => setTimeout(resolve, relay.delayMs));
    if (relay.failWith) return send(relay.failWith, { ok: false, error: "mock failure" });

    const pairing = (channel) => {
      const n = relay.requests.length;
      const pairSecret = `pair_${String(n).padStart(32, "0")}`;
      const pairCode = String(100_000 + n);
      return {
        ok: true,
        ...channel,
        pairSecret,
        pairCode,
        pairUrl: `threaddeck://pair?secret=${pairSecret}`,
        pairWebUrl: `${relay.url}/pair?secret=${pairSecret}&code=${pairCode}`,
        expiresAt: Math.floor(Date.now() / 1000) + 600,
      };
    };
    const channel = channels.get(token);
    switch (route) {
      case "GET /healthz":
        return send(200, { ok: true, service: "threaddeck-relay" });
      case "POST /v1/channels": {
        const id = channels.size + 1;
        const created = { channelId: `chn_${id}`, hostLabel: body.hostLabel };
        channels.set(`tok_${id}`, created);
        return send(201, { ...pairing(created), channelToken: `tok_${id}` });
      }
      case "POST /v1/channels/re-pair":
        return channel ? send(200, pairing(channel)) : send(401, { ok: false, error: "Invalid channelToken" });
      case "PUT /v1/board":
        if (!channel) return send(401, { ok: false, error: "Invalid channelToken" });
        if (!Array.isArray(body?.threads)) return send(400, { ok: false, error: "Field 'threads' must be an array" });
        relay.boards.push({ at: Date.now(), ...body });
        return send(200, { ok: true, channelId: channel.channelId, acceptedThreads: body.threads.length });
      default:
        return send(404, { ok: false, error: "Not found" });
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  relay.url = `http://127.0.0.1:${server.address().port}`;
  relay.lastBoard = () => relay.boards.at(-1) ?? null;
  relay.waitForBoard = (predicate, message) =>
    waitFor(() => relay.lastBoard() && predicate(relay.lastBoard()) && relay.lastBoard(), message);
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return relay;
}

export const tones = (board) => board.threads.map((thread) => thread.tone);

/** A sandbox that is already paired with its own mock Relay. */
export async function pairedSandbox(t, { config = {}, env = {} } = {}) {
  const relay = await startMockRelay(t);
  const sandbox = createSandbox(t, { config: { relayUrl: relay.url, hostLabel: "laptop", ...config }, env });
  assert.equal((await sandbox.run(["pair", "--no-qr"])).code, 0);
  return { relay, sandbox };
}
