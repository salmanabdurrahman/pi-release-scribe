/**
 * Schema and default config for release-scribe.
 *
 * Fase 2.2 establishes the canonical config shape and validation rules. The
 * loader (`src/config/load.ts`) merges user-provided values with defaults and
 * rejects invalid types with actionable error messages.
 */

/** Audience templates supported by the release notes renderer. */
export type Audience = "developer" | "client" | "internal" | "executive";

/** Output formats supported by the release notes renderer. */
export type OutputFormat = "markdown" | "github" | "keep-a-changelog" | "slack" | "json";

/** Semver bump policy. */
export interface RsSemverConfig {
  allowZeroMajorBreakingAsMinor: boolean;
  depsAsPatch: boolean;
  securityAsPatch: boolean;
}

/** Git workflow safety flags. */
export interface RsGitConfig {
  requireCleanWorkingTreeForTag: boolean;
  fetchTagsInCi: boolean;
  allowDirtyChangelogOnly: boolean;
}

/** GitHub release defaults. */
export interface RsGithubConfig {
  enabled: boolean;
  draftByDefault: boolean;
  prereleasePatterns: string[];
}

/** Interactive confirmation policy. */
export interface RsSafetyConfig {
  requireConfirmBeforeFileWrite: boolean;
  requireConfirmBeforeTag: boolean;
  requireConfirmBeforePush: boolean;
  requireConfirmBeforePublish: boolean;
}

/** Output size limits applied to release context and drafts. */
export interface RsOutputConfig {
  maxCommits: number;
  maxCommitBodyChars: number;
  maxContextChars: number;
}

/** Full release-scribe config shape. */
export interface RsConfig {
  enabled: boolean;
  tagPattern: string;
  versionPrefix: string;
  defaultAudience: Audience;
  defaultFormat: OutputFormat;
  changelogPath: string;
  includeScopes: string[];
  excludeScopes: string[];
  hideCategories: string[];
  collapseMaintenance: boolean;
  linkCommits: boolean;
  linkPullRequests: boolean;
  semver: RsSemverConfig;
  git: RsGitConfig;
  github: RsGithubConfig;
  safety: RsSafetyConfig;
  output: RsOutputConfig;
}

/** Default config used when no user file is present. */
export const DEFAULT_CONFIG: RsConfig = {
  enabled: true,
  tagPattern: "v*",
  versionPrefix: "v",
  defaultAudience: "developer",
  defaultFormat: "github",
  changelogPath: "CHANGELOG.md",
  includeScopes: [],
  excludeScopes: [],
  hideCategories: ["tests"],
  collapseMaintenance: true,
  linkCommits: true,
  linkPullRequests: true,
  semver: {
    allowZeroMajorBreakingAsMinor: false,
    depsAsPatch: true,
    securityAsPatch: true,
  },
  git: {
    requireCleanWorkingTreeForTag: true,
    fetchTagsInCi: true,
    allowDirtyChangelogOnly: true,
  },
  github: {
    enabled: true,
    draftByDefault: true,
    prereleasePatterns: ["*-alpha.*", "*-beta.*", "*-rc.*"],
  },
  safety: {
    requireConfirmBeforeFileWrite: true,
    requireConfirmBeforeTag: true,
    requireConfirmBeforePush: true,
    requireConfirmBeforePublish: true,
  },
  output: {
    maxCommits: 500,
    maxCommitBodyChars: 2000,
    maxContextChars: 50_000,
  },
};

const AUDIENCE_VALUES: ReadonlySet<Audience> = new Set([
  "developer",
  "client",
  "internal",
  "executive",
]);

const FORMAT_VALUES: ReadonlySet<OutputFormat> = new Set([
  "markdown",
  "github",
  "keep-a-changelog",
  "slack",
  "json",
]);

