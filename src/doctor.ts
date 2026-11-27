import { existsSync } from "node:fs";
import { spawn } from "node:child_process";
import { tryLoadConfig } from "./config.js";
import { configPath, homeDir } from "./paths.js";
import { resolveAgyBin } from "./agent/agy.js";
import { resolveAppSecret } from "./secrets.js";

export async function runDoctor(): Promise<number> {
  const lines: string[] = [];
  let ok = true;
  const add = (pass: boolean, msg: string) => {
    if (!pass) ok = false;
    lines.push(`${pass ? "✓" : "✗"} ${msg}`);
  };

  const cfg = await tryLoadConfig();
  add(Boolean(cfg), `config: ${configPath()}${cfg ? "" : " (missing — run init)"}`);
  if (cfg) {
    add(Boolean(cfg.accounts.app.id), `app id: ${cfg.accounts.app.id || "(empty)"}`);
    add(true, `tenant: ${cfg.tenant}`);
    add(true, `secret source: ${cfg.accounts.app.secretSource.type}${cfg.accounts.app.secretSource.profile ? ` (profile ${cfg.accounts.app.secretSource.profile})` : ""}`);
    add(existsSync(cfg.workspaces.default), `default workspace: ${cfg.workspaces.default}`);
    try {
      const secret = await resolveAppSecret(cfg);
      add(secret.length > 0, `app secret resolved (${secret.length} chars, not printed)`);
    } catch (err) {
      add(false, `app secret: ${(err as Error).message}`);
    }
    const bin = resolveAgyBin(cfg.agy.bin);
    const which = await commandVersion(bin, ["--version"]);
    add(which.ok, `agy: ${bin}${which.ok ? ` (${which.output})` : ` (${which.output})`}`);
  } else {
    add(existsSync(homeDir()), `state dir: ${homeDir()}`);
  }

  const nodeOk = process.versions.node;
  add(true, `node: ${nodeOk}`);

  process.stdout.write(`${lines.join("\n")}\n`);
  return ok ? 0 : 1;
}

function commandVersion(bin: string, args: string[]): Promise<{ ok: boolean; output: string }> {
  return new Promise((resolve) => {
    const child = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"] });
    const chunks: Buffer[] = [];
    child.stdout.on("data", (c: Buffer) => chunks.push(c));
    child.stderr.on("data", (c: Buffer) => chunks.push(c));
    child.on("error", (err) => resolve({ ok: false, output: err.message }));
    child.on("close", (code) => {
      const output = Buffer.concat(chunks).toString("utf8").trim().split("\n")[0] || `exit ${code}`;
      resolve({ ok: code === 0, output });
    });
  });
}
