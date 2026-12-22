// Minimal client for the ThreadDeck Relay HTTP contract.
import { VERSION } from "./state.mjs";

export class RelayError extends Error {
  constructor(message, status = 0) {
    super(message);
    this.name = "RelayError";
    this.status = status; // 0 = no HTTP response
  }
}

function endpoint(relayUrl, path) {
  let url;
  try {
    url = new URL(relayUrl);
  } catch {
    throw new RelayError("relayUrl is not a valid URL");
  }
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  // The channel token travels in a header, so plain HTTP is limited to this machine.
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    throw new RelayError("relayUrl must use https:// (http:// is allowed for localhost only)");
  }
  return url.href.replace(/\/+$/, "") + path;
}

// Below LOCK_STALE_MS: requests are made while holding a lock.
const REQUEST_TIMEOUT_MS = 4_000;

async function request(relayUrl, method, path, { token, body, timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  const url = endpoint(relayUrl, path);
  const headers = { accept: "application/json", "user-agent": `threaddeck-claude/${VERSION}` };
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  let response;
  let text;
  try {
    response = await fetch(url, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
    text = await response.text();
  } catch (err) {
    const reason = err.name === "TimeoutError" ? `timed out after ${timeoutMs} ms` : err.cause?.code ?? err.message;
    throw new RelayError(`Relay ${method} ${path}: ${reason}`);
  }
  if (!response.ok) throw new RelayError(`Relay ${method} ${path}: HTTP ${response.status}`, response.status);
  try {
    return JSON.parse(text);
  } catch {
    throw new RelayError(`Relay ${method} ${path}: response is not JSON`, response.status);
  }
}

function assertPairing(data, ...required) {
  for (const key of ["channelId", "pairSecret", "pairCode", "pairUrl", ...required]) {
    if (typeof data?.[key] !== "string" || !data[key]) throw new RelayError(`Relay pairing response has no ${key}`);
  }
  return data;
}

export async function createChannel(config) {
  const data = await request(config.relayUrl, "POST", "/v1/channels", { body: { hostLabel: config.hostLabel } });
  return assertPairing(data, "channelToken");
}

export async function rePairChannel(config) {
  const data = await request(config.relayUrl, "POST", "/v1/channels/re-pair", { token: config.channelToken, body: {} });
  return assertPairing(data);
}

export function putBoard(config, board, timeoutMs) {
  return request(config.relayUrl, "PUT", "/v1/board", { token: config.channelToken, body: board, timeoutMs });
}

export function getHealth(config) {
  return request(config.relayUrl, "GET", "/healthz");
}