/** Validate user-provided config and merge with defaults. */
export function validateAndMergeConfig(input: unknown, source: string): RsConfig {
  const value = asRecord(input, source);
  const semver = asOptionalRecord(value.semver, `${source}:semver`) ?? {};
  const git = asOptionalRecord(value.git, `${source}:git`) ?? {};
  const github = asOptionalRecord(value.github, `${source}:github`) ?? {};
  const safety = asOptionalRecord(value.safety, `${source}:safety`) ?? {};
  const output = asOptionalRecord(value.output, `${source}:output`) ?? {};

  return {
    enabled: asBoolean(value.enabled, `${source}:enabled`, DEFAULT_CONFIG.enabled),
    tagPattern: asNonEmptyString(
      value.tagPattern,
      `${source}:tagPattern`,
      DEFAULT_CONFIG.tagPattern,
    ),
    versionPrefix: asNonEmptyString(
      value.versionPrefix,
      `${source}:versionPrefix`,
      DEFAULT_CONFIG.versionPrefix,
    ),
    defaultAudience: asAudience(
      value.defaultAudience,
      `${source}:defaultAudience`,
      DEFAULT_CONFIG.defaultAudience,
    ),
    defaultFormat: asFormat(
      value.defaultFormat,
      `${source}:defaultFormat`,
      DEFAULT_CONFIG.defaultFormat,
    ),
    changelogPath: asNonEmptyString(
      value.changelogPath,
      `${source}:changelogPath`,
      DEFAULT_CONFIG.changelogPath,
    ),
    includeScopes: asStringArray(
      value.includeScopes,
      `${source}:includeScopes`,
      DEFAULT_CONFIG.includeScopes,
    ),
    excludeScopes: asStringArray(
      value.excludeScopes,
      `${source}:excludeScopes`,
      DEFAULT_CONFIG.excludeScopes,
    ),
    hideCategories: asStringArray(
      value.hideCategories,
      `${source}:hideCategories`,
      DEFAULT_CONFIG.hideCategories,
    ),
    collapseMaintenance: asBoolean(
      value.collapseMaintenance,
      `${source}:collapseMaintenance`,
      DEFAULT_CONFIG.collapseMaintenance,
    ),
    linkCommits: asBoolean(value.linkCommits, `${source}:linkCommits`, DEFAULT_CONFIG.linkCommits),
    linkPullRequests: asBoolean(
      value.linkPullRequests,
      `${source}:linkPullRequests`,
      DEFAULT_CONFIG.linkPullRequests,
    ),
    semver: {
      allowZeroMajorBreakingAsMinor: asBoolean(
        semver.allowZeroMajorBreakingAsMinor,
        `${source}:semver.allowZeroMajorBreakingAsMinor`,
        DEFAULT_CONFIG.semver.allowZeroMajorBreakingAsMinor,
      ),
      depsAsPatch: asBoolean(
        semver.depsAsPatch,
        `${source}:semver.depsAsPatch`,
        DEFAULT_CONFIG.semver.depsAsPatch,
      ),
      securityAsPatch: asBoolean(
        semver.securityAsPatch,
        `${source}:semver.securityAsPatch`,
        DEFAULT_CONFIG.semver.securityAsPatch,
      ),
    },
    git: {
      requireCleanWorkingTreeForTag: asBoolean(
        git.requireCleanWorkingTreeForTag,
        `${source}:git.requireCleanWorkingTreeForTag`,
        DEFAULT_CONFIG.git.requireCleanWorkingTreeForTag,
      ),
      fetchTagsInCi: asBoolean(
        git.fetchTagsInCi,
        `${source}:git.fetchTagsInCi`,
        DEFAULT_CONFIG.git.fetchTagsInCi,
      ),
      allowDirtyChangelogOnly: asBoolean(
        git.allowDirtyChangelogOnly,
        `${source}:git.allowDirtyChangelogOnly`,
        DEFAULT_CONFIG.git.allowDirtyChangelogOnly,
      ),
    },
    github: {
      enabled: asBoolean(github.enabled, `${source}:github.enabled`, DEFAULT_CONFIG.github.enabled),
      draftByDefault: asBoolean(
        github.draftByDefault,
        `${source}:github.draftByDefault`,
        DEFAULT_CONFIG.github.draftByDefault,
      ),
      prereleasePatterns: asStringArray(
        github.prereleasePatterns,
        `${source}:github.prereleasePatterns`,
        DEFAULT_CONFIG.github.prereleasePatterns,
      ),
    },
    safety: {
      requireConfirmBeforeFileWrite: asBoolean(
        safety.requireConfirmBeforeFileWrite,
        `${source}:safety.requireConfirmBeforeFileWrite`,
        DEFAULT_CONFIG.safety.requireConfirmBeforeFileWrite,
      ),
      requireConfirmBeforeTag: asBoolean(
        safety.requireConfirmBeforeTag,
        `${source}:safety.requireConfirmBeforeTag`,
        DEFAULT_CONFIG.safety.requireConfirmBeforeTag,
      ),
      requireConfirmBeforePush: asBoolean(
        safety.requireConfirmBeforePush,
        `${source}:safety.requireConfirmBeforePush`,
        DEFAULT_CONFIG.safety.requireConfirmBeforePush,
      ),
      requireConfirmBeforePublish: asBoolean(
        safety.requireConfirmBeforePublish,
        `${source}:safety.requireConfirmBeforePublish`,
        DEFAULT_CONFIG.safety.requireConfirmBeforePublish,
      ),
    },
    output: {
      maxCommits: asPositiveInteger(
        output.maxCommits,
        `${source}:output.maxCommits`,
        DEFAULT_CONFIG.output.maxCommits,
      ),
      maxCommitBodyChars: asPositiveInteger(
        output.maxCommitBodyChars,
        `${source}:output.maxCommitBodyChars`,
        DEFAULT_CONFIG.output.maxCommitBodyChars,
      ),
      maxContextChars: asPositiveInteger(
        output.maxContextChars,
        `${source}:output.maxContextChars`,
        DEFAULT_CONFIG.output.maxContextChars,
      ),
    },
  };
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`Invalid release-scribe config at ${label}: expected object.`);
  }
  return value as Record<string, unknown>;
}

