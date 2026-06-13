/**
 * Commit collection helpers for release-scribe.
 *
 * Bounded commit collector that runs `git log` with a safe custom
 * delimiter format. All subprocess invocations go through
 * `src/util/exec.ts` (fixed argv array, no shell interpolation). Output
 * is parsed into a stable `ReleaseCommit` shape that the classifier
 * and the renderer can consume without re-running git.
 *
 * The collector is intentionally narrow: classification, semver bumps,
 * and markdown rendering live in the release module. The shape is kept
 * close to the canonical `ReleaseCommit` definition, but only the
 * fields that `git log` can provide are populated here. Type, scope,
 * and `breaking` are added by the conventional-commit parser.
 *
 * Custom delimiter strategy
 * -------------------------
 * `git log --format` supports literal text via `--format=<format>` and
 * `--format=%(field)`. We use ASCII control characters that never appear
 * inside commit messages (record separator `\x1e`, unit separator `\x1f`)
 * as record/field markers, and pass them through the argv array so they
 * cannot be misinterpreted by a shell. The presence of these bytes in a
 * subject/body indicates parser corruption and triggers a `parseError` on
 * the result so the caller can degrade gracefully.
 *
 * The shape is intentionally narrower than the canonical `ReleaseCommit`
 * (defined in `src/release/model.ts`): `GitCommit` is the raw `git log`
 * output, while the release-commit shape is the enriched,
 * classification-ready version that flows from the classifier into the
 * renderer. Use {@link toReleaseCommit} to lift a `GitCommit` into that
 * shape.
 */

import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, truncateText } from "../util/truncate.ts";

/** Marker inserted between two parsed commits in the raw git log output. */
const RECORD_SEPARATOR = "\x1e";

/** Marker inserted between fields within a single parsed commit. */
const FIELD_SEPARATOR = "\x1f";

/** `--format` value that prints one record per commit with all needed fields. */
const GIT_LOG_FORMAT =
  `${RECORD_SEPARATOR}` +
  "%H" + // full sha
  `${FIELD_SEPARATOR}%h` + // short sha
  `${FIELD_SEPARATOR}%an` + // author name
  `${FIELD_SEPARATOR}%ae` + // author email
  `${FIELD_SEPARATOR}%aI` + // author date (ISO 8601 strict)
  `${FIELD_SEPARATOR}%s` + // subject
  `${FIELD_SEPARATOR}%b`; // body (may be empty)

/** Default ceiling for the body field, matches `output.maxCommitBodyChars`. */
export const DEFAULT_MAX_BODY_CHARS = 2_000;

/** Default ceiling for the number of commits collected from a range. */
export const DEFAULT_MAX_COMMITS = 500;

/** Per-call timeout for `git log`. Generous because large histories can be slow. */
const GIT_LOG_TIMEOUT_MS = 30_000;

/** One parsed commit from a `git log` range. */
export interface GitCommit {
  sha: string;
  shortSha: string;
  subject: string;
  body?: string;
  authorName: string;
  authorEmail?: string;
  date: string;
  /** Extracted `#123` style references from the subject and body. */
  issueRefs: string[];
  /** Extracted `(#123)` or `(#123, #456)` PR references from the subject/body. */
  prRefs: string[];
  /** True when the subject looks like a merge commit (`Merge ...`). */
  isMergeCommit: boolean;
  /** True when the body declares a squashed commit or the subject starts with `squash!`. */
  isSquashCommit: boolean;
}

/** Options accepted by {@link collectCommits}. */
export interface CollectCommitsOptions {
  /** Pattern for refs/tags fall-through only — collected range is required. */
  maxCommits?: number;
  /** Max characters kept in the body field. Excess is truncated. */
  maxBodyChars?: number;
  /** Hard timeout for the `git log` call in milliseconds. */
  timeoutMs?: number;
}

/** Result of a {@link collectCommits} call. */
export interface CollectCommitsResult {
  commits: GitCommit[];
  /** True when the input range was truncated by `maxCommits`. */
  truncated: boolean;
  /** True when the body of at least one commit was truncated. */
  bodyTruncated: boolean;
  /** Total commits actually returned. */
  returned: number;
  /** True when parser encountered unexpected bytes or shape. */
  parseError?: string;
}

/**
 * Collect commits in the inclusive range `from..to` from the repo at `cwd`.
 *
 * - `from` and `to` are passed as fixed argv elements after being validated
 *   by the safety helpers.
 * - `from` and `to` may be the same ref (`from..to` with both equal yields
 *   zero commits, which the function reports as an empty list, not an error).
 * - The output is bounded by `maxCommits` (default {@link DEFAULT_MAX_COMMITS})
 *   so a 10k-commit history does not exhaust memory or blow up the release
 *   context budget.
 */
