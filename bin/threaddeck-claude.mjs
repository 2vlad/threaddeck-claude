#!/usr/bin/env node
const [command, ...args] = process.argv.slice(2);

if (command === "hook") {
  // Fail open: whatever happens here, Claude Code must continue as if the hook did not exist.
  const leave = () => process.exit(0);
  process.on("uncaughtException", leave);
  process.on("unhandledRejection", leave);
  setTimeout(leave, 9_000).unref();
  try {
    const { runHook } = await import("../src/hooks.mjs");
    await runHook(args[0]);
  } catch {
    // Not even the error could be recorded.
  }
  leave();
} else {
  const { runCli } = await import("../src/cli.mjs");
  process.exitCode = await runCli([command, ...args]);
}