function asOptionalRecord(value: unknown, label: string): Record<string, unknown> | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`Invalid release-scribe config at ${label}: expected object.`);
  }
  return value as Record<string, unknown>;
}

function asBoolean(value: unknown, label: string, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") {
    throw new Error(`Invalid release-scribe config at ${label}: expected boolean.`);
  }
  return value;
}

function asNonEmptyString(value: unknown, label: string, fallback: string): string {
  if (value === undefined) return fallback;
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`Invalid release-scribe config at ${label}: expected non-empty string.`);
  }
  return value;
}

function asStringArray(value: unknown, label: string, fallback: string[]): string[] {
  if (value === undefined) return [...fallback];
  if (
    !Array.isArray(value) ||
    value.some((item) => typeof item !== "string" || item.length === 0)
  ) {
    throw new Error(`Invalid release-scribe config at ${label}: expected non-empty string array.`);
  }
  return [...value];
}

function asAudience(value: unknown, label: string, fallback: Audience): Audience {
  if (value === undefined) return fallback;
  if (typeof value !== "string" || !AUDIENCE_VALUES.has(value as Audience)) {
    throw new Error(
      `Invalid release-scribe config at ${label}: expected one of ${[...AUDIENCE_VALUES].join(", ")}.`,
    );
  }
  return value as Audience;
}

function asFormat(value: unknown, label: string, fallback: OutputFormat): OutputFormat {
  if (value === undefined) return fallback;
  if (typeof value !== "string" || !FORMAT_VALUES.has(value as OutputFormat)) {
    throw new Error(
      `Invalid release-scribe config at ${label}: expected one of ${[...FORMAT_VALUES].join(", ")}.`,
    );
  }
  return value as OutputFormat;
}

function asPositiveInteger(value: unknown, label: string, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    throw new Error(`Invalid release-scribe config at ${label}: expected positive integer.`);
  }
  return value;
}
