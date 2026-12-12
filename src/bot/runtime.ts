import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { homedir } from "node:os";
import type * as Lark from "@larksuiteoapi/node-sdk";
import type { BridgeConfig } from "../config.js";
import { saveConfig } from "../config.js";
import { log } from "../logger.js";
import { listAgyModels, resolveAgyBin, runAgy, type AgyRun } from "../agent/agy.js";
import { loadSessions, saveSessions, sessionKey, type SessionMap, type SessionState } from "../session/store.js";
import {
  decideAccess,
  GROUP_NOT_INVITED_TEXT,
  isPrivileged,
  withResolvedOwner,
  type ChatType,
  type OwnerControls,
} from "./access.js";
import { parseSlashCommand } from "./commands.js";
import {
  buildPromptWithContext,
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
  fetchAppOwnerOpenId,
  fetchQuotedMessageText,
  markdownCard,
  markdownCardChunks,
  patchCard,
  replyCard,
  replyText,
  type BotIdentity,
  type ToolCallRecord,
} from "../lark/client.js";
import { cliEntryPath } from "../daemon/service.js";
import {
  checkLatestVersion,
  currentVersionSync,
  spawnDetachedSelfUpdate,
  type VersionCheckResult,
} from "../updater.js";

export interface IncomingMessage {
  messageId: string;
  chatId: string;
  chatType: ChatType;
  senderOpenId?: string;
  content: string;
  messageType: string;
  mentions?: LarkMention[];
  threadId?: string;
  parentId?: string;
}

interface ChatRun {
  stop: () => Promise<void>;
}

const OWNER_REFRESH_INTERVAL_MS = 30 * 60 * 1000;
const DEDUP_TTL_MS = 15 * 60 * 1000;
const DEDUP_MAX_SIZE = 2000;

/**
 * Bounded TTL cache of seen Feishu `message_id`s so WebSocket reconnect
 * re-deliveries or duplicate event pushes never invoke `agy` twice.
 */
export class MessageDedupCache {
  private seen = new Map<string, number>();

  constructor(
    private readonly ttlMs = DEDUP_TTL_MS,
    private readonly maxSize = DEDUP_MAX_SIZE,
  ) {}

  /** Returns `true` if `id` is new (and records it); `false` if already seen within TTL. */
  markIfNew(id: string, now = Date.now()): boolean {
    if (!id) return true;
    const prev = this.seen.get(id);
    if (prev !== undefined && now - prev < this.ttlMs) {
      return false;
    }
    this.seen.delete(id);
    this.seen.set(id, now);
    if (this.seen.size > this.maxSize) {
      this.prune(now);
    }
    return true;
  }

  private prune(now: number): void {
    for (const [k, ts] of this.seen) {
      if (now - ts >= this.ttlMs) this.seen.delete(k);
    }
    while (this.seen.size > this.maxSize) {
      const oldest = this.seen.keys().next().value;
      if (!oldest) break;
      this.seen.delete(oldest);
    }
  }
}

export class BridgeRuntime {
  private sessions: SessionMap = {};
  private runs = new Map<string, ChatRun>();
  private queues = new Map<string, IncomingMessage[]>();
  private draining = new Set<string>();
  private dedup = new MessageDedupCache();
  private ownerControls: OwnerControls = { ownerRefreshState: "unknown" };
  private ownerTimer?: ReturnType<typeof setInterval>;
  private updateTimer?: ReturnType<typeof setInterval>;
  private versionInfo: VersionCheckResult = {
    current: currentVersionSync(),
    latest: null,
    source: "none",
    hasUpdate: false,
  };
  private autoTriggeredVersion: string | null = null;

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

    if (this.cfg.autoUpdate.check) {
      void this.refreshVersionCheck();
      const intervalMs = Math.max(1, this.cfg.autoUpdate.intervalHours) * 60 * 60 * 1000;
      this.updateTimer = setInterval(() => {
        void this.refreshVersionCheck();
      }, intervalMs);
      this.updateTimer.unref?.();
    }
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

