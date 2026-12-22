// Claude Code hook events -> session state transitions.
import { boardHash, buildBoard } from "./board.mjs";
import { classifyFinalMessage } from "./classifier.mjs";
import { ensureDaemon, pushInBackground } from "./daemon.mjs";
import { MAX_DETAIL, cleanLine, describeWorkspace, readLastAssistantMessage } from "./session-info.mjs";
import { loadConfig, pruneSessions, statePath, updateState, writeJsonAtomic } from "./state.mjs";

const STDIN_TIMEOUT_MS = 2_000;
const SESSION_ID_RE = /^[A-Za-z0-9][\w.:-]{0,63}$/;

// `waitingAgent`: which agent's next tool call means "the wait is over".
const MAIN_AGENT = "main";
const ANY_AGENT = "*";

/** `mcp__github__create_issue` -> `create_issue` */
const toolLabel = (name) => cleanLine(typeof name === "string" ? name.replace(/^mcp__.+?__/, "") : "", 48);

function setStatus(session, { tone, code, detail = null }, now, waitingAgent = MAIN_AGENT) {
  Object.assign(session, {
    tone,
    code,
    detail: cleanLine(detail, MAX_DETAIL) || null,
    since: now,
    doneAt: tone === "done" ? now : null,
    waitingAgent,
  });
}

function createSession(cwd, now) {
  return {
    title: describeWorkspace(cwd),
    tone: null,
    code: null,
    detail: null,
    since: now,
    updatedAt: now,
    doneAt: null,
    turnStartedAt: null,
    waitingAgent: MAIN_AGENT,
  };
}

function onToolEvent(session, event, input, agent, now) {
  if (session.tone !== "working") {
    // A subagent that keeps working does not answer someone else's permission prompt.
    if (session.waitingAgent !== ANY_AGENT && session.waitingAgent !== agent) return;
    // Resuming after an approval continues the same turn, so its timer does too.
    const since = session.tone === "waiting" ? session.turnStartedAt ?? now : now;
    setStatus(session, { tone: "working", code: "working" }, now);
    session.since = since;
  }
  if (event === "PostToolUseFailure") {
    session.detail = `${toolLabel(input.tool_name) || "tool"} failed`;
  } else if (event === "PostToolUse") {
    session.detail = null;
  }
}

function onNotification(session, isNew, type, now) {
  const wait = (code) => {
    if (session.tone === "waiting" && session.code === code) return;
    setStatus(session, { tone: "waiting", code }, now, ANY_AGENT);
  };
  switch (type) {
    case "permission_prompt":
      return wait("approval");
    case "elicitation_dialog":
    case "elicitation_url_dialog":
      return wait("choice");
    case "elicitation_response":
    case "elicitation_complete":
      if (session.tone === "waiting" && session.code === "choice") {
        setStatus(session, { tone: "working", code: "working" }, now);
      }
      return;
    case "idle_prompt":
      // Sent ~60 s after *every* turn. It only adds information when no Stop verdict exists
      // (e.g. the turn was interrupted); otherwise each finished task would become a question.
      if (isNew || session.tone === "working") wait("question");
  }
}

/** Applies one hook event to `state` in place. */
export function applyHookEvent(state, event, input, now) {
  const id = input.session_id;
  if (typeof id !== "string" || !SESSION_ID_RE.test(id)) return;
  if (event === "SessionEnd") {
    delete state.sessions[id];
    return;
  }

  const agent = typeof input.agent_id === "string" && input.agent_id ? input.agent_id : MAIN_AGENT;
  const isToolEvent = event === "PreToolUse" || event === "PostToolUse" || event === "PostToolUseFailure";
  const isNew = !state.sessions[id];
  // A background subagent may outlive its session; it must not bring the tile back.
  if (isNew && isToolEvent && agent !== MAIN_AGENT) return;

  const session = state.sessions[id] ?? createSession(input.cwd, now);
  if (isToolEvent) {
    onToolEvent(session, event, input, agent, now);
  } else {
    switch (event) {
      case "SessionStart": // Also fires on resume and mid-turn compaction: keep the status.
        if (!isNew) session.title = describeWorkspace(input.cwd);
        break;
      case "UserPromptSubmit":
        if (!isNew) session.title = describeWorkspace(input.cwd);
        setStatus(session, { tone: "working", code: "working" }, now);
        session.turnStartedAt = now;
        break;
      case "PermissionRequest":
        setStatus(session, { tone: "waiting", code: "approval", detail: toolLabel(input.tool_name) }, now, agent);
        break;
      case "Notification":
        onNotification(session, isNew, input.notification_type, now);
        break;
      case "Stop": {
        const inline = typeof input.last_assistant_message === "string" ? input.last_assistant_message.trim() : "";
        setStatus(session, classifyFinalMessage(inline || readLastAssistantMessage(input.transcript_path)), now);
        break;
      }
      case "StopFailure": {
        const error = typeof input.error === "string" ? input.error.replaceAll("_", " ") : "";
        setStatus(session, { tone: "alert", code: "run_failed", detail: error }, now);
        break;
      }
      default:
        return;
    }
  }
  session.updatedAt = now;
  state.sessions[id] = session;
}

async function readStdin() {
  if (process.stdin.isTTY) return "";
  const chunks = [];
  const timer = setTimeout(() => process.stdin.destroy(), STDIN_TIMEOUT_MS);
  try {
    for await (const chunk of process.stdin) chunks.push(chunk);
  } catch {
    // Destroyed by the timer: use what has arrived.
  } finally {
    clearTimeout(timer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * Entry point of `threaddeck-claude hook <EventName>`. It prints nothing, because Claude
 * Code adds the stdout of some hooks to the conversation. The caller always exits with 0.
 */
export async function runHook(eventName) {
  try {
    const insideBb = Boolean(process.env.BB_THREAD_ID) && process.env.THREADDECK_INCLUDE_BB !== "1";
    const config = loadConfig();
    if (insideBb && config.skipInsideBb) return;

    const raw = await readStdin();
    const input = raw.trim() ? JSON.parse(raw) : {};
    if (input === null || typeof input !== "object") return;
    const event = eventName || input.hook_event_name;

    const { state, changed } = updateState((current) => {
      const before = boardHash(buildBoard(current, config));
      const now = Date.now();
      pruneSessions(current, config, now);
      applyHookEvent(current, event, input, now);
      return { state: current, changed: boardHash(buildBoard(current, config)) !== before };
    });
    if (changed) pushInBackground(config);
    ensureDaemon(state, config);
  } catch (err) {
    // Fail open, but leave a trace for `doctor`.
    writeJsonAtomic(statePath("hook-error.json"), { at: Date.now(), event: eventName ?? null, error: String(err?.message ?? err) });
  }
}
