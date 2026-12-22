// Background heartbeat. The Relay freezes a channel after 6 minutes of silence, so
// this process re-sends the board while any session is on it, then exits.
import { spawn } from "node:child_process";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { boardSessions, pushBoard } from "./board.mjs";
import {
  ensureDir,
  loadConfig,
  loadState,
  pruneSessions,
  sessionExpiresAt,
  stateDir,
  statePath,
  updateState,
  withLock,
} from "./state.mjs";

const BIN = fileURLToPath(new URL("../bin/threaddeck-claude.mjs", import.meta.url));
const RETRY_DELAYS_MS = [1_000, 4_000];

const envMs = (name, fallback) => {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
};
const heartbeatMs = () => envMs("THREADDECK_HEARTBEAT_MS", 90_000);
const emptyGraceMs = () => envMs("THREADDECK_EMPTY_GRACE_MS", 120_000);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const pidPath = () => statePath("daemon.pid");

function readPid() {
  try {
    const pid = Number(fs.readFileSync(pidPath(), "utf8").trim());
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

/**
 * PID of the running daemon, or null. The daemon touches its PID file on every tick;
 * an old file whose PID is alive means the number was reused by another program.
 */
export function runningDaemonPid() {
  const pid = readPid();
  if (pid === null) return null;
  try {
    process.kill(pid, 0);
    const age = Date.now() - fs.statSync(pidPath()).mtimeMs;
    return age < Math.max(300_000, heartbeatMs() * 3) ? pid : null;
  } catch {
    return null;
  }
}

function spawnDetached(...args) {
  ensureDir(stateDir());
  const child = spawn(process.execPath, [BIN, ...args], {
    cwd: stateDir(), // Do not pin the user's project directory.
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  child.on("error", () => {});
  child.unref();
}

/** Starts the daemon when the board has sessions and nobody is sending heartbeats. */
export function ensureDaemon(state, config) {
  if (!config.channelToken || boardSessions(state).length === 0 || runningDaemonPid() !== null) return;
  spawnDetached("daemon");
}

/**
 * Pushes the board from a detached process: the caller never waits for the network, and
 * the final push survives Claude Code's 1.5 s limit on SessionEnd hooks.
 */
export function pushInBackground(config) {
  if (config.channelToken) spawnDetached("sync", "--background");
}

/** Body of the detached push; brief network errors must not wait for the next heartbeat. */
export async function pushWithRetry() {
  for (const delay of [...RETRY_DELAYS_MS, null]) {
    const result = await pushBoard();
    const transient = result.status === "error" && (result.httpStatus === 0 || result.httpStatus >= 500);
    if (!transient || delay === null) return result;
    await sleep(delay);
  }
}

function claimPidFile() {
  return withLock("sessions", () => {
    if (runningDaemonPid() !== null) return false;
    fs.writeFileSync(pidPath(), `${process.pid}\n`, { mode: 0o600 });
    return true;
  });
}

function releasePidFile() {
  if (readPid() === process.pid) fs.rmSync(pidPath(), { force: true });
}

/**
 * Exits only if the board is still empty, under the same lock hooks use to add a session.
 * So a new session either keeps this daemon alive or finds no PID file and starts another.
 */
function releaseIfEmpty() {
  return withLock("sessions", () => {
    if (boardSessions(loadState()).length > 0) return false;
    releasePidFile();
    return true;
  });
}

export async function runDaemon() {
  if (!claimPidFile()) return;
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) {
    process.on(signal, () => {
      releasePidFile();
      process.exit(0);
    });
  }
  try {
    let emptySince = null;
    while (readPid() === process.pid) {
      fs.utimesSync(pidPath(), new Date(), new Date());
      let delay = heartbeatMs();
      try {
        const config = loadConfig();
        if (!config.channelToken) return;
        const active = updateState((state) => {
          pruneSessions(state, config, Date.now());
          return boardSessions(state).map(([, session]) => sessionExpiresAt(session, config));
        });
        if (active.length > 0) {
          emptySince = null;
          await pushBoard({ force: true });
          // Wake up in time to drop the next expiring tile.
          delay = Math.min(delay, Math.max(20, Math.min(...active) - Date.now()));
        } else {
          if (emptySince === null) {
            emptySince = Date.now();
            await pushBoard({ force: true });
          }
          const graceLeft = emptySince + emptyGraceMs() - Date.now();
          if (graceLeft <= 0 && releaseIfEmpty()) return;
          delay = Math.min(delay, Math.max(20, graceLeft));
        }
      } catch {
        // A busy lock or a half-edited config: try again on the next tick.
      }
      await sleep(delay);
    }
  } finally {
    releasePidFile();
  }
}

/** Stops the daemon and waits briefly for it to exit. */
export async function stopDaemon() {
  const pid = runningDaemonPid();
  if (pid !== null) {
    try {
      process.kill(pid, "SIGTERM");
      for (let i = 0; i < 40 && runningDaemonPid() === pid; i++) await sleep(50);
    } catch {
      // Exited on its own.
    }
  }
  fs.rmSync(pidPath(), { force: true });
  return pid;
}
