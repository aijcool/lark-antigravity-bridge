import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  buildPromptWithAttachments,
  buildPromptWithContext,
  mentionedBot,
  parseIncomingContent,
  parseMessageText,
  postMentionedBot,
  stripBotMentions,
} from "../src/bot/text.ts";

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

  it("parses pure image and file messages", () => {
    const img = parseIncomingContent("image", JSON.stringify({ image_key: "img_v3_abc" }));
    assert.deepEqual(img, {
      supported: true,
      text: "",
      attachments: [{ kind: "image", fileKey: "img_v3_abc" }],
    });

    const file = parseIncomingContent("file", JSON.stringify({ file_key: "file_v3_xyz", file_name: "report.pdf" }));
    assert.deepEqual(file, {
      supported: true,
      text: "",
      attachments: [{ kind: "file", fileKey: "file_v3_xyz", fileName: "report.pdf" }],
    });
  });

  it("parses Feishu post (rich text + images) in both direct and localized shapes", () => {
    const direct = parseIncomingContent(
      "post",
      JSON.stringify({
        title: "报错截图",
        content: [
          [
            { tag: "at", user_id: "@_user_1", user_name: "Bot" },
            { tag: "text", text: " 帮我看下这个图" },
          ],
          [
            { tag: "img", image_key: "img_v3_1" },
            { tag: "img", image_key: "img_v3_2" },
            { tag: "img", image_key: "img_v3_1" },
          ],
          [{ tag: "a", text: "文档", href: "https://example.com" }],
        ],
      }),
    );
    assert.equal(direct.supported, true);
    assert.equal(direct.text, "报错截图\n@_user_1 帮我看下这个图\n文档 (https://example.com)");
    assert.deepEqual(direct.attachments, [
      { kind: "image", fileKey: "img_v3_1" },
      { kind: "image", fileKey: "img_v3_2" },
    ]);

    const localized = parseIncomingContent(
      "post",
      JSON.stringify({
        zh_cn: {
          title: "",
          content: [[{ tag: "text", text: "看图" }, { tag: "img", image_key: "img_v3_zh" }]],
        },
      }),
    );
    assert.equal(localized.supported, true);
    assert.equal(localized.text, "看图");
    assert.deepEqual(localized.attachments, [{ kind: "image", fileKey: "img_v3_zh" }]);
  });

  it("detects bot mention in post and rejects unsupported message types", () => {
    const postJson = JSON.stringify({
      content: [[{ tag: "at", user_id: "ou_bot", user_name: "Bot" }, { tag: "text", text: "hi" }]],
    });
    assert.equal(postMentionedBot(postJson, "ou_bot"), true);
    assert.equal(postMentionedBot(postJson, "ou_other"), false);

    const sticker = parseIncomingContent("sticker", JSON.stringify({ file_key: "s1" }));
    assert.equal(sticker.supported, false);
  });

  it("formats prompts with downloaded attachments", () => {
    const imgOnly = buildPromptWithAttachments("", [{ kind: "image", path: "/tmp/media/a.png" }]);
    assert.match(imgOnly, /\/tmp\/media\/a\.png/);
    assert.match(imgOnly, /read_file/);

    const mixed = buildPromptWithAttachments("这是啥报错", [
      { kind: "image", path: "/tmp/media/a.png" },
      { kind: "file", path: "/tmp/media/log.txt", fileName: "log.txt" },
    ]);
    assert.match(mixed, /^这是啥报错/);
    assert.match(mixed, /\/tmp\/media\/a\.png/);
    assert.match(mixed, /log\.txt/);

    const quoted = buildPromptWithContext({
      text: "为什么这里会报 400？",
      quotedText: "claude-sonnet-5-5-cc 返回 400\n不支持 web_search",
      attachments: [],
    });
    assert.match(quoted, /\[用户引用了以下消息\]/);
    assert.match(quoted, /> claude-sonnet-5-5-cc 返回 400/);
    assert.match(quoted, /为什么这里会报 400？$/);
  });
});
