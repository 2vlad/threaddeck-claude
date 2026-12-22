---
name: threaddeck
description: Connect Claude Code to the ThreadDeck iPhone app and manage it - pair an iPhone, check sync status, switch privacy mode, reset, or diagnose. Use when the user wants Claude Code status on their iPhone Lock Screen or Dynamic Island, asks for a ThreadDeck pairing link, code, or QR, or says ThreadDeck tiles are missing, stale, or offline.
---

# ThreadDeck for Claude Code

Hooks in this plugin mirror every Claude Code session on this machine to the ThreadDeck iPhone app. Manage it with the bundled CLI (Node.js 20+, no install step):

```sh
node "${CLAUDE_PLUGIN_ROOT}/bin/threaddeck-claude.mjs" <command>
```

| Goal | Command |
| --- | --- |
| Connect an iPhone, or add another one | `pair --no-qr` |
| See pairing, privacy, heartbeat, sessions | `status` (`--json` for parsing) |
| Hide or show titles on the phone | `privacy masked` / `privacy titles` |
| Send the board now | `sync` |
| Find out why it does not work | `doctor` |
| Disconnect this machine | `reset` |

## Pairing

1. The user needs the ThreadDeck app (iOS 18+): https://testflight.apple.com/join/McCzgcs3
2. Run `pair --no-qr`.
3. Put the HTTPS link and the 6-digit code **in your reply**: the user may not see command output. They tap the link on the iPhone or type the code in the app. Both work once and expire in 10 minutes; run `pair` again for new ones.
4. If the user wants to scan a QR code, ask them to run `pair` in their own terminal, where it renders correctly.

The link and code grant access to this machine's board. Show them only to the user; never put them in files, commits, or issues.

## Privacy

- `titles` (default) sends the repository or folder name, the branch, the status, and a short detail such as the tool name.
- `masked` sends only the status and timing. The phone shows "Thread 1", "Thread 2".
- Prompts, code, tool input, and replies are never sent in either mode.

## Troubleshooting

Run `doctor` first and act on the `✗` and `!` lines.

- **No tiles after pairing:** a session appears after its first prompt. Sessions opened before the plugin was installed need a restart.
- **HTTP 401:** the Relay no longer knows this machine. Run `pair` again.
- **Inside BB:** sessions with `BB_THREAD_ID` are skipped, because `bb-plugin-threaddeck` already reports them. Set `THREADDECK_INCLUDE_BB=1` to include them.
- **A stuck tile:** a session that crashed leaves the board after 30 minutes without events (6 hours if it was waiting for the user).

`reset` removes the pairing for every iPhone connected to this machine. Confirm with the user before running it.