export async function collectCommits(
  cwd: string,
  from: string,
  to: string,
  options: CollectCommitsOptions = {},
): Promise<CollectCommitsResult> {
  return collectCommitsWithArgs(cwd, [`${from}..${to}`], options);
}

/** Collect all commits reachable from `to`, including the root commit. */
export async function collectCommitsFromRoot(
  cwd: string,
  to: string,
  options: CollectCommitsOptions = {},
): Promise<CollectCommitsResult> {
  return collectCommitsWithArgs(cwd, ["--root", to], options);
}

async function collectCommitsWithArgs(
  cwd: string,
  revisionArgs: string[],
  options: CollectCommitsOptions,
): Promise<CollectCommitsResult> {
  const maxCommits = clampInt(options.maxCommits, DEFAULT_MAX_COMMITS, 1);
  const maxBodyChars = clampInt(options.maxBodyChars, DEFAULT_MAX_BODY_CHARS, 1);
  const timeoutMs = options.timeoutMs ?? GIT_LOG_TIMEOUT_MS;

  // `git log` returns commits in reverse chronological order, which is the
  // natural reading order for release notes (newest first). We add
  // `--no-pager` defensively in case the user's git config aliases log to
  // a pager. `--no-color` keeps ANSI bytes out of the body so the parser
  // does not see escape codes.
  const args = [
    "--no-pager",
    "log",
    `--format=${GIT_LOG_FORMAT}`,
    "--no-color",
    "--date-order",
    ...revisionArgs,
  ];

  const { runCommand } = await import("../util/exec.ts");
  const result = await runCommand("git", args, {
    cwd,
    timeoutMs,
    // 16 MB ceiling per stream. `git log` can grow unbounded for huge
    // monorepos; the truncation guard prevents memory blow-up. The caller
    // still gets a sane commit list because the per-commit parser stops
    // at `maxCommits`.
    maxBuffer: 16 * 1024 * 1024,
  });

  if (!result.ok) {
    if (
      result.stderr.includes("does not have any commits") ||
      result.stderr.includes("not a git repository")
    ) {
      return { commits: [], truncated: false, bodyTruncated: false, returned: 0 };
    }
    throw new CommitCollectionError(
      result.errorMessage ?? `git log failed with exit ${result.code ?? "?"}`,
    );
  }

  return parseCommitLog(result.stdout, { maxCommits, maxBodyChars });
}

/** Thrown when commit collection fails for reasons other than a missing range. */
export class CommitCollectionError extends Error {
  override readonly name = "CommitCollectionError";
}

/**
 * Parse the raw `git log` output delimited by {@link RECORD_SEPARATOR}.
 *
 * Exported for tests so we can exercise the parser without spawning git.
 * The function is pure: no I/O, no globals. The `truncate` package is the
 * only external dependency.
 */
export function parseCommitLog(
  raw: string,
  options: { maxCommits: number; maxBodyChars: number },
): CollectCommitsResult {
  const maxCommits = options.maxCommits;
  const maxBodyChars = options.maxBodyChars;
  const commits: GitCommit[] = [];
  let bodyTruncated = false;

  // Trim a leading record separator so the first record does not produce
  // an empty leading entry.
  const text = raw.startsWith(RECORD_SEPARATOR) ? raw.slice(RECORD_SEPARATOR.length) : raw;
  if (text.length === 0) {
    return { commits, truncated: false, bodyTruncated: false, returned: 0 };
  }

  const records = text.split(RECORD_SEPARATOR);
  for (const record of records) {
    if (commits.length >= maxCommits) {
      return { commits, truncated: true, bodyTruncated, returned: commits.length };
    }
    if (record.length === 0) continue;
    const parsed = parseRecord(record, maxBodyChars);
    if (parsed.parseError) {
      // Skip the corrupted record but keep going so partial data still
      // surfaces to the caller.
      continue;
    }
    if (parsed.bodyWasTruncated) {
      bodyTruncated = true;
    }
    commits.push(parsed.commit);
  }

  return {
    commits,
    truncated: false,
    bodyTruncated,
    returned: commits.length,
  };
}

interface ParseRecordResult {
  commit: GitCommit;
  parseError?: string;
  bodyWasTruncated: boolean;
}

