/**
 * Bounded diff summary helpers for release-scribe.
 *
 * Fase 4.4 introduces a stat-only diff summary. The release context
 * (fase 6.3) and the release panel (fase 7.3) need to mention "which
 * files changed" without leaking raw full diffs to the model. This
 * module runs `git diff --name-status` and `git diff --stat` via
 * `src/util/exec.ts` (fixed argv, timeout, bounded buffer) and returns
 * a stable `DiffSummary` shape.
 *
 * Migration-note hints
 * --------------------
 * Filenames matching `migration`, `migrate`, or any path under a
 * `migrations/`, `migrate/`, or `db/` directory are flagged so the
 * renderer can group them under a "Migration Notes" section without
 * scanning commit subjects a second time.
 */

import { runCommand } from "../util/exec.ts";

/** Hard ceiling on the number of changed files surfaced. */
export const DEFAULT_MAX_FILES = 200;

/** Per-call timeout for diff probes. */
const DEFAULT_TIMEOUT_MS = 15_000;

/** How a file was changed in the range. */
export type FileChangeKind =
  | "added"
  | "modified"
  | "deleted"
  | "renamed"
  | "copied"
  | "typechanged";

/** One parsed changed file from a `git diff --name-status` line. */
export interface ChangedFile {
  path: string;
  /** Path before the change for renames/copies. */
  oldPath?: string;
  kind: FileChangeKind;
  /** Parsed stat line ("+ N" / "- M") when stat was collected. */
  additions?: number;
  deletions?: number;
  /** True when the path matches a known migration filename pattern. */
  migrationHint: boolean;
}

/** Result of a {@link summarizeDiff} call. */
export interface DiffSummary {
  files: ChangedFile[];
  totalAdditions: number;
  totalDeletions: number;
  /** True when the file list was truncated by `maxFiles`. */
  truncated: boolean;
  /** True when the range was empty. */
  empty: boolean;
  /** Subset of files flagged as migration-related. */
  migrationFiles: string[];
  /** True when one or more stat lines failed to parse. */
  parseError?: string;
}

/** Options accepted by {@link summarizeDiff}. */
export interface DiffSummaryOptions {
  maxFiles?: number;
  timeoutMs?: number;
}

/** Regex matching filenames that should be flagged as migration-related. */
const MIGRATION_PATH_PATTERN =
  /(^|\/)(migrations?|migrate)(\/|$)|(^|\/)(db|migration[_-]?notes?)(\/|$)|(^|\/)(migrate[\w-]*\.(?:sql|ts|js|py|sh))$/iu;

/**
 * Collect a bounded file summary for the range `from..to` at `cwd`.
 *
 * - `from` and `to` are passed as fixed argv elements after being
 *   validated by the fase 3.4 safety helpers.
 * - The output never includes the raw diff body. Only file status and
 *   `+`/`-` line counts are surfaced.
 * - When `from` and `to` are equal or the range has no commits, the
 *   function returns `{ empty: true, ... }` instead of throwing.
 */
export async function summarizeDiff(
  cwd: string,
  from: string,
  to: string,
  options: DiffSummaryOptions = {},
): Promise<DiffSummary> {
  const maxFiles = clampInt(options.maxFiles, DEFAULT_MAX_FILES, 1);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  const statusResult = await runCommand(
    "git",
    ["--no-pager", "diff", "--name-status", "-M", "-C", `${from}..${to}`],
    { cwd, timeoutMs },
  );
  if (!statusResult.ok) {
    // Empty range or invalid ref. Treat as empty diff; let the caller
    // decide how to surface it.
    if (statusResult.code === 0 || isEmptyRangeError(statusResult.stderr)) {
      return emptyDiffSummary();
    }
    throw new DiffSummaryError(
      statusResult.errorMessage ?? `git diff failed with exit ${statusResult.code ?? "?"}`,
    );
  }

  const statResult = await runCommand(
    "git",
    ["--no-pager", "diff", "--stat", "-M", "-C", `${from}..${to}`],
    { cwd, timeoutMs },
  );
  // `--stat` is best-effort. The status output is the source of truth for
  // the file list. When stat fails, we still return the file list with
  // `additions`/`deletions` left undefined.
  const statByPath = statResult.ok ? parseStatOutput(statResult.stdout) : new Map();

  return buildSummary(statusResult.stdout, statByPath, maxFiles);
}

/** Thrown when diff summarization fails for reasons other than empty range. */
export class DiffSummaryError extends Error {
  override readonly name = "DiffSummaryError";
}

