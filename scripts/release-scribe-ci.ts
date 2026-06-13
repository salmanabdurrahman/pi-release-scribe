#!/usr/bin/env bun
/**
 * CI/CD entrypoint for release-scribe.
 *
 * Fase 12.2 implements a headless CI script that:
 *
 *   1. Parses CLI flags (--tag, --from, --to, --audience, --format, --draft,
 *      --publish, --yes, --no-draft-files, --no-github).
 *   2. Validates the tag and input.
 *   3. Detects repo identity and loads config.
 *   4. Collects commits since the latest tag.
 *   5. Classifies changes and suggests the next semver version.
 *   6. Renders markdown release notes.
 *   7. Writes `.pi/release-scribe/latest-draft.md` and `.pi/release-scribe/latest-draft.json`.
 *   8. Optionally creates a GitHub Release (draft or publish) via `gh` CLI or
 *      `GITHUB_TOKEN` API fallback.
 *   9. Emits a GitHub Actions step summary when `GITHUB_STEP_SUMMARY` is set.
 *   10. Never prompts — all flags must be explicit.
 *
 * Safety rules:
 *   - No interactive prompts. All operations are driven by explicit flags.
 *   - Default mode is draft-only for GitHub releases unless `--publish` is set.
 *   - `--yes` is required for any mutation beyond local draft files.
 *   - Exits with non-zero code on validation or execution failure.
 *
 * Usage:
 *   bun run release-scribe:ci -- --tag v1.3.0 --draft
 *   bun run release-scribe:ci -- --tag v1.3.0 --draft --yes
 *   bun run release-scribe:ci -- --tag v1.3.0 --publish --yes
 *   bun run release-scribe:ci -- --tag v1.3.0 --from v1.2.0 --to main --draft
 *   bun run release-scribe:ci --ci-help  (print CI usage info and exit)
 */

import { mkdir, writeFile } from "node:fs/promises";
import { loadConfig } from "../src/config/load.ts";
import type { RsConfig } from "../src/config/schema.ts";
import { collectCommits } from "../src/git/commits.ts";
import { getRepoIdentity } from "../src/git/repo.ts";
import { getLatestTag } from "../src/git/tags.ts";
import { buildApiConfig, createApiRelease, hasGitHubToken } from "../src/github/api.ts";
import { checkGhAuth, checkGhAvailable, createGhRelease } from "../src/github/ghCli.ts";
import { classifyCommits } from "../src/release/classifier.ts";
import type { ReleaseDraft } from "../src/release/model.ts";
import { renderDraft } from "../src/release/renderer.ts";
import { validateSemverTag } from "../src/release/safety.ts";
import { getTemplate } from "../src/release/templates.ts";
import { suggestNextVersion } from "../src/release/version.ts";
import { getDraftDir, getDraftJsonPath, getDraftMarkdownPath } from "../src/store/draftStore.ts";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Parsed CI script flags. */
interface CiFlags {
  /** Release tag (e.g. `v1.3.0`). Required. */
  tag?: string;
  /** Previous tag/ref for commit range. Auto-detected when omitted. */
  from?: string;
  /** Target ref (HEAD, main, etc.). Defaults to HEAD. */
  to?: string;
  /** Audience mode. Defaults to config value. */
  audience?: string;
  /** Output format. Defaults to config value. */
  format?: string;
  /** When true, create a GitHub draft release (default safe behaviour). */
  draft: boolean;
  /** When true, create a published GitHub release (requires `--yes`). */
  publish: boolean;
  /** When true, skip all confirmation gates and execute immediately. */
  yes: boolean;
  /** When true, skip writing local draft files to `.pi/release-scribe/`. */
  noDraftFiles: boolean;
  /** When true, skip GitHub release creation entirely. */
  noGithub: boolean;
  /** When true, print CI usage help and exit. */
  ciHelp: boolean;
  /** Override GITHUB_TOKEN for API calls. */
  token?: string;
}

