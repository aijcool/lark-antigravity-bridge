import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { homedir } from "node:os";
import type * as Lark from "@larksuiteoapi/node-sdk";
import type { BridgeConfig } from "../config.js";
import { saveConfig } from "../config.js";
import { log } from "../logger.js";
import { resolveAgyBin, runAgy, type AgyRun } from "../agent/agy.js";
import { loadSessions, saveSessions, sessionKey, type SessionMap, type SessionState } from "../session/store.js";
import { decideAccess, GROUP_NOT_INVITED_TEXT, isPrivileged, withResolvedOwner, type ChatType, type OwnerControls } from "./access.js";
import { parseSlashCommand } from "./commands.js";
import {
  buildPromptWithAttachments,
  formatStatus,
  HELP_TEXT,
  mentionedBot,
  parseIncomingContent,
  postMentionedBot,
  stripBotMentions,
  type DownloadedAttachmentRef,
  type LarkMention,
} from "./text.js";
import { downloadMessageAttachment, formatResourceDownloadError } from "../lark/media.js";
import { mediaDir } from "../paths.js";
import {
  markdownCard,
  patchCard,
  replyCard,
  replyText,
  fetchAppOwnerOpenId,
} from "../lark/client.js";
import type { BotIdentity } from "../lark/client.js";

interface IncomingMessage {
  messageId: string;
  chatId: string;
  chatType: ChatType;
  senderOpenId?: string;
  content: string;
  messageType: string;
  mentions?: LarkMention[];
  threadId?: string;
}

interface ChatRun {
  stop: () => Promise<void>;
}

const OWNER_REFRESH_INTERVAL_MS = 30 * 60 * 1000;

export class BridgeRuntime {
  private sessions: SessionMap = {};
  private runs = new Map<string, ChatRun>();
  private queues = new Map<string, IncomingMessage[]>();
  private draining = new Set<string>();
  private ownerControls: OwnerControls = { ownerRefreshState: "unknown" };
  private ownerTimer?: ReturnType<typeof setInterval>;

  constructor(
    private readonly cfg: BridgeConfig,
    private readonly client: Lark.Client,
    private readonly identity: BotIdentity,
  ) {}

  async start(): Promise<void> {
    this.sessions = await loadSessions();
    await this.refreshOwner();
    this.ownerTimer = setInterval(() => {
      void this.refreshOwner();
    }, OWNER_REFRESH_INTERVAL_MS);
    this.ownerTimer.unref?.();
  }

  private effectiveAccess() {
    return withResolvedOwner(this.cfg.access, this.ownerControls);
  }

  private async refreshOwner(): Promise<void> {
    try {
      const ownerId = await fetchAppOwnerOpenId(this.client, this.cfg.accounts.app.id);
      this.ownerControls = { botOwnerId: ownerId, ownerRefreshState: "ok" };
      log.info("application owner resolved", { ownerSuffix: ownerId.slice(-6) });
    } catch (err) {
      this.ownerControls = {
        botOwnerId: this.ownerControls.botOwnerId,
        ownerRefreshState: "failed",
      };
      log.warn("application owner refresh failed", { error: (err as Error).message });
    }
  }

  /** Return quickly; do the work in the background so Feishu is not retried after 3s. */
  handleMessageEvent(data: unknown): void {
    const msg = normalizeEvent(data);
    if (!msg) return;
    void this.enqueue(msg).catch((err) => {
      log.error("unhandled message error", { err: (err as Error).message });
    });
  }

