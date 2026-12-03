import { spawn } from "node:child_process";
import path from "node:path";
import { cpuBudgetTimer, cpuWaitBudget } from "@/lib/runtime/cpuAdmissionBudget";

/** Bounded child-process execution over an injectable port, so callers'
    tests never touch a real repository. */

export interface ExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
  /** The signal that ended the process when it had no exit status. */
  signal?: NodeJS.Signals | null;
}

/** Optional environment overrides apply to this child command only. */
export interface ExecOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  maxOutputBytes?: number;
  /** Latin-1 keeps Git's arbitrary path bytes intact for safety validation. */
  stdoutEncoding?: "utf8" | "latin1";
  /** Publication children retain their owner's kernel lock across a restart. */
  inheritFd?: number;
  /** Independent resource owners survive wrappers that replace inheritFd. */
  additionalInheritedFds?: readonly number[];
}

export type ExecPort = (command: string, args: string[], cwd: string, env?: Partial<NodeJS.ProcessEnv>, options?: ExecOptions) => ExecResult | Promise<ExecResult>;

/** Bounded execution shared by Viewer Git calls. Cancellation waits
    for close, including transport children, before ownership can be released. */
export const realExec: ExecPort = (command, args, cwd, env, options = {}) => new Promise((resolve) => {
  if (options.signal?.aborted) { resolve({ code: null, stdout: "", stderr: "command cancelled" }); return; }
  let stdout = "";
  let stderr = "";
  let bytes = 0;
  let stopped: string | null = null;
  // Callers read Git's messages (lock contention, worktree lock reasons): keep
  // them untranslated whatever the operator's locale. A caller may still set one.
  const locale = path.basename(command) === "git" && !env?.LC_ALL ? { LC_ALL: "C" } : {};
  const budget = cpuWaitBudget({ ...process.env, GIT_TERMINAL_PROMPT: "0", ...env, ...locale });
  const child = spawn(command, args, {
    cwd, detached: process.platform !== "win32",
    stdio: ["ignore", "pipe", "pipe", ...(options.inheritFd === undefined ? [] : [options.inheritFd]), ...options.additionalInheritedFds ?? []],
    env: budget.env,
  });
  const stop = (reason: string) => {
    if (stopped) return;
    stopped = reason;
    if (child.pid) {
      try {
        if (process.platform === "win32") child.kill("SIGKILL");
        else process.kill(-child.pid, "SIGKILL");
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") stderr += String(error); }
    }
  };
  const abort = () => stop("command cancelled");
  const timeoutMs = options.timeoutMs ?? 60_000;
  const stopTimer = cpuBudgetTimer(timeoutMs, budget.elapsed, () => stop(`command timed out after ${timeoutMs}ms`));
  options.signal?.addEventListener("abort", abort, { once: true });
  if (options.signal?.aborted) abort();
  const append = (chunk: string, stream: "stdout" | "stderr") => {
    bytes += Buffer.byteLength(chunk, stream === "stdout" ? options.stdoutEncoding ?? "utf8" : "utf8");
    if (bytes > (options.maxOutputBytes ?? 8 * 1024 * 1024)) { stop("command output exceeded its byte limit"); return; }
    if (stream === "stdout") stdout += chunk;
    else stderr += chunk;
  };
  child.stdout?.setEncoding(options.stdoutEncoding ?? "utf8").on("data", (chunk: string) => append(chunk, "stdout"));
  child.stderr?.setEncoding("utf8").on("data", (chunk: string) => append(chunk, "stderr"));
  child.on("error", (error) => { stopped ??= error.message; });
  child.on("close", (code, signal) => {
    stopTimer(); budget.close();
    options.signal?.removeEventListener("abort", abort);
    resolve({ code: stopped ? null : code, stdout, stderr: stopped ? `${stopped}${stderr ? `: ${stderr}` : ""}` : stderr, signal });
  });
});
