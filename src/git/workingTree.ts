/**
 * Working tree state helpers for release-scribe status reporting.
 *
 * Fase 2.3 introduced the clean/dirty check used by the status command.
 * Fase 4.3 extends the module with shallow-clone detection and an
 * actionable GitHub Actions hint so release flows can explain why
 * `git log <from>..<to>` or `git describe` failed in CI.
 *
 * All subprocess invocations use fixed argv arrays and never shell
 * interpolation. The helpers return `undefined` for non-git directories
 * so callers can degrade gracefully.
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

/** Result of shallow-clone inspection. */
export interface ShallowCloneStatus {
  /** True when the repo is a shallow clone. */
  shallow: boolean;
  /** Detected shallow depth when available, otherwise undefined. */
  depth?: number;
  /** Short human-readable hint explaining the impact and how to fix it. */
  hint?: string;
  /** True when the probe could not determine shallow state. */
  unknown: boolean;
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

/**
 * Detect whether the repo at `cwd` is a shallow clone.
 *
 * A shallow clone lacks full history, which breaks:
 *   - `git log <oldTag>..HEAD` for release range collection
 *   - `git describe --tags --abbrev=0` for tag fallback
 *   - merge-base resolution for compare URLs
 *
 * The check is based on `git rev-parse --is-shallow-repository`, which
 * returns `true`/`false` and exits non-zero for non-git directories.
 * `git config --get remote.origin.fetch` (or any remote) is read for
 * `--depth` markers to surface the actual depth when known.
 */
export function getShallowCloneStatus(cwd: string): ShallowCloneStatus {
  const value = runGitCommand(cwd, ["rev-parse", "--is-shallow-repository"]);
  if (value === undefined) {
    return { shallow: false, unknown: true };
  }
  // `git rev-parse --is-shallow-repository` prints a single literal
  // "true" or "false" with a trailing newline. Trim defensively so
  // future git versions or pager-style output do not break the check.
  const isShallow = value.trim() === "true";
  if (!isShallow) {
    return { shallow: false, unknown: false };
  }
  const depth = readShallowDepth(cwd);
  return {
    shallow: true,
    depth,
    hint: buildShallowHint(depth),
    unknown: false,
  };
} /** Convenience wrapper that returns only the boolean. */
export function isShallowClone(cwd: string): boolean {
  return getShallowCloneStatus(cwd).shallow;
}

/** Return actionable remediation hint for shallow clones. */
export function getShallowCloneHint(cwd: string): string | undefined {
  return getShallowCloneStatus(cwd).hint;
}

/** Read the configured `--depth` value from the origin remote's fetch refspec. */
function readShallowDepth(cwd: string): number | undefined {
  // The `remote.origin.fetch` refspec is not always populated with an
  // explicit `--depth N` flag (newer git stores the depth in
  // `.git/shallow` instead), so this probe is best-effort. We only set
  // `depth` when git itself recorded it in the refspec.
  const value = runGitCommand(cwd, ["config", "--get-all", "remote.origin.fetch"]);
  if (!value) return undefined;
  const depthMatch = /--depth\s+(\d+)/u.exec(value);
  if (depthMatch?.[1]) {
    const parsed = Number.parseInt(depthMatch[1], 10);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function buildShallowHint(depth: number | undefined): string {
  const depthSuffix = depth !== undefined ? ` (current depth: ${depth})` : "";
  // PRD §24 requires the CI hint to mention fetch-depth: 0 explicitly so
  // maintainers can grep for it in their workflow files.
  return (
    "shallow clone: history is incomplete; release-scribe cannot resolve " +
    "the full commit range or fall back to git describe. For GitHub " +
    "Actions set `actions/checkout@v4` with `fetch-depth: 0` (or `fetch-tags: true` " +
    "with `fetch-depth: 1`) and re-run the job" +
    depthSuffix +
    "."
  );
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
