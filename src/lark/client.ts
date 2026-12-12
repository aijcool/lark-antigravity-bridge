import * as Lark from "@larksuiteoapi/node-sdk";
import type { Tenant } from "../config.js";
import { parseIncomingContent } from "../bot/text.js";
import {
  DEFAULT_CARD_MAX_BYTES,
  formatFeishuMarkdown,
  splitMarkdownChunks,
  summarizeForCardPreview,
} from "./markdown.js";

export function domainForTenant(tenant: Tenant): Lark.Domain {
  return tenant === "lark" ? Lark.Domain.Lark : Lark.Domain.Feishu;
}

export function createLarkClients(opts: { appId: string; appSecret: string; tenant: Tenant }): {
  client: Lark.Client;
  wsClient: Lark.WSClient;
  domain: Lark.Domain;
} {
  const domain = domainForTenant(opts.tenant);
  const base = { appId: opts.appId, appSecret: opts.appSecret, domain };
  const client = new Lark.Client(base);
  const wsClient = new Lark.WSClient({ ...base, loggerLevel: Lark.LoggerLevel.warn });
  return { client, wsClient, domain };
}

export interface BotIdentity {
  openId?: string;
  name?: string;
  appId: string;
}

export async function fetchBotIdentity(client: Lark.Client, appId: string): Promise<BotIdentity> {
  try {
    const res = await client.request({
      method: "GET",
      url: "/open-apis/bot/v3/info",
    });
    const data = (res as { bot?: { open_id?: string; app_name?: string } }).bot;
    return { openId: data?.open_id, name: data?.app_name, appId };
  } catch {
    return { appId };
  }
}

export async function fetchAppOwnerOpenId(client: Lark.Client, appId: string): Promise<string> {
  const res = await client.application.v6.application.get({
    params: { lang: "zh_cn", user_id_type: "open_id" },
    path: { app_id: appId },
  });
  const app = res.data?.app;
  const ownerId = app?.owner?.owner_id || app?.creator_id;
  if (!ownerId) {
    throw new Error("application owner missing from API response");
  }
  return ownerId;
}

export async function sendText(client: Lark.Client, chatId: string, text: string): Promise<string | undefined> {
  const res = await client.im.v1.message.create({
    params: { receive_id_type: "chat_id" },
    data: {
      receive_id: chatId,
      msg_type: "text",
      content: JSON.stringify({ text }),
    },
  });
  return (res as { data?: { message_id?: string } }).data?.message_id;
}

export async function replyText(
  client: Lark.Client,
  messageId: string,
  text: string,
): Promise<string | undefined> {
  const res = await client.im.v1.message.reply({
    path: { message_id: messageId },
    data: {
      msg_type: "text",
      content: JSON.stringify({ text }),
    },
  });
  return (res as { data?: { message_id?: string } }).data?.message_id;
}

export async function sendCard(client: Lark.Client, chatId: string, card: unknown): Promise<string | undefined> {
  const res = await client.im.v1.message.create({
    params: { receive_id_type: "chat_id" },
    data: {
      receive_id: chatId,
      msg_type: "interactive",
      content: JSON.stringify(card),
    },
  });
  return (res as { data?: { message_id?: string } }).data?.message_id;
}

export async function replyCard(
  client: Lark.Client,
  messageId: string,
  card: unknown,
  replyInThread?: boolean,
): Promise<string | undefined> {
  const res = await client.im.v1.message.reply({
    path: { message_id: messageId },
    data: {
      msg_type: "interactive",
      content: JSON.stringify(card),
      ...(replyInThread !== undefined ? { reply_in_thread: replyInThread } : {}),
    },
  });
  return (res as { data?: { message_id?: string } }).data?.message_id;
}

export async function patchCard(client: Lark.Client, messageId: string, card: unknown): Promise<void> {
  await client.im.v1.message.patch({
    path: { message_id: messageId },
    data: {
      content: JSON.stringify(card),
    },
  });
}

export interface ToolCallRecord {
  name: string;
  summary?: string;
  error?: string;
}

export interface MarkdownCardOptions {
  note?: string;
  template?: string;
  streaming?: boolean;
  summary?: string;
  tools?: ToolCallRecord[];
  toolsExpanded?: boolean;
  maxBytes?: number;
}

