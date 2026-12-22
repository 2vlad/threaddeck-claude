// User-facing commands.
import fs from "node:fs";
import { parseArgs } from "node:util";
import { boardSessions, pushBoard, readLastSync } from "./board.mjs";
import { ensureDaemon, pushWithRetry, runDaemon, runningDaemonPid, stopDaemon } from "./daemon.mjs";
import { encodeQr, renderQr } from "./qr.mjs";
import { createChannel, getHealth, rePairChannel } from "./relay-client.mjs";
import {
  VERSION,
  configDir,
  configPath,
  loadConfig,
  loadState,
  pruneSessions,
  readJson,
  stateDir,
  statePath,
  updateConfig,
  updateState,
  withLockAsync,
} from "./state.mjs";

const HELP = `threaddeck-claude ${VERSION} — Claude Code status on iPhone via ThreadDeck

Usage: threaddeck-claude <command>

  pair [--no-qr] [--json]    Connect an iPhone (repeat it to add another one)
  status [--json]            Show pairing, privacy mode, heartbeat, and sessions
  sync                       Push the current board to the Relay now
  privacy <titles|masked>    Show session titles on the phone, or hide them
  reset                      Forget the pairing, stop the heartbeat, clear sessions
  doctor                     Diagnose the installation

Internal: hook <EventName>, daemon
`;

class UsageError extends Error {}

const print = (text = "") => process.stdout.write(`${text}\n`);

/** Current sessions; expired ones are hidden even if no daemon has pruned them yet. */
function currentState(config) {
  const state = loadState();
  pruneSessions(state, config, Date.now());
  return state;
}

function formatAge(ms) {
  const seconds = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  return `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`;
}

function describeSync(result) {
  switch (result.status) {
    case "ok":
    case "current":
      return `Board synced: ${result.threads} session(s).`;
    case "unpaired":
      return "Not paired yet: run `pair` first.";
    default:
      return `Sync failed: ${result.error}${
        result.httpStatus === 401 ? "\nThe Relay no longer knows this channel. Run `pair` to connect again." : ""
      }`;
  }
}

async function pair({ "no-qr": noQr, json }) {
  const response = await withLockAsync("pair", async () => {
    const config = loadConfig();
    if (config.channelToken) {
      try {
        return await rePairChannel(config);
      } catch (err) {
        if (err.status !== 401) throw err;
        // The Relay has forgotten this channel: start a new one.
      }
    }
    const created = await createChannel(config);
    updateConfig({ channelId: created.channelId, channelToken: created.channelToken });
    return created;
  });

  // Sessions that are already running appear as soon as the phone claims the channel.
  const config = loadConfig();
  const sync = await pushBoard({ force: true });
  ensureDaemon(currentState(config), config);

  const { channelId, hostLabel, pairWebUrl, pairUrl, pairCode, expiresAt } = response;
  if (json) {
    print(JSON.stringify({ ok: true, channelId, hostLabel, pairWebUrl, pairUrl, pairCode, expiresAt }, null, 2));
    return 0;
  }
  print("Connect ThreadDeck on your iPhone. Use any one of these within 10 minutes:\n");
  if (pairWebUrl) print(`  Tap on the iPhone:  ${pairWebUrl}`);
  print(`  Enter the code:     ${pairCode.slice(0, 3)} ${pairCode.slice(3)}`);
  print(`  Deep link:          ${pairUrl}`);
  if (!noQr) {
    print("\n  Or scan with the iPhone camera:\n");
    print(renderQr(encodeQr(pairUrl), { color: Boolean(process.stdout.isTTY) }));
  }
  if (sync.status === "error") print(`\nWarning: ${describeSync(sync)}`);
  return 0;
}