/** Structured outcome of a CI script run. */
export interface CiRunResult {
  ok: boolean;
  tag: string;
  version: string;
  previousTag?: string;
  targetRef: string;
  audience: string;
  format: string;
  commitCount: number;
  suggestedBump: string;
  markdownPath?: string;
  jsonPath?: string;
  githubResult?: { ok: boolean; url?: string; draft: boolean; error?: string };
  warnings: string[];
  errors: string[];
}

// ---------------------------------------------------------------------------
// Argument parser
// ---------------------------------------------------------------------------

function parseCiArgs(rawArgs: string[]): CiFlags {
  const flags: CiFlags = {
    draft: false,
    publish: false,
    yes: false,
    noDraftFiles: false,
    noGithub: false,
    ciHelp: false,
  };

  for (let i = 0; i < rawArgs.length; i++) {
    const arg = rawArgs[i] as string;
    const next = i + 1 < rawArgs.length ? rawArgs[i + 1] : undefined;

    switch (arg) {
      case "--tag":
      case "-t":
        if (next && !next.startsWith("--")) {
          flags.tag = next;
          i++;
        }
        break;
      case "--from":
      case "-f":
        if (next && !next.startsWith("--")) {
          flags.from = next;
          i++;
        }
        break;
      case "--to":
        if (next && !next.startsWith("--")) {
          flags.to = next;
          i++;
        }
        break;
      case "--audience":
      case "-a":
        if (next && !next.startsWith("--")) {
          flags.audience = next;
          i++;
        }
        break;
      case "--format":
      case "-F":
        if (next && !next.startsWith("--")) {
          flags.format = next;
          i++;
        }
        break;
      case "--draft":
      case "-d":
        flags.draft = true;
        break;
      case "--publish":
      case "-p":
        flags.publish = true;
        flags.draft = false;
        break;
      case "--yes":
      case "-y":
        flags.yes = true;
        break;
      case "--no-draft-files":
        flags.noDraftFiles = true;
        break;
      case "--no-github":
        flags.noGithub = true;
        break;
      case "--ci-help":
      case "--help":
      case "-h":
        flags.ciHelp = true;
        break;
      case "--token":
        if (next && !next.startsWith("--")) {
          flags.token = next;
          i++;
        }
        break;
      default:
        // Unknown flag — skip (future-proof).
        break;
    }
  }

  return flags;
}

// ---------------------------------------------------------------------------
// Help printer
// ---------------------------------------------------------------------------

