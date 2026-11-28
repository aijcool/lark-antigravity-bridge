# lark-antigravity-bridge

把 **飞书 / Lark** 消息转给本机 **Antigravity CLI**（`agy`）的轻量 bot。私聊直接发，群里 `@机器人`，消息会以 `agy -p` 无界面（headless / print）模式在本地执行。

本项目受 [zarazhangrui/lark-coding-agent-bridge](https://github.com/zarazhangrui/lark-coding-agent-bridge)（npm 包名 `lark-channel-bridge`）启发，但实现是面向 Antigravity 的全新代码，不是对该仓库的 fork，也不会调用 `claude`。飞书侧使用官方 Node SDK 的长连接，Agent 侧使用官方 [Antigravity CLI headless 模式](https://antigravity.google/docs/cli/headless/)。

## 能做什么

- 把飞书文本消息交给本地 `agy -p --output-format stream-json`
- 在同一张交互卡片上流式更新文本和工具名
- 每个会话（或话题 thread）用 `agy --conversation` 续上上下文
- 斜杠命令：`/help`、`/new`、`/cd`、`/ws`、`/status`、`/stop`、`/invite group`
- 复用已经存在的飞书应用（例如 `lark-channel-bridge` 绑过的 PersonalAgent）。**不会新建飞书应用**，也不会把 App Secret 写入仓库或 `config.json`

## 环境要求

- Node.js >= 20.12.0
- 已登录的 Antigravity CLI：`agy`，参见 https://antigravity.google/docs/cli/headless/
- 已经开通 `im.message.receive_v1` 事件、并且使用「长连接」订阅的飞书 / Lark 应用（与 `lark-channel-bridge` 同类）

如果机器上已经在用 `lark-channel-bridge` 接 Claude Code，请导入那个 profile，不要再创建第二个应用。

## 安装

```bash
git clone https://github.com/aijcool/lark-antigravity-bridge.git
cd lark-antigravity-bridge
npm install
npm link
```

## 首次配置

导入已有的 `lark-channel-bridge` profile（应用 ID、访问名单、默认工作目录）。App Secret 仍留在 `~/.lark-channel`，运行时通过 `lark-channel-bridge secrets get` 读取：

```bash
lark-antigravity-bridge init --import-lark-channel
lark-antigravity-bridge doctor
```

也可以自行指定应用，并把 Secret 放到环境变量（不要写进配置文件）：

```bash
lark-antigravity-bridge init --app-id cli_xxx --workspace /path/to/project
export FEISHU_APP_SECRET='…'
```

配置写在 `~/.lark-antigravity/config.json`（权限 `0600`），会话状态在 `~/.lark-antigravity/sessions.json`。

**同一个飞书应用同一时间只应有一个长连接客户端。** 如果 `lark-channel-bridge` 还在用这个应用，先停掉再启动本桥：

```bash
lark-channel-bridge stop --profile claude   # 示例
lark-antigravity-bridge start               # macOS launchd 用户代理
# 或者前台调试：
lark-antigravity-bridge run
```

## 命令

### 主机 CLI

```text
lark-antigravity-bridge init [--import-lark-channel] [--profile <name>] [--app-id <id>]
lark-antigravity-bridge doctor
lark-antigravity-bridge run
lark-antigravity-bridge start | stop | restart | status | unregister
```

`start` / `stop` / `status` 管理名为 `ai.lark-antigravity-bridge.bot` 的 macOS launchd 用户代理。其他系统请用 `run`。

### 飞书里的斜杠命令

| 命令 | 作用 |
|---|---|
| `/help` | 帮助卡片 |
| `/new`、`/reset` | 清空当前 Antigravity 会话 |
| `/cd <路径>` | 切换工作目录并开新会话 |
| `/ws list` / `/ws save <name>` / `/ws use <name>` / `/ws remove <name>` | 命名工作区 |
| `/status` | 应用、`agy` 路径、工作目录、会话 id、运行状态 |
| `/stop` | 停止正在运行的 `agy` 进程 |
| `/invite group` | 允许当前群使用（仅管理员 / 所有者） |

私聊不需要 @。群默认需要 @机器人。访问名单与从 `lark-channel-bridge` 导入的 `allowedUsers`、`allowedChats`、`admins` 一致。启动时会向飞书查询当前应用的创建者并自动放行，不必把自己写进 `allowedUsers`；这份身份只保留在内存里，不写入配置。

## Agent 调用方式

每条用户消息会变成：

```bash
agy -p "<prompt>" --output-format stream-json \
    [--conversation <id>] --mode auto --dangerously-skip-permissions \
    --add-dir <cwd>
```

事件格式和 `--conversation` 见 [headless 文档](https://antigravity.google/docs/cli/headless/)。作为守护进程跑之前，先在那台机器上交互式登录一次 `agy`。

`config.json` 里的权限字段：

- `agy.mode`：`auto` | `accept-edits` | `plan`
- `agy.dangerouslySkipPermissions`：对应 `--dangerously-skip-permissions`

## 数据目录

| 路径 | 内容 |
|---|---|
| `~/.lark-antigravity/config.json` | 应用 ID、访问名单、工作区、`agy` 选项。**不含 App Secret。** |
| `~/.lark-antigravity/sessions.json` | 每个会话的 conversation id 和工作目录 |
| `~/.lark-antigravity/logs/` | launchd 标准输出 / 错误 |
| `~/Library/LaunchAgents/ai.lark-antigravity-bridge.bot.plist` | macOS 服务定义 |

用 `LARK_ANTIGRAVITY_HOME` 可改状态目录。用 `FEISHU_APP_SECRET` 或 `LARK_APP_SECRET` 可覆盖 keystore 查找。

## 切回 Claude Code

```bash
lark-antigravity-bridge stop
lark-channel-bridge start --profile claude
```

`~/.lark-channel` 下的原配置会保留，不会被本项目覆盖。

## License

[MIT](./LICENSE)
