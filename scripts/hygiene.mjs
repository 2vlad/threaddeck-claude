// Fails when a publishable file contains personal data, secrets, or an unexpected URL host.
import { execFileSync } from "node:child_process";
import fs from "node:fs";

const ALLOWED_HOSTS = new Set([
  "127.0.0.1",
  "github.com",
  "relay.example.com",
  "relay.vladisdoing.uk",
  "testflight.apple.com",
]);
const FORBIDDEN = {
  "home directory path": /(?:\/home|\/Users)\/[a-z][\w.-]*/i,
  "email address": /\b[\w.+-]+@[\w-]+(?:\.[\w-]+)*\.[a-z]{2,}\b/i,
  "private key": /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  "access token": /\b(?:sk-[\w-]{16,}|gh[opsu]_\w{20,}|github_pat_\w{20,}|xox[abps]-[\w-]{10,}|AKIA[A-Z0-9]{16})\b/,
  "bearer credential": /\bBearer [\w-]{20,}/,
  "IP address": /\b(?!127\.0\.0\.1\b)(?:\d{1,3}\.){3}\d{1,3}\b/,
};

const files = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], { encoding: "utf8" })
  .split("\0")
  .filter((file) => file && fs.existsSync(file));

const problems = [];
for (const file of files) {
  fs.readFileSync(file, "utf8")
    .split("\n")
    .forEach((line, index) => {
      const report = (what) => problems.push(`${file}:${index + 1}: ${what}`);
      for (const [what, pattern] of Object.entries(FORBIDDEN)) if (pattern.test(line)) report(what);
      for (const [, host] of line.matchAll(/https?:\/\/([a-z0-9.-]*[a-z0-9])/gi)) {
        if (!ALLOWED_HOSTS.has(host)) report(`URL host "${host}" is not on the allowlist`);
      }
    });
}

if (Object.keys(JSON.parse(fs.readFileSync("package.json", "utf8")).dependencies ?? {}).length > 0) {
  problems.push("package.json: runtime dependencies are not allowed");
}

if (problems.length > 0) {
  console.error(problems.join("\n"));
  process.exit(1);
}
console.log(`hygiene: ${files.length} files are clean`);
