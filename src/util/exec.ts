/**
 * Safe subprocess executor for release-scribe.
 *
 * All release-scribe git/gh/curl invocations should go through `runCommand`
 * so they share a single argv-only, timeout-aware, signal-aware path. The
 * helper never invokes a shell: callers must pass a fixed argv array. This
 * keeps the PRD rule "Gunakan fixed argv array untuk subprocess Git/GitHub;
 * jangan shell interpolation" enforced in one place.
 *
 * The executor:
 * - uses `child_process.spawn` so timeouts and `AbortSignal` actually kill
 *   the child (sync helpers cannot enforce a timeout);
 * - bounds per-stream buffers to keep large `git log` / `gh` outputs from
 *   exhausting memory;
 * - returns a stable `ExecResult` shape with a short `errorMessage` that
 *   command/UI layers can render without further sanitization.
 */

import { type SpawnOptions, spawn } from "node:child_process";

/** Default per-stream buffer ceiling (8 MB). Override per call when needed. */
export const DEFAULT_MAX_BUFFER = 8 * 1024 * 1024;

/** Default per-call timeout (15 seconds). */
export const DEFAULT_TIMEOUT_MS = 15_000;

/** Options accepted by `runCommand`. */
export interface ExecOptions {
  /** Working directory for the child. Defaults to `process.cwd()`. */
  cwd?: string;
  /** Hard kill timeout in milliseconds. Defaults to {@link DEFAULT_TIMEOUT_MS}. */
  timeoutMs?: number;
  /** AbortSignal that cancels the child when triggered. */
  signal?: AbortSignal;
  /** String to write to stdin then close it. */
  input?: string;
  /** Extra env vars merged on top of `process.env`. */
  env?: Record<string, string>;
  /** Per-stream buffer ceiling in bytes. Defaults to {@link DEFAULT_MAX_BUFFER}. */
  maxBuffer?: number;
}

/** Result of a single subprocess invocation. */
export interface ExecResult {
  /** True when exit code is 0. */
  ok: boolean;
  /** Exit code, or `null` when the child was killed by a signal. */
  code: number | null;
  /** Signal that killed the child, or `null` on normal exit. */
  signal: NodeJS.Signals | null;
  /** Captured stdout (UTF-8). */
  stdout: string;
  /** Captured stderr (UTF-8). */
  stderr: string;
  /** Wall-clock duration in milliseconds. */
  durationMs: number;
  /** True when the configured timeout elapsed before the child exited. */
  timedOut: boolean;
  /** True when a stream was killed because it exceeded the buffer ceiling. */
  bufferExceeded: boolean;
  /** True when the binary could not be spawned (ENOENT, EACCES, etc.). */
  spawnError: boolean;
  /** Short, single-line reason safe to display in UI/CLI output. */
  errorMessage?: string;
}

