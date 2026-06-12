/**
 * Semver version suggestion for release-scribe.
 *
 * Fase 5.4 introduces the `bump`, `suggestBump`, and `suggestNextVersion`
 * helpers that translate a list of classified commits into a semver
 * recommendation. The rules mirror PRD §14 (Conventional Commits mapping
 * table + semver recommendation list) and respect the project's
 * `RsSemverConfig` overrides.
 *
 * Precedence (PRD §14):
 *   1. Any `breaking` → `major` (subject to `allowZeroMajorBreakingAsMinor`).
 *   2. Any `features` → `minor`.
 *   3. `fix` / `perf` / `security` / `deps` → `patch` (subject to config).
 *   4. Docs / chore / test / refactor only → `none`.
 *
 * Initial release mode: when no previous tag exists, the suggester starts
 * from `0.1.0` (the conventional starting point for first releases) and
 * applies the same precedence. The caller is responsible for detecting
 * "no tag" via the git helpers in `src/git/tags.ts`.
 *
 * Prerelease handling: a tag like `1.2.3-alpha.1` is parsed and the
 * prerelease segment is preserved when bumping. `bump(major)` on a
 * prerelease clears the prerelease (e.g. `1.2.3-alpha.1` → `2.0.0`),
 * while `bump(minor)` and `bump(patch)` clear the prerelease too — the
 * recommend path is to drop prerelease on a real release. Callers that
 * want a different prerelease policy should pass a `BumpOptions` object.
 */

import type { RsConfig } from "../config/schema.ts";
import { baseSemverEffectForCategory } from "./classifier.ts";
import type { ClassifiedChange } from "./model.ts";

/** Parsed semver version triple with optional prerelease and build segments. */
export interface SemverVersion {
  major: number;
  minor: number;
  patch: number;
  /** Prerelease segment without the leading `-`, when present. */
  prerelease?: string;
  /** Build metadata segment without the leading `+`, when present. */
  build?: string;
}

/** Options accepted by {@link suggestBump} and {@link suggestNextVersion}. */
export interface SuggestOptions {
  /** Project config used for the bump policy. */
  config: RsConfig;
  /** Optional override for the previous version (skips `parseSemver`). */
  previous?: SemverVersion;
  /** Optional override for the initial version when no previous tag exists. */
  initialVersion?: SemverVersion;
  /**
   * When true, clear the prerelease segment on any bump. Defaults to true
   * so a real release never carries a `-alpha.1` label forward.
   */
  clearPrereleaseOnBump?: boolean;
}

/** Coarse semver bump severity. */
export type BumpKind = "major" | "minor" | "patch" | "none";

/** Outcome of {@link suggestBump}. */
export interface BumpSuggestion {
  bump: BumpKind;
  /** True when the rule "any breaking" was the deciding factor. */
  breaking: boolean;
  /** Counts per category that contributed to the decision (for UI/reporting). */
  counts: Record<BumpKind, number>;
  /** Short human-readable reason. */
  reason: string;
}

/** Outcome of {@link suggestNextVersion}. */
export interface NextVersionSuggestion {
  bump: BumpKind;
  /** Suggested next version in canonical semver form. */
  version: string;
  /** Suggested next version with the configured `versionPrefix` (e.g. `v1.3.0`). */
  tag: string;
  /** True when no previous tag was provided and the initial version was used. */
  initialRelease: boolean;
  reason: string;
}

/** Default initial version used when no previous tag exists. */
export const DEFAULT_INITIAL_VERSION: SemverVersion = Object.freeze({
  major: 0,
  minor: 1,
  patch: 0,
});

/** Strict semver core + optional prerelease/build pattern. */
const SEMVER_PATTERN =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-.]+))?(?:\+([0-9A-Za-z-.]+))?$/u;

/**
 * Parse a semver version string (with or without `v` prefix) into its
 * components. Returns `undefined` for invalid input so callers can detect
 * "no previous tag" without try/catch.
 */
export function parseSemver(raw: string): SemverVersion | undefined {
  if (typeof raw !== "string" || raw.length === 0) return undefined;
  const trimmed = raw.trim();
  const stripped = trimmed.startsWith("v") || trimmed.startsWith("V") ? trimmed.slice(1) : trimmed;
  if (stripped.length === 0) return undefined;
  const match = SEMVER_PATTERN.exec(stripped);
  if (!match) return undefined;
  const [, majorRaw, minorRaw, patchRaw, prerelease, build] = match;
  if (majorRaw === undefined || minorRaw === undefined || patchRaw === undefined) {
    return undefined;
  }
  const major = Number.parseInt(majorRaw, 10);
  const minor = Number.parseInt(minorRaw, 10);
  const patch = Number.parseInt(patchRaw, 10);
  if (!Number.isFinite(major) || !Number.isFinite(minor) || !Number.isFinite(patch)) {
    return undefined;
  }
  const version: SemverVersion = { major, minor, patch };
  if (prerelease) version.prerelease = prerelease;
  if (build) version.build = build;
  return version;
}