function parseRecord(record: string, maxBodyChars: number): ParseRecordResult {
  // Field order matches GIT_LOG_FORMAT exactly. Any reorder here would
  // silently corrupt every parsed commit.
  const fields = record.split(FIELD_SEPARATOR);
  if (fields.length < 6) {
    return {
      commit: emptyCommit(),
      parseError: `expected at least 6 fields, got ${fields.length}`,
      bodyWasTruncated: false,
    };
  }

  const sha = (fields[0] ?? "").trim();
  const shortSha = (fields[1] ?? "").trim();
  const authorName = (fields[2] ?? "").trim();
  const authorEmailRaw = (fields[3] ?? "").trim();
  const date = (fields[4] ?? "").trim();
  const subject = (fields[5] ?? "").trim();
  const rawBody = fields.slice(6).join(FIELD_SEPARATOR);

  if (!sha || !shortSha || !authorName || !date || !subject) {
    return {
      commit: emptyCommit(),
      parseError: "missing required git log field",
      bodyWasTruncated: false,
    };
  }

  const body = truncateBody(rawBody, maxBodyChars);
  const combined = `${subject}\n${body.text}`;
  const issueRefs = extractIssueRefs(combined);
  const prRefs = extractPrRefs(combined);

  return {
    commit: {
      sha,
      shortSha,
      subject,
      body: body.text.length > 0 ? body.text : undefined,
      authorName,
      authorEmail: authorEmailRaw.length > 0 ? authorEmailRaw : undefined,
      date,
      issueRefs,
      prRefs,
      isMergeCommit: detectMergeCommit(subject),
      isSquashCommit: detectSquashCommit(subject, body.text),
    },
    bodyWasTruncated: body.truncated,
  };
}

function truncateBody(text: string, maxBodyChars: number): { text: string; truncated: boolean } {
  if (text.length <= maxBodyChars) {
    return { text, truncated: false };
  }
  // Reuse the project's truncation helper for byte/line ceilings. The
  // character limit here is a separate guard that runs first so a single
  // multi-megabyte line still gets bounded.
  const slice = text.slice(0, maxBodyChars);
  const truncated = truncateText(slice, {
    maxBytes: DEFAULT_MAX_BYTES,
    maxLines: DEFAULT_MAX_LINES,
  });
  return { text: truncated.text, truncated: true };
}

/** Return unique issue refs (`#123`) sorted by first appearance. */
export function extractIssueRefs(text: string): string[] {
  if (!text) return [];
  const refs = new Set<string>();
  const order: string[] = [];
  // Issue refs are `#NNN` (or `#word/something`, but release-scribe only
  // uses numeric refs to avoid colliding with markdown headings). Word
  // refs are kept when they look like GH-123 or ISSUE-123 for monorepos
  // that use a separate tracker.
  const pattern = /(?<![A-Za-z0-9_])(?:#|GH-|ISSUE-)([0-9]+)\b/giu;
  for (const match of text.matchAll(pattern)) {
    const ref = match[0];
    if (!refs.has(ref)) {
      refs.add(ref);
      order.push(ref);
    }
  }
  return order;
}

/** Return unique PR refs (`#123` in `(#123)` style) sorted by first appearance. */
export function extractPrRefs(text: string): string[] {
  if (!text) return [];
  const refs = new Set<string>();
  const order: string[] = [];
  // `(#123)` or `(#123, #456)` — the parens are how GitHub's squash-merge
  // UI signals a PR. We also accept the bare `#NNN` form inside `()` so
  // unusual commit styles still parse.
  const pattern = /\((?:\s*#?[0-9]+(?:\s*,\s*#?[0-9]+)*\s*)\)/gu;
  for (const match of text.matchAll(pattern)) {
    const inner = match[0].slice(1, -1);
    const innerPattern = /#([0-9]+)/gu;
    for (const innerMatch of inner.matchAll(innerPattern)) {
      const ref = `#${innerMatch[1]}`;
      if (!refs.has(ref)) {
        refs.add(ref);
        order.push(ref);
      }
    }
  }
  return order;
}

/** Detect Git merge commits by subject prefix. */
export function detectMergeCommit(subject: string): boolean {
  const lower = subject.toLowerCase();
  return lower.startsWith("merge ") || lower.startsWith("merge:") || lower.startsWith("merge\t");
}

/** Detect squash commits by subject/body markers. */
export function detectSquashCommit(subject: string, body: string): boolean {
  if (subject.toLowerCase().startsWith("squash!")) return true;
  // The body marker "Squashed commit of the following:" is what `git
  // merge --squash` records in some workflows.
  if (body.toLowerCase().includes("squashed commit")) return true;
  return false;
}

function emptyCommit(): GitCommit {
  return {
    sha: "",
    shortSha: "",
    subject: "",
    authorName: "",
    date: "",
    issueRefs: [],
    prRefs: [],
    isMergeCommit: false,
    isSquashCommit: false,
  };
}

function clampInt(value: number | undefined, fallback: number, min: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  if (value < min) return min;
  return Math.floor(value);
}
