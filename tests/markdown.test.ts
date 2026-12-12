import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  closeUnbalancedCodeFence,
  formatFeishuMarkdown,
  splitMarkdownChunks,
} from "../src/lark/markdown.ts";
import {
  extractInteractiveCardText,
  markdownCard,
  markdownCardChunks,
} from "../src/lark/client.ts";

describe("Feishu Card 2.0 and Markdown formatting", () => {
  it("renders Card JSON 2.0 schema with GFM tables and inline backticks intact", () => {
    const sample = [
      "实测网关结果如下：",
      "| 生产网关模型 | HTTP | 实测结果 |",
      "|---|---:|---|",
      "| `deepseek-flash-cc` | 200 | 返回标准 `server_tool_use` + `web_search_tool_result` |",
      "| `claude-sonnet-5-5-cc` | 400 | 报错：`tool type 'web_search_20250305' is not supported` |",
      "结论：仅 `deepseek-flash-cc` 原生可用。",
    ].join("\n");

    const card = markdownCard("Antigravity", sample, {
      note: "完成 · 耗时 3.2s",
      template: "green",
      tools: [{ name: "run_command", summary: "Probe gateway models" }],
    });

    assert.equal(card.schema, "2.0");
    assert.equal("elements" in card, false, "must not emit legacy v1 top-level elements");

    const body = card.body as { elements: Record<string, unknown>[] };
    assert.ok(Array.isArray(body.elements));
    assert.equal(body.elements[0].tag, "collapsible_panel");
    assert.equal(body.elements[1].tag, "markdown");
    assert.equal(body.elements[2].tag, "hr");
    assert.equal(body.elements[3].tag, "markdown");
    assert.equal(body.elements[3].text_size, "notation");

    // Ensure blank lines were inserted before and after the GFM table
    const mdContent = String(body.elements[1].content);
    assert.match(mdContent, /实测网关结果如下：\n\n\| 生产网关模型 \| HTTP \| 实测结果 \|/);
    assert.match(mdContent, /not supported` \|\n\n结论：仅 `deepseek-flash-cc` 原生可用。/);
  });

  it("closes unbalanced code fences during live streaming without mutating code internals", () => {
    const halfStream = "# 大标题\n```python\n# code comment\n| not | a | table |\ndef foo():";
    const formatted = formatFeishuMarkdown(halfStream, { streaming: true });
    assert.match(formatted, /^#### 大标题\n\n```python\n# code comment\n\| not \| a \| table \|\ndef foo\(\):\n```$/);
  });

  it("splits oversized CJK markdown by UTF-8 bytes while preserving code fences", () => {
    const codeLines = Array.from({ length: 40 }, (_, i) => `const 行_${i} = "中文测试数据_${i}";`);
    const input = `#### 代码示例\n\n\`\`\`ts\n${codeLines.join("\n")}\n\`\`\``;
    const chunks = splitMarkdownChunks(input, { maxBytes: 700 });
    assert.ok(chunks.length >= 2);
    for (const chunk of chunks) {
      assert.ok(Buffer.byteLength(chunk, "utf8") <= 750);
      // Every chunk containing code must have balanced ``` fences
      const fences = chunk.match(/^```/gm) ?? [];
      if (fences.length > 0) {
        assert.equal(fences.length % 2, 0, `unbalanced fence in chunk:\n${chunk}`);
      }
    }
    assert.match(chunks[1], /^```ts\n/);
  });

  it("repeats GFM table headers across continuation chunks", () => {
    const rows = Array.from(
      { length: 30 },
      (_, i) => `| \`model-${i}\` | 200 | 第 ${i} 行中文详细实测说明文本 |`,
    );
    const table = ["| 模型 | 状态 | 说明 |", "|---|---:|---|", ...rows].join("\n");
    const cards = markdownCardChunks("结果", table, { maxBytes: 650, note: "完成" });
    assert.ok(cards.length >= 2);

    const secondBody = (cards[1].body as { elements: { tag: string; content?: string }[] }).elements;
    const secondMd = secondBody.find((e) => e.tag === "markdown")?.content ?? "";
    assert.match(secondMd, /^\| 模型 \| 状态 \| 说明 \|\n\|---\|---:\|---\|/);
  });

  it("extracts readable text from quoted Card 2.0 JSON while skipping tool panels", () => {
    const card = markdownCard("Antigravity", "最终结论是 `A > B`。", {
      note: "完成 · 1.2s",
      tools: [{ name: "read_file", summary: "src/index.ts" }],
    });
    const extracted = extractInteractiveCardText(JSON.stringify(card));
    assert.match(extracted, /最终结论是 `A > B`。/);
    assert.doesNotMatch(extracted, /read_file/);
    assert.doesNotMatch(extracted, /耗时/);
  });
});