/** Pure parser for the `git diff --name-status` output. Exported for tests. */
export function parseNameStatus(input: string): Omit<ChangedFile, "migrationHint">[] {
  if (!input) return [];
  const lines = input
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const out: Omit<ChangedFile, "migrationHint">[] = [];
  for (const line of lines) {
    const parsed = parseStatusLine(line);
    if (parsed) out.push(parsed);
  }
  return out;
}

/** Pure parser for the `git diff --stat` output. Exported for tests. */
export function parseStatOutput(
  input: string,
): Map<string, { additions: number; deletions: number }> {
  const result = new Map<string, { additions: number; deletions: number }>();
  if (!input) return result;
  // Stat line shape: " path/to/file | N +++--"
  // We capture the filename lazily, the change count, then the +/- tally
  // for that single file. The trailing summary line ("X files changed, ...")
  // and binary change lines are filtered out because the per-file numbers
  // are enough for the bounded summary.
  const linePattern = /^\s*(?<path>.+?)\s*\|\s*(?<count>\d+)\s+(?<tally>[+-]+)\s*$/u;
  for (const line of input.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    if (/files? changed/u.test(trimmed) && /changed/u.test(trimmed)) continue;
    if (/Bin/u.test(trimmed) && /bytes$/u.test(trimmed)) continue;
    const match = linePattern.exec(line);
    if (!match?.groups) continue;
    const path = (match.groups.path ?? "").trim();
    if (!path) continue;
    const tally = match.groups.tally ?? "";
    const additions = (tally.match(/\+/g) ?? []).length;
    const deletions = (tally.match(/-/g) ?? []).length;
    result.set(path, { additions, deletions });
  }
  return result;
}

function parseStatusLine(line: string): Omit<ChangedFile, "migrationHint"> | undefined {
  // Typical line shapes:
  //   M\tpath/to/file
  //   A\tpath/to/file
  //   D\tpath/to/file
  //   R100\told/path\tnew/path
  //   C100\told/path\tnew/path
  //   T\tpath/to/file
  const tabSplit = line.split("\t");
  if (tabSplit.length < 2) return undefined;
  const status = (tabSplit[0] ?? "").trim();
  const path = (tabSplit[1] ?? "").trim();
  if (!status || !path) return undefined;
  const kind = mapStatusCode(status);
  if (!kind) return undefined;
  if (kind === "renamed" || kind === "copied") {
    const newPath = (tabSplit[2] ?? "").trim();
    if (!newPath) return undefined;
    return { kind, oldPath: path, path: newPath };
  }
  return { kind, path };
}

function mapStatusCode(code: string): FileChangeKind | undefined {
  if (!code) return undefined;
  const head = code[0]?.toUpperCase();
  switch (head) {
    case "A":
      return "added";
    case "M":
      return "modified";
    case "D":
      return "deleted";
    case "T":
      return "typechanged";
    case "R":
      return "renamed";
    case "C":
      return "copied";
    default:
      return undefined;
  }
}

function buildSummary(
  statusOutput: string,
  statByPath: Map<string, { additions: number; deletions: number }>,
  maxFiles: number,
): DiffSummary {
  const rawFiles = parseNameStatus(statusOutput);
  const files: ChangedFile[] = [];
  let truncated = false;
  for (const raw of rawFiles) {
    if (files.length >= maxFiles) {
      truncated = true;
      break;
    }
    const stat = statByPath.get(raw.path) ?? statByPath.get(raw.oldPath ?? "");
    const migrationHint = MIGRATION_PATH_PATTERN.test(raw.path);
    files.push({
      path: raw.path,
      oldPath: raw.oldPath,
      kind: raw.kind,
      additions: stat?.additions,
      deletions: stat?.deletions,
      migrationHint,
    });
  }
  const totalAdditions = files.reduce((sum, file) => sum + (file.additions ?? 0), 0);
  const totalDeletions = files.reduce((sum, file) => sum + (file.deletions ?? 0), 0);
  return {
    files,
    totalAdditions,
    totalDeletions,
    truncated,
    empty: files.length === 0 && !truncated,
    migrationFiles: files.filter((file) => file.migrationHint).map((file) => file.path),
  };
}

function emptyDiffSummary(): DiffSummary {
  return {
    files: [],
    totalAdditions: 0,
    totalDeletions: 0,
    truncated: false,
    empty: true,
    migrationFiles: [],
  };
}

function isEmptyRangeError(stderr: string): boolean {
  const lower = stderr.toLowerCase();
  return (
    lower.includes("bad revision") ||
    lower.includes("unknown revision") ||
    lower.includes("not a tree object") ||
    lower.includes("does not have any commits")
  );
}

function clampInt(value: number | undefined, fallback: number, min: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  if (value < min) return min;
  return Math.floor(value);
}
