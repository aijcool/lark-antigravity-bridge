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
  | { kind: "invite-group" }
  | { kind: "unknown"; raw: string };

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
    case "/invite":
      if ((parts[1] || "").toLowerCase() === "group") return { kind: "invite-group" };
      return { kind: "unknown", raw: trimmed };
    default:
      return { kind: "unknown", raw: trimmed };
  }
}
