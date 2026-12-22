// Shared on-disk state: config, session registry, and cross-process locks.
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const VERSION = "0.1.0";
export const DEFAULT_RELAY_URL = "https://relay.vladisdoing.uk";
export const LOCK_STALE_MS = 5_000;
const LOCK_TIMEOUT_MS = 7_000;

export function stateDir() {
  return process.env.THREADDECK_STATE_DIR || path.join(os.homedir(), ".local", "state", "threaddeck-claude");
}

export function configDir() {
  return process.env.THREADDECK_CONFIG_DIR || path.join(os.homedir(), ".config", "threaddeck-claude");
}

export const statePath = (name) => path.join(stateDir(), name);
export const configPath = () => path.join(configDir(), "config.json");

// --- JSON files -------------------------------------------------------------

export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
}

/** Returns `undefined` when the file does not exist; throws on malformed JSON. */
export function readJson(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return undefined;
    throw err;
  }
  return JSON.parse(raw);
}

export function writeJsonAtomic(file, value) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

// --- Locks ------------------------------------------------------------------

function isProcessGone(pid) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    return err.code === "ESRCH";
  }
}

function isLockStale(lockPath) {
  try {
    if (Date.now() - fs.statSync(lockPath).mtimeMs > LOCK_STALE_MS) return true;
    const [pid, , host] = fs.readFileSync(lockPath, "utf8").split("\n");
    // A crashed holder on this machine is reclaimed at once instead of after 5 s.
    return host === os.hostname() && isProcessGone(Number(pid));
  } catch {
    return false; // Released in the meantime (or not fully written yet).
  }
}

function createLock(lockPath) {
  const token = randomBytes(8).toString("hex");
  let fd;
  try {
    fd = fs.openSync(lockPath, "wx", 0o600);
  } catch (err) {
    // Windows reports a file that is being deleted as EPERM.
    if (err.code === "EEXIST" || (process.platform === "win32" && err.code === "EPERM")) return null;
    throw err;
  }
  try {
    fs.writeSync(fd, `${process.pid}\n${token}\n${os.hostname()}`);
  } finally {
    fs.closeSync(fd);
  }
  return token;
}

/**
 * Removes a stale lock. A second lock serializes the reapers, so that a slow one
 * cannot delete the fresh lock that a faster one has already made room for.
 */
function reapStaleLock(lockPath) {
  const reaperPath = `${lockPath}.reap`;
  if (createLock(reaperPath) === null) {
    if (isLockStale(reaperPath)) fs.rmSync(reaperPath, { force: true });
    return;
  }
  try {
    if (isLockStale(lockPath)) fs.rmSync(lockPath, { force: true });
  } finally {
    fs.rmSync(reaperPath, { force: true });
  }
}

function tryAcquire(lockPath) {
  const token = createLock(lockPath);
  if (token === null && isLockStale(lockPath)) reapStaleLock(lockPath);
  return token;
}

function release(lockPath, token) {
  try {
    if (fs.readFileSync(lockPath, "utf8").split("\n")[1] === token) fs.unlinkSync(lockPath);
  } catch {
    // Already reclaimed by another process.
  }
}

const retryDelay = () => 5 + Math.random() * 20;
const lockTimeout = (lockPath) => new Error(`Timed out waiting for ${path.basename(lockPath)}`);

/** Runs a synchronous critical section under `<stateDir>/<name>.lock`. */
export function withLock(name, fn, timeoutMs = LOCK_TIMEOUT_MS) {
  ensureDir(stateDir());
  const lockPath = statePath(`${name}.lock`);
  const deadline = Date.now() + timeoutMs;
  let token;
  while ((token = tryAcquire(lockPath)) === null) {
    if (Date.now() > deadline) throw lockTimeout(lockPath);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, retryDelay());
  }
  try {
    return fn();
  } finally {
    release(lockPath, token);
  }
}

