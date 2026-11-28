import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { decideAccess, withResolvedOwner } from "../src/bot/access.ts";
import type { AccessConfig } from "../src/config.ts";

const access: AccessConfig = {
  owners: ["ou_owner"],
  admins: ["ou_admin"],
  allowedUsers: ["ou_friend"],
  allowedChats: ["oc_ok"],
  requireMentionInGroup: true,
};

describe("decideAccess", () => {
  it("lets the owner DM without being on allowedUsers", () => {
    const d = decideAccess({ senderOpenId: "ou_owner", chatId: "oc_dm", chatType: "p2p", mentionedBot: false }, access);
    assert.equal(d.allow, true);
  });

  it("lets an allowed user DM", () => {
    const d = decideAccess({ senderOpenId: "ou_friend", chatId: "oc_dm", chatType: "p2p", mentionedBot: false }, access);
    assert.equal(d.allow, true);
  });

  it("silences unknown DMs", () => {
    const d = decideAccess({ senderOpenId: "ou_stranger", chatId: "oc_dm", chatType: "p2p", mentionedBot: false }, access);
    assert.deepEqual(d, { allow: false, reason: "silent" });
  });

  it("ignores unmentioned group messages", () => {
    const d = decideAccess({ senderOpenId: "ou_friend", chatId: "oc_ok", chatType: "group", mentionedBot: false }, access);
    assert.deepEqual(d, { allow: false, reason: "silent" });
  });

  it("allows mentions in an invited group", () => {
    const d = decideAccess({ senderOpenId: "ou_anyone", chatId: "oc_ok", chatType: "group", mentionedBot: true }, access);
    assert.equal(d.allow, true);
  });

  it("explains when the bot is mentioned in a group that is not invited", () => {
    const d = decideAccess({ senderOpenId: "ou_anyone", chatId: "oc_other", chatType: "group", mentionedBot: true }, access);
    assert.deepEqual(d, { allow: false, reason: "group-not-invited" });
  });

  it("lets admins talk in any group when mentioned or not, still requiring mention if configured? admins bypass mention? privileged bypasses invite but mention still required unless privileged short-circuits after mention check", () => {
    const silent = decideAccess({ senderOpenId: "ou_admin", chatId: "oc_other", chatType: "group", mentionedBot: false }, access);
    // privileged users bypass the allowedChats list, but mention is still required unless we change policy.
    // Current policy: requireMention applies to non-privileged first... actually code checks requireMention before privileged for groups.
    // Re-read: if requireMention && !mentioned && !privileged -> silent. So admins can talk without @.
    assert.equal(silent.allow, true);
  });
});

describe("withResolvedOwner", () => {
  it("does not auto-allow the app owner before the first successful refresh", () => {
    const effective = withResolvedOwner(access, { botOwnerId: "ou_app_creator", ownerRefreshState: "unknown" });
    const d = decideAccess({ senderOpenId: "ou_app_creator", chatId: "oc_dm", chatType: "p2p", mentionedBot: false }, effective);
    assert.deepEqual(d, { allow: false, reason: "silent" });
  });

  it("lets the resolved app owner DM without being on allowedUsers", () => {
    const effective = withResolvedOwner(access, { botOwnerId: "ou_app_creator", ownerRefreshState: "ok" });
    const d = decideAccess({ senderOpenId: "ou_app_creator", chatId: "oc_dm", chatType: "p2p", mentionedBot: false }, effective);
    assert.equal(d.allow, true);
  });

  it("keeps the last known app owner if a later refresh fails", () => {
    const effective = withResolvedOwner(access, { botOwnerId: "ou_app_creator", ownerRefreshState: "failed" });
    const d = decideAccess({ senderOpenId: "ou_app_creator", chatId: "oc_dm", chatType: "p2p", mentionedBot: false }, effective);
    assert.equal(d.allow, true);
  });

  it("does not auto-allow when a failed refresh never got an owner id", () => {
    const effective = withResolvedOwner(access, { ownerRefreshState: "failed" });
    const d = decideAccess({ senderOpenId: "ou_app_creator", chatId: "oc_dm", chatType: "p2p", mentionedBot: false }, effective);
    assert.deepEqual(d, { allow: false, reason: "silent" });
  });
});
