import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildAgyArgs, parseAgyStreamLine } from "../src/agent/agy.ts";

describe("parseAgyStreamLine", () => {
  it("parses init, text deltas, tools, and result", () => {
    const init = parseAgyStreamLine(
      JSON.stringify({ event: "init", conversation_id: "c1", init: { cwd: "/tmp" } }),
    );
    assert.deepEqual(init, [{ type: "init", conversationId: "c1" }]);

    const text = parseAgyStreamLine(
      JSON.stringify({
        event: "step_update",
        step_update: { step_type: "agent_response", text_delta: "hello" },
      }),
    );
    assert.deepEqual(text, [{ type: "text", delta: "hello" }]);

    const tool = parseAgyStreamLine(
      JSON.stringify({
        event: "step_update",
        step_update: { step_type: "tool", tool_name: "run_command", tool_info: { name: "run_command" } },
      }),
    );
    assert.deepEqual(tool, [{ type: "tool", name: "run_command", detail: undefined }]);

    const result = parseAgyStreamLine(
      JSON.stringify({
        event: "result",
        result: { conversation_id: "c1", status: "SUCCESS", response: "hello\n" },
      }),
    );
    assert.deepEqual(result, [
      { type: "result", conversationId: "c1", status: "SUCCESS", response: "hello\n", error: undefined },
    ]);
  });

  it("ignores non-JSON and blank lines", () => {
    assert.deepEqual(parseAgyStreamLine(""), []);
    assert.deepEqual(parseAgyStreamLine("not json"), []);
  });
});

describe("buildAgyArgs", () => {
  it("uses print mode, stream-json, and conversation resume", () => {
    const args = buildAgyArgs({
      bin: "agy",
      prompt: "hi",
      cwd: "/tmp/proj",
      conversationId: "c1",
      mode: "auto",
      dangerouslySkipPermissions: true,
      extraArgs: [],
    });
    assert.deepEqual(args, [
      "-p",
      "hi",
      "--output-format",
      "stream-json",
      "--conversation",
      "c1",
      "--mode",
      "auto",
      "--dangerously-skip-permissions",
      "--add-dir",
      "/tmp/proj",
    ]);
  });

  it("deduplicates and appends extraDirs via --add-dir", () => {
    const args = buildAgyArgs({
      bin: "agy",
      prompt: "check image",
      cwd: "/tmp/proj",
      mode: "auto",
      dangerouslySkipPermissions: true,
      extraDirs: ["/tmp/proj", "/tmp/media"],
    });
    assert.deepEqual(args, [
      "-p",
      "check image",
      "--output-format",
      "stream-json",
      "--mode",
      "auto",
      "--dangerously-skip-permissions",
      "--add-dir",
      "/tmp/proj",
      "--add-dir",
      "/tmp/media",
    ]);
  });
});
