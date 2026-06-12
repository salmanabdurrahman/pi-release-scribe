/**
 * Minimal tag detection helpers for release-scribe status reporting.
 *
 * Fase 2.3 uses these helpers to show a "last tag" and commit count in the
 * status command output. Fase 4.1 extends this module with full pattern
 * matching, semantic version sorting, and initial-release fallback. The
 * helpers here intentionally stay narrow so fase 4.1 can grow the surface
 * without breaking the status command.
 *
 * All subprocess invocations use fixed argv arrays and never shell
 * interpolation. The helpers return `undefined` for non-git directories or
 * repositories without reachable tags, so callers can degrade gracefully.
 */

import { spawnSync } from "node:child_process";

/** Return the most recent tag reachable from HEAD, or undefined if none. */
export function getLatestTag(cwd: string, pattern = "v*"): string | undefined {
  const tags = listTagsByPattern(cwd, pattern);
  if (tags.length > 0) {
    return tags[0];
  }

  // Fallback for repos whose tags are not reachable from HEAD (e.g. lightweight
  // tags on side branches). `git describe --tags --abbrev=0` returns the closest
  // annotated or reachable tag; it exits non-zero when no tag exists.
  return runGitCommand(cwd, ["describe", "--tags", "--abbrev=0"]);
}

/** Return the number of commits between the given ref and HEAD. */
export function getCommitCountSince(cwd: string, ref: string): number | undefined {
  const value = runGitCommand(cwd, ["rev-list", `${ref}..HEAD`, "--count"]);
  if (value === undefined) return undefined;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/** Return whether the repo has any tag reachable from HEAD. */
export function hasAnyTag(cwd: string, pattern = "v*"): boolean {
  if (listTagsByPattern(cwd, pattern).length > 0) return true;
  return runGitCommand(cwd, ["describe", "--tags", "--abbrev=0"]) !== undefined;
}

/** List tags matching pattern sorted by git's version sort (newest first). */
function listTagsByPattern(cwd: string, pattern: string): string[] {
  const value = runGitCommand(cwd, ["tag", "--list", pattern, "--sort=-version:refname"]);
  if (!value) return [];
  return value
    .split(/\r?\n/u)
    .map((tag) => tag.trim())
    .filter((tag) => tag.length > 0);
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

  const trimmed = result.stdout.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}
