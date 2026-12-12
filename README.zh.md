# lark-antigravity-bridge

把 **飞书 / Lark** 消息转给本机 **Antigravity CLI**（`agy`）的轻量 bot。私聊直接发，群里 `@机器人`，消息会以 `agy -p` 无界面（headless / print）模式在本地执行。

本项目受 [zarazhangrui/lark-coding-agent-bridge](https://github.com/zarazhangrui/lark-coding-agent-bridge)（npm 包名 `lark-channel-bridge`）启发，但实现是面向 Antigravity 的全新代码，不是对该仓库的 fork，也不会调用 `claude`。飞书侧使用官方 Node SDK 的长连接，Agent 侧使用官方 [Antigravity CLI headless 模式](https://antigravity.google/docs/cli/headless/)。

## 能做什么

- 把飞书文本、图片、富文本（`post`）、文件附件及「引用回复」历史上下文交给本地 `agy -p --output-format stream-json`
- 使用 **飞书卡片 JSON 2.0**（`schema: "2.0"`）流式渲染：原生支持 GFM 表格、行内代码反引号、代码块、工具调用折叠面板，超长回复按 UTF-8 字节智能分片续发（跨片自动闭合代码块并重复表头）
- 每个会话（或话题 thread）用 `agy --conversation` 续上上下文，支持按会话独立切换 `/model` 与 `/mode`
- 内置 `message_id` 事件去重、无输出空闲超时防挂死、`launchd` 自动注入飞书域名 `NO_PROXY` 与稳定 Node 软链解析
- 原生支持 `npx` 免全局安装（注册 `launchd` 服务时自动把运行时固化到 `~/.lark-antigravity/runtime`，不怕 npm 清理 `_npx` 缓存），支持版本自动检测与一键更新
- 复用已有的飞书应用（例如 `lark-channel-bridge` 绑过的 PersonalAgent）。**不会新建飞书应用**，也不会把 App Secret 写入仓库或 `config.json`

## 环境要求

- Node.js >= 20.12.0
- 已登录的 Antigravity CLI：`agy`，参见 https://antigravity.google/docs/cli/headless/
- 已开通 `im.message.receive_v1` 事件且使用「长连接」订阅的飞书 / Lark 应用（如需下载图片和文件附件，需同时开通 `im:resource` 权限）

如果机器上已经在用 `lark-channel-bridge` 接 Claude Code，直接导入该 profile 即可，无需新建第二个应用。

## 快速上手（`npx` 零安装）

发布到 npm 后（未发 npm 前也可直接用 `npx github:aijcool/lark-antigravity-bridge`）：

```bash
npx lark-antigravity-bridge@latest init --import-lark-channel --install-skill
npx lark-antigravity-bridge@latest doctor
lark-channel-bridge stop --profile claude   # 若共用同一个飞书应用，先停掉旧连接
npx lark-antigravity-bridge@latest start
```

当 `start` 检测到自身运行在 `_npx` 临时缓存目录时，会自动把生产运行时同步固化到 `~/.lark-antigravity/runtime/app`，避免 npm 清缓存导致后台守护进程失效。

### 全局安装或源码安装

```bash
npm install -g lark-antigravity-bridge
# 或源码开发：
git clone https://github.com/aijcool/lark-antigravity-bridge.git
cd lark-antigravity-bridge && npm install && npm link
```

## 版本检测与自动更新说明

`npx` 本身不会在后台守护进程运行期间替你轮询更新，因此本包内置了完整的版本检测与更新机制：

1. **自动检测提醒（默认开启）**：守护进程启动时及每 12 小时自动检查 npm（未发 npm 时自动回退检查 GitHub `main`），有新版本时在飞书 `/status`、终端 `status` 和 `doctor` 中提示。
2. **手动一键更新**：
   - 终端执行：`lark-antigravity-bridge update`（或 `npx lark-antigravity-bridge@latest update`）
   - 飞书对话内（管理员 / 应用所有者）：直接发送 `/update`，后台独立进程下载新版到 `~/.lark-antigravity/runtime/pkg` 并热重启 `launchd` 服务。
3. **空闲自动无感升级（可选开启）**：
   - 开启：`lark-antigravity-bridge auto-update on`（检测到新版本且当前无正在运行的 `agy` 任务时自动下载并重启）
   - 关闭：`lark-antigravity-bridge auto-update off`

## 命令

### 主机 CLI

```text
lark-antigravity-bridge init [--import-lark-channel] [--profile <name>] [--app-id <id>] [--auto-update] [--install-skill]
lark-antigravity-bridge doctor
lark-antigravity-bridge run
lark-antigravity-bridge start | stop | restart | status | unregister
lark-antigravity-bridge update [--check] [--source auto|npm|github] [--force] [--restart]
lark-antigravity-bridge auto-update [on|off|status]
lark-antigravity-bridge install-skill
```

### 飞书里的斜杠命令

| 命令 | 作用 |
|---|---|
| `/help` | 帮助卡片 |
| `/new`、`/reset` | 清空当前 Antigravity 会话 |
| `/cd <路径>` | 切换工作目录并开新会话 |
| `/ws list` / `/ws save <name>` / `/ws use <name>` / `/ws remove <name>` | 命名工作区 |
| `/model` / `/model <id>` / `/model reset` | 查看 `agy models` 列表、切换当前会话模型或恢复默认 |
| `/mode [auto \| accept-edits \| plan \| reset]` | 查看或切换当前会话执行模式 |
| `/status` | 版本与更新提示、应用、`agy` 路径、模型、模式、工作目录、会话 id |
| `/stop` | 停止正在运行的 `agy` 进程 |
| `/update` | 检查并在后台更新重启桥接服务（仅管理员 / 所有者） |
| `/invite group` | 允许当前群使用（仅管理员 / 所有者） |

## 数据目录

| 路径 | 内容 |
|---|---|
| `~/.lark-antigravity/config.json` | 应用 ID、访问名单、工作区、`agy` 与 `autoUpdate` 配置。**不含 App Secret。** |
| `~/.lark-antigravity/sessions.json` | 每个会话的 conversation id、工作目录、模型与执行模式 |
| `~/.lark-antigravity/runtime/` | `npx` 固化运行时与 `update` 下载的生产运行时 |
| `~/.lark-antigravity/media/` | 飞书图片/文件附件缓存（自动按容量与过期时间清理） |
| `~/.lark-antigravity/logs/` | launchd 标准输出 / 错误 |
| `~/Library/LaunchAgents/ai.lark-antigravity-bridge.bot.plist` | macOS 服务定义 |

## 切回 Claude Code

```bash
lark-antigravity-bridge stop
lark-channel-bridge start --profile claude
```

`~/.lark-channel` 下的原配置会保留，不会被本项目覆盖。

## License

[MIT](./LICENSE)
