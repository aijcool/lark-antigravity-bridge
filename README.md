# lark-antigravity-bridge

A small bot that bridges **Feishu / Lark** messenger with the local **Antigravity CLI** (`agy`). Send a DM, or `@bot` in a group, and the message is executed with `agy -p` in headless (print) mode.

This is an original Antigravity-focused implementation inspired by [zarazhangrui/lark-coding-agent-bridge](https://github.com/zarazhangrui/lark-coding-agent-bridge) (`lark-channel-bridge`), which talks to Claude Code or Codex. This project does **not** fork that codebase and does **not** invoke `claude`. It uses the official Feishu Node SDK long connection and the official [Antigravity CLI headless mode](https://antigravity.google/docs/cli/headless/).

中文说明见 [README.zh.md](./README.zh.md)。

## What it does

- Forwards Feishu / Lark text messages to local `agy -p --output-format stream-json`.
- Streams progress onto one interactive card (text deltas and tool names).
- Keeps one Antigravity conversation per chat (or topic thread) via `agy --conversation`.
- Slash commands: `/help`, `/new`, `/cd`, `/ws`, `/status`, `/stop`, `/invite group`.
- Reuses an existing Feishu app (for example the PersonalAgent already bound by `lark-channel-bridge`). It does **not** create a new Feishu app and never writes App Secrets into the repo or into `config.json`.

## Prerequisites

- Node.js >= 20.12.0
- A logged-in Antigravity CLI: `agy`, see https://antigravity.google/docs/cli/headless/
- A Feishu / Lark app with the `im.message.receive_v1` event and long-connection (WebSocket) subscription already enabled — the same kind of app `lark-channel-bridge` uses

If you already run `lark-channel-bridge` for Claude Code, import that profile instead of creating a second app.

## Install

```bash
git clone https://github.com/aijcool/lark-antigravity-bridge.git
cd lark-antigravity-bridge
npm install
npm link
```

## First-time setup

Import the existing `lark-channel-bridge` profile (app id, access lists, default workspace). The App Secret stays in `~/.lark-channel` and is resolved at runtime through `lark-channel-bridge secrets get`:

```bash
lark-antigravity-bridge init --import-lark-channel
lark-antigravity-bridge doctor
```

Or point at an app yourself and supply the secret via the environment (do not put it in the config file):

```bash
lark-antigravity-bridge init --app-id cli_xxx --workspace /path/to/project
export FEISHU_APP_SECRET='…'
```

Config is written to `~/.lark-antigravity/config.json` (mode `0600`). Sessions go to `~/.lark-antigravity/sessions.json`.

**Only one WebSocket client should own a given app at a time.** If `lark-channel-bridge` is still running against the same app, stop it before starting this bridge:

```bash
lark-channel-bridge stop --profile claude   # example
lark-antigravity-bridge start               # macOS launchd user agent
# or, for a foreground debug run:
lark-antigravity-bridge run
```

## Commands

### Host CLI

```text
lark-antigravity-bridge init [--import-lark-channel] [--profile <name>] [--app-id <id>]
lark-antigravity-bridge doctor
lark-antigravity-bridge run
lark-antigravity-bridge start | stop | restart | status | unregister
```

`start` / `stop` / `status` manage a macOS launchd user agent named `ai.lark-antigravity-bridge.bot`. On other platforms, use `run`.

### Slash commands in Feishu / Lark

| Command | Effect |
|---|---|
| `/help` | Help card |
| `/new`, `/reset` | Clear the current Antigravity conversation |
| `/cd <path>` | Switch working directory and start a new conversation |
| `/ws list` / `/ws save <name>` / `/ws use <name>` / `/ws remove <name>` | Named workspaces |
| `/status` | App, `agy` binary, cwd, conversation id, run state |
| `/stop` | Stop the in-flight `agy` process |
| `/invite group` | Allow the current group (admins / owners only) |

DMs do not need an @ mention. Groups require `@bot` by default, matching the access lists imported from `lark-channel-bridge` (`allowedUsers`, `allowedChats`, `admins`). On startup the bridge also looks up the current Feishu/Lark app owner and automatically allows them, so you do not need to add yourself to `allowedUsers`. That owner id is kept in memory only and is not written to the config file.

## How the agent is invoked

Each user prompt becomes:

```bash
agy -p "<prompt>" --output-format stream-json \
    [--conversation <id>] --mode auto --dangerously-skip-permissions \
    --add-dir <cwd>
```

See the [headless mode docs](https://antigravity.google/docs/cli/headless/) for output events (`init`, `step_update`, `result`) and for `--conversation`. Authenticate `agy` once interactively on that machine before running the bridge as a daemon.

Permission mapping in `config.json`:

- `agy.mode`: `auto` | `accept-edits` | `plan`
- `agy.dangerouslySkipPermissions`: forwarded as `--dangerously-skip-permissions`

## Data directories

| Path | Content |
|---|---|
| `~/.lark-antigravity/config.json` | App id, access lists, workspaces, `agy` options. **No App Secret.** |
| `~/.lark-antigravity/sessions.json` | Per-chat conversation id and cwd |
| `~/.lark-antigravity/logs/` | launchd stdout/stderr |
| `~/Library/LaunchAgents/ai.lark-antigravity-bridge.bot.plist` | macOS service |

Set `LARK_ANTIGRAVITY_HOME` to move the state directory. Set `FEISHU_APP_SECRET` or `LARK_APP_SECRET` to override keystore lookup.

## Switching back to Claude Code

```bash
lark-antigravity-bridge stop
lark-channel-bridge start --profile claude
```

The original `lark-channel-bridge` config under `~/.lark-channel` is left in place.

## License

[MIT](./LICENSE)
