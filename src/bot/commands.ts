import type { AgyMode } from "../config.js";

export type SlashCommand =
  | { kind: "help" }
  | { kind: "status" }
  | { kind: "new" }
  | { kind: "stop" }
  | { kind: "cd"; path: string }
  | { kind: "ws-list" }
  | { kind: "ws-save"; name: string }
  | { kind: "ws-use"; name: string }
  | { kind: "ws-remove"; name: string }
  | { kind: "model-list" }
  | { kind: "model-set"; model: string }
  | { kind: "model-reset" }
  | { kind: "mode-show" }
  | { kind: "mode-set"; mode: AgyMode | "default" }
  | { kind: "mode-invalid"; raw: string }
  | { kind: "update" }
  | { kind: "invite-group" }
  | { kind: "unknown"; raw: string };

const VALID_MODES = new Set<string>(["auto", "accept-edits", "plan"]);

export function parseSlashCommand(text: string): SlashCommand | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith("/")) return null;
  const parts = trimmed.split(/\s+/);
  const cmd = (parts[0] || "").toLowerCase();
  const rest = trimmed.slice(parts[0].length).trim();
  switch (cmd) {
    case "/help":
      return { kind: "help" };
    case "/status":
      return { kind: "status" };
    case "/new":
    case "/reset":
      return { kind: "new" };
    case "/stop":
      return { kind: "stop" };
    case "/cd":
      if (!rest) return { kind: "unknown", raw: trimmed };
      return { kind: "cd", path: rest };
    case "/ws": {
      const sub = (parts[1] || "").toLowerCase();
      const name = parts.slice(2).join(" ").trim();
      if (sub === "list" || sub === "") return { kind: "ws-list" };
      if (sub === "save" && name) return { kind: "ws-save", name };
      if (sub === "use" && name) return { kind: "ws-use", name };
      if ((sub === "remove" || sub === "rm" || sub === "delete") && name) return { kind: "ws-remove", name };
      return { kind: "unknown", raw: trimmed };
    }
    case "/models":
      return { kind: "model-list" };
    case "/model": {
      if (!rest || rest.toLowerCase() === "list") return { kind: "model-list" };
      const lower = rest.toLowerCase();
      if (lower === "reset" || lower === "default" || lower === "clear") {
        return { kind: "model-reset" };
      }
      if (/\s/.test(rest)) return { kind: "unknown", raw: trimmed };
      return { kind: "model-set", model: rest };
    }
    case "/mode": {
      if (!rest || rest.toLowerCase() === "show") return { kind: "mode-show" };
      const lower = rest.toLowerCase();
      if (lower === "reset" || lower === "default") {
        return { kind: "mode-set", mode: "default" };
      }
      if (VALID_MODES.has(lower)) {
        return { kind: "mode-set", mode: lower as AgyMode };
      }
      return { kind: "mode-invalid", raw: rest };
    }
    case "/update":
      return { kind: "update" };
    case "/invite":
      if ((parts[1] || "").toLowerCase() === "group") return { kind: "invite-group" };
      return { kind: "unknown", raw: trimmed };
    default:
      return { kind: "unknown", raw: trimmed };
  }
}
