import * as Lark from "@larksuiteoapi/node-sdk";
import type { Tenant } from "../config.js";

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
  const wsClient = new Lark.WSClient({ ...base, loggerLevel: Lark.LoggerLevel.info });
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
): Promise<string | undefined> {
  const res = await client.im.v1.message.reply({
    path: { message_id: messageId },
    data: {
      msg_type: "interactive",
      content: JSON.stringify(card),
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

export function markdownCard(title: string, markdown: string, note?: string, template = "blue"): unknown {
  const elements: unknown[] = [{ tag: "markdown", content: clip(markdown, 8000) }];
  if (note) {
    elements.push({
      tag: "note",
      elements: [{ tag: "plain_text", content: clip(note, 400) }],
    });
  }
  return {
    config: { wide_screen_mode: true },
    header: {
      title: { tag: "plain_text", content: clip(title, 80) },
      template,
    },
    elements,
  };
}

function clip(s: string, n: number): string {
  if (s.length <= n) return s;
  return `${s.slice(0, n - 20)}\n\n…(已截断)`;
}
