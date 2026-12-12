# lark-antigravity-bridge

A small bot that bridges **Feishu / Lark** messenger with the local **Antigravity CLI** (`agy`). Send a DM, or `@bot` in a group, and the message is executed with `agy -p` in headless (print) mode.

This is an original Antigravity-focused implementation inspired by [zarazhangrui/lark-coding-agent-bridge](https://github.com/zarazhangrui/lark-coding-agent-bridge) (`lark-channel-bridge`), which talks to Claude Code or Codex. This project does **not** fork that codebase and does **not** invoke `claude`. It uses the official Feishu Node SDK long connection and the official [Antigravity CLI headless mode](https://antigravity.google/docs/cli/headless/).

中文说明见 [README.zh.md](./README.zh.md)。

## What it does

- Forwards Feishu / Lark text, image, rich-text (`post`), file attachments, and quoted reply context to local `agy -p --output-format stream-json`.
- Renders replies with **Feishu Card JSON 2.0** (`schema: "2.0"`): native GFM tables, inline code backticks, fenced code blocks, collapsible tool-call history panels, and UTF-8 byte-aware multi-card chunking (preserving code fences and repeating table headers across continuation cards).
- Keeps one Antigravity conversation per chat (or topic thread) via `agy --conversation`, with per-session model (`/model`) and mode (`/mode`) overrides.
- Built-in duplicate-event deduplication (`message_id` TTL cache), idle timeout protection for hung runs, and automatic `NO_PROXY` hardening for macOS `launchd`.
- Works out of the box via `npx` (auto-persisting the runtime under `~/.lark-antigravity/runtime` when registering `launchd` so npm cache cleanups never break the daemon), with periodic update detection and one-command CLI or in-chat `/update`.
- Reuses an existing Feishu app (for example the PersonalAgent already bound by `lark-channel-bridge`). It does **not** create a new Feishu app and never writes App Secrets into the repo or into `config.json`.

## Prerequisites

- Node.js >= 20.12.0
- A logged-in Antigravity CLI: `agy`, see https://antigravity.google/docs/cli/headless/
- A Feishu / Lark app with the `im.message.receive_v1` event and long-connection (WebSocket) subscription already enabled — the same kind of app `lark-channel-bridge` uses (enable `im:resource` as well to download image/file attachments)

If you already run `lark-channel-bridge` for Claude Code, import that profile instead of creating a second app.

## Quick start (`npx` — zero global install)

Once published to npm (or directly via GitHub `npx github:aijcool/lark-antigravity-bridge`):

```bash
npx lark-antigravity-bridge@latest init --import-lark-channel --install-skill
npx lark-antigravity-bridge@latest doctor
lark-channel-bridge stop --profile claude   # if sharing the same Feishu app
npx lark-antigravity-bridge@latest start
```

When `start` runs inside an ephemeral `_npx` cache directory, it automatically copies a clean production runtime into `~/.lark-antigravity/runtime/app` so the macOS `launchd` daemon survives npm cache cleanups.

### Global / source install

```bash
npm install -g lark-antigravity-bridge
# or from source:
git clone https://github.com/aijcool/lark-antigravity-bridge.git
cd lark-antigravity-bridge && npm install && npm link
```

## Version detection & updates

- **Automatic version check**: By default (`autoUpdate.check = true`), the daemon checks npm (falling back to GitHub `main`) on startup and every 12 hours, surfacing new versions in `/status`, `status`, and `doctor`.
- **Manual one-command upgrade**:
  - Host CLI: `lark-antigravity-bridge update` (or `npx lark-antigravity-bridge@latest update`)
  - In Feishu (admin / app owner): send `/update`
- **Optional unattended idle auto-update**:
  - Enable: `lark-antigravity-bridge auto-update on` (downloads into `~/.lark-antigravity/runtime/pkg` and restarts `launchd` automatically when no `agy` task is running)
  - Disable: `lark-antigravity-bridge auto-update off`

## Commands

### Host CLI

```text
lark-antigravity-bridge init [--import-lark-channel] [--profile <name>] [--app-id <id>] [--auto-update] [--install-skill]
lark-antigravity-bridge doctor
lark-antigravity-bridge run
lark-antigravity-bridge start | stop | restart | status | unregister
lark-antigravity-bridge update [--check] [--source auto|npm|github] [--force] [--restart]
lark-antigravity-bridge auto-update [on|off|status]
lark-antigravity-bridge install-skill
```

### Slash commands in Feishu / Lark

| Command | Effect |
|---|---|
| `/help` | Help card |
| `/new`, `/reset` | Clear the current Antigravity conversation |
| `/cd <path>` | Switch working directory and start a new conversation |
| `/ws list` / `/ws save <name>` / `/ws use <name>` / `/ws remove <name>` | Named workspaces |
| `/model` / `/model <id>` / `/model reset` | List `agy models`, override model for this chat, or reset to default |
| `/mode [auto \| accept-edits \| plan \| reset]` | Show or override execution mode for this chat |
| `/status` | Version, update availability, app, `agy` binary, model, mode, cwd, conversation id |
| `/stop` | Stop the in-flight `agy` process |
| `/update` | Check and apply latest bridge update in background (admins / owners only) |
| `/invite group` | Allow the current group (admins / owners only) |

## Data directories

| Path | Content |
|---|---|
| `~/.lark-antigravity/config.json` | App id, access lists, workspaces, `agy` & `autoUpdate` options. **No App Secret.** |
| `~/.lark-antigravity/sessions.json` | Per-chat conversation id, cwd, model, and mode overrides |
| `~/.lark-antigravity/runtime/` | Persisted production runtime for `npx` and `update` |
| `~/.lark-antigravity/media/` | Downloaded Feishu image/file attachments (auto-pruned) |
| `~/.lark-antigravity/logs/` | launchd stdout/stderr |
| `~/Library/LaunchAgents/ai.lark-antigravity-bridge.bot.plist` | macOS service |

## Switching back to Claude Code

```bash
lark-antigravity-bridge stop
lark-channel-bridge start --profile claude
```

The original `lark-channel-bridge` config under `~/.lark-channel` is left untouched.

## License

[MIT](./LICENSE)
