import { spawn, type ChildProcess } from "node:child_process";
import type { Readable } from "node:stream";
import { dirname } from "node:path";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import type { AgyMode } from "../config.js";

export interface AgyRunOptions {
  bin: string;
  prompt: string;
  cwd: string;
  conversationId?: string;
  mode: AgyMode;
  dangerouslySkipPermissions: boolean;
  extraArgs?: string[];
  extraDirs?: string[];
  model?: string;
  /** Terminate hung child process after N ms of zero stdout/stderr activity (0/undefined disables). */
  idleTimeoutMs?: number;
}

export type AgyEvent =
  | { type: "init"; conversationId?: string }
  | { type: "text"; delta: string }
  | { type: "tool"; name: string; detail?: string; summary?: string }
  | { type: "result"; conversationId?: string; status: string; response: string; error?: string }
  | { type: "stderr"; line: string };

export interface AgyRun {
  readonly events: AsyncIterable<AgyEvent>;
  stop(): Promise<void>;
}

export interface AgyModelInfo {
  id: string;
  label: string;
}

interface StreamLine {
  event?: string;
  conversation_id?: string;
  init?: { cwd?: string };
  step_update?: {
    conversation_id?: string;
    step_type?: string;
    state?: string;
    text_delta?: string;
    tool_name?: string;
    tool_info?: {
      name?: string;
      input?: unknown;
      args?: unknown;
      output?: string;
      error?: { message?: string };
    };
  };
  result?: {
    conversation_id?: string;
    status?: string;
    response?: string;
    error?: string;
  };
}

function summarizeToolInput(input: unknown): string | undefined {
  if (!input || typeof input !== "object") return undefined;
  const rec = input as Record<string, unknown>;
  const candidates = [
    rec.toolSummary,
    rec.CommandLine,
    rec.command,
    rec.Path,
    rec.file_path,
    rec.path,
    rec.query,
    rec.Query,
    rec.focus,
  ];
  for (const val of candidates) {
    if (typeof val === "string" && val.trim()) {
      const oneLine = val.replace(/\s+/g, " ").trim();
      return oneLine.length > 72 ? `${oneLine.slice(0, 71)}…` : oneLine;
    }
  }
  return undefined;
}

export function parseAgyStreamLine(line: string): AgyEvent[] {
  const trimmed = line.trim();
  if (!trimmed) return [];
  let parsed: StreamLine;
  try {
    parsed = JSON.parse(trimmed) as StreamLine;
  } catch {
    return [];
  }
  const out: AgyEvent[] = [];
  if (parsed.event === "init") {
    out.push({ type: "init", conversationId: parsed.conversation_id });
  } else if (parsed.event === "step_update" && parsed.step_update) {
    const step = parsed.step_update;
    if (step.text_delta) out.push({ type: "text", delta: step.text_delta });
    const toolName = step.tool_name || step.tool_info?.name;
    if (step.step_type === "tool" && toolName) {
      const err = step.tool_info?.error?.message;
      const summary = summarizeToolInput(step.tool_info?.input ?? step.tool_info?.args);
      const ev: Extract<AgyEvent, { type: "tool" }> = { type: "tool", name: toolName, detail: err };
      if (summary) ev.summary = summary;
      out.push(ev);
    }
  } else if (parsed.event === "result" && parsed.result) {
    out.push({
      type: "result",
      conversationId: parsed.result.conversation_id || parsed.conversation_id,
      status: parsed.result.status || "UNKNOWN",
      response: parsed.result.response || "",
      error: parsed.result.error,
    });
  }
  return out;
}

export function resolveAgyBin(configured: string): string {
  if (configured.includes("/") && existsSync(configured)) return configured;
  const candidates = [
    configured,
    `${homedir()}/.local/bin/agy`,
    "/opt/homebrew/bin/agy",
    "/usr/local/bin/agy",
  ];
  for (const c of candidates) {
    if (c.includes("/") && existsSync(c)) return c;
  }
  return configured;
}

export function buildAgyArgs(opts: AgyRunOptions): string[] {
  const args = ["-p", opts.prompt, "--output-format", "stream-json"];
  if (opts.conversationId) args.push("--conversation", opts.conversationId);
  if (opts.mode) args.push("--mode", opts.mode);
  if (opts.dangerouslySkipPermissions) args.push("--dangerously-skip-permissions");
  if (opts.model) args.push("--model", opts.model);
  const dirs = new Set<string>();
  if (opts.cwd) dirs.add(opts.cwd);
  for (const dir of opts.extraDirs ?? []) {
    if (dir) dirs.add(dir);
  }
  for (const dir of dirs) args.push("--add-dir", dir);
  if (opts.extraArgs?.length) args.push(...opts.extraArgs);
  return args;
}

export function runAgy(opts: AgyRunOptions): AgyRun {
  const bin = resolveAgyBin(opts.bin);
  const args = buildAgyArgs(opts);
  const child = spawn(bin, args, {
    cwd: opts.cwd && existsSync(opts.cwd) ? opts.cwd : homedir(),
    env: process.env,
    stdio: ["ignore", "pipe", "pipe"],
  });

  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    if (child.killed || child.exitCode !== null) return;
    child.kill("SIGTERM");
    const exited = await waitForExit(child, 5000);
    if (!exited && child.exitCode === null) child.kill("SIGKILL");
  };

  const events = iterateEvents(child, {
    idleTimeoutMs: opts.idleTimeoutMs,
    onIdleTimeout: () => {
      void stop();
    },
  });

  return {
    events,
    stop,
  };
}

