export interface LarkMention {
  key?: string;
  name?: string;
  id?: { open_id?: string; user_id?: string };
}

export interface IncomingAttachmentRef {
  kind: "image" | "file";
  fileKey: string;
  fileName?: string;
}

export interface ParsedMessageContent {
  supported: boolean;
  text: string;
  attachments: IncomingAttachmentRef[];
}

export interface DownloadedAttachmentRef {
  kind: "image" | "file";
  path: string;
  fileName?: string;
}

export function parseMessageText(content: string): string {
  try {
    const parsed = JSON.parse(content) as { text?: string };
    return typeof parsed.text === "string" ? parsed.text : "";
  } catch {
    return "";
  }
}

interface PostElement {
  tag?: string;
  text?: string;
  href?: string;
  image_key?: string;
  file_key?: string;
  file_name?: string;
  user_id?: string;
  user_name?: string;
  language?: string;
}

interface PostBody {
  title?: string;
  content?: PostElement[][];
}

function extractPostBody(parsed: unknown): PostBody | null {
  if (!parsed || typeof parsed !== "object") return null;
  const obj = parsed as Record<string, unknown>;
  if (Array.isArray(obj.content) || typeof obj.title === "string") {
    return obj as unknown as PostBody;
  }
  for (const locale of ["zh_cn", "en_us", "ja_jp"]) {
    const candidate = obj[locale];
    if (candidate && typeof candidate === "object") {
      const c = candidate as Record<string, unknown>;
      if (Array.isArray(c.content) || typeof c.title === "string") {
        return c as unknown as PostBody;
      }
    }
  }
  for (const val of Object.values(obj)) {
    if (val && typeof val === "object") {
      const c = val as Record<string, unknown>;
      if (Array.isArray(c.content) || typeof c.title === "string") {
        return c as unknown as PostBody;
      }
    }
  }
  return null;
}

export function parseIncomingContent(messageType: string, content: string): ParsedMessageContent {
  const type = (messageType || "text").trim().toLowerCase();
  if (type === "text") {
    return { supported: true, text: parseMessageText(content), attachments: [] };
  }

  let parsed: Record<string, unknown>;
  try {
    const raw = JSON.parse(content);
    if (!raw || typeof raw !== "object") {
      return { supported: type === "image" || type === "file" || type === "post", text: "", attachments: [] };
    }
    parsed = raw as Record<string, unknown>;
  } catch {
    return { supported: type === "image" || type === "file" || type === "post", text: "", attachments: [] };
  }

  if (type === "image") {
    const key = typeof parsed.image_key === "string" ? parsed.image_key.trim() : "";
    return {
      supported: true,
      text: "",
      attachments: key ? [{ kind: "image", fileKey: key }] : [],
    };
  }

  if (type === "file") {
    const key = typeof parsed.file_key === "string" ? parsed.file_key.trim() : "";
    const fileName = typeof parsed.file_name === "string" ? parsed.file_name.trim() : undefined;
    return {
      supported: true,
      text: "",
      attachments: key ? [{ kind: "file", fileKey: key, fileName }] : [],
    };
  }

  if (type === "post") {
    const body = extractPostBody(parsed);
    if (!body) {
      return { supported: true, text: "", attachments: [] };
    }
    const attachments: IncomingAttachmentRef[] = [];
    const seenKeys = new Set<string>();
    const addAttachment = (ref: IncomingAttachmentRef) => {
      const dedup = `${ref.kind}:${ref.fileKey}`;
      if (seenKeys.has(dedup)) return;
      seenKeys.add(dedup);
      attachments.push(ref);
    };

    const lines: string[] = [];
    if (typeof body.title === "string" && body.title.trim()) {
      lines.push(body.title.trim());
    }

    if (Array.isArray(body.content)) {
      for (const paragraph of body.content) {
        if (!Array.isArray(paragraph)) continue;
        const parts: string[] = [];
        for (const el of paragraph) {
          if (!el || typeof el !== "object") continue;
          const tag = el.tag;
          if (tag === "text" || tag === "md") {
            if (typeof el.text === "string") parts.push(el.text);
          } else if (tag === "a") {
            const label = typeof el.text === "string" ? el.text.trim() : "";
            const href = typeof el.href === "string" ? el.href.trim() : "";
            if (label && href && label !== href) parts.push(`${label} (${href})`);
            else if (label || href) parts.push(label || href);
          } else if (tag === "at") {
            if (typeof el.user_id === "string" && el.user_id.startsWith("@_user_")) {
              parts.push(el.user_id);
            } else if (typeof el.user_name === "string" && el.user_name.trim()) {
              parts.push(`@${el.user_name.trim()}`);
            }
          } else if (tag === "code_block") {
            if (typeof el.text === "string" && el.text) {
              const lang = typeof el.language === "string" ? el.language.trim() : "";
              parts.push(`\n\`\`\`${lang}\n${el.text}\n\`\`\`\n`);
            }
          } else if (tag === "img") {
            const key = typeof el.image_key === "string" ? el.image_key.trim() : "";
            if (key) addAttachment({ kind: "image", fileKey: key });
          } else if (tag === "file") {
            const key = typeof el.file_key === "string" ? el.file_key.trim() : "";
            const fileName = typeof el.file_name === "string" ? el.file_name.trim() : undefined;
            if (key) addAttachment({ kind: "file", fileKey: key, fileName });
          }
        }
        const line = parts.join("").trim();
        if (line) lines.push(line);
      }
    }

    return {
      supported: true,
      text: lines.join("\n").trim(),
      attachments,
    };
  }

  return { supported: false, text: "", attachments: [] };
}

export function postMentionedBot(content: string, botOpenId?: string): boolean {
  if (!botOpenId) return false;
  try {
    const body = extractPostBody(JSON.parse(content));
    if (!body || !Array.isArray(body.content)) return false;
    for (const paragraph of body.content) {
      if (!Array.isArray(paragraph)) continue;
      for (const el of paragraph) {
        if (el?.tag === "at" && el.user_id === botOpenId) return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

export function buildPromptWithAttachments(text: string, attachments: DownloadedAttachmentRef[]): string {
  if (attachments.length === 0) return text;
  const items = attachments.map((att) => {
    if (att.kind === "image") {
      return `- 图片：\`${att.path}\``;
    }
    const label = att.fileName ? `文件（${att.fileName}）` : "文件";
    return `- ${label}：\`${att.path}\``;
  });
  const trimmed = text.trim();
  if (!trimmed) {
    return [
      "用户在飞书发送了以下附件，已下载到本地：",
      ...items,
      "",
      "请先使用 read_file 查看上述图片或文件内容，再根据内容回复用户。",
    ].join("\n");
  }
  return [
    trimmed,
    "",
    "[飞书附件（已下载到本地，请先用 read_file 查看）]",
    ...items,
  ].join("\n");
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
- 支持文本、图片、图文混排与文件附件（自动下载到本地供 Antigravity 读取）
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
