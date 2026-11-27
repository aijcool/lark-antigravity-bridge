import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseSlashCommand } from "../src/bot/commands.ts";

describe("parseSlashCommand", () => {
  it("returns null for ordinary prompts", () => {
    assert.equal(parseSlashCommand("please fix the tests"), null);
  });

  it("parses help/new/status/stop", () => {
    assert.deepEqual(parseSlashCommand("/help"), { kind: "help" });
    assert.deepEqual(parseSlashCommand("  /reset  "), { kind: "new" });
    assert.deepEqual(parseSlashCommand("/status"), { kind: "status" });
    assert.deepEqual(parseSlashCommand("/stop"), { kind: "stop" });
  });

  it("parses /cd and /ws", () => {
    assert.deepEqual(parseSlashCommand("/cd ~/src/app"), { kind: "cd", path: "~/src/app" });
    assert.deepEqual(parseSlashCommand("/ws list"), { kind: "ws-list" });
    assert.deepEqual(parseSlashCommand("/ws save api"), { kind: "ws-save", name: "api" });
    assert.deepEqual(parseSlashCommand("/ws use api"), { kind: "ws-use", name: "api" });
    assert.deepEqual(parseSlashCommand("/ws remove api"), { kind: "ws-remove", name: "api" });
  });

  it("parses /invite group", () => {
    assert.deepEqual(parseSlashCommand("/invite group"), { kind: "invite-group" });
  });

  it("marks unknown slash lines", () => {
    const c = parseSlashCommand("/foo bar");
    assert.deepEqual(c, { kind: "unknown", raw: "/foo bar" });
  });
});
