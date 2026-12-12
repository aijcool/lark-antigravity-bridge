import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { AgyMode } from "../config.js";
import { sessionsPath } from "../paths.js";

export interface SessionState {
  conversationId?: string;
  cwd: string;
  model?: string;
  mode?: AgyMode;
  updatedAt: string;
}

export type SessionMap = Record<string, SessionState>;

export async function loadSessions(path = sessionsPath()): Promise<SessionMap> {
  try {
    const raw = JSON.parse(await readFile(path, "utf8")) as SessionMap;
    return raw && typeof raw === "object" ? raw : {};
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw err;
  }
}

export async function saveSessions(sessions: SessionMap, path = sessionsPath()): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, `${JSON.stringify(sessions, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
}

export function sessionKey(chatId: string, threadId?: string): string {
  return threadId ? `${chatId}:${threadId}` : chatId;
}
