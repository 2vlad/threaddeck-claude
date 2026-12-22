// Preloaded into every process of a test sandbox, including detached ones, so that
// cleanup can stop them all. A process that starts after cleanup exits right here.
import fs from "node:fs";
import path from "node:path";

const marker = path.join(process.env.THREADDECK_TEST_PIDS, String(process.pid));
try {
  fs.writeFileSync(marker, "");
} catch {
  process.exit(0);
}
process.on("exit", () => fs.rmSync(marker, { force: true }));
