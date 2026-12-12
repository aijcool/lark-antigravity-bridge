import { homedir } from "node:os";
import { join } from "node:path";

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
