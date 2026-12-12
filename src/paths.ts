import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const PACKAGE_NAME = "lark-antigravity-bridge";
export const GITHUB_REPO = "aijcool/lark-antigravity-bridge";

export function packageRootDir(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [join(here, ".."), join(here, "..", "..")];
  for (const dir of candidates) {
    if (existsSync(join(dir, "package.json"))) return dir;
  }
  return candidates[0];
}

export function homeDir(): string {
  return process.env.LARK_ANTIGRAVITY_HOME?.trim() || join(homedir(), ".lark-antigravity");
}

export function configPath(): string {
  return join(homeDir(), "config.json");
}

export function sessionsPath(): string {
  return join(homeDir(), "sessions.json");
}

export function logsDir(): string {
  return join(homeDir(), "logs");
}

export function mediaDir(): string {
  return join(homeDir(), "media");
}

export function runtimeDir(): string {
  return join(homeDir(), "runtime");
}

export function antigravitySkillDir(): string {
  return join(homedir(), ".gemini", "config", "skills", "lark-antigravity-bridge");
}

export function defaultDaemonLogPaths(): { stdout: string; stderr: string } {
  return {
    stdout: join(logsDir(), "daemon-stdout.log"),
    stderr: join(logsDir(), "daemon-stderr.log"),
  };
}

export function larkChannelHome(): string {
  return process.env.LARK_CHANNEL_HOME?.trim() || join(homedir(), ".lark-channel");
}

export function larkCliConfigPath(): string {
  return join(homedir(), ".lark-cli", "config.json");
}

export const LAUNCHD_LABEL = "ai.lark-antigravity-bridge.bot";
