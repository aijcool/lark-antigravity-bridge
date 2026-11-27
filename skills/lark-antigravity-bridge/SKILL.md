---
name: lark-antigravity-bridge
description: Install, configure, start, stop, or diagnose the Feishu/Lark to Antigravity CLI (agy) bridge. Use when the user wants a Feishu or Lark bot answered by local Antigravity instead of Claude Code, wants to replace lark-channel-bridge, or asks about lark-antigravity-bridge.
---

# lark-antigravity-bridge

把飞书 / Lark 消息交给本机 `agy -p`（Antigravity CLI headless 模式）的桥。仓库：https://github.com/aijcool/lark-antigravity-bridge

它受 https://github.com/zarazhangrui/lark-coding-agent-bridge 启发，但不是那个项目的 fork，也不调用 `claude`。

## 一定要先核对的事

1. 不要新建飞书应用，除非现有 bot 确实无法接 Antigravity。优先导入已有的 `lark-channel-bridge` profile。
2. 同一个飞书应用同一时间只能有一个长连接客户端。先停掉仍指向 Claude Code 的 `lark-channel-bridge`，再启动本桥。
3. 不要把 App Secret、token 写进仓库、README、对话或 `~/.lark-antigravity/config.json`。Secret 继续留在 `~/.lark-channel` 的加密 keystore，或只放在环境变量 `FEISHU_APP_SECRET` / `LARK_APP_SECRET`。
4. 不要在飞书群或私聊里发测试消息来验证，除非用户明确要求。用 `doctor` 和 `status` 做只读核验。
5. 替换公司机器上的现有链路前，先把 `~/.lark-channel` 和 `~/Library/LaunchAgents/ai.lark-channel-bridge.bot.*.plist` 备份到非桌面路径（例如 `~/Documents/backups/` 下带时间戳的目录）。

## 安装

需要 Node.js >= 20.12.0，以及已经交互式登录过的 `agy`。

```bash
git clone https://github.com/aijcool/lark-antigravity-bridge.git
cd lark-antigravity-bridge
npm install
npm link
```

## 导入现有飞书 bot（推荐）

```bash
lark-antigravity-bridge init --import-lark-channel
lark-antigravity-bridge doctor
```

这会把应用 ID、访问名单、默认工作目录写入 `~/.lark-antigravity/config.json`，并设置 `secretSource.type = lark-channel`。运行时通过 `lark-channel-bridge secrets get` 取 Secret，不另存一份。

如果没有 `lark-channel-bridge`：

```bash
lark-antigravity-bridge init --app-id cli_xxx --workspace /path/to/project
# 在 launchd / shell 环境里提供 FEISHU_APP_SECRET，不要写入配置文件
```

## 替换 Claude Code 链路（macOS）

```bash
# 1. 备份现有配置（示例）
# 2. 确认 agy 可用：agy --version
lark-channel-bridge stop --profile claude
lark-antigravity-bridge start
lark-antigravity-bridge status
lark-antigravity-bridge doctor
```

回读时确认：

- launchd 标签应为 `ai.lark-antigravity-bridge.bot`，且进程参数是 `lark-antigravity-bridge run` 或对应 `dist/cli.js run`
- `ai.lark-channel-bridge.bot.claude` 已停止（不再 KeepAlive 拉起）
- `doctor` 能解析 App Secret（只报告长度，不打印内容），并能找到 `agy`

切回 Claude Code：

```bash
lark-antigravity-bridge stop
lark-channel-bridge start --profile claude
```

## 飞书里的用法

- 私聊直接发任务；群默认需要 @机器人
- `/help` `/new` `/cd <path>` `/ws` `/status` `/stop` `/invite group`
- 每个会话对应一个 `agy --conversation` id，存在 `~/.lark-antigravity/sessions.json`

## 本机路径

| 路径 | 用途 |
|---|---|
| `~/.lark-antigravity/config.json` | 桥配置（无 Secret） |
| `~/.lark-antigravity/sessions.json` | 会话 |
| `~/.lark-antigravity/logs/` | 守护进程日志 |
| `~/Library/LaunchAgents/ai.lark-antigravity-bridge.bot.plist` | macOS 服务 |
| `~/.gemini/config/skills/lark-antigravity-bridge/` | Antigravity 全局技能（App + CLI 都会加载） |

公司机器若需要技能生效，把本目录的 `SKILL.md` 复制到 `~/.gemini/config/skills/lark-antigravity-bridge/SKILL.md`，不要堆到公司机桌面。
