/**
 * Minimal git repo detection helpers.
 *
 * Fase 1.3 only needs a safe non-git/no-UI check. The full repo identity
 * (branch, remote, GitHub owner/repo) is implemented in fase 2.1.
 */

import { spawnSync } from "node:child_process";

/** Return whether cwd is inside a git working tree. */
export function isGitRepo(cwd: string): boolean {
  return Boolean(runGitCommand(cwd, ["rev-parse", "--show-toplevel"]));
}

/** Return absolute git top-level path or undefined when not a git repo. */
export function getGitRoot(cwd: string): string | undefined {
  return runGitCommand(cwd, ["rev-parse", "--show-toplevel"]);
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

  const value = result.stdout.trim();
  return value.length > 0 ? value : undefined;
}
