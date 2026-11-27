import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mentionedBot, parseMessageText, stripBotMentions } from "../src/bot/text.ts";

describe("message text", () => {
  it("parses Feishu text content JSON", () => {
    assert.equal(parseMessageText(JSON.stringify({ text: "hello world" })), "hello world");
  });

  it("strips the bot mention and leftover @_user tokens", () => {
    const mentions = [{ key: "@_user_1", name: "飞书 SSO", id: { open_id: "ou_bot" } }];
    const text = stripBotMentions("@_user_1 帮我看下这个报错", mentions, "ou_bot");
    assert.equal(text, "帮我看下这个报错");
    assert.equal(mentionedBot(mentions, "ou_bot"), true);
    assert.equal(mentionedBot(mentions, "ou_other"), false);
  });
});