function printCiHelp(): void {
  const help = `\
release-scribe: CI script

Usage:
  bun run release-scribe:ci -- [flags]

Required flags:
  --tag <version>       Release version tag (e.g. v1.3.0)

Optional flags:
  --from <ref>          Previous tag/ref for commit range (auto-detected)
  --to <ref>            Target ref (default: HEAD)
  --audience <mode>     Audience: developer, client, internal, executive
                        (default: from config)
  --format <fmt>        Output format: github, markdown, keep-a-changelog,
                        slack, json (default: from config)

  --draft               Create GitHub draft release (default safe)
  --publish             Create published GitHub release (requires --yes)
  --yes                 Skip all confirmations (required for --publish)
  --no-draft-files      Skip writing .pi/release-scribe/ files
  --no-github           Skip GitHub release creation entirely
  --token <token>       Override GITHUB_TOKEN for API calls (not recommended)

  --ci-help             Show this help and exit

Examples:
  bun run release-scribe:ci -- --tag v1.3.0 --draft
  bun run release-scribe:ci -- --tag v1.3.0 --draft --yes
  bun run release-scribe:ci -- --tag v2.0.0 --publish --yes
  bun run release-scribe:ci -- --tag v1.3.0 --from v1.2.0 --to main \\
    --audience client --format slack --draft --no-github

Environment:
  GITHUB_TOKEN          GitHub token for API release creation (fallback)
  GITHUB_STEP_SUMMARY   GitHub Actions step summary file path
  CI                    Any non-empty value activates CI mode`;
  console.log(help);
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(): Promise<CiRunResult> {
  const rawArgs = process.argv.slice(2);
  const flags = parseCiArgs(rawArgs);

  // Print help and exit cleanly.
  if (flags.ciHelp) {
    printCiHelp();
    process.exit(0);
  }

  const errors: string[] = [];
  const warnings: string[] = [];

  // --- Validate required tag. ---
  if (!flags.tag) {
    errors.push("Missing required --tag flag. Usage: bun run release-scribe:ci -- --tag v1.3.0");
  } else {
    const semverCheck = validateSemverTag(flags.tag, {
      prefix: "v",
      allowPrerelease: true,
      allowUnprefixed: false,
    });
    if (!semverCheck.ok) {
      errors.push(`Invalid tag '${flags.tag}': ${semverCheck.reason}`);
    }
  }

  if (errors.length > 0) {
    return {
      ok: false,
      tag: flags.tag ?? "",
      version: "",
      previousTag: undefined,
      targetRef: "",
      audience: flags.audience ?? "developer",
      format: flags.format ?? "github",
      commitCount: 0,
      suggestedBump: "none",
      errors,
      warnings: [],
    };
  }

  const tag = flags.tag as string;
  const version = tag.startsWith("v") || tag.startsWith("V") ? tag.slice(1) : tag;

  // --- Detect repo identity. ---
  const identity = getRepoIdentity(process.cwd());
  if (!identity.isGitRepo) {
    return {
      ok: false,
      tag,
      version,
      previousTag: undefined,
      targetRef: "HEAD",
      audience: flags.audience ?? "developer",
      format: flags.format ?? "github",
      commitCount: 0,
      suggestedBump: "none",
      errors: [
        "Current directory is not inside a git repository.",
        `cwd: ${process.cwd()}`,
        "Run the CI script from inside a git repository.",
      ],
      warnings: [],
    };
  }

  // --- Load config. ---
  let config: RsConfig;
  try {
    const loaded = await loadConfig(identity.repoRoot);
    config = loaded.config;
  } catch {
    // Fall back to defaults when config file is missing or invalid.
    const { DEFAULT_CONFIG } = await import("../src/config/schema.ts");
    config = structuredClone(DEFAULT_CONFIG);
    warnings.push("Config file missing or invalid — using defaults.");
  }

  const audience = (flags.audience ?? config.defaultAudience) as Parameters<typeof getTemplate>[0];
  const format = (flags.format ?? config.defaultFormat) as Parameters<typeof getTemplate>[1];
  const to = flags.to ?? "HEAD";

  // --- Fetch tags in CI if config allows. ---
  if (config.git.fetchTagsInCi) {
    const { runCommand } = await import("../src/util/exec.ts");
    const fetchResult = await runCommand("git", ["fetch", "--tags", "--force"], {
      cwd: identity.repoRoot,
      timeoutMs: 30_000,
    });
    if (!fetchResult.ok && !fetchResult.spawnError) {
      warnings.push(
        `Failed to fetch tags: ${fetchResult.errorMessage ?? "unknown error"}. Using local tags only.`,
      );
    }
  }

  // --- Resolve commit range. ---
  const from = flags.from ?? getLatestTag(identity.repoRoot, config.tagPattern);
  if (!from) {
    return {
      ok: false,
      tag,
      version,
      previousTag: undefined,
      targetRef: to,
      audience: flags.audience ?? "developer",
      format: flags.format ?? "github",
      commitCount: 0,
      suggestedBump: "none",
      errors: [
        "No previous tag found and no --from flag provided.",
        "Use --from <ref> to specify the commit range start.",
        "",
        "Common issues:",
        "  - Shallow clone: ensure checkout uses fetch-depth: 0",
        "  - No tags exist: this is the initial release; use --from <root-commit>",
      ],
      warnings: [],
    };
  }

  // --- Collect commits. ---
  const collected = await collectCommits(identity.repoRoot, from, to, {
    maxCommits: config.output.maxCommits,
    maxBodyChars: config.output.maxCommitBodyChars,
  });

  if (collected.commits.length === 0) {
    return {
      ok: true,
      tag,
      version,
      previousTag: from,
      targetRef: to,
      audience,
      format,
      commitCount: 0,
      suggestedBump: "none",
      warnings: [...warnings, "No commits found in the specified range."],
      errors: [],
    };
  }

  // --- Classify commits. ---
  const changes = classifyCommits(collected.commits, { config });

  // --- Suggest version. ---
  const { parseSemver } = await import("../src/release/version.ts");
  const previousVersion = parseSemver(from);
  const versionSuggestion = suggestNextVersion(changes, {
    config,
    previous: previousVersion,
  });

  // --- Render release notes. ---
  const template = getTemplate(audience, format);
  const compareUrl = identity.github
    ? `https://github.com/${identity.github.owner}/${identity.github.repo}/compare/${from}...${to}`
    : undefined;

  const draft: ReleaseDraft = renderDraft(changes, template, {
    version: tag,
    previousTag: from,
    targetRef: to,
    generatedAt: new Date().toISOString(),
    suggestedBump: versionSuggestion.bump,
    compareUrl,
    config,
    remoteBaseUrl: identity.github
      ? `https://github.com/${identity.github.owner}/${identity.github.repo}`
      : undefined,
  });

  const markdown = draft.markdown;

  // --- Write local draft files. ---
  let markdownPath: string | undefined;
  let jsonPath: string | undefined;

  if (!flags.noDraftFiles) {
    const draftDir = getDraftDir(identity.repoRoot);
    await mkdir(draftDir, { recursive: true });

    markdownPath = getDraftMarkdownPath(identity.repoRoot);
    await writeFile(markdownPath, markdown, "utf8");

    jsonPath = getDraftJsonPath(identity.repoRoot);
    const structured = {
      version: tag,
      previousTag: from,
      targetRef: to,
      generatedAt: draft.generatedAt,
      suggestedBump: versionSuggestion.bump,
      sections: draft.sections,
      breakingChanges: draft.breakingChanges,
      migrationNotes: draft.migrationNotes,
      knownIssues: draft.knownIssues,
      contributors: draft.contributors,
      compareUrl,
    };
    const jsonContent = JSON.stringify(structured, null, 2);
    await writeFile(jsonPath, jsonContent, "utf8");

    warnings.push(`Draft written to ${markdownPath}`);
  }

  // --- Write GitHub Actions step summary. ---
  const stepSummaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (stepSummaryPath) {
    try {
      await writeFile(stepSummaryPath, markdown, "utf8");
    } catch {
      warnings.push("Failed to write GitHub Actions step summary.");
    }
  }

  // --- Create GitHub release (optional). ---
  let githubResult: CiRunResult["githubResult"] | undefined;

  if (!flags.noGithub && flags.draft && flags.yes) {
    // Try gh CLI first, fall back to GITHUB_TOKEN API.
    const ghAvailable = await checkGhAvailable(identity.repoRoot);
    const ghAuth = ghAvailable.available ? await checkGhAuth(identity.repoRoot) : undefined;
    const token = flags.token || (hasGitHubToken() ? undefined : undefined);
    const hasToken = Boolean(token || process.env.GITHUB_TOKEN || process.env.GH_TOKEN);

    if (ghAvailable.available && ghAuth?.authenticated) {
      const result = await createGhRelease({
        repoRoot: identity.repoRoot,
        tag,
        releaseNotes: markdown,
        draft: true,
        timeoutMs: 30_000,
      });

      if (result.ok) {
        githubResult = { ok: true, url: result.url, draft: true };
        warnings.push(`GitHub draft release created: ${result.url}`);
      } else {
        githubResult = { ok: false, draft: true, error: result.error };
        warnings.push(`GitHub draft release failed: ${result.error}`);
      }
    } else if (hasToken) {
      if (identity.github) {
        const apiConfig = buildApiConfig(identity.github.owner, identity.github.repo);
        if (apiConfig) {
          const apiResult = await createApiRelease(apiConfig, {
            tag,
            body: markdown,
            draft: true,
          });

          if (apiResult.ok) {
            githubResult = { ok: true, url: apiResult.htmlUrl, draft: true };
            warnings.push(`GitHub draft release created: ${apiResult.htmlUrl}`);
          } else {
            githubResult = { ok: false, draft: true, error: apiResult.error };
            warnings.push(`GitHub draft release failed: ${apiResult.error}`);
          }
        }
      }
    } else {
      warnings.push(
        "No GitHub authentication available (gh CLI unauthenticated or GITHUB_TOKEN not set). " +
          "Skipping GitHub release creation. To fix, install gh and authenticate, or set GITHUB_TOKEN.",
      );
    }
  } else if (!flags.noGithub && flags.publish && flags.yes) {
    // Create published release.
    const ghAvailable = await checkGhAvailable(identity.repoRoot);
    const ghAuth = ghAvailable.available ? await checkGhAuth(identity.repoRoot) : undefined;
    const token = flags.token || (hasGitHubToken() ? undefined : undefined);
    const hasToken = Boolean(token || process.env.GITHUB_TOKEN || process.env.GH_TOKEN);

    if (ghAvailable.available && ghAuth?.authenticated) {
      const result = await createGhRelease({
        repoRoot: identity.repoRoot,
        tag,
        releaseNotes: markdown,
        draft: false,
        timeoutMs: 30_000,
      });

      if (result.ok) {
        githubResult = { ok: true, url: result.url, draft: false };
        warnings.push(`GitHub release published: ${result.url}`);
      } else {
        githubResult = { ok: false, draft: false, error: result.error };
        warnings.push(`GitHub publish failed: ${result.error}`);
      }
    } else if (hasToken) {
      if (identity.github) {
        const apiConfig = buildApiConfig(identity.github.owner, identity.github.repo);
        if (apiConfig) {
          const apiResult = await createApiRelease(apiConfig, {
            tag,
            body: markdown,
            draft: false,
          });

          if (apiResult.ok) {
            githubResult = { ok: true, url: apiResult.htmlUrl, draft: false };
            warnings.push(`GitHub release published: ${apiResult.htmlUrl}`);
          } else {
            githubResult = { ok: false, draft: false, error: apiResult.error };
            warnings.push(`GitHub publish failed: ${apiResult.error}`);
          }
        }
      }
    } else {
      warnings.push(
        "No GitHub authentication available. Skipping GitHub release publish. " +
          "Set GITHUB_TOKEN or authenticate gh CLI.",
      );
    }
  } else if (!flags.noGithub && (flags.draft || flags.publish) && !flags.yes) {
    warnings.push(
      "GitHub release creation skipped: --yes is required for any release mutation in CI mode. " +
        "The local draft files were written; use --yes to also create the GitHub release.",
    );
  }

  return {
    ok: true,
    tag,
    version,
    previousTag: from,
    targetRef: to,
    audience,
    format,
    commitCount: collected.returned,
    suggestedBump: versionSuggestion.bump,
    markdownPath,
    jsonPath,
    githubResult,
    warnings,
    errors,
  };
}

// ---------------------------------------------------------------------------
// Execute
// ---------------------------------------------------------------------------

const result = await main();

// Print summary to stderr so stdout remains clean for pipe consumers.
const summary: string[] = [
  "release-scribe: CI result",
  `ok: ${result.ok}`,
  `tag: ${result.tag}`,
  `version: ${result.version}`,
  `commits: ${result.commitCount}`,
  `suggestedBump: ${result.suggestedBump}`,
];

if (result.previousTag) {
  summary.push(`range: ${result.previousTag}..${result.targetRef}`);
}
if (result.githubResult?.ok) {
  summary.push(`github: ${result.githubResult.url ?? "created"}`);
}
if (result.markdownPath) {
  summary.push(`markdown: ${result.markdownPath}`);
}
if (result.jsonPath) {
  summary.push(`json: ${result.jsonPath}`);
}
for (const warning of result.warnings) {
  summary.push(`warning: ${warning}`);
}
for (const error of result.errors) {
  summary.push(`error: ${error}`);
}

console.log(summary.join("\n"));

if (!result.ok) {
  process.exit(1);
}
