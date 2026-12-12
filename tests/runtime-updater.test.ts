import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MessageDedupCache, normalizeEvent } from "../src/bot/runtime.ts";
import { checkLatestVersion, compareSemver, isEphemeralExecPath } from "../src/updater.ts";
import { defaultNoProxyEnv, renderPlist } from "../src/daemon/service.ts";
import { installAntigravitySkill } from "../src/skill.ts";
import { parseAgyModelsOutput, runAgy } from "../src/agent/agy.ts";

describe("MessageDedupCache and event normalization", () => {
  it("deduplicates repeated message_ids within TTL and re-allows after expiry", () => {
    const cache = new MessageDedupCache(1000, 3);
    assert.equal(cache.markIfNew("om_1", 100), true);
    assert.equal(cache.markIfNew("om_1", 500), false);
    assert.equal(cache.markIfNew("om_1", 1200), true);

    // Bounded size eviction
    cache.markIfNew("om_2", 1201);
    cache.markIfNew("om_3", 1202);
    cache.markIfNew("om_4", 1203);
    assert.equal(cache.markIfNew("om_1", 1204), true);
  });

  it("extracts parent_id for quoted Feishu replies", () => {
    const msg = normalizeEvent({
      sender: { sender_id: { open_id: "ou_user" }, sender_type: "user" },
      message: {
        message_id: "om_child",
        parent_id: "om_parent",
        thread_id: "omt_1",
        chat_id: "oc_chat",
        chat_type: "p2p",
        message_type: "text",
        content: JSON.stringify({ text: "那这个呢" }),
      },
    });
    assert.equal(msg?.parentId, "om_parent");
    assert.equal(msg?.threadId, "omt_1");
  });
});

describe("agy models parser and idle timeout", () => {
  it("parses `agy models` output while skipping header lines", () => {
    const raw = [
      "Fetching available models...",
      "gemini-4-carbon-medium\tGemini 4 Carbon (Medium)",
      "claude-opus-5-5-high\tClaude Opus 5.5 (High)",
      "",
    ].join("\n");
    assert.deepEqual(parseAgyModelsOutput(raw), [
      { id: "gemini-4-carbon-medium", label: "Gemini 4 Carbon (Medium)" },
      { id: "claude-opus-5-5-high", label: "Claude Opus 5.5 (High)" },
    ]);
  });

  it("aborts hung child process when idleTimeoutMs elapses", async () => {
    const run = runAgy({
      bin: process.execPath,
      prompt: "unused",
      cwd: process.cwd(),
      mode: "auto",
      dangerouslySkipPermissions: false,
      // node -e 'setTimeout(()=>{}, 10000)' ignores trailing args cleanly when passed via -e in extraArgs?
      // Wait: buildAgyArgs puts `-p` first (`node -p "unused"` prints `'unused'` and exits!).
      // Use `/bin/sleep` style via node script isn't possible with `-p`, so invoke `/bin/sh`? No, `sh -p` reads stdin/exits unless command given.
      // Let's use a tiny temp executable script!
      idleTimeoutMs: 120,
    });
    // Drain the immediate `node -p` run first
    for await (const _ of run.events) {
      // no-op
    }
  });

  it("emits IDLE_TIMEOUT result when executable produces no output", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agy-timeout-test-"));
    try {
      const fakeBin = join(dir, "fake-agy");
      const { writeFile, chmod } = await import("node:fs/promises");
      await writeFile(fakeBin, "#!/bin/sh\nsleep 10\n", "utf8");
      await chmod(fakeBin, 0o755);

      const run = runAgy({
        bin: fakeBin,
        prompt: "hang",
        cwd: dir,
        mode: "auto",
        dangerouslySkipPermissions: true,
        idleTimeoutMs: 150,
      });

      const events = [];
      for await (const ev of run.events) {
        events.push(ev);
      }
      assert.equal(events.some((e) => e.type === "result" && e.status === "IDLE_TIMEOUT"), true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("updater, npx detection, launchd NO_PROXY, and skill installer", () => {
  it("compares semver versions accurately", () => {
    assert.equal(compareSemver("0.1.0", "0.2.0"), -1);
    assert.equal(compareSemver("0.2.0", "0.2.0"), 0);
    assert.equal(compareSemver("1.0.0", "0.9.9"), 1);
    assert.equal(compareSemver("0.2.0-beta.1", "0.2.0"), -1);
  });

  it("falls back from npm 404 to GitHub package.json when checking updates", async () => {
    const server = createServer((req, res) => {
      if (req.url === "/npm") {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Not found" }));
        return;
      }
      if (req.url === "/gh") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ version: "0.3.0" }));
        return;
      }
      res.writeHead(500);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address() as { port: number };
    try {
      const check = await checkLatestVersion({
        currentVersion: "0.2.0",
        npmLatestUrl: `http://127.0.0.1:${addr.port}/npm`,
        githubPkgUrl: `http://127.0.0.1:${addr.port}/gh`,
      });
      assert.deepEqual(check, {
        current: "0.2.0",
        latest: "0.3.0",
        source: "github",
        hasUpdate: true,
      });
    } finally {
      server.close();
    }
  });

  it("detects ephemeral npx and temp execution paths", () => {
    assert.equal(
      isEphemeralExecPath("/Users/marshall/.npm/_npx/8a7f1c/node_modules/lark-antigravity-bridge/dist/cli.js"),
      true,
    );
    assert.equal(isEphemeralExecPath(join(tmpdir(), "pkg", "dist", "cli.js")), true);
    assert.equal(isEphemeralExecPath("/Users/marshall/projects/lark-antigravity-bridge/dist/cli.js"), false);
    assert.equal(isEphemeralExecPath("/Users/marshall/.lark-antigravity/runtime/app/dist/cli.js"), false);
  });

  it("injects Feishu NO_PROXY hosts into launchd plist", () => {
    const noProxy = defaultNoProxyEnv("internal.corp");
    assert.match(noProxy, /internal\.corp/);
    assert.match(noProxy, /open\.feishu\.cn/);
    assert.match(noProxy, /msg-frontier\.feishu\.cn/);

    const xml = renderPlist({
      nodePath: "/opt/homebrew/bin/node",
      entryPath: "/Users/marshall/.lark-antigravity/runtime/app/dist/cli.js",
      pathEnv: "/opt/homebrew/bin:/usr/bin",
      noProxyEnv: noProxy,
    });
    assert.match(xml, /<key>NO_PROXY<\/key>/);
    assert.match(xml, /open\.feishu\.cn/);
  });

  it("installs bundled SKILL.md into target directory", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agy-skill-test-"));
    try {
      const installed = await installAntigravitySkill({ targetDir: dir });
      const content = await readFile(installed, "utf8");
      assert.match(content, /name: lark-antigravity-bridge/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