  private async enqueue(msg: IncomingMessage): Promise<void> {
    const key = sessionKey(msg.chatId, msg.threadId);
    const mentioned =
      mentionedBot(msg.mentions, this.identity.openId) ||
      (msg.messageType === "post" && postMentionedBot(msg.content, this.identity.openId));
    const access = decideAccess(
      { senderOpenId: msg.senderOpenId, chatId: msg.chatId, chatType: msg.chatType, mentionedBot: mentioned },
      this.effectiveAccess(),
    );
    if (!access.allow) {
      log.info("access denied", {
        reason: access.reason,
        chatType: msg.chatType,
        senderSuffix: msg.senderOpenId ? msg.senderOpenId.slice(-6) : null,
      });
      if (access.reason === "group-not-invited") {
        await replyText(this.client, msg.messageId, GROUP_NOT_INVITED_TEXT);
      }
      return;
    }

    const parsed = parseIncomingContent(msg.messageType, msg.content);
    if (!parsed.supported) {
      await replyText(
        this.client,
        msg.messageId,
        `目前支持文本、图片、图文混排与文件消息，暂不支持 ${msg.messageType} 类型。可发送文字/图片，或用 /help 查看用法。`,
      );
      return;
    }

    const text = stripBotMentions(parsed.text, msg.mentions, this.identity.openId);
    const cmd = parsed.attachments.length === 0 ? parseSlashCommand(text) : null;
    if (cmd?.kind === "stop") {
      const run = this.runs.get(key);
      if (!run) {
        await replyText(this.client, msg.messageId, "当前没有正在运行的任务。");
        return;
      }
      await run.stop();
      await replyText(this.client, msg.messageId, "已请求停止当前任务。");
      return;
    }

    const q = this.queues.get(key) ?? [];
    q.push(msg);
    this.queues.set(key, q);
    if (!this.draining.has(key)) void this.drain(key);
  }

  private async drain(key: string): Promise<void> {
    this.draining.add(key);
    try {
      while (true) {
        const q = this.queues.get(key) ?? [];
        const next = q.shift();
        if (!next) {
          this.queues.delete(key);
          return;
        }
        this.queues.set(key, q);
        await this.process(key, next);
      }
    } finally {
      this.draining.delete(key);
    }
  }

  private async process(key: string, msg: IncomingMessage): Promise<void> {
    const parsed = parseIncomingContent(msg.messageType, msg.content);
    const text = stripBotMentions(parsed.text, msg.mentions, this.identity.openId);
    const cmd = parsed.attachments.length === 0 ? parseSlashCommand(text) : null;
    try {
      if (cmd) {
        await this.handleCommand(key, msg, cmd);
        return;
      }
      if (!text && parsed.attachments.length === 0) {
        await replyText(this.client, msg.messageId, "没读到文本或附件内容。可以直接发文字/图片，或发送 /help。");
        return;
      }

      const downloaded: DownloadedAttachmentRef[] = [];
      for (let i = 0; i < parsed.attachments.length; i += 1) {
        const ref = parsed.attachments[i];
        try {
          const item = await downloadMessageAttachment(this.client, msg.messageId, ref, { index: i });
          downloaded.push(item);
        } catch (err) {
          const detail = formatResourceDownloadError(err);
          log.error("attachment download failed", {
            messageId: msg.messageId,
            kind: ref.kind,
            err: detail,
          });
          await replyText(this.client, msg.messageId, `下载飞书附件失败：${detail}`);
          return;
        }
      }

      const prompt = buildPromptWithAttachments(text, downloaded);
      const mediaRoot = mediaDir();
      const extraDirs = downloaded.length > 0 || existsSync(mediaRoot) ? [mediaRoot] : undefined;
      await this.runPrompt(key, msg, prompt, extraDirs);
    } catch (err) {
      log.error("process failed", { err: (err as Error).message, chatId: msg.chatId });
      try {
        await replyText(this.client, msg.messageId, `处理失败：${(err as Error).message}`);
      } catch {
        // ignore reply failure
      }
    }
  }

