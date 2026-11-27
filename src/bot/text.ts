export interface LarkMention {
  key?: string;
  name?: string;
  id?: { open_id?: string; user_id?: string };
}

export function parseMessageText(content: string): string {
  try {
    const parsed = JSON.parse(content) as { text?: string };
    return typeof parsed.text === "string" ? parsed.text : "";
  } catch {
    return "";
  }
}

export function stripBotMentions(text: string, mentions: LarkMention[] | undefined, botOpenId?: string): string {
  let out = text;
  if (mentions && botOpenId) {
    for (const m of mentions) {
      if (m.id?.open_id !== botOpenId) continue;
      if (m.key) out = out.split(m.key).join("");
      if (m.name) out = out.split(`@${m.name}`).join("");
    }
  }
  // residual @_user_N leftovers that may remain after mention strip
  out = out.replace(/@_user_\d+/g, "");
  return out.replace(/[ \t]+/g, " ").trim();
}

export function mentionedBot(mentions: LarkMention[] | undefined, botOpenId?: string): boolean {
  if (!mentions || !botOpenId) return false;
  return mentions.some((m) => m.id?.open_id === botOpenId);
}

export function formatStatus(info: {
  botName?: string;
  appId: string;
  tenant: string;
  agyBin: string;
  cwd: string;
  conversationId?: string;
  running: boolean;
}): string {
  const lines = [
    "**lark-antigravity-bridge** 状态",
    "",
    `- 机器人：${info.botName || "(unknown)"}`,
    `- 应用：\`${info.appId}\`（${info.tenant}）`,
    `- Antigravity CLI：\`${info.agyBin}\``,
    `- 工作目录：\`${info.cwd}\``,
    `- 会话：${info.conversationId ? `\`${info.conversationId}\`` : "（新会话）"}`,
    `- 当前任务：${info.running ? "进行中" : "空闲"}`,
  ];
  return lines.join("\n");
}

export const HELP_TEXT = `**lark-antigravity-bridge** 把飞书消息交给本机 Antigravity CLI（\`agy -p\`）。

**对话**
- 私聊直接发消息；群里默认需要 @机器人
- 同一会话会用 \`agy --conversation\` 续上上下文

**命令**
- \`/help\` 本帮助
- \`/new\` 或 \`/reset\` 清空当前会话
- \`/cd <路径>\` 切换工作目录并开新会话
- \`/ws list\` 列出已保存工作区
- \`/ws save <name>\` 把当前目录存成命名工作区
- \`/ws use <name>\` 切换到命名工作区
- \`/ws remove <name>\` 删除命名工作区
- \`/status\` 查看当前配置与会话
- \`/stop\` 停止当前正在跑的任务
- \`/invite group\` 允许当前群使用（仅管理员）

灵感来自 [lark-coding-agent-bridge](https://github.com/zarazhangrui/lark-coding-agent-bridge)，本项目面向 Antigravity，而不是 Claude Code / Codex。
`;