/** Same as `withLock`, for critical sections that await network I/O. */
export async function withLockAsync(name, fn, timeoutMs = 20_000) {
  ensureDir(stateDir());
  const lockPath = statePath(`${name}.lock`);
  const deadline = Date.now() + timeoutMs;
  let token;
  while ((token = tryAcquire(lockPath)) === null) {
    if (Date.now() > deadline) throw lockTimeout(lockPath);
    await new Promise((resolve) => setTimeout(resolve, retryDelay()));
  }
  try {
    return await fn();
  } finally {
    release(lockPath, token);
  }
}

// --- Config -----------------------------------------------------------------

const DEFAULT_SECONDS = {
  keepDoneSeconds: 180,
  staleWorkingSeconds: 1_800,
  staleWaitingSeconds: 21_600,
};

/** Fills defaults and rejects unusable values, keeping unknown keys intact. */
export function normalizeConfig(raw) {
  if (raw === undefined) raw = {};
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("config.json must contain a JSON object");
  }
  const text = (value) => (typeof value === "string" && value.trim() ? value.trim() : null);
  const config = {
    ...raw,
    relayUrl: text(raw.relayUrl) ?? DEFAULT_RELAY_URL,
    channelId: text(raw.channelId),
    channelToken: text(raw.channelToken),
    hostLabel: text(raw.hostLabel) ?? os.hostname().replace(/\.local$/, ""),
    privacyMode: raw.privacyMode ?? "titles",
    skipInsideBb: raw.skipInsideBb !== false,
  };
  if (config.privacyMode !== "titles" && config.privacyMode !== "masked") {
    throw new Error('config.json: privacyMode must be "titles" or "masked"');
  }
  for (const [key, fallback] of Object.entries(DEFAULT_SECONDS)) {
    const value = raw[key] ?? fallback;
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
      throw new Error(`config.json: ${key} must be a non-negative number`);
    }
    config[key] = value;
  }
  return config;
}

export function loadConfig() {
  let raw;
  try {
    raw = readJson(configPath());
  } catch (err) {
    if (err instanceof SyntaxError) throw new Error("config.json is not valid JSON");
    throw err;
  }
  return normalizeConfig(raw);
}

export function updateConfig(patch) {
  return withLock("config", () => {
    const config = normalizeConfig({ ...loadConfig(), ...patch });
    writeJsonAtomic(configPath(), config);
    return config;
  });
}

// --- Sessions ---------------------------------------------------------------
//
// sessions.json: { version: 1, sessions: { [sessionId]: Session } }
// Session timestamps (`since`, `updatedAt`, `doneAt`, `turnStartedAt`) are unix
// milliseconds. `tone: null` means "known, but not on the board".

export function loadState() {
  let raw;
  try {
    raw = readJson(statePath("sessions.json"));
  } catch (err) {
    // Writes are atomic, so this is outside damage; sessions re-register on their next event.
    if (!(err instanceof SyntaxError)) throw err;
  }
  const sessions = Object.create(null);
  if (raw?.sessions && typeof raw.sessions === "object") Object.assign(sessions, raw.sessions);
  return { version: 1, sessions };
}

/** Read-modify-write of sessions.json under the cross-process lock. */
export function updateState(mutate) {
  return withLock("sessions", () => {
    const state = loadState();
    const before = JSON.stringify(state);
    const result = mutate(state);
    if (JSON.stringify(state) !== before) writeJsonAtomic(statePath("sessions.json"), state);
    return result;
  });
}

/** When a session leaves the board (or, for off-board ones, is forgotten). */
export function sessionExpiresAt(session, config) {
  switch (session.tone) {
    case "done":
      return (session.doneAt ?? session.updatedAt) + config.keepDoneSeconds * 1000;
    case "working":
      return session.updatedAt + config.staleWorkingSeconds * 1000;
    default:
      return session.updatedAt + config.staleWaitingSeconds * 1000;
  }
}

export function pruneSessions(state, config, now) {
  for (const [id, session] of Object.entries(state.sessions)) {
    if (now < sessionExpiresAt(session, config)) continue;
    if (session.tone === "done") {
      // Keep the entry off-board: a late idle notification must not revive it.
      Object.assign(session, { tone: null, code: null, detail: null, updatedAt: now });
    } else {
      delete state.sessions[id];
    }
  }
}
