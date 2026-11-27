import { spawn } from "node:child_process";
import type { BridgeConfig, SecretSource } from "./config.js";
import { larkChannelHome } from "./paths.js";

const SECRET_ENV_KEYS = ["FEISHU_APP_SECRET", "LARK_APP_SECRET", "LARK_ANTIGRAVITY_APP_SECRET"];

export class SecretResolutionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SecretResolutionError";
  }
}

export async function resolveAppSecret(cfg: BridgeConfig): Promise<string> {
  const fromEnv = readEnvSecret();
  if (fromEnv) return fromEnv;
  return resolveFromSource(cfg.accounts.app.id, cfg.accounts.app.secretSource);
}

function readEnvSecret(): string | undefined {
  for (const key of SECRET_ENV_KEYS) {
    const v = process.env[key]?.trim();
    if (v) return v;
  }
  return undefined;
}

async function resolveFromSource(appId: string, source: SecretSource): Promise<string> {
  if (source.type === "env") {
    throw new SecretResolutionError(
      `No App Secret in environment. Set FEISHU_APP_SECRET or LARK_APP_SECRET, or run init --import-lark-channel.`,
    );
  }
  if (source.type === "command") {
    if (!source.command) throw new SecretResolutionError("secretSource.command is empty");
    const raw = await runCommandCapture(source.command, source.args ?? [], "");
    const secret = raw.trim();
    if (!secret) throw new SecretResolutionError("secret command returned empty stdout");
    return secret;
  }
  if (source.type === "lark-channel") {
    return resolveFromLarkChannel(appId, source.profile);
  }
  throw new SecretResolutionError(`Unknown secretSource.type`);
}

async function resolveFromLarkChannel(appId: string, profile?: string): Promise<string> {
  const id = `app-${appId}`;
  const req = JSON.stringify({ ids: [id] });
  const env: NodeJS.ProcessEnv = { ...process.env, LARK_CHANNEL_HOME: larkChannelHome() };
  if (profile) env.LARK_CHANNEL_PROFILE = profile;
  const raw = await runCommandCapture("lark-channel-bridge", ["secrets", "get"], req, env);
  let parsed: { values?: Record<string, string>; errors?: Record<string, { message?: string }> };
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new SecretResolutionError("lark-channel-bridge secrets get returned non-JSON (is it installed?)");
  }
  const value = parsed.values?.[id];
  if (value && value.trim()) return value;
  const err = parsed.errors?.[id]?.message;
  throw new SecretResolutionError(
    `Could not resolve App Secret from lark-channel-bridge keystore (${id})${err ? `: ${err}` : ""}`,
  );
}

function runCommandCapture(
  command: string,
  args: string[],
  stdinText: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on("data", (c: Buffer) => stdout.push(c));
    child.stderr.on("data", (c: Buffer) => stderr.push(c));
    child.on("error", (err) => {
      reject(new SecretResolutionError(`Failed to start ${command}: ${err.message}`));
    });
    child.on("close", (code) => {
      const out = Buffer.concat(stdout).toString("utf8");
      if (code !== 0) {
        // Never include stdout in the error: it may contain the secret.
        const errText = Buffer.concat(stderr).toString("utf8").trim();
        reject(
          new SecretResolutionError(
            `${command} ${args.join(" ")} exited ${code}${errText ? `: ${truncate(errText, 200)}` : ""}`,
          ),
        );
        return;
      }
      resolve(out);
    });
    if (stdinText) child.stdin.end(stdinText);
    else child.stdin.end();
  });
}

function truncate(s: string, n: number): string {
  return s.length <= n ? s : `${s.slice(0, n)}…`;
}

export function redactSecret(secret: string): string {
  return `<redacted len=${secret.length}>`;
}
