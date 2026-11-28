import type { AccessConfig } from "../config.js";

export type ChatType = "p2p" | "group" | "unknown";

export interface AccessInput {
  senderOpenId?: string;
  chatId: string;
  chatType: ChatType;
  mentionedBot: boolean;
}

export type AccessDecision =
  | { allow: true }
  | { allow: false; reason: "silent" | "group-not-invited" };

export type OwnerRefreshState = "unknown" | "ok" | "failed";

export interface OwnerControls {
  botOwnerId?: string;
  ownerRefreshState: OwnerRefreshState;
}

/** Runtime owner from the Feishu/Lark application API. Not persisted; matches lark-channel-bridge. */
export function withResolvedOwner(access: AccessConfig, controls: OwnerControls): AccessConfig {
  if (!controls.botOwnerId) return access;
  // Only "unknown" (not yet refreshed) stays excluded. A later failed refresh keeps the last known owner.
  if (controls.ownerRefreshState === "unknown") return access;
  if (access.owners.includes(controls.botOwnerId)) return access;
  return { ...access, owners: [...access.owners, controls.botOwnerId] };
}

export function isPrivileged(senderOpenId: string | undefined, access: AccessConfig): boolean {
  if (!senderOpenId) return false;
  return access.owners.includes(senderOpenId) || access.admins.includes(senderOpenId);
}

export function decideAccess(input: AccessInput, access: AccessConfig): AccessDecision {
  const privileged = isPrivileged(input.senderOpenId, access);

  if (input.chatType === "p2p") {
    if (privileged) return { allow: true };
    if (input.senderOpenId && access.allowedUsers.includes(input.senderOpenId)) return { allow: true };
    return { allow: false, reason: "silent" };
  }

  // group and unknown
  if (access.requireMentionInGroup && !input.mentionedBot && !privileged) {
    return { allow: false, reason: "silent" };
  }
  if (privileged) return { allow: true };
  if (access.allowedChats.includes(input.chatId)) return { allow: true };
  if (input.mentionedBot) return { allow: false, reason: "group-not-invited" };
  return { allow: false, reason: "silent" };
}

export const GROUP_NOT_INVITED_TEXT =
  "这个群还没有开通本 bot。请管理员在群里发送 /invite group，或在配置里把该群加入 allowedChats。";