async function* iterateEvents(
  child: ChildProcess,
  opts?: { idleTimeoutMs?: number; onIdleTimeout?: () => void },
): AsyncIterable<AgyEvent> {
  const queue: AgyEvent[] = [];
  let notify: (() => void) | null = null;
  let done = false;
  let idleTimedOut = false;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  const state: { spawnError?: Error } = {};

  const push = (ev: AgyEvent) => {
    queue.push(ev);
    notify?.();
  };

  const resetIdleTimer = () => {
    if (!opts?.idleTimeoutMs || opts.idleTimeoutMs <= 0) return;
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      if (done) return;
      idleTimedOut = true;
      const secs = Math.round((opts.idleTimeoutMs ?? 0) / 1000);
      const mins = secs >= 60 ? `${Math.round(secs / 60)} 分钟` : `${secs} 秒`;
      push({
        type: "result",
        status: "IDLE_TIMEOUT",
        response: "",
        error: `连续 ${mins} 无输出，已自动终止任务`,
      });
      opts.onIdleTimeout?.();
    }, opts.idleTimeoutMs);
    idleTimer.unref?.();
  };

  resetIdleTimer();

  let stdoutBuf = "";
  const stdout = child.stdout as Readable;
  stdout.setEncoding("utf8");
  stdout.on("data", (chunk: string) => {
    resetIdleTimer();
    stdoutBuf += chunk;
    const lines = stdoutBuf.split("\n");
    stdoutBuf = lines.pop() ?? "";
    for (const line of lines) {
      for (const ev of parseAgyStreamLine(line)) push(ev);
    }
  });

  let stderrBuf = "";
  const stderr = child.stderr as Readable;
  stderr.setEncoding("utf8");
  stderr.on("data", (chunk: string) => {
    resetIdleTimer();
    stderrBuf += chunk;
    const lines = stderrBuf.split("\n");
    stderrBuf = lines.pop() ?? "";
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed) push({ type: "stderr", line: trimmed });
    }
  });

  child.on("error", (err) => {
    if (idleTimer) clearTimeout(idleTimer);
    state.spawnError = err;
    done = true;
    notify?.();
  });

  child.on("close", (code) => {
    if (idleTimer) clearTimeout(idleTimer);
    if (stdoutBuf.trim()) {
      for (const ev of parseAgyStreamLine(stdoutBuf)) queue.push(ev);
    }
    if (stderrBuf.trim()) queue.push({ type: "stderr", line: stderrBuf.trim() });
    if (!idleTimedOut && code && code !== 0 && !queue.some((e) => e.type === "result")) {
      queue.push({
        type: "result",
        status: "ERROR",
        response: "",
        error: `${agyBinName(child.spawnfile)} exited with code ${code}`,
      });
    }
    done = true;
    notify?.();
  });

  while (true) {
    if (queue.length > 0) {
      yield queue.shift()!;
      continue;
    }
    if (done) {
      if (state.spawnError) {
        yield { type: "result", status: "ERROR", response: "", error: state.spawnError.message };
      }
      return;
    }
    await new Promise<void>((resolve) => {
      notify = resolve;
    });
    notify = null;
  }
}

export function parseAgyModelsOutput(raw: string): AgyModelInfo[] {
  const out: AgyModelInfo[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || /^fetching available models/i.test(trimmed)) continue;
    const tabIdx = trimmed.indexOf("\t");
    if (tabIdx > 0) {
      const id = trimmed.slice(0, tabIdx).trim();
      const label = trimmed.slice(tabIdx + 1).trim();
      if (id && !/\s/.test(id)) {
        out.push({ id, label: label || id });
      }
      continue;
    }
    const parts = trimmed.split(/\s{2,}/);
    if (parts.length >= 2 && !/\s/.test(parts[0])) {
      out.push({ id: parts[0], label: parts.slice(1).join(" ") });
    }
  }
  return out;
}

export function listAgyModels(binConfigured: string, timeoutMs = 15_000): Promise<AgyModelInfo[]> {
  const bin = resolveAgyBin(binConfigured);
  return new Promise((resolve, reject) => {
    const child = spawn(bin, ["models"], {
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGTERM");
      reject(new Error(`agy models timed out after ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);
    timer.unref?.();

    child.stdout.on("data", (c: Buffer) => stdout.push(c));
    child.stderr.on("data", (c: Buffer) => stderr.push(c));
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const out = Buffer.concat(stdout).toString("utf8");
      const models = parseAgyModelsOutput(out);
      if (code !== 0 && models.length === 0) {
        const errText = Buffer.concat(stderr).toString("utf8").trim() || `exit ${code}`;
        reject(new Error(errText));
        return;
      }
      resolve(models);
    });
  });
}

function agyBinName(spawnfile: string): string {
  return spawnfile || "agy";
}

function waitForExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve(false), timeoutMs);
    child.once("exit", () => {
      clearTimeout(t);
      resolve(true);
    });
  });
}

export function whichHint(bin: string): string {
  return existsSync(bin) ? bin : dirname(bin);
}
