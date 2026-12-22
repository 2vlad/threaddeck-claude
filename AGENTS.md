# threaddeck-claude — project instructions

Public Claude Code plugin: hooks mirror session status to the ThreadDeck Relay (iOS Live Activities). Plain Node.js >= 20 ESM.

## Map
- `hooks/hooks.json` → `bin/threaddeck-claude.mjs hook <Event>` → `src/hooks.mjs` (state transitions) → `src/board.mjs` (payload, push).
- `src/daemon.mjs`: heartbeat process and detached pushes. `src/state.mjs`: config, `sessions.json`, locks.
- `src/classifier.mjs`: final-message rules, kept in step with `bb-plugin-threaddeck/src/classifier.ts`.
- `src/cli.mjs`, `src/qr.mjs`: user commands. `skills/threaddeck/SKILL.md`: how Claude uses them.

## Rules
- **Public repository:** no private hostnames, personal addresses, credentials, or internal notes. New URL hosts go through the allowlist in `scripts/hygiene.mjs`.
- **No runtime dependencies and no build step:** the plugin runs straight from Claude Code's plugin cache.
- **Hooks fail open:** exit 0, no stdout or stderr, no waiting for the network. `SessionEnd` hooks get 1.5 s in total, and plugins cannot raise it.
- Hooks stay synchronous (no `async` in `hooks.json`): parallel hooks could apply events out of order.
- In `masked` mode, `title`, `detail`, and `url` never leave the machine. Prompts, tool input, and replies never do in any mode.
- Mutate `sessions.json` only through `updateState`; send boards only through `pushBoard`, which serializes them.
- Keep the wire format compatible with `threaddeck-relay` (`PUT /v1/board`, pairing).
- The version is in `package.json`, `plugin.json`, `marketplace.json`, and `src/state.mjs`; a test keeps them equal.
- Tests use temporary `THREADDECK_*_DIR` directories and a mock Relay. Never point them at the real config or Relay.
- Run `./verify` (`VERIFY PASS`) before committing.