/**
 * Build a Feishu Card JSON 2.0 (`schema: "2.0"`) interactive card.
 * Supports GFM tables, inline code backticks, fenced code blocks, and
 * collapsible tool-call panels.
 */
export function markdownCard(
  title: string,
  markdown: string,
  noteOrOpts?: string | MarkdownCardOptions,
  legacyTemplate = "blue",
): Record<string, unknown> {
  const opts: MarkdownCardOptions =
    typeof noteOrOpts === "string" || noteOrOpts === undefined
      ? { note: noteOrOpts, template: legacyTemplate }
      : noteOrOpts;

  const template = opts.template ?? "blue";
  const streaming = Boolean(opts.streaming);
  const formatted = formatFeishuMarkdown(markdown, { streaming });
  const chunks = splitMarkdownChunks(formatted, { maxBytes: opts.maxBytes ?? DEFAULT_CARD_MAX_BYTES });
  const primaryContent = chunks[0] || " ";

  const elements: Record<string, unknown>[] = [];

  if (opts.tools && opts.tools.length > 0) {
    elements.push(buildToolCollapsiblePanel(opts.tools, Boolean(opts.toolsExpanded)));
  }

  elements.push({
    tag: "markdown",
    content: primaryContent,
  });

  const footerParts: string[] = [];
  if (streaming && chunks.length > 1) {
    footerParts.push(`已生成 ${markdown.length} 字（超出单卡上限，完成后自动分片补发全文）`);
  }
  if (opts.note) {
    footerParts.push(clip(opts.note, 400));
  }

  if (footerParts.length > 0) {
    elements.push({ tag: "hr" });
    elements.push({
      tag: "markdown",
      content: footerParts.join(" · "),
      text_size: "notation",
    });
  }

  const summary = opts.summary || summarizeForCardPreview(primaryContent, title);

  return {
    schema: "2.0",
    config: {
      update_multi: true,
      streaming_mode: streaming,
      summary: { content: clip(summary, 80) },
    },
    header: {
      title: { tag: "plain_text", content: clip(title, 80) },
      template,
    },
    body: {
      elements,
    },
  };
}

/**
 * Split long Markdown into multiple Card JSON 2.0 payloads so nothing is
 * truncated when final output exceeds Feishu's 30 KB per-card payload cap.
 */
export function markdownCardChunks(
  title: string,
  markdown: string,
  opts: MarkdownCardOptions = {},
): Record<string, unknown>[] {
  const formatted = formatFeishuMarkdown(markdown, { streaming: false });
  const chunks = splitMarkdownChunks(formatted, { maxBytes: opts.maxBytes ?? DEFAULT_CARD_MAX_BYTES });
  if (chunks.length <= 1) {
    return [
      markdownCard(title, chunks[0] ?? "", {
        ...opts,
        streaming: false,
      }),
    ];
  }

  return chunks.map((chunk, idx) => {
    const partLabel = `分片 ${idx + 1}/${chunks.length}`;
    const note = idx === chunks.length - 1 && opts.note ? `${partLabel} · ${opts.note}` : partLabel;
    const partTitle = idx === 0 ? title : `${title} (${idx + 1}/${chunks.length})`;
    return markdownCard(partTitle, chunk, {
      ...opts,
      // Attach tool history panel only to the first card.
      tools: idx === 0 ? opts.tools : undefined,
      note,
      streaming: false,
      // Already formatted & chunked; set generous maxBytes so chunk isn't re-split.
      maxBytes: (opts.maxBytes ?? DEFAULT_CARD_MAX_BYTES) + 2048,
    });
  });
}

function buildToolCollapsiblePanel(tools: ToolCallRecord[], expanded: boolean): Record<string, unknown> {
  const hasError = tools.some((t) => Boolean(t.error));
  const names = uniqueTailNames(tools.map((t) => t.name), 4);
  const headerText = `**工具调用（${tools.length} 次）** ${names.map((n) => `\`${n}\``).join(" · ")}`;
  const lines = tools.slice(-30).map((t, idx) => {
    const num = tools.length > 30 ? tools.length - 30 + idx + 1 : idx + 1;
    const summary = t.summary ? ` — ${t.summary}` : "";
    const err = t.error ? `（失败：${clip(t.error, 120)}）` : "";
    return `${num}. \`${t.name}\`${summary}${err}`;
  });
  if (tools.length > 30) {
    lines.unshift(`_仅展示最近 30 次（共 ${tools.length} 次）_`);
  }

  return {
    tag: "collapsible_panel",
    expanded,
    header: {
      title: { tag: "markdown", content: headerText },
      vertical_align: "center",
      icon: {
        tag: "standard_icon",
        token: "down-small-ccm_outlined",
        size: "16px 16px",
      },
      icon_position: "follow_text",
      icon_expanded_angle: -180,
    },
    border: { color: hasError ? "red" : "grey", corner_radius: "5px" },
    vertical_spacing: "6px",
    padding: "8px 8px 8px 8px",
    elements: [
      {
        tag: "markdown",
        content: lines.join("\n") || "_无记录_",
        text_size: "notation",
      },
    ],
  };
}

