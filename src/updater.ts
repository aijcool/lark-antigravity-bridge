import { existsSync, readFileSync, realpathSync } from "node:fs";
import { cp, mkdir, readFile, rm } from "node:fs/promises";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GITHUB_REPO, PACKAGE_NAME, packageRootDir, runtimeDir } from "./paths.js";

let cachedVersion: string | null = null;

export function currentVersionSync(): string {
  if (cachedVersion) return cachedVersion;
  try {
    const raw = readFileSync(join(packageRootDir(), "package.json"), "utf8");
    const parsed = JSON.parse(raw) as { version?: string };
    cachedVersion = parsed.version?.trim() || "0.0.0";
  } catch {
    cachedVersion = "0.0.0";
  }
  return cachedVersion;
}

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string;
}

function parseSemver(v: string): ParsedSemver | null {
  const cleaned = v.trim().replace(/^v/i, "");
  const m = cleaned.match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/);
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] ?? "",
  };
}

export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return a === b ? 0 : a < b ? -1 : 1;
  if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1;
  if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1;
  if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1;
  if (!pa.prerelease && !pb.prerelease) return 0;
  if (!pa.prerelease && pb.prerelease) return 1;
  if (pa.prerelease && !pb.prerelease) return -1;
  return pa.prerelease < pb.prerelease ? -1 : pa.prerelease > pb.prerelease ? 1 : 0;
}

export interface VersionCheckResult {
  current: string;
  latest: string | null;
  source: "npm" | "github" | "none";
  hasUpdate: boolean;
}

