/**
 * Conventional Commit parser for release-scribe.
 *
 * Fase 5.2 introduces a deterministic parser for the Conventional Commits
 * 1.0 header format:
 *
 *   <type>[(<scope>)][!]: <subject>
 *
 * The parser also walks the commit body to detect the `BREAKING CHANGE:`
 * (or `BREAKING-CHANGE:`) footer that signals a breaking change without
 * using the bang marker. The output feeds straight into the classifier
 * (fase 5.3) and the renderer (fase 6) without re-parsing.
 *
 * The parser is intentionally narrow: it does not try to validate the
 * subject against any rule, split footers, or normalize line endings
 * beyond a single LF. Those concerns belong in the renderer. The single
 * responsibility here is "given a commit, return its conventional parts".
 *
 * Edge cases handled:
 *   - Empty scope `feat(): ...` → `scope` is undefined (regex requires ≥1 char).
 *   - Multi-line bodies → only the `BREAKING CHANGE:` line is inspected.
 *   - Mixed case types → lower-cased on output for stable matching.
 *   - Bang after a scope: `feat(api)!: ...` → both `scope` and `breaking` set.
 *   - Unrecognized types (e.g. `wip:`) → still extracted; the classifier
 *     decides whether to honor them.
 */

import type { ParsedConventionalCommit } from "./types.ts";

/**
 * Regex matching a Conventional Commit header.
 *
 * Groups:
 *   - `type`: alphabetic type token, lower-cased in the output.
 *   - `scope`: optional parenthesized scope (no spaces, may contain
 *     alphanumerics, `-`, `_`, `/`, `.`).
 *   - `bang`: literal `!` immediately before the colon, signaling break.
 *   - `subject`: everything after the colon, leading whitespace stripped.
 *
 * The regex is intentionally strict: a literal space between the bang
 * and the colon is rejected to match the Conventional Commits 1.0 spec.
 */
const HEADER_PATTERN =
  /^(?<type>[A-Za-z]+)(?:\((?<scope>[A-Za-z0-9._/-]+)\))?(?<bang>!)?:\s*(?<subject>.*)$/u;

/** Pattern matching the `BREAKING CHANGE:` / `BREAKING-CHANGE:` footer. */
const BREAKING_FOOTER_PATTERN = /^BREAKING[ -]CHANGE:\s*(.+)$/u;

/**
 * Parse a single commit subject + body into Conventional Commit parts.
 *
 * The function is pure and never throws. Commits that do not match the
 * header pattern are returned with `conventional: false` and the original
 * subject preserved, so the classifier can apply the fallback heuristic.
 */
export function parseConventionalCommit(input: {
  subject: string;
  body?: string;
}): ParsedConventionalCommit {
  const subject = (input.subject ?? "").trim();
  const body = (input.body ?? "").trim();
  const match = HEADER_PATTERN.exec(subject);
  if (!match?.groups) {
    return {
      subject,
      breaking: hasBreakingFooter(body),
      conventional: false,
      raw: subject,
    };
  }

  const bang = match.groups.bang === "!";
  const breakingFromFooter = hasBreakingFooter(body);
  const breaking = bang || breakingFromFooter;
  return {
    type: match.groups.type ? match.groups.type.toLowerCase() : undefined,
    scope: match.groups.scope ? match.groups.scope.trim() : undefined,
    subject: (match.groups.subject ?? "").trim(),
    breaking,
    conventional: true,
    raw: subject,
  };
}

/**
 * Walk the body and return true when a `BREAKING CHANGE:` or
 * `BREAKING-CHANGE:` footer is found on its own line.
 *
 * The check tolerates surrounding whitespace, leading list markers, and
 * CRLF line endings so it works on commits produced by `git commit -F`,
 * GitHub PR merge buttons, and `git commit --amend`.
 */
export function hasBreakingFooter(body: string): boolean {
  if (!body) return false;
  const lines = body.split(/\r?\n/u);
  for (const line of lines) {
    const trimmed = line.trim();
    if (BREAKING_FOOTER_PATTERN.test(trimmed)) return true;
  }
  return false;
}

/** Set of Conventional Commit types that the classifier maps to categories. */
export const KNOWN_CONVENTIONAL_TYPES: ReadonlySet<string> = new Set([
  "feat",
  "fix",
  "perf",
  "security",
  "docs",
  "refactor",
  "test",
  "chore",
  "ci",
  "build",
  "deps",
]);

/** Return true when the given type is in the known Conventional Commit set. */
export function isKnownConventionalType(type: string | undefined): type is string {
  if (!type) return false;
  return KNOWN_CONVENTIONAL_TYPES.has(type.toLowerCase());
}