  private async handleCommand(
    key: string,
    msg: IncomingMessage,
    cmd: NonNullable<ReturnType<typeof parseSlashCommand>>,
  ): Promise<void> {
    const session = this.ensureSession(key);
    switch (cmd.kind) {
      case "help":
        await replyCard(this.client, msg.messageId, markdownCard("帮助", HELP_TEXT));
        return;
      case "status":
        await replyCard(
          this.client,
          msg.messageId,
          markdownCard(
            "状态",
            formatStatus({
              botName: this.identity.name,
              appId: this.cfg.accounts.app.id,
              tenant: this.cfg.tenant,
              agyBin: resolveAgyBin(this.cfg.agy.bin),
              cwd: session.cwd,
              conversationId: session.conversationId,
              running: this.runs.has(key),
            }),
          ),
        );
        return;
      case "new":
        session.conversationId = undefined;
        session.updatedAt = new Date().toISOString();
        await this.persist();
        await replyText(this.client, msg.messageId, "已清空当前会话，下一条消息会开新的 Antigravity conversation。");
        return;
      case "cd": {
        const path = expandHome(cmd.path);
        if (!existsSync(path)) {
          await replyText(this.client, msg.messageId, `目录不存在：${path}`);
          return;
        }
        session.cwd = path;
        session.conversationId = undefined;
        session.updatedAt = new Date().toISOString();
        await this.persist();
        await replyText(this.client, msg.messageId, `工作目录已切换到 ${path}，并开了新会话。`);
        return;
      }
      case "ws-list": {
        const entries = Object.entries(this.cfg.workspaces.named);
        const lines = [
          `当前：\`${session.cwd}\``,
          `默认：\`${this.cfg.workspaces.default}\``,
          "",
          entries.length ? entries.map(([n, p]) => `- **${n}**：\`${p}\``).join("\n") : "还没有命名工作区。用 `/ws save <name>` 保存。",
        ];
        await replyCard(this.client, msg.messageId, markdownCard("工作区", lines.join("\n")));
        return;
      }
      case "ws-save":
        this.cfg.workspaces.named[cmd.name] = session.cwd;
        await saveConfig(this.cfg);
        await replyText(this.client, msg.messageId, `已保存工作区 ${cmd.name} → ${session.cwd}`);
        return;
      case "ws-use": {
        const path = this.cfg.workspaces.named[cmd.name];
        if (!path) {
          await replyText(this.client, msg.messageId, `没有名为 ${cmd.name} 的工作区。先用 /ws list 查看。`);
          return;
        }
        session.cwd = path;
        session.conversationId = undefined;
        session.updatedAt = new Date().toISOString();
        await this.persist();
        await replyText(this.client, msg.messageId, `已切换到工作区 ${cmd.name}（${path}），并开了新会话。`);
        return;
      }
      case "ws-remove":
        if (!this.cfg.workspaces.named[cmd.name]) {
          await replyText(this.client, msg.messageId, `没有名为 ${cmd.name} 的工作区。`);
          return;
        }
        delete this.cfg.workspaces.named[cmd.name];
        await saveConfig(this.cfg);
        await replyText(this.client, msg.messageId, `已删除工作区 ${cmd.name}。`);
        return;
      case "invite-group":
        if (!isPrivileged(msg.senderOpenId, this.cfg.access)) {
          await replyText(this.client, msg.messageId, "只有管理员可以执行 /invite group。");
          return;
        }
        if (msg.chatType === "p2p") {
          await replyText(this.client, msg.messageId, "/invite group 需要在群里发送。");
          return;
        }
        if (!this.cfg.access.allowedChats.includes(msg.chatId)) {
          this.cfg.access.allowedChats.push(msg.chatId);
          await saveConfig(this.cfg);
        }
        await replyText(this.client, msg.messageId, "已允许当前群使用这个 bot。");
        return;
      case "stop":
        return;
      case "unknown":
        await replyText(this.client, msg.messageId, `无法识别命令：${cmd.raw}\n发送 /help 查看可用命令。`);
        return;
    }
  }

