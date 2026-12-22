// Deterministic, zero-LLM classification of the final assistant message (EN + RU).

const VERIFY_RE = /\bVERIFY\s+(PASS|FAIL|PARTIAL|INFRA)\b/gi;
const CI_FAIL_RE =
  /\b(?:CI\s+(?:failed|red|broken)|build\s+failed|typecheck\s+failed)\b|(?<!\b(?:0|no|zero)\s+)\btests?\s+failed\b(?!\s*[:=]\s*0\b)|тесты\s+упали|сборка\s+упала|CI\s+красн/i;
const BLOCKED_RE =
  /\bCAPGAP\b|\bblocked\s+(?:on|by)\b|заблокирован[ао]?|нужен\s+доступ|нет\s+доступа/i;
const DEPLOY_PENDING_RE =
  /\b(?:not\s+deployed|pending\s+deploy|deploy\s+pending|ready\s+to\s+deploy|unpushed\s+commits?)\b|не\s+задепло(?:ил|ено|ен)|нужен\s+деплой|ожидает\s+деплоя/i;
const APPROVAL_RE =
  /\b(?:please\s+(?:confirm|approve)|awaiting\s+(?:your\s+)?(?:approval|confirmation)|ready\s+to\s+(?:send|push|merge|delete))\b|подтверди(?:те)?|одобри(?:те)?|можно\s+(?:отправлять|пушить|мержить|удалять)\?/i;
// `\b` is ASCII-only in JavaScript, so it must not be used next to Cyrillic letters.
const CHOICE_RE =
  /\b(?:which\s+(?:option|approach|one)|choose\s+(?:one|between)|pick\s+(?:one|an\s+option))\b|какой\s+вариант|выбери(?:те)?\s+вариант|вариант\s+1\b[\s\S]{0,120}вариант\s+2\b/i;
// A question mark may be followed by closing quotes, brackets, or Markdown emphasis.
const QUESTION_RE = /[?？][\s"'»”’)\]*_`]*$/;

const TAIL_CHARS = 1_600;

export function classifyFinalMessage(text) {
  const raw = typeof text === "string" ? text.trim() : "";
  // Verdicts and questions live at the end of the message.
  const tail = raw.slice(-TAIL_CHARS);

  // The last verdict wins: "VERIFY FAIL … fixed … VERIFY PASS" is a pass.
  const verdict = [...tail.matchAll(VERIFY_RE)].at(-1)?.[1].toUpperCase();
  if (verdict && verdict !== "PASS") {
    return { tone: "alert", code: "ci_failed", detail: `verify ${verdict.toLowerCase()}` };
  }
  if (DEPLOY_PENDING_RE.test(tail)) return { tone: "alert", code: "deploy_pending", detail: "deploy pending" };
  if (BLOCKED_RE.test(tail)) return { tone: "alert", code: "blocked", detail: "blocked" };
  if (!verdict && CI_FAIL_RE.test(tail)) return { tone: "alert", code: "ci_failed", detail: "check failed" };

  const prose = tail.replace(/```[\s\S]*?```/g, " ").trim();
  const ending = prose.split(/\n{2,}/).slice(-2).join("\n").trim();
  if (CHOICE_RE.test(ending)) return { tone: "waiting", code: "choice", detail: null };
  if (APPROVAL_RE.test(ending)) return { tone: "waiting", code: "approval", detail: null };
  if (QUESTION_RE.test(ending)) return { tone: "waiting", code: "question", detail: null };

  return { tone: "done", code: "done", detail: null };
}
