// Session registry -> `PUT /v1/board` payload, and its delivery to the Relay.
import { createHash } from "node:crypto";
import { putBoard } from "./relay-client.mjs";
import { loadConfig, loadState, readJson, statePath, withLockAsync, writeJsonAtomic } from "./state.mjs";

const MAX_THREADS = 50; // Relay limit
const TONE_RANK = { alert: 0, waiting: 1, done: 2, working: 3 };
export const PUSH_TIMEOUT_MS = 3_000;

export function boardSessions(state) {
  return Object.entries(state.sessions)
    .filter(([, session]) => session.tone !== null)
    .sort(([a, x], [b, y]) => TONE_RANK[x.tone] - TONE_RANK[y.tone] || y.since - x.since || (a < b ? -1 : 1));
}

export function buildBoard(state, config) {
  const masked = config.privacyMode === "masked";
  return {
    hostLabel: config.hostLabel,
    masked,
    threads: boardSessions(state)
      .slice(0, MAX_THREADS)
      .map(([id, session]) => ({
        id,
        // In masked mode the text never leaves this machine; the Relay numbers the tiles.
        ...(masked ? {} : { title: session.title }),
        tone: session.tone,
        code: session.code,
        since: Math.floor(session.since / 1000),
        ...(masked || !session.detail ? {} : { detail: session.detail }),
      })),
  };
}

export const boardHash = (board) => createHash("sha256").update(JSON.stringify(board)).digest("hex").slice(0, 24);

export function readLastSync() {
  try {
    return readJson(statePath("sync.json")) ?? null;
  } catch {
    return null;
  }
}

/**
 * Sends the current board. Pushes are serialized and read the state only once they
 * hold the lock, so a slow old request can never overwrite a newer board, and a burst
 * of hook pushes collapses into one. `force` re-sends an unchanged board (heartbeat).
 */
export function pushBoard({ force = false } = {}) {
  return withLockAsync("push", async () => {
    const config = loadConfig();
    if (!config.channelToken) return { status: "unpaired" };
    const board = buildBoard(loadState(), config);
    const hash = boardHash(board);
    const channelId = config.channelId;
    const last = readLastSync();
    if (!force && last?.ok && last.hash === hash && last.channelId === channelId) {
      return { status: "current", threads: board.threads.length };
    }
    let failure = null;
    try {
      await putBoard(config, board, PUSH_TIMEOUT_MS);
    } catch (err) {
      failure = err;
    }
    const sync = { ok: !failure, at: Date.now(), channelId, hash, threads: board.threads.length };
    if (failure) sync.error = failure.message;
    writeJsonAtomic(statePath("sync.json"), sync);
    return failure
      ? { status: "error", error: failure.message, httpStatus: failure.status ?? 0 }
      : { status: "ok", threads: board.threads.length };
  });
}
