// Session title from the workspace, and final-message recovery from the transcript.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const MAX_TITLE = 32;
export const MAX_DETAIL = 64;
const TRANSCRIPT_TAIL_BYTES = 256 * 1024;

/** One clean line of at most `max` UTF-16 units, never cutting a surrogate pair. */
export function cleanLine(value, max) {
  if (typeof value !== "string") return "";
  const line = value.replace(/[\s\p{Cc}]+/gu, " ").trim();
  if (line.length <= max) return line;
  return `${line.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, "").trimEnd()}…`;
}

const readLine = (file) => fs.readFileSync(file, "utf8").trim();

/** Repository name and branch, read straight from `.git` (no `git` subprocess). */
function readGitInfo(cwd) {
  for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
    const dotGit = path.join(dir, ".git");
    const stat = fs.statSync(dotGit, { throwIfNoEntry: false });
    if (!stat) {
      if (path.dirname(dir) === dir) return null;
      continue;
    }
    let gitDir = dotGit;
    let root = dir;
    if (stat.isFile()) {
      gitDir = path.resolve(dir, readLine(dotGit).replace(/^gitdir:\s*/, ""));
      const commonDirFile = path.join(gitDir, "commondir");
      if (fs.existsSync(commonDirFile)) {
        // Linked worktree: name it after the main repository.
        const commonDir = path.resolve(gitDir, readLine(commonDirFile));
        root = path.basename(commonDir) === ".git" ? path.dirname(commonDir) : commonDir;
      }
    }
    const branch = readLine(path.join(gitDir, "HEAD")).match(/^ref: refs\/heads\/(.+)$/)?.[1] ?? null;
    return { name: path.basename(root).replace(/\.git$/, ""), branch };
  }
}

/** `repo · branch`, or just the directory name outside git and on the main branch. */
export function describeWorkspace(cwd) {
  const dir = typeof cwd === "string" && cwd ? cwd : process.cwd();
  let git = null;
  try {
    git = readGitInfo(dir);
  } catch {
    // Unreadable or unusual git layout: fall back to the directory name.
  }
  const base = git?.name || (path.resolve(dir) === os.homedir() ? "~" : path.basename(dir)) || dir;
  const hint = git?.branch && !/^(?:main|master)$/.test(git.branch) ? ` · ${git.branch}` : "";
  return cleanLine(base + hint, MAX_TITLE);
}

function messageText(content) {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content
    .filter((block) => block?.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("\n")
    .trim();
}

/** Last assistant text of the current turn, or null. Reads only the end of the file. */
export function readLastAssistantMessage(transcriptPath) {
  if (typeof transcriptPath !== "string" || !transcriptPath) return null;
  const file = transcriptPath.replace(/^~(?=[/\\])/, os.homedir());
  let raw;
  let fd;
  try {
    fd = fs.openSync(file, "r");
    const { size } = fs.fstatSync(fd);
    const buffer = Buffer.alloc(Math.min(size, TRANSCRIPT_TAIL_BYTES));
    fs.readSync(fd, buffer, 0, buffer.length, size - buffer.length);
    raw = buffer.toString("utf8");
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  for (const line of raw.split("\n").reverse()) {
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue; // Blank, or cut by the tail window.
    }
    if (entry?.isSidechain || entry?.isMeta) continue;
    const text = messageText(entry?.message?.content);
    if (!text) continue; // Tool calls and tool results.
    if (entry.type === "assistant") return text;
    if (entry.type === "user") return null; // Reached the prompt: this turn has no text yet.
  }
  return null;
}