  private async runPrompt(
    key: string,
    msg: IncomingMessage,
    prompt: string,
    extraDirs?: string[],
  ): Promise<void> {
    const session = this.ensureSession(key);
    const cardId = await replyCard(
      this.client,
      msg.messageId,
      markdownCard("Antigravity", "正在处理…", "agy -p"),
    );

    let body = "";
    const tools: string[] = [];
    let lastPatch = 0;
    let conversationId = session.conversationId;

    const run: AgyRun = runAgy({
      bin: this.cfg.agy.bin,
      prompt,
      cwd: session.cwd,
      conversationId: session.conversationId,
      mode: this.cfg.agy.mode,
      dangerouslySkipPermissions: this.cfg.agy.dangerouslySkipPermissions,
      extraArgs: this.cfg.agy.extraArgs,
      extraDirs,
      model: this.cfg.agy.model,
    });

    this.runs.set(key, { stop: () => run.stop() });

    const flush = async (title: string, note: string, template = "blue", force = false) => {
      if (!cardId) return;
      const now = Date.now();
      if (!force && now - lastPatch < 1200) return;
      lastPatch = now;
      const toolLine = tools.length ? `工具：${uniqueTail(tools, 8).join(" · ")}` : note;
      const preview = body.trim() || "正在处理…";
      try {
        await patchCard(this.client, cardId, markdownCard(title, preview, toolLine, template));
      } catch (err) {
        log.warn("card patch failed", { err: (err as Error).message });
      }
    };

    try {
      for await (const ev of run.events) {
        if (ev.type === "init" && ev.conversationId) conversationId = ev.conversationId;
        else if (ev.type === "text") {
          body += ev.delta;
          await flush("Antigravity", "生成中");
        } else if (ev.type === "tool") {
          tools.push(ev.name);
          await flush("Antigravity", `调用 ${ev.name}`);
        } else if (ev.type === "result") {
          if (ev.conversationId) conversationId = ev.conversationId;
          if (ev.response) body = ev.response;
          if (ev.status && ev.status !== "SUCCESS") {
            const err = ev.error || ev.status;
            body = body.trim() ? `${body.trim()}\n\n**运行结束：** ${err}` : `Antigravity 未能完成：${err}`;
            await flush("Antigravity（未成功）", ev.status, "red", true);
          } else {
            await flush("Antigravity", "完成", "green", true);
          }
        }
      }
      if (!body.trim() && cardId) {
        await flush("Antigravity", "没有收到文本输出", "orange", true);
      }
      session.conversationId = conversationId;
      session.updatedAt = new Date().toISOString();
      await this.persist();
    } finally {
      this.runs.delete(key);
    }
  }

  private ensureSession(key: string): SessionState {
    const existing = this.sessions[key];
    if (existing) return existing;
    const created: SessionState = {
      cwd: this.cfg.workspaces.default || process.cwd(),
      updatedAt: new Date().toISOString(),
    };
    this.sessions[key] = created;
    return created;
  }

  private async persist(): Promise<void> {
    await saveSessions(this.sessions);
  }
}

function uniqueTail(items: string[], n: number): string[] {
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

function expandHome(p: string): string {
  if (p === "~") return homedir();
  if (p.startsWith("~/")) return resolve(homedir(), p.slice(2));
  return resolve(p);
}

function normalizeEvent(data: unknown): IncomingMessage | null {
  const ev = data as {
    sender?: { sender_id?: { open_id?: string }; sender_type?: string };
    message?: {
      message_id?: string;
      chat_id?: string;
      chat_type?: string;
      content?: string;
      message_type?: string;
      mentions?: LarkMention[];
      thread_id?: string;
    };
  };
  const message = ev.message;
  if (!message?.message_id || !message.chat_id || !message.content) return null;
  if (ev.sender?.sender_type === "app") return null;
  const chatType: ChatType = message.chat_type === "p2p" ? "p2p" : message.chat_type === "group" ? "group" : "unknown";
  return {
    messageId: message.message_id,
    chatId: message.chat_id,
    chatType,
    senderOpenId: ev.sender?.sender_id?.open_id,
    content: message.content,
    messageType: message.message_type || "text",
    mentions: message.mentions,
    threadId: message.thread_id,
  };
}