const SHELL_METACHAR_PATTERN = /[;&|`$<>(){}[\]*?!\\'"~#\n\r\t\0]/u;

/**
 * Reject argv fragments that look like shell metacharacters. This is a
 * defense-in-depth check on top of argv-only spawn: the executor never runs
 * a shell, but catching obvious mistakes early gives a clear error message
 * before spawn-time ENOENT confuses the caller.
 */
export function assertSafeArgv(argv: string[]): void {
  for (const [index, value] of argv.entries()) {
    if (typeof value !== "string") {
      throw new TypeError(`runCommand argv[${index}] must be a string, got ${typeof value}`);
    }
    if (value.length === 0) {
      throw new Error(`runCommand argv[${index}] must be a non-empty string`);
    }
    if (SHELL_METACHAR_PATTERN.test(value)) {
      throw new Error(
        `runCommand argv[${index}] contains shell metacharacter: ${JSON.stringify(value)}`,
      );
    }
  }
}

/**
 * Run a binary with a fixed argv array and return a structured result.
 *
 * The promise never rejects for expected subprocess errors (non-zero exit,
 * signal kill, timeout, ENOENT, buffer overflow). It only rejects when the
 * caller violates the input contract (e.g. empty `bin`, non-string argv).
 */
export function runCommand(
  bin: string,
  args: string[],
  options: ExecOptions = {},
): Promise<ExecResult> {
  if (typeof bin !== "string" || bin.length === 0) {
    return Promise.reject(new Error("runCommand requires a non-empty binary name"));
  }
  assertSafeArgv(args);

  const maxBuffer = options.maxBuffer ?? DEFAULT_MAX_BUFFER;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const env = options.env ? { ...process.env, ...options.env } : process.env;

  const spawnOptions: SpawnOptions = {
    cwd: options.cwd,
    env,
    stdio: [options.input !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
    // Detach into its own process group so the timeout can kill the whole
    // subtree when the direct child ignores SIGTERM (e.g. shells, make).
    // We use `detached: true` on POSIX, which makes the child a process
    // group leader; killing -pid later delivers the signal to every member.
    detached: process.platform !== "win32",
    windowsHide: true,
  };

  return new Promise<ExecResult>((resolve) => {
    const startedAt = Date.now();
    const child = spawn(bin, args, spawnOptions);
    let timedOut = false;
    let bufferExceeded = false;
    let spawnError = false;
    let errorMessage: string | undefined;

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let stdoutKilled = false;
    let stderrKilled = false;

    let timer: ReturnType<typeof setTimeout> | undefined;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        killProcessGroup(child, "SIGTERM");
        // Hard kill fallback: some shells do not honor SIGTERM while
        // blocked in a system call (e.g. `sleep`). Escalate quickly to
        // SIGKILL on the whole group so the executor never hangs past
        // the caller's bound.
        killTimer = setTimeout(() => {
          if (!child.killed && child.exitCode === null) {
            killProcessGroup(child, "SIGKILL");
          }
        }, 500);
        killTimer.unref();
      }, timeoutMs);
    }

    const abortHandler = (): void => {
      killProcessGroup(child, "SIGTERM");
    };
    if (options.signal) {
      if (options.signal.aborted) {
        abortHandler();
      } else {
        options.signal.addEventListener("abort", abortHandler, { once: true });
      }
    }

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdoutKilled) return;
      stdoutBytes += chunk.length;
      if (stdoutBytes > maxBuffer) {
        stdoutKilled = true;
        bufferExceeded = true;
        killProcessGroup(child, "SIGTERM");
        return;
      }
      stdoutChunks.push(chunk);
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderrKilled) return;
      stderrBytes += chunk.length;
      if (stderrBytes > maxBuffer) {
        stderrKilled = true;
        bufferExceeded = true;
        killProcessGroup(child, "SIGTERM");
        return;
      }
      stderrChunks.push(chunk);
    });

    if (options.input !== undefined && child.stdin) {
      child.stdin.end(options.input);
    }

    child.on("error", (error) => {
      spawnError = true;
      errorMessage = compactErrorMessage(error);
    });

    child.on("close", (code, signal) => {
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      if (options.signal) {
        options.signal.removeEventListener("abort", abortHandler);
      }

      const stdout = stdoutKilled
        ? `${Buffer.concat(stdoutChunks).toString("utf8")}\n[stdout truncated at ${maxBuffer} bytes]`
        : Buffer.concat(stdoutChunks).toString("utf8");
      const stderr = stderrKilled
        ? `${Buffer.concat(stderrChunks).toString("utf8")}\n[stderr truncated at ${maxBuffer} bytes]`
        : Buffer.concat(stderrChunks).toString("utf8");

      const ok = !timedOut && !spawnError && code === 0 && !bufferExceeded;
      const reason = compactReasonFromParts({
        spawnError,
        timedOut,
        bufferExceeded,
        code,
        signal,
        stderr,
        spawnMessage: errorMessage,
      });

      resolve({
        ok,
        code,
        signal,
        stdout,
        stderr,
        durationMs: Date.now() - startedAt,
        timedOut,
        bufferExceeded,
        spawnError,
        errorMessage: ok ? undefined : reason,
      });
    });
  });
}

function killChild(child: ReturnType<typeof spawn>, signal: NodeJS.Signals): void {
  try {
    child.kill(signal);
  } catch {
    // Swallow kill errors: the child may have already exited and the
    // close handler will still report the final state.
  }
}

function killProcessGroup(child: ReturnType<typeof spawn>, signal: NodeJS.Signals): void {
  // Prefer killing the whole process group (set up via `detached: true`)
  // so descendants that ignore SIGTERM (notably `bash` blocked in `sleep`
  // on macOS) still get reaped promptly. On non-POSIX or when the child
  // pid is unavailable, fall back to a direct kill.
  const pid = child.pid;
  if (pid !== undefined && process.platform !== "win32") {
    try {
      process.kill(-pid, signal);
      return;
    } catch {
      // Fall through to the direct kill below.
    }
  }
  killChild(child, signal);
}

function compactErrorMessage(error: NodeJS.ErrnoException): string {
  const code = error.code ? `${error.code}: ` : "";
  return compactOneLine(`${code}${error.message}`);
}

function compactReasonFromParts(parts: {
  spawnError: boolean;
  timedOut: boolean;
  bufferExceeded: boolean;
  code: number | null;
  signal: NodeJS.Signals | null;
  stderr: string;
  spawnMessage?: string;
}): string | undefined {
  if (parts.spawnError) return parts.spawnMessage ?? "spawn failed";
  if (parts.timedOut) return "command timed out";
  if (parts.bufferExceeded) return "output exceeded buffer limit";
  if (parts.signal) return `killed by signal ${parts.signal}`;
  if (parts.code !== 0) {
    const stderr = compactOneLine(parts.stderr);
    if (stderr.length > 0) return `exit ${parts.code}: ${stderr}`;
    return `exit ${parts.code}`;
  }
  return undefined;
}

// Control characters and DEL are stripped from subprocess stderr/stdout
// before the message is displayed in the UI. The literal range is the
// only correct way to express this; biome's `noControlCharactersInRegex`
// rule is disabled locally because control characters are exactly the
// point of the sanitizer.
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control char sanitizer
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/gu;

function compactOneLine(text: string): string {
  return text.replace(/\s+/gu, " ").replace(CONTROL_CHAR_PATTERN, "").trim();
}