function status({ json }) {
  const config = loadConfig();
  const daemonPid = runningDaemonPid();
  const lastSync = readLastSync();
  const sessions = boardSessions(currentState(config)).map(([id, s]) => ({
    id,
    title: s.title,
    tone: s.tone,
    code: s.code,
    detail: s.detail,
    since: Math.floor(s.since / 1000),
    updatedAt: Math.floor(s.updatedAt / 1000),
  }));
  if (json) {
    const report = {
      paired: Boolean(config.channelToken),
      channelId: config.channelId,
      relayUrl: config.relayUrl,
      hostLabel: config.hostLabel,
      privacyMode: config.privacyMode,
      daemon: { alive: daemonPid !== null, pid: daemonPid },
      lastSync: lastSync && { ok: lastSync.ok, at: Math.floor(lastSync.at / 1000), error: lastSync.error ?? null },
      sessions,
    };
    print(JSON.stringify(report, null, 2));
    return 0;
  }
  print(`Paired:     ${config.channelToken ? `yes (${config.channelId})` : "no — run `pair`"}`);
  print(`Host:       ${config.hostLabel}`);
  print(`Relay:      ${config.relayUrl}`);
  print(`Privacy:    ${config.privacyMode}`);
  print(`Heartbeat:  ${daemonPid === null ? "stopped (starts with the next active session)" : `running, PID ${daemonPid}`}`);
  if (lastSync) print(`Last sync:  ${formatAge(lastSync.at)} ago, ${lastSync.ok ? "ok" : `failed: ${lastSync.error}`}`);
  print(`Sessions:   ${sessions.length || "none"}`);
  for (const s of sessions) {
    print(`  ${s.tone.padEnd(8)} ${s.title}  (${[s.code, s.detail, formatAge(s.since * 1000)].filter(Boolean).join(", ")})`);
  }
  return 0;
}

async function sync({ background }) {
  if (background) {
    await pushWithRetry();
    return 0;
  }
  const config = loadConfig();
  const state = updateState((current) => {
    pruneSessions(current, config, Date.now());
    return current;
  });
  const result = await pushBoard({ force: true });
  ensureDaemon(state, config);
  print(describeSync(result));
  return result.status === "ok" ? 0 : 1;
}

async function privacy(_options, [mode]) {
  if (mode !== "titles" && mode !== "masked") throw new UsageError("Usage: threaddeck-claude privacy <titles|masked>");
  updateConfig({ privacyMode: mode });
  print(mode === "masked" ? "Privacy: masked. Titles and details stay on this machine." : "Privacy: titles.");
  const result = await pushBoard({ force: true });
  if (result.status !== "unpaired") print(describeSync(result));
  return result.status === "error" ? 1 : 0;
}

async function reset() {
  await stopDaemon();
  updateState((state) => {
    for (const id of Object.keys(state.sessions)) delete state.sessions[id];
  });
  let config = null;
  try {
    config = loadConfig();
  } catch {
    // Damaged config: there is nothing worth keeping.
  }
  if (config?.channelToken) {
    // Clear the phone while the token still exists.
    const result = await pushBoard({ force: true });
    if (result.status === "error") print("The Relay is unreachable; the phone will show this machine as offline for a while.");
  }
  if (config) updateConfig({ channelId: null, channelToken: null });
  else fs.rmSync(configPath(), { force: true });
  await stopDaemon(); // A hook may have restarted it before the token was gone.
  for (const file of ["sync.json", "hook-error.json"]) fs.rmSync(statePath(file), { force: true });
  print("ThreadDeck pairing removed. Run `pair` to connect again.");
  return 0;
}

