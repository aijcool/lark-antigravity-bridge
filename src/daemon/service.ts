import { mkdir, writeFile, unlink, readFile } from "node:fs/promises";
import { existsSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { defaultDaemonLogPaths, homeDir, LAUNCHD_LABEL, logsDir } from "../paths.js";
import { isEphemeralExecPath, materializeCurrentRuntime } from "../updater.js";

export function cliEntryPath(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  // This file compiles to dist/daemon/service.js; the CLI entry is dist/cli.js.
  const candidates = [join(here, "..", "cli.js"), join(here, "cli.js")];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return candidates[0];
}

/**
 * Prefer stable symlink paths (`/opt/homebrew/bin/node`, `/usr/local/bin/node`)
 * over versioned Homebrew Cellar paths (`/opt/homebrew/Cellar/node/26.5.0/bin/node`)
 * so `brew upgrade node` does not break `launchd` restarts.
 */
export function resolveStableNodePath(execPath = process.execPath): string {
  let targetReal: string;
  try {
    targetReal = realpathSync(execPath);
  } catch {
    return execPath;
  }
  const stableCandidates = [
    "/opt/homebrew/bin/node",
    "/usr/local/bin/node",
    `${homedir()}/.local/bin/node`,
  ];
  for (const candidate of stableCandidates) {
    if (!existsSync(candidate)) continue;
    try {
      if (realpathSync(candidate) === targetReal) {
        return candidate;
      }
    } catch {
      // ignore broken symlink
    }
  }
  return execPath;
}

export function plistPath(): string {
  return join(homedir(), "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`);
}

export const FEISHU_NO_PROXY_HOSTS = [
  "feishu.cn",
  ".feishu.cn",
  "open.feishu.cn",
  "msg-frontier.feishu.cn",
  "larksuite.com",
  ".larksuite.com",
  "open.larksuite.com",
  "localhost",
  "127.0.0.1",
];

export function defaultNoProxyEnv(existing = process.env.NO_PROXY || process.env.no_proxy || ""): string {
  const parts = [
    ...existing
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    ...FEISHU_NO_PROXY_HOSTS,
  ];
  return [...new Set(parts)].join(",");
}

export function renderPlist(opts: {
  nodePath: string;
  entryPath: string;
  pathEnv: string;
  noProxyEnv?: string;
}): string {
  const logs = defaultDaemonLogPaths();
  const noProxy = opts.noProxyEnv ?? defaultNoProxyEnv();
  const escape = (s: string) =>
    s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>${LAUNCHD_LABEL}</string>
    <key>ProgramArguments</key>
    <array>
        <string>${escape(opts.nodePath)}</string>
        <string>${escape(opts.entryPath)}</string>
        <string>run</string>
    </array>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <true/>
    <key>WorkingDirectory</key>
    <string>${escape(homeDir())}</string>
    <key>StandardOutPath</key>
    <string>${escape(logs.stdout)}</string>
    <key>StandardErrorPath</key>
    <string>${escape(logs.stderr)}</string>
    <key>EnvironmentVariables</key>
    <dict>
        <key>PATH</key>
        <string>${escape(opts.pathEnv)}</string>
        <key>HOME</key>
        <string>${escape(homedir())}</string>
        <key>LARK_ANTIGRAVITY_HOME</key>
        <string>${escape(homeDir())}</string>
        <key>NO_PROXY</key>
        <string>${escape(noProxy)}</string>
        <key>no_proxy</key>
        <string>${escape(noProxy)}</string>
    </dict>
</dict>
</plist>
`;
}

export function defaultPathEnv(): string {
  const extras = [
    `${homedir()}/.local/bin`,
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
  ];
  const current = process.env.PATH || "";
  const parts = [...extras, ...current.split(":")].filter(Boolean);
  return [...new Set(parts)].join(":");
}

async function runLaunchctl(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn("launchctl", args, { stdio: ["ignore", "pipe", "pipe"] });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on("data", (c: Buffer) => stdout.push(c));
    child.stderr.on("data", (c: Buffer) => stderr.push(c));
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({
        code: code ?? 1,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
      });
    });
  });
}

export async function isDaemonLoaded(): Promise<boolean> {
  if (process.platform !== "darwin") return false;
  const uid = process.getuid?.() ?? 501;
  const res = await runLaunchctl(["print", `gui/${uid}/${LAUNCHD_LABEL}`]);
  return res.code === 0;
}

export async function startDaemon(opts?: { entryPath?: string }): Promise<{ entryPath: string; materialized: boolean }> {
  if (process.platform !== "darwin") {
    throw new Error(
      "OS-managed service is currently implemented for macOS launchd only. Use `run` in the foreground on other platforms.",
    );
  }
  await mkdir(logsDir(), { recursive: true, mode: 0o700 });
  await mkdir(homeDir(), { recursive: true, mode: 0o700 });

  let resolvedEntry = opts?.entryPath ?? cliEntryPath();
  let materialized = false;
  if (!opts?.entryPath && isEphemeralExecPath(resolvedEntry)) {
    resolvedEntry = await materializeCurrentRuntime();
    materialized = true;
  }

  const plist = plistPath();
  await mkdir(dirname(plist), { recursive: true });
  const xml = renderPlist({
    nodePath: resolveStableNodePath(),
    entryPath: resolvedEntry,
    pathEnv: defaultPathEnv(),
    noProxyEnv: defaultNoProxyEnv(),
  });
  await writeFile(plist, xml, { encoding: "utf8", mode: 0o644 });
  const uid = process.getuid?.() ?? 501;
  const serviceTarget = `gui/${uid}/${LAUNCHD_LABEL}`;
  await runLaunchctl(["bootout", serviceTarget]).catch(() => undefined);

  // Wait for launchd to finish asynchronous teardown before bootstrapping again
  for (let i = 0; i < 25; i += 1) {
    const check = await runLaunchctl(["print", serviceTarget]);
    if (check.code !== 0) break;
    await sleep(150);
  }

  let loaded = { code: 1, stdout: "", stderr: "" };
  for (let attempt = 0; attempt < 6; attempt += 1) {
    loaded = await runLaunchctl(["bootstrap", `gui/${uid}`, plist]);
    if (loaded.code === 0 || /already been loaded|already loaded/i.test(loaded.stderr + loaded.stdout)) {
      break;
    }
    if (!/Input\/output error|in progress/i.test(loaded.stderr + loaded.stdout)) {
      break;
    }
    await sleep(250 * (attempt + 1));
  }
  if (loaded.code !== 0 && !/already been loaded|already loaded/i.test(loaded.stderr + loaded.stdout)) {
    throw new Error(`launchctl bootstrap failed: ${loaded.stderr || loaded.stdout}`.trim());
  }
  await runLaunchctl(["kickstart", "-k", serviceTarget]);
  return { entryPath: resolvedEntry, materialized };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function stopDaemon(): Promise<void> {
  if (process.platform !== "darwin") return;
  const uid = process.getuid?.() ?? 501;
  const res = await runLaunchctl(["bootout", `gui/${uid}/${LAUNCHD_LABEL}`]);
  if (res.code !== 0 && !/No such process|Could not find|not found/i.test(res.stderr + res.stdout)) {
    throw new Error(`launchctl bootout failed: ${res.stderr || res.stdout}`.trim());
  }
}

export async function unregisterDaemon(): Promise<void> {
  await stopDaemon();
  const plist = plistPath();
  if (existsSync(plist)) await unlink(plist);
}

export async function readPlistEntryPath(): Promise<string | null> {
  const xml = await readPlistPreview();
  if (!xml) return null;
  const arrayMatch = xml.match(/<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/);
  if (!arrayMatch) return null;
  const strings = [...arrayMatch[1].matchAll(/<string>([^<]+)<\/string>/g)].map((m) => m[1]);
  return strings[1] ?? null;
}

export async function daemonStatus(): Promise<string> {
  if (process.platform !== "darwin") return "not a macOS host; no launchd service";
  const uid = process.getuid?.() ?? 501;
  const res = await runLaunchctl(["print", `gui/${uid}/${LAUNCHD_LABEL}`]);
  const plist = plistPath();
  const entry = await readPlistEntryPath();
  const logs = defaultDaemonLogPaths();
  if (res.code !== 0) {
    return [
      `[stopped] service ${LAUNCHD_LABEL} is not loaded`,
      `  plist: ${existsSync(plist) ? plist : "(missing)"}`,
      ...(entry ? [`  entry: ${entry}`] : []),
      `  logs: ${logs.stdout}`,
      `        ${logs.stderr}`,
    ].join("\n");
  }
  const pidMatch = res.stdout.match(/pid\s*=\s*(\d+)/);
  const stateMatch = res.stdout.match(/state\s*=\s*([^\n]+)/);
  return [
    `[running] service ${LAUNCHD_LABEL} is loaded`,
    `  pid: ${pidMatch?.[1] || "unknown"}`,
    `  state: ${stateMatch?.[1]?.trim() || "unknown"}`,
    `  plist: ${plist}`,
    ...(entry ? [`  entry: ${entry}`] : []),
    `  logs: ${logs.stdout}`,
    `        ${logs.stderr}`,
  ].join("\n");
}

export async function readPlistPreview(): Promise<string | null> {
  const p = plistPath();
  if (!existsSync(p)) return null;
  return readFile(p, "utf8");
}