/** Format a `SemverVersion` back to a canonical semver string (no prefix). */
export function formatSemver(version: SemverVersion, prefix = ""): string {
  const core = `${version.major}.${version.minor}.${version.patch}`;
  const suffix = formatSuffix(version);
  return `${prefix}${core}${suffix}`;
}

function formatSuffix(version: SemverVersion): string {
  let suffix = "";
  if (version.prerelease) suffix += `-${version.prerelease}`;
  if (version.build) suffix += `+${version.build}`;
  return suffix;
}

/** Return true when the version is a prerelease (has `-xxx` segment). */
export function isPrerelease(version: SemverVersion): boolean {
  return typeof version.prerelease === "string" && version.prerelease.length > 0;
}

/**
 * Apply a bump to a `SemverVersion` and return a new value. The function
 * never mutates the input. A `bump` of `"none"` returns a deep copy.
 */
export function bumpVersion(
  version: SemverVersion,
  bump: BumpKind,
  options: { clearPrerelease?: boolean } = {},
): SemverVersion {
  const clearPrerelease = options.clearPrerelease !== false;
  const next: SemverVersion = {
    major: version.major,
    minor: version.minor,
    patch: version.patch,
  };
  if (version.prerelease) next.prerelease = version.prerelease;
  if (version.build) next.build = version.build;

  switch (bump) {
    case "none":
      if (clearPrerelease) delete next.prerelease;
      return next;
    case "major":
      next.major += 1;
      next.minor = 0;
      next.patch = 0;
      if (clearPrerelease) delete next.prerelease;
      return next;
    case "minor":
      next.minor += 1;
      next.patch = 0;
      if (clearPrerelease) delete next.prerelease;
      return next;
    case "patch":
      next.patch += 1;
      if (clearPrerelease) delete next.prerelease;
      return next;
    default:
      return next;
  }
}

/**
 * Suggest a semver bump from a list of classified changes.
 *
 * Precedence (PRD §14):
 *   1. Any `breaking` → `major` (or `minor` when
 *      `allowZeroMajorBreakingAsMinor` is true and the current major is 0).
 *   2. Any `features` → `minor`.
 *   3. `fix` / `perf` / `security` / `deps` → `patch` (subject to
 *      `securityAsPatch` and `depsAsPatch` config flags).
 *   4. Otherwise → `none`.
 */
export function suggestBump(
  changes: readonly ClassifiedChange[],
  options: SuggestOptions,
): BumpSuggestion {
  const counts: Record<BumpKind, number> = { major: 0, minor: 0, patch: 0, none: 0 };
  const zeroMajor = options.previous ? options.previous.major === 0 : false;

  for (const change of changes) {
    if (change.category === "breaking") {
      counts.major += 1;
      continue;
    }
    const base = baseSemverEffectForCategory(change.category);
    if (base === "minor") {
      counts.minor += 1;
      continue;
    }
    if (base === "patch") {
      counts.patch += 1;
      continue;
    }
    counts.none += 1;
  }

  if (counts.major > 0) {
    if (zeroMajor && options.config.semver.allowZeroMajorBreakingAsMinor) {
      return {
        bump: "minor",
        breaking: true,
        counts,
        reason: `${counts.major} breaking change(s) downgraded to minor because major is 0 and allowZeroMajorBreakingAsMinor is enabled`,
      };
    }
    return {
      bump: "major",
      breaking: true,
      counts,
      reason: `${counts.major} breaking change(s) require a major bump`,
    };
  }
  if (counts.minor > 0) {
    return {
      bump: "minor",
      breaking: false,
      counts,
      reason: `${counts.minor} feature change(s) require a minor bump`,
    };
  }
  if (counts.patch > 0) {
    return {
      bump: "patch",
      breaking: false,
      counts,
      reason: `${counts.patch} change(s) require a patch bump`,
    };
  }
  return {
    bump: "none",
    breaking: false,
    counts,
    reason: "no changes that affect semver (docs/test/maintenance only)",
  };
}

/**
 * Suggest the next release version from a list of classified changes.
 *
 * The function composes {@link suggestBump} with {@link bumpVersion} and
 * formats the result using the project's `versionPrefix` (default `v`).
 * When no previous tag is supplied, the initial version is `0.1.0` per
 * the project's PRD §14 initial-release convention.
 */
export function suggestNextVersion(
  changes: readonly ClassifiedChange[],
  options: SuggestOptions,
): NextVersionSuggestion {
  const suggestion = suggestBump(changes, options);
  const previous = options.previous;
  const initialRelease = previous === undefined;
  const base = previous ?? options.initialVersion ?? DEFAULT_INITIAL_VERSION;
  const clearPrerelease = options.clearPrereleaseOnBump !== false;
  const next = bumpVersion(base, suggestion.bump, { clearPrerelease });
  const version = formatSemver(next);
  const tag = formatSemver(next, options.config.versionPrefix);
  return {
    bump: suggestion.bump,
    version,
    tag,
    initialRelease,
    reason: suggestion.reason,
  };
}