async function doctor() {
  let failed = false;
  const report = (level, name, text) => {
    if (level === "fail") failed = true;
    print(`${{ ok: "✓", warn: "!", fail: "✗" }[level]} ${name}: ${text}`);
  };

  const major = Number(process.versions.node.split(".")[0]);
  report(major >= 20 ? "ok" : "fail", "Node.js", `${process.version}${major >= 20 ? "" : " (20 or newer is required)"}`);

  let config = null;
  try {
    config = loadConfig();
    report("ok", "Config", fs.existsSync(configPath()) ? configPath() : "defaults (no config.json yet)");
  } catch (err) {
    report("fail", "Config", `${err.message} — fix ${configPath()} or run \`reset\``);
  }

  for (const [name, dir, files] of [
    ["Config permissions", configDir(), ["config.json"]],
    ["State permissions", stateDir(), ["sessions.json", "sync.json"]],
  ]) {
    try {
      const existing = [dir, ...files.map((file) => `${dir}/${file}`)].filter((file) => fs.existsSync(file));
      for (const file of existing) fs.accessSync(file, fs.constants.R_OK | fs.constants.W_OK);
      const exposed = existing.slice(1).filter((file) => process.platform !== "win32" && fs.statSync(file).mode & 0o077);
      if (exposed.length > 0) report("fail", name, `readable by other users, run: chmod 600 ${exposed.join(" ")}`);
      else report("ok", name, existing.length > 0 ? "private and writable" : "not created yet");
    } catch (err) {
      report("fail", name, err.message);
    }
  }

  if (config) {
    try {
      const health = await getHealth(config);
      if (health?.ok) report("ok", "Relay", `${config.relayUrl} is reachable`);
      else report("fail", "Relay", `${config.relayUrl} reports a problem`);
    } catch (err) {
      report("fail", "Relay", err.message);
    }
    if (config.channelToken) report("ok", "Pairing", `channel ${config.channelId}`);
    else report("warn", "Pairing", "not paired yet — run `pair`");

    const pid = runningDaemonPid();
    const active = boardSessions(currentState(config)).length;
    if (pid !== null) report("ok", "Heartbeat", `running, PID ${pid}`);
    else if (active > 0 && config.channelToken) report("warn", "Heartbeat", "not running with active sessions — run `sync`");
    else report("ok", "Heartbeat", "idle (starts with the next active session)");

    if (process.env.BB_THREAD_ID && process.env.THREADDECK_INCLUDE_BB !== "1" && config.skipInsideBb) {
      report("warn", "BB", "this session runs inside BB, so its hooks are skipped (set THREADDECK_INCLUDE_BB=1 to include it)");
    }
  }

  const lastSync = readLastSync();
  if (lastSync && !lastSync.ok) report("warn", "Last sync", `failed ${formatAge(lastSync.at)} ago: ${lastSync.error}`);
  try {
    const hookError = readJson(statePath("hook-error.json"));
    if (hookError) report("warn", "Last hook error", `${formatAge(hookError.at)} ago in ${hookError.event}: ${hookError.error}`);
  } catch {
    // Diagnostics only.
  }
  return failed ? 1 : 0;
}

const JSON_FLAG = { json: { type: "boolean" } };
const COMMANDS = {
  pair: { run: pair, options: { ...JSON_FLAG, "no-qr": { type: "boolean" } } },
  status: { run: status, options: JSON_FLAG },
  sync: { run: sync, options: { background: { type: "boolean" } } },
  privacy: { run: privacy, positionals: 1 },
  reset: { run: reset },
  doctor: { run: doctor },
  daemon: { run: async () => (await runDaemon(), 0) },
};

/** Runs a command and returns the process exit code. */
export async function runCli([name, ...args]) {
  if (!name || name === "help" || name === "--help" || name === "-h") {
    print(HELP);
    return 0;
  }
  if (name === "--version" || name === "-v") {
    print(VERSION);
    return 0;
  }
  try {
    if (!Object.hasOwn(COMMANDS, name)) throw new UsageError(`Unknown command: ${name}\n\n${HELP}`);
    const command = COMMANDS[name];
    let parsed;
    try {
      parsed = parseArgs({ args, options: command.options ?? {}, allowPositionals: true });
    } catch (err) {
      throw new UsageError(err.message);
    }
    if (parsed.positionals.length > (command.positionals ?? 0)) {
      throw new UsageError(`Unexpected argument: ${parsed.positionals.at(-1)}`);
    }
    return await command.run(parsed.values, parsed.positionals);
  } catch (err) {
    process.stderr.write(`${err.message}\n`);
    return err instanceof UsageError ? 2 : 1;
  }
}