function uniqueTailNames(items: string[], n: number): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const v = items[i];
    if (seen.has(v)) continue;
    seen.add(v);
    out.unshift(v);
    if (out.length >= n) break;
  }
  return out;
}

/**
 * Extract readable text from an interactive card JSON (both v1 `elements` and
 * v2 `body.elements` / `user_dsl`) when a user quotes a bot card message.
 */
export function extractInteractiveCardText(rawContent: string): string {
  try {
    const parsed = JSON.parse(rawContent) as Record<string, unknown>;
    const texts: string[] = [];
    const headerTitle = (parsed.header as { title?: { content?: string } } | undefined)?.title?.content;
    if (typeof headerTitle === "string" && headerTitle.trim()) {
      texts.push(`[${headerTitle.trim()}]`);
    }

    const walk = (node: unknown) => {
      if (!node || typeof node !== "object") return;
      if (Array.isArray(node)) {
        for (const item of node) walk(item);
        return;
      }
      const rec = node as Record<string, unknown>;
      // Skip collapsed tool panels when quoting a bot answer so we don't pollute prompt with tool logs
      if (rec.tag === "collapsible_panel") return;
      if ((rec.tag === "markdown" || rec.tag === "plain_text" || rec.tag === "lark_md") && typeof rec.content === "string") {
        // Skip notation footer lines if minor, or keep if meaningful
        if (rec.text_size !== "notation") {
          const t = rec.content.trim();
          if (t && !t.includes("请升级至最新版本客户端")) texts.push(t);
        }
        return;
      }
      if (typeof rec.title === "string" && Array.isArray(rec.elements)) {
        // Feishu IM message.get sometimes flattens cards into { title, elements: [[{ tag, text }]] }
        if (rec.title.trim()) texts.push(`[${rec.title.trim()}]`);
      }
      if (typeof rec.text === "string" && (rec.tag === "text" || rec.tag === "md")) {
        const t = rec.text.trim();
        if (t && !t.includes("请升级至最新版本客户端")) texts.push(t);
        return;
      }
      for (const val of Object.values(rec)) {
        if (val && typeof val === "object") walk(val);
      }
    };

    if (parsed.body) walk(parsed.body);
    else walk(parsed.elements ?? parsed);

    return texts.join("\n").trim();
  } catch {
    return "";
  }
}

/**
 * Fetch a quoted/parent Feishu message's plain/markdown text for context injection.
 * Returns null if unavailable or lacking permissions.
 */
export async function fetchQuotedMessageText(
  client: Pick<Lark.Client, "im">,
  parentMessageId: string,
): Promise<string | null> {
  try {
    const res = await client.im.v1.message.get({
      path: { message_id: parentMessageId },
    });
    const item = res.data?.items?.[0] as
      | { msg_type?: string; body?: { content?: string } }
      | undefined;
    if (!item?.body?.content) return null;
    const msgType = (item.msg_type || "text").toLowerCase();
    if (msgType === "interactive") {
      const cardText = extractInteractiveCardText(item.body.content);
      return cardText ? clip(cardText, 4000) : null;
    }
    const parsed = parseIncomingContent(msgType, item.body.content);
    if (parsed.text.trim()) {
      return clip(parsed.text.trim(), 4000);
    }
    if (parsed.attachments.length > 0) {
      return `[包含 ${parsed.attachments.length} 个附件]`;
    }
    return null;
  } catch {
    return null;
  }
}

function clip(s: string, n: number): string {
  if (s.length <= n) return s;
  return `${s.slice(0, n - 12)}…(已截断)`;
}
