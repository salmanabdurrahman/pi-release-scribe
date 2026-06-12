/**
 * Best-effort GitHub CLI (`gh`) auth detection for status reporting.
 *
 * The status command (fase 2.3) wants to surface GitHub auth state so the
 * user can decide whether `/release-scribe-publish` will work. This module
 * deliberately avoids hard-failing when `gh` is missing or unauthenticated
 * because the package supports a `GITHUB_TOKEN` fallback in fase 11 and the
 * status command must remain useful on machines without `gh` installed.
 *
 * The full `gh` CLI wrapper lives in `src/github/ghCli.ts` (fase 11.1). This
 * helper returns a small, structured summary suitable for status display.
 */

import { spawnSync } from "node:child_process";

/** Structured GitHub CLI auth detection result. */
export interface GhAuthStatus {
  /** Whether the `gh` binary is on PATH. */
  available: boolean;
  /** Whether `gh auth status` reports a logged-in account. */
  authenticated: boolean;
  /** Authenticated GitHub account, when reported. */
  user?: string;
  /** Host reported by `gh auth status` (always `github.com` for MVP). */
  host?: string;
  /** Short human-readable reason describing why auth is not available. */
  reason?: string;
}

/**
 * Detect `gh` availability and authentication state in a single pass.
 *
 * The function never throws. Failures (missing binary, non-zero exit, parse
 * issues) flow back through the structured result with a `reason` field that
 * the status command can render verbatim.
 */
export function checkGhAuth(cwd: string): GhAuthStatus {
  const version = runCommand("gh", ["--version"]);
  if (!version.ok) {
    return { available: false, authenticated: false, reason: "gh: not installed" };
  }

  const status = runCommand("gh", ["auth", "status"], cwd);
  if (!status.ok) {
    const reason = status.stderr.trim() || status.stdout.trim() || "gh: not authenticated";
    return {
      available: true,
      authenticated: false,
      reason: compactReason(reason),
    };
  }

  const parsed = parseGhAuthOutput(status.stdout);
  if (!parsed.authenticated) {
    return {
      available: true,
      authenticated: false,
      reason: parsed.reason ?? "gh: not authenticated",
    };
  }

  return parsed;
}

/**
 * Internal parser exposed for tests. Production callers should use
 * `checkGhAuth` instead so subprocess errors are handled centrally.
 */
export const _parseGhAuthOutputForTest = parseGhAuthOutput;

function parseGhAuthOutput(output: string): GhAuthStatus {
  const lines = output
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) {
    return { available: true, authenticated: false, reason: "gh: empty auth status" };
  }

  // First line is usually the host (`github.com`). Treat it as host when it
  // contains a `.` and has no leading log marker.
  let host: string | undefined;
  let firstNonHostIndex = 0;
  if (/^[a-zA-Z0-9.-]+$/u.test(lines[0] ?? "")) {
    host = lines[0];
    firstNonHostIndex = 1;
  }

  let user: string | undefined;
  let authenticated = false;

  for (let index = firstNonHostIndex; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    if (!line) continue;
    if (/not logged into/i.test(line) || /not authenticated/i.test(line)) {
      return { available: true, authenticated: false, host, reason: compactReason(line) };
    }
    const match = /logged in to .+? account (\S+)/iu.exec(line);
    if (match?.[1]) {
      user = match[1];
      authenticated = true;
    }
  }

  if (authenticated) {
    return { available: true, authenticated: true, host, user };
  }

  return { available: true, authenticated: false, host, reason: "gh: not authenticated" };
}

function compactReason(reason: string): string {
  // Take the first non-empty line so multi-line stderr is still readable.
  const firstLine = reason
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  return firstLine ?? reason.trim();
}

interface CommandResult {
  ok: boolean;
  status: number | null;
  stdout: string;
  stderr: string;
}

function runCommand(bin: string, args: string[], cwd?: string): CommandResult {
  const result = spawnSync(bin, args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 5_000,
  });

  if (result.error) {
    return { ok: false, status: null, stdout: "", stderr: (result.error as Error).message };
  }

  return {
    ok: result.status === 0,
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}