  private async refreshVersionCheck(): Promise<void> {
    const res = await checkLatestVersion();
    this.versionInfo = res;
    if (res.hasUpdate && res.latest) {
      log.info("update available", { current: res.current, latest: res.latest, source: res.source });
      if (
        this.cfg.autoUpdate.apply &&
        this.runs.size === 0 &&
        this.draining.size === 0 &&
        this.autoTriggeredVersion !== res.latest
      ) {
        this.autoTriggeredVersion = res.latest;
        log.info("triggering automatic idle self-update", { targetVersion: res.latest });
        spawnDetachedSelfUpdate(cliEntryPath(), res.source === "none" ? "auto" : res.source);
      }
    }
  }

  /** Return quickly; do the work in the background so Feishu is not retried after 3s. */
  handleMessageEvent(data: unknown): void {
    const msg = normalizeEvent(data);
    if (!msg) return;
    if (!this.dedup.markIfNew(msg.messageId)) {
      log.info("duplicate message ignored", { messageSuffix: msg.messageId.slice(-8) });
      return;
    }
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

      const quotedText = msg.parentId
        ? await fetchQuotedMessageText(this.client, msg.parentId)
        : null;

      const prompt = buildPromptWithContext({
        text,
        quotedText,
        attachments: downloaded,
      });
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
    const access = this.effectiveAccess();
    switch (cmd.kind) {
      case "help":
        await replyCard(this.client, msg.messageId, markdownCard("帮助", HELP_TEXT));
        return;
      case "status": {
        if (this.cfg.autoUpdate.check && !this.versionInfo.latest) {
          this.versionInfo = await checkLatestVersion({ timeoutMs: 2000 });
        }
        await replyCard(
          this.client,
          msg.messageId,
          markdownCard(
            "状态",
            formatStatus({
              version: this.versionInfo.current,
              latestVersion: this.versionInfo.latest,
              hasUpdate: this.versionInfo.hasUpdate,
              autoUpdateApply: this.cfg.autoUpdate.apply,
              botName: this.identity.name,
              appId: this.cfg.accounts.app.id,
              tenant: this.cfg.tenant,
              agyBin: resolveAgyBin(this.cfg.agy.bin),
              cwd: session.cwd,
              conversationId: session.conversationId,
              model: session.model,
              defaultModel: this.cfg.agy.model,
              mode: session.mode,
              defaultMode: this.cfg.agy.mode,
              running: this.runs.has(key),
            }),
          ),
        );
        return;
      }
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
          entries.length
            ? entries.map(([n, p]) => `- **${n}**：\`${p}\``).join("\n")
            : "还没有命名工作区。用 `/ws save <name>` 保存。",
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
      case "model-list": {
        const current = session.model
          ? `\`${session.model}\`（当前会话）`
          : this.cfg.agy.model
            ? `\`${this.cfg.agy.model}\`（全局配置）`
            : "（跟随 agy 默认）";
        try {
          const models = await listAgyModels(this.cfg.agy.bin);
          const tableLines =
            models.length > 0
              ? [
                  "| 模型 ID | 名称 |",
                  "|---|---|",
                  ...models.map((m) => `| \`${m.id}\` | ${m.label} |`),
                ]
              : ["（未从 `agy models` 解析到模型列表，仍可直接用 `/model <id>` 指定）"];
          const md = [
            `当前模型：${current}`,
            "",
            ...tableLines,
            "",
            "切换：`/model <模型ID>` · 恢复默认：`/model reset`",
          ].join("\n");
          await replyCard(this.client, msg.messageId, markdownCard("模型设置", md));
        } catch (err) {
          await replyCard(
            this.client,
            msg.messageId,
            markdownCard(
              "模型设置",
              `当前模型：${current}\n\n读取 \`agy models\` 失败：${(err as Error).message}\n仍可直接发送 \`/model <id>\` 切换或 \`/model reset\` 恢复默认。`,
            ),
          );
        }
        return;
      }
      case "model-set":
        session.model = cmd.model;
        session.updatedAt = new Date().toISOString();
        await this.persist();
        await replyText(this.client, msg.messageId, `当前会话模型已切换为 ${cmd.model}。`);
        return;
      case "model-reset":
        session.model = undefined;
        session.updatedAt = new Date().toISOString();
        await this.persist();
        await replyText(
          this.client,
          msg.messageId,
          `已恢复默认模型（${this.cfg.agy.model || "跟随 agy 默认"}）。`,
        );
        return;
      case "mode-show": {
        const active = session.mode ? `${session.mode}（会话覆盖）` : `${this.cfg.agy.mode}（全局默认）`;
        await replyText(
          this.client,
          msg.messageId,
          `当前执行模式：${active}\n可选值：/mode auto | /mode accept-edits | /mode plan | /mode reset`,
        );
        return;
      }
      case "mode-set":
        session.mode = cmd.mode === "default" ? undefined : cmd.mode;
        session.updatedAt = new Date().toISOString();
        await this.persist();
        await replyText(
          this.client,
          msg.messageId,
          cmd.mode === "default"
            ? `已恢复全局默认执行模式（${this.cfg.agy.mode}）。`
            : `当前会话执行模式已切换为 ${cmd.mode}。`,
        );
        return;
      case "mode-invalid":
        await replyText(
          this.client,
          msg.messageId,
          `无效执行模式：${cmd.raw}\n可选值：auto、accept-edits、plan、reset`,
        );
        return;
      case "update": {
        if (!isPrivileged(msg.senderOpenId, access)) {
          await replyText(this.client, msg.messageId, "只有管理员或应用所有者可以执行 /update。");
          return;
        }
        const check = await checkLatestVersion({ timeoutMs: 4000 });
        this.versionInfo = check;
        if (!check.latest) {
          await replyText(
            this.client,
            msg.messageId,
            `当前版本 v${check.current}，暂时无法连接 npm 或 GitHub 检查远端版本，请稍后再试或在终端运行 lark-antigravity-bridge update。`,
          );
          return;
        }
        if (!check.hasUpdate) {
          await replyText(
            this.client,
            msg.messageId,
            `当前已是最新版本 v${check.current}（来源：${check.source}）。`,
          );
          return;
        }
        await replyText(
          this.client,
          msg.messageId,
          `检测到新版本 v${check.latest}（当前 v${check.current}，来源：${check.source}），正在后台下载更新并自动重启服务…`,
        );
        spawnDetachedSelfUpdate(cliEntryPath(), check.source === "none" ? "auto" : check.source);
        return;
      }
      case "invite-group":
        if (!isPrivileged(msg.senderOpenId, access)) {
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
    const effectiveMode = session.mode ?? this.cfg.agy.mode;
    const effectiveModel = session.model ?? this.cfg.agy.model;
    const startedAt = Date.now();

    const cardId = await replyCard(
      this.client,
      msg.messageId,
      markdownCard("Antigravity", "正在思考与处理…", {
        note: effectiveModel ? `agy · ${effectiveModel}` : "agy -p",
        streaming: true,
        summary: "正在处理…",
      }),
      Boolean(msg.threadId),
    );

    let body = "";
    const tools: ToolCallRecord[] = [];
    let lastPatch = 0;
    let conversationId = session.conversationId;
    let finalTemplate = "green";
    let finalTitle = "Antigravity";
    let finalStatusLabel = "完成";

    const idleTimeoutMs =
      this.cfg.agy.idleTimeoutSec > 0 ? this.cfg.agy.idleTimeoutSec * 1000 : undefined;

    const run: AgyRun = runAgy({
      bin: this.cfg.agy.bin,
      prompt,
      cwd: session.cwd,
      conversationId: session.conversationId,
      mode: effectiveMode,
      dangerouslySkipPermissions: this.cfg.agy.dangerouslySkipPermissions,
      extraArgs: this.cfg.agy.extraArgs,
      extraDirs,
      model: effectiveModel,
      idleTimeoutMs,
    });

    this.runs.set(key, { stop: () => run.stop() });

    const elapsedLabel = () => {
      const sec = ((Date.now() - startedAt) / 1000).toFixed(1);
      return `${sec}s`;
    };

    const flushStreaming = async (statusNote: string, force = false) => {
      if (!cardId) return;
      const now = Date.now();
      if (!force && now - lastPatch < 900) return;
      lastPatch = now;
      const preview = body.trim() || "正在处理…";
      const meta = [statusNote, effectiveModel, elapsedLabel()].filter(Boolean).join(" · ");
      try {
        await patchCard(
          this.client,
          cardId,
          markdownCard("Antigravity", preview, {
            note: meta,
            template: "blue",
            streaming: true,
            tools,
            toolsExpanded: false,
          }),
        );
      } catch (err) {
        log.warn("card patch failed", { err: (err as Error).message });
      }
    };

    try {
      for await (const ev of run.events) {
        if (ev.type === "init" && ev.conversationId) {
          conversationId = ev.conversationId;
        } else if (ev.type === "text") {
          body += ev.delta;
          await flushStreaming("输出中");
        } else if (ev.type === "tool") {
          tools.push({ name: ev.name, summary: ev.summary, error: ev.detail });
          await flushStreaming(`调用 ${ev.name}`);
        } else if (ev.type === "result") {
          if (ev.conversationId) conversationId = ev.conversationId;
          if (ev.response) body = ev.response;
          if (ev.status && ev.status !== "SUCCESS") {
            const err = ev.error || ev.status;
            body = body.trim()
              ? `${body.trim()}\n\n**运行结束：** ${err}`
              : `Antigravity 未能完成：${err}`;
            finalTitle = ev.status === "IDLE_TIMEOUT" ? "Antigravity（空闲超时）" : "Antigravity（未成功）";
            finalStatusLabel = ev.status;
            finalTemplate = "red";
          }
        }
      }

      if (!body.trim()) {
        body = "（没有收到文本输出）";
        finalTemplate = finalTemplate === "red" ? "red" : "orange";
      }

      if (cardId) {
        const footerMeta = [finalStatusLabel, effectiveModel, `耗时 ${elapsedLabel()}`]
          .filter(Boolean)
          .join(" · ");
        const cards = markdownCardChunks(finalTitle, body, {
          note: footerMeta,
          template: finalTemplate,
          tools,
          toolsExpanded: false,
        });
        try {
          await patchCard(this.client, cardId, cards[0]);
        } catch (err) {
          log.warn("final card patch failed", { err: (err as Error).message });
        }
        let anchorId = cardId;
        for (let i = 1; i < cards.length; i += 1) {
          try {
            const nextId = await replyCard(this.client, anchorId, cards[i], Boolean(msg.threadId));
            if (nextId) anchorId = nextId;
          } catch (err) {
            log.warn("continuation card reply failed", { part: i + 1, err: (err as Error).message });
          }
        }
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

function expandHome(p: string): string {
  if (p === "~") return homedir();
  if (p.startsWith("~/")) return resolve(homedir(), p.slice(2));
  return resolve(p);
}

export function normalizeEvent(data: unknown): IncomingMessage | null {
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
      parent_id?: string;
    };
  };
  const message = ev?.message;
  if (!message?.message_id || !message.chat_id || !message.content) return null;
  if (ev.sender?.sender_type === "app") return null;
  const chatType: ChatType =
    message.chat_type === "p2p" ? "p2p" : message.chat_type === "group" ? "group" : "unknown";
  return {
    messageId: message.message_id,
    chatId: message.chat_id,
    chatType,
    senderOpenId: ev.sender?.sender_id?.open_id,
    content: message.content,
    messageType: message.message_type || "text",
    mentions: message.mentions,
    threadId: message.thread_id,
    parentId: message.parent_id,
  };
}