async function fetchJsonVersion(url: string, timeoutMs: number): Promise<{ status: number; version?: string }> {
  const res = await fetch(url, {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) return { status: res.status };
  const data = (await res.json()) as { version?: string };
  return {
    status: res.status,
    version: typeof data?.version === "string" ? data.version.trim() : undefined,
  };
}

/**
 * Check npm registry first, falling back to GitHub raw `package.json` if the
 * package is not yet published on npm or registry lookup fails.
 * Never throws; returns `source: "none"` when offline.
 */
export async function checkLatestVersion(opts?: {
  currentVersion?: string;
  timeoutMs?: number;
  npmLatestUrl?: string;
  githubPkgUrl?: string;
}): Promise<VersionCheckResult> {
  const current = opts?.currentVersion ?? currentVersionSync();
  const timeoutMs = opts?.timeoutMs ?? 3500;
  const npmUrl = opts?.npmLatestUrl ?? `https://registry.npmjs.org/${PACKAGE_NAME}/latest`;
  const githubUrl =
    opts?.githubPkgUrl ?? `https://raw.githubusercontent.com/${GITHUB_REPO}/main/package.json`;

  try {
    const npmRes = await fetchJsonVersion(npmUrl, timeoutMs);
    if (npmRes.version) {
      return {
        current,
        latest: npmRes.version,
        source: "npm",
        hasUpdate: compareSemver(current, npmRes.version) < 0,
      };
    }
  } catch {
    // Fall through to GitHub fallback
  }

  try {
    const ghRes = await fetchJsonVersion(githubUrl, timeoutMs);
    if (ghRes.version) {
      return {
        current,
        latest: ghRes.version,
        source: "github",
        hasUpdate: compareSemver(current, ghRes.version) < 0,
      };
    }
  } catch {
    // Offline or blocked
  }

  return { current, latest: null, source: "none", hasUpdate: false };
}

/**
 * Detect whether `entryPath` lives inside an ephemeral `npx` cache or OS temp
 * directory that npm or macOS may garbage-collect behind `launchd`'s back.
 */
export function isEphemeralExecPath(entryPath: string): boolean {
  const normalized = entryPath.replace(/\\/g, "/");
  if (normalized.includes("/_npx/")) return true;
  const tmpCandidates = [tmpdir()];
  try {
    tmpCandidates.push(realpathSync(tmpdir()));
  } catch {
    // ignore
  }
  for (const t of tmpCandidates) {
    const prefix = t.replace(/\\/g, "/").replace(/\/+$/, "") + "/";
    if (normalized.startsWith(prefix)) return true;
  }
  return false;
}

function runNpm(args: string[], cwd: string): Promise<{ code: number; stdout: string; stderr: string }> {
  const npmBin = process.platform === "win32" ? "npm.cmd" : "npm";
  return new Promise((resolve, reject) => {
    const child = spawn(npmBin, args, {
      cwd,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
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

/**
 * Copy the currently running build into `~/.lark-antigravity/runtime/app` and
 * install production dependencies so `launchd` has a permanent entry point
 * even when `start` was invoked via `npx`.
 */
export async function materializeCurrentRuntime(baseDir = runtimeDir()): Promise<string> {
  const srcRoot = packageRootDir();
  const appDir = join(baseDir, "app");
  const stagingDir = join(baseDir, "app.staging");

  await rm(stagingDir, { recursive: true, force: true });
  await mkdir(stagingDir, { recursive: true, mode: 0o700 });

  for (const item of ["package.json", "bin", "dist", "skills", "README.md", "LICENSE"]) {
    const src = join(srcRoot, item);
    if (existsSync(src)) {
      await cp(src, join(stagingDir, item), { recursive: true });
    }
  }

  // Remove `prepare` script in materialized copy so `npm install --omit=dev` doesn't try to run `tsc`.
  const pkgPath = join(stagingDir, "package.json");
  const pkgJson = JSON.parse(await readFile(pkgPath, "utf8")) as Record<string, unknown>;
  if (pkgJson.scripts && typeof pkgJson.scripts === "object") {
    const scripts = { ...(pkgJson.scripts as Record<string, unknown>) };
    delete scripts.prepare;
    delete scripts.prepack;
    pkgJson.scripts = scripts;
    const { writeFile } = await import("node:fs/promises");
    await writeFile(pkgPath, `${JSON.stringify(pkgJson, null, 2)}\n`, "utf8");
  }

  const install = await runNpm(
    ["install", "--omit=dev", "--no-package-lock", "--no-audit", "--no-fund", "--prefer-offline"],
    stagingDir,
  );
  if (install.code !== 0) {
    throw new Error(`Failed to install runtime dependencies: ${(install.stderr || install.stdout).trim()}`);
  }

  const entry = join(stagingDir, "dist", "cli.js");
  if (!existsSync(entry)) {
    throw new Error(`Materialized runtime missing ${entry}`);
  }

  await rm(appDir, { recursive: true, force: true });
  const { rename } = await import("node:fs/promises");
  await rename(stagingDir, appDir);
  return join(appDir, "dist", "cli.js");
}

export interface RuntimeUpdateResult {
  version: string;
  entryPath: string;
  source: "npm" | "github";
}

/**
 * Download and install the latest release of `lark-antigravity-bridge` into
 * `~/.lark-antigravity/runtime/pkg` from npm (or GitHub fallback).
 */
export async function installLatestRuntime(opts?: {
  source?: "auto" | "npm" | "github";
  baseDir?: string;
}): Promise<RuntimeUpdateResult> {
  const baseDir = opts?.baseDir ?? runtimeDir();
  const mode = opts?.source ?? "auto";
  const stagingDir = join(baseDir, "pkg.staging");
  const targetDir = join(baseDir, "pkg");

  await rm(stagingDir, { recursive: true, force: true });
  await mkdir(stagingDir, { recursive: true, mode: 0o700 });

  let chosenSource: "npm" | "github" = mode === "github" ? "github" : "npm";
  if (mode === "auto") {
    try {
      const npmCheck = await fetchJsonVersion(`https://registry.npmjs.org/${PACKAGE_NAME}/latest`, 3500);
      if (!npmCheck.version) chosenSource = "github";
    } catch {
      chosenSource = "github";
    }
  }

  const spec = chosenSource === "npm" ? `${PACKAGE_NAME}@latest` : `github:${GITHUB_REPO}`;
  const args =
    chosenSource === "npm"
      ? ["install", "--prefix", stagingDir, "--omit=dev", "--no-audit", "--no-fund", spec]
      : ["install", "--prefix", stagingDir, "--no-audit", "--no-fund", spec];

  const res = await runNpm(args, stagingDir);
  if (res.code !== 0) {
    throw new Error(`npm install ${spec} failed: ${(res.stderr || res.stdout).trim()}`);
  }

  const installedRoot = join(stagingDir, "node_modules", PACKAGE_NAME);
  const installedEntry = join(installedRoot, "dist", "cli.js");
  if (!existsSync(installedEntry)) {
    throw new Error(`Updated package missing ${installedEntry}`);
  }
  const installedPkg = JSON.parse(await readFile(join(installedRoot, "package.json"), "utf8")) as {
    version?: string;
  };

  await rm(targetDir, { recursive: true, force: true });
  const { rename } = await import("node:fs/promises");
  await rename(stagingDir, targetDir);

  return {
    version: installedPkg.version?.trim() || "unknown",
    entryPath: join(targetDir, "node_modules", PACKAGE_NAME, "dist", "cli.js"),
    source: chosenSource,
  };
}

/**
 * Spawn a detached `update --restart` worker so an in-flight Feishu bot daemon
 * can trigger its own upgrade without dying mid-install when `launchd` restarts it.
 */
export function spawnDetachedSelfUpdate(cliEntry: string, source?: "auto" | "npm" | "github"): void {
  const args = [cliEntry, "update", "--restart"];
  if (source && source !== "auto") args.push("--source", source);
  const child = spawn(process.execPath, args, {
    detached: true,
    stdio: "ignore",
    env: process.env,
  });
  child.unref();
}
