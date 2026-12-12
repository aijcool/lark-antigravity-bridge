---
name: lark-antigravity-bridge
description: Install, configure, start, stop, update, or diagnose the Feishu/Lark to Antigravity CLI (agy) bridge. Use when the user wants a Feishu or Lark bot answered by local Antigravity instead of Claude Code, wants to replace lark-channel-bridge, or asks about lark-antigravity-bridge.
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

## 安装与 `npx` 快速启动

需要 Node.js >= 20.12.0，以及已经交互式登录过的 `agy`。

### 方式一：`npx` 免安装（支持 npm 或 GitHub 直跑）

```bash
# 已发布 npm 时：
npx lark-antigravity-bridge@latest init --import-lark-channel --install-skill
npx lark-antigravity-bridge@latest doctor
npx lark-antigravity-bridge@latest start

# 未发布 npm 或直拉 GitHub 最新 main 时：
npx github:aijcool/lark-antigravity-bridge init --import-lark-channel --install-skill
npx github:aijcool/lark-antigravity-bridge start
```

`start` 在 `_npx` 临时缓存中执行时，会自动把生产运行时固化到 `~/.lark-antigravity/runtime/app`，保证 `launchd` 长期稳定运行。

### 方式二：源码克隆开发

```bash
git clone https://github.com/aijcool/lark-antigravity-bridge.git
cd lark-antigravity-bridge
npm install
npm link
lark-antigravity-bridge install-skill
```

## 版本检测与更新

- 守护进程默认每 12 小时自动检测远端新版本（npm 优先，GitHub 回退），在 `status`、`doctor` 及飞书 `/status` 中提示。
- 手动升级：`lark-antigravity-bridge update`（或在飞书由管理员发送 `/update`）。
- 开启/关闭空闲自动升级：`lark-antigravity-bridge auto-update on` / `off`。

## 替换 Claude Code 链路（macOS）

```bash
lark-channel-bridge stop --profile claude
lark-antigravity-bridge start
lark-antigravity-bridge status
lark-antigravity-bridge doctor
```

回读时确认：

- launchd 标签应为 `ai.lark-antigravity-bridge.bot`，且进程入口不在 `_npx` 临时目录、Node 路径为稳定软链（如 `/opt/homebrew/bin/node`）且含飞书 `NO_PROXY`
- `ai.lark-channel-bridge.bot.claude` 已停止（不再 KeepAlive 拉起）
- `doctor` 能解析 App Secret（只报告长度，不打印内容），并能找到 `agy`

切回 Claude Code：

```bash
lark-antigravity-bridge stop
lark-channel-bridge start --profile claude
```

## 飞书里的用法

- 私聊直接发任务；群默认需要 @机器人；支持图片、富文本、文件附件与「引用回复」历史上下文
- `/help` `/new` `/cd <path>` `/ws` `/model` `/mode` `/status` `/stop` `/update` `/invite group`
- 每个会话对应一个 `agy --conversation` id，存在 `~/.lark-antigravity/sessions.json`

## 本机路径

| 路径 | 用途 |
|---|---|
| `~/.lark-antigravity/config.json` | 桥配置（无 Secret） |
| `~/.lark-antigravity/sessions.json` | 会话（含 cwd / model / mode） |
| `~/.lark-antigravity/runtime/` | `npx` 固化与 `update` 更新的生产运行时 |
| `~/.lark-antigravity/logs/` | 守护进程日志 |
| `~/Library/LaunchAgents/ai.lark-antigravity-bridge.bot.plist` | macOS 服务 |
| `~/.gemini/config/skills/lark-antigravity-bridge/` | Antigravity 全局技能（`install-skill` 自动安装） |
