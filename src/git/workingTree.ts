/**
 * Working tree state helpers for release-scribe status reporting.
 *
 * Fase 2.3 uses a minimal clean/dirty check to surface working tree state in
 * the status command. Fase 4.3 extends the module with shallow-clone
 * detection and GitHub Actions hints. The helpers here intentionally stay
 * narrow so the later fase can grow the surface without breaking callers.
 *
 * All subprocess invocations use fixed argv arrays and never shell
 * interpolation. The helpers return `undefined` for non-git directories so
 * callers can degrade gracefully.
 */

import { spawnSync } from "node:child_process";

/** Coarse working tree state for status reporting. */
export type WorkingTreeState = "clean" | "dirty" | "unknown";

/** Result of working tree state inspection. */
export interface WorkingTreeStatus {
  state: WorkingTreeState;
  /** First few dirty entries for display. Bounded to keep output small. */
  entries: string[];
}

/** Return whether the working tree is clean. */
export function isWorkingTreeClean(cwd: string): boolean {
  return getWorkingTreeStatus(cwd).state === "clean";
}

/**
 * Return bounded working tree status for the given repo.
 *
 * Treats a non-git directory as `unknown` so the status command can report it
 * distinctly from a dirty tree.
 */
export function getWorkingTreeStatus(cwd: string, limit = 5): WorkingTreeStatus {
  const value = runGitCommand(cwd, ["status", "--porcelain"]);
  if (value === undefined) {
    return { state: "unknown", entries: [] };
  }

  if (value.length === 0) {
    return { state: "clean", entries: [] };
  }

  const entries = value
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .slice(0, Math.max(0, limit));

  return { state: "dirty", entries };
}

/** Run a fixed-argv git command and return trimmed stdout on success. */
function runGitCommand(cwd: string, args: string[]): string | undefined {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 5_000,
  });

  if (result.error || result.status !== 0) {
    return undefined;
  }

  return result.stdout;
}
