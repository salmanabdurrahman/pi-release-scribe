/**
 * Shared classification types for release-scribe.
 *
 * Splits the type definitions out of `model.ts` so the Conventional
 * Commit parser and the classifier can import them without dragging in
 * the full draft / publish shapes. The two files are small and
 * co-located to keep the public surface discoverable.
 *
 * The category set is closed and matches the Conventional Commits
 * mapping plus the keyword fallback heuristic. Adding a new category
 * requires touching the classifier heuristics and any UI that surfaces
 * the category name.
 */

/** Conventional Commit category mapped to a release-scribe category. */
export type ReleaseCategory =
  | "breaking"
  | "features"
  | "fixes"
  | "performance"
  | "security"
  | "docs"
  | "refactors"
  | "tests"
  | "maintenance"
  | "dependencies"
  | "other";

/** Audience tier that controls whether the change is rendered publicly. */
export type ChangeAudience = "public" | "internal" | "hidden";

/** Recommended semver bump for a release. */
export type SemverBump = "major" | "minor" | "patch" | "none";

/** Result of parsing a Conventional Commit header. */
export interface ParsedConventionalCommit {
  /** Conventional commit type, lower-cased, when the header matched. */
  type?: string;
  /** Conventional commit scope, when present. */
  scope?: string;
  /** Subject text with the conventional prefix stripped. */
  subject: string;
  /** True when the commit declares a breaking change. */
  breaking: boolean;
  /** True when the parser could identify the conventional header. */
  conventional: boolean;
  /** Original raw subject, trimmed only. */
  raw: string;
}
