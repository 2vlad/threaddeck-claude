Claude Code status on the iPhone Lock Screen & Dynamic Island via ThreadDeck.

# threaddeck-claude

A Claude Code plugin that shows what your sessions are doing in an iOS Live Activity: working, waiting for you, done, or failed. You get a push when Claude needs an approval or a run breaks, so you can leave the desk.

It works in any terminal or IDE that runs Claude Code. There is nothing to build and there are no npm dependencies.

## Install

You need Node.js 20+ and the ThreadDeck app for iOS 18+ ([TestFlight](https://testflight.apple.com/join/McCzgcs3)).

```sh
claude plugin marketplace add 2vlad/threaddeck-claude
claude plugin install threaddeck@threaddeck
```

Start a new Claude Code session and ask it to **"pair ThreadDeck with my iPhone"**. Tap the link on the phone or type the 6-digit code. Tiles appear after the next prompt.

## What you see

| Tile | When |
| --- | --- |
| **Working** | You sent a prompt, or Claude is running tools |
| **Waiting** | A permission request, a question, or a choice |
| **Done** | The turn finished; the tile disappears after 3 minutes |
| **Alert** | An API error, failed checks, a pending deploy, or a blocker |

The verdict at the end of a turn comes from fixed text rules (English and Russian) that run on your machine. No model is called.

## Commands

The plugin's skill runs these for you. To run them yourself, clone the repository and use `node bin/threaddeck-claude.mjs <command>`.

| Command | Purpose |
| --- | --- |
| `pair [--no-qr] [--json]` | Connect an iPhone; repeat to add another one |
| `status [--json]` | Pairing, privacy mode, heartbeat, and sessions |
| `sync` | Send the current board now |
| `privacy <titles\|masked>` | Show or hide titles on the phone |
| `reset` | Remove the pairing and clear all local sessions |
| `doctor` | Check Node.js, config, permissions, Relay, and heartbeat |

## Privacy

Status goes through the ThreadDeck Relay (`https://relay.vladisdoing.uk`), which delivers it to your phone with Apple Push Notifications.

| | `titles` (default) | `masked` |
| --- | --- | --- |
| Host label, session ID, status, timing | sent | sent |
| Repository or folder name, branch | sent | not sent |
| Tool name or error type | sent | not sent |
| Prompts, code, tool input, replies | never sent | never sent |

The channel token is stored in `~/.config/threaddeck-claude/config.json` with mode `0600`. See the [Relay privacy policy](https://relay.vladisdoing.uk/privacy).

## Configuration

Edit `~/.config/threaddeck-claude/config.json`:

| Key | Default | Meaning |
| --- | --- | --- |
| `relayUrl` | `https://relay.vladisdoing.uk` | Relay address; HTTPS, or HTTP on localhost |
| `hostLabel` | hostname | Machine name on the phone |
| `privacyMode` | `titles` | `titles` or `masked` |
| `keepDoneSeconds` | `180` | How long a finished tile stays |
| `staleWorkingSeconds` | `1800` | Drop a working session after this much silence |
| `staleWaitingSeconds` | `21600` | The same for waiting and alert tiles |
| `skipInsideBb` | `true` | Ignore sessions inside BB, which has [its own plugin](https://github.com/2vlad/bb-plugin-threaddeck) |

`THREADDECK_CONFIG_DIR` and `THREADDECK_STATE_DIR` move the files. `THREADDECK_INCLUDE_BB=1` overrides `skipInsideBb`.

## How it works

1. Each hook updates `~/.local/state/threaddeck-claude/sessions.json` under a file lock and exits. It never waits for the network, prints nothing, and always returns 0.
2. If the board changed, a detached process sends it to the Relay with a 3-second timeout.
3. While there are sessions on the board, one background process repeats it every 90 seconds, because the Relay marks a machine offline after 6 minutes of silence. It exits 2 minutes after the last session ends.

Pressing `Esc` does not trigger a `Stop` hook, so an interrupted session shows as working until the next prompt, an idle notification, or the 30-minute timeout.

## Uninstall

Run `reset` first (ask Claude to "reset ThreadDeck"), then:

```sh
claude plugin uninstall threaddeck@threaddeck
```

## Development

```sh
./verify
claude --plugin-dir .
```

[MIT](LICENSE)
