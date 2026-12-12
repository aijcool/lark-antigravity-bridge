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
}

export type AgyEvent =
  | { type: "init"; conversationId?: string }
  | { type: "text"; delta: string }
  | { type: "tool"; name: string; detail?: string }
  | { type: "result"; conversationId?: string; status: string; response: string; error?: string }
  | { type: "stderr"; line: string };

export interface AgyRun {
  readonly events: AsyncIterable<AgyEvent>;
  stop(): Promise<void>;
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
    tool_info?: { name?: string; output?: string; error?: { message?: string } };
  };
  result?: {
    conversation_id?: string;
    status?: string;
    response?: string;
    error?: string;
  };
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
      out.push({ type: "tool", name: toolName, detail: err });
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
  const events = iterateEvents(child);

  return {
    events,
    async stop() {
      if (stopped) return;
      stopped = true;
      if (child.killed || child.exitCode !== null) return;
      child.kill("SIGTERM");
      const exited = await waitForExit(child, 5000);
      if (!exited && child.exitCode === null) child.kill("SIGKILL");
    },
  };
}

async function* iterateEvents(child: ChildProcess): AsyncIterable<AgyEvent> {
  const queue: AgyEvent[] = [];
  let notify: (() => void) | null = null;
  let done = false;
  const state: { spawnError?: Error } = {};

  const push = (ev: AgyEvent) => {
    queue.push(ev);
    notify?.();
  };

  let stdoutBuf = "";
  const stdout = child.stdout as Readable;
  stdout.setEncoding("utf8");
  stdout.on("data", (chunk: string) => {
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
    stderrBuf += chunk;
    const lines = stderrBuf.split("\n");
    stderrBuf = lines.pop() ?? "";
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed) push({ type: "stderr", line: trimmed });
    }
  });

  child.on("error", (err) => {
    state.spawnError = err;
    done = true;
    notify?.();
  });

  child.on("close", (code) => {
    if (stdoutBuf.trim()) {
      for (const ev of parseAgyStreamLine(stdoutBuf)) queue.push(ev);
    }
    if (stderrBuf.trim()) queue.push({ type: "stderr", line: stderrBuf.trim() });
    if (code && code !== 0 && !queue.some((e) => e.type === "result")) {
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
