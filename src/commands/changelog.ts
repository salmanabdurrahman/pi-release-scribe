/**
 * `/release-scribe-changelog` command previews or updates CHANGELOG.md
 * with a new version section.
 *
 * The full changelog workflow:
 *
 *   1. Use the latest assistant-generated draft when available.
 *   2. Fall back to generating deterministic local release notes using
 *      the git range (latest tag → HEAD, or explicit --from / --to).
 *   3. Preview the changelog patch with `--dry-run` (default behavior).
 *   4. Write the changelog only after explicit confirmation in
 *      interactive mode, or with `--yes` in non-interactive/CI mode.
 *   5. Support a configured changelog path (via config file or --output).
 *
 * The dry-run patch preview is implemented inline here: the command
 * always builds the preview first, then decides whether to write based
 * on the flags and confirmation.
 *
 * Safety rules (centralized in `src/release/safety.ts`):
 *   - Default is read-only/dry-run.
 *   - File write requires either UI confirmation or `--yes` flag.
 *   - In CI/non-interactive mode, `--yes` is required (never prompt).
 *   - The changelog file is written atomically via `writeFile` after
 *     the insert module has prepared the content.
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { loadConfig } from "../config/load.ts";
import { collectCommits, type GitCommit } from "../git/commits.ts";
import { getRepoIdentity } from "../git/repo.ts";
import { getLatestTag } from "../git/tags.ts";
import {
  buildChangelogDiff,
  buildChangelogEntry,
  detectChangelogStyle,
  insertVersionSection,
} from "../release/changelog.ts";
import { classifyCommits } from "../release/classifier.ts";
import { renderDraft } from "../release/renderer.ts";
import { resolveRepoBoundPath, validateGitRef } from "../release/safety.ts";
import { getTemplate } from "../release/templates.ts";
import { parseSemver, suggestNextVersion } from "../release/version.ts";
import { getLatestDraft } from "../store/draftStore.ts";
import { setReleaseScribeStatus } from "../ui/statusWidget.ts";
import { parseCommandArgs } from "../util/args.ts";
import { runCommand } from "../util/exec.ts";
import type { RsCommandContext } from "./context.ts";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Minimal Pi host interface required by the changelog command. */
interface ChangelogCommandHost {
  registerCommand(
    name: string,
    command: {
      description: string;
      handler(args: string, ctx: RsCommandContext): Promise<void>;
    },
  ): void;
}

/** Parsed changelog command flags. */
interface ChangelogFlags {
  /** When true, show preview without writing. */
  dryRun: boolean;
  /** When true, skip confirmation. */
  yes: boolean;
  /** Override the changelog path. */
  output?: string;
  /** Explicit commit range start. */
  from?: string;
  /** Explicit commit range end. */
  to?: string;
  /** Audience override for fallback rendering. */
  audience?: string;
  /** Format override for fallback rendering. */
  format?: string;
}

/** Outcome of a changelog command invocation. */
export interface ChangelogCommandResult {
  ok: boolean;
  version: string;
  path: string;
  dryRun: boolean;
  inserted: boolean;
  currentLines: number;
  newLines: number;
  summary: string;
  warnings: string[];
  reason?: string;
}

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

/** Register the release-scribe-changelog command. */
export function registerChangelogCommand(pi: ChangelogCommandHost): void {
  pi.registerCommand("release-scribe-changelog", {
    description:
      "Preview or update CHANGELOG.md with a new version section. " +
      "DRY-RUN by default. Use --yes to write without confirmation. " +
      "Supports --from, --to, --audience, --format, and --output.",
    handler: async (rawArgs, ctx) => {
      const flags = parseChangelogFlags(rawArgs);
      const identity = getRepoIdentity(ctx.cwd);

      // Must be in a git repo.
      if (!identity.isGitRepo) {
        setReleaseScribeStatus(ctx.ui, "no-git");
        ctx.ui.notify(
          [
            "release-scribe: no-git",
            "reason: current directory is not inside a git repository",
            `cwd: ${ctx.cwd}`,
            "Run inside a git repository to update the changelog.",
          ].join("\n"),
          "warning",
        );
        return;
      }

      // Load config.
      let config: import("../config/schema.ts").RsConfig;
      try {
        const loaded = await loadConfig(identity.repoRoot);
        config = loaded.config;
      } catch (error) {
        setReleaseScribeStatus(ctx.ui, "error");
        ctx.ui.notify(
          [
            "release-scribe: error",
            `reason: config load failed — ${(error as Error).message}`,
          ].join("\n"),
          "error",
        );
        return;
      }

      // Resolve changelog path and block repo escape by default.
      const pathCheck = resolveRepoBoundPath(
        identity.repoRoot,
        flags.output ?? config.changelogPath,
      );
      if (!pathCheck.ok || !pathCheck.path) {
        setReleaseScribeStatus(ctx.ui, "error");
        ctx.ui.notify(
          [
            "release-scribe: error",
            `invalid changelog path: ${pathCheck.reason}`,
            `path: ${flags.output ?? config.changelogPath}`,
          ].join("\n"),
          "error",
        );
        return;
      }
      const changelogPath = pathCheck.path;

      // Resolve version and release markdown content.
      const resolved = await resolveChangelogContent(
        identity.repoRoot,
        config,
        flags,
        changelogPath,
      );

      if (!resolved.ok) {
        setReleaseScribeStatus(ctx.ui, "error");
        ctx.ui.notify(["release-scribe: error", `reason: ${resolved.error}`].join("\n"), "error");
        return;
      }

      const { version, markdown, keepAChangelog } = resolved;
      const entry = buildChangelogEntry({
        config,
        version,
        markdown,
        keepAChangelog,
      });

      // Read existing changelog.
      const existingContent = await readChangelogOrEmpty(changelogPath);

      // Insert the new version section.
      const insertResult = insertVersionSection(existingContent, version, entry.block);

      if (!insertResult.inserted) {
        // Version already exists — warn and stop.
        setReleaseScribeStatus(ctx.ui, "ready");
        ctx.ui.notify(
          [
            "release-scribe: changelog",
            `version ${version} already exists in ${changelogPath}`,
            "",
            "No changes made.",
          ].join("\n"),
          "info",
        );
        return;
      }

      // Build diff preview.
      const diff = buildChangelogDiff({
        currentContent: existingContent,
        newContent: insertResult.updated,
        version,
        changelogPath,
      });

      // --- Dry-run path (default) ---
      if (flags.dryRun) {
        setReleaseScribeStatus(ctx.ui, "drafting");
        const lines = [
          "release-scribe: changelog dry-run",
          "",
          ...diff.lines,
          "",
          "This was a dry run. No files were written.",
          "Run with --yes to apply this changelog update.",
        ];
        ctx.ui.notify(lines.join("\n"), "info");
        return;
      }

      // --- Apply path ---
      const isCi = detectCi();
      const approval = flags.yes;

      if (isCi && !approval) {
        setReleaseScribeStatus(ctx.ui, "error");
        ctx.ui.notify(
          [
            "release-scribe: error",
            "CI mode detected. Changelog write requires --yes flag.",
            `version: ${version}`,
            `path: ${changelogPath}`,
            "",
            "Pass --yes to apply without interactive confirmation.",
          ].join("\n"),
          "error",
        );
        return;
      }

      if (ctx.hasUI && !approval) {
        // Interactive confirmation via notify + status (simplified).
        // The command prints the preview and asks the user to confirm
        // by re-running with --yes.
        const lines = [
          "release-scribe: changelog requires confirmation",
          "",
          ...diff.lines,
          "",
          "To apply, re-run with --yes:",
          `  /release-scribe-changelog --yes${flags.from ? ` --from ${flags.from}` : ""}${flags.to ? ` --to ${flags.to}` : ""}`,
          "",
          "No files were written.",
        ];
        ctx.ui.notify(lines.join("\n"), "info");
        return;
      }

      // --- Write the changelog ---
      try {
        await mkdir(dirname(changelogPath), { recursive: true });
        await writeFile(changelogPath, insertResult.updated, "utf8");
      } catch (writeError) {
        setReleaseScribeStatus(ctx.ui, "error");
        ctx.ui.notify(
          [
            "release-scribe: error",
            `failed to write ${changelogPath}: ${(writeError as Error).message}`,
          ].join("\n"),
          "error",
        );
        return;
      }

      // Success.
      setReleaseScribeStatus(ctx.ui, "ready");

      const lines = [
        "release-scribe: changelog updated",
        `path: ${changelogPath}`,
        `version: ${version}`,
        `lines: ${diff.currentLines} → ${diff.newLines}`,
        `action: ${insertResult.reason}`,
      ];
      if (diff.truncated) {
        lines.push("note: diff preview was truncated");
      }
      ctx.ui.notify(lines.join("\n"), "info");
    },
  });
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/** Resolved content for the changelog entry. */
interface ResolvedContent {
  ok: true;
  version: string;
  markdown: string;
  keepAChangelog: boolean;
  from: string;
  to: string;
}

interface ResolveError {
  ok: false;
  error: string;
}

type ResolveResult = ResolvedContent | ResolveError;

/** Parse raw args into structured flags. */
function parseChangelogFlags(rawArgs: string): ChangelogFlags {
  const parsed = parseCommandArgs(rawArgs);
  const args = parsed.args;
  const flags: ChangelogFlags = {
    dryRun: true,
    yes: false,
  };

  for (let index = 0; index < args.length; index++) {
    const arg = args[index] as string;
    if (arg === "--dry-run") {
      flags.dryRun = true;
    } else if (arg === "--yes" || arg === "-y") {
      flags.yes = true;
      flags.dryRun = false;
    } else if (arg === "--output" || arg === "-o") {
      flags.output = args[index + 1];
      index++;
    } else if (arg === "--from" || arg === "-f") {
      flags.from = args[index + 1];
      index++;
    } else if (arg === "--to" || arg === "-t") {
      flags.to = args[index + 1];
      index++;
    } else if (arg === "--audience" || arg === "-a") {
      flags.audience = args[index + 1];
      index++;
    } else if (arg === "--format" || arg === "-F") {
      flags.format = args[index + 1];
      index++;
    }
  }

  return flags;
}

/**
 * Resolve the version and markdown content for the changelog entry.
 *
 * Priority:
 *   1. Latest assistant-generated draft (stored in session).
 *   2. Generate deterministic release notes from git range.
 *   3. If no commits and no draft, report error.
 */
async function resolveChangelogContent(
  repoRoot: string,
  config: import("../config/schema.ts").RsConfig,
  flags: ChangelogFlags,
  changelogPath: string,
): Promise<ResolveResult> {
  // Try latest draft first.
  const latestDraft = getLatestDraft();

  if (latestDraft?.markdown) {
    // Read existing changelog to detect Keep a Changelog style.
    const existingContent = await readChangelogOrEmpty(changelogPath);
    const keepAChangelog = existingContent ? detectChangelogStyle(existingContent) : false;

    return {
      ok: true,
      version: latestDraft.version,
      markdown: latestDraft.markdown,
      keepAChangelog,
      from: latestDraft.previousTag ?? "",
      to: latestDraft.targetRef,
    };
  }

  // No draft — generate from git range. When no tag exists, match
  // `/release-scribe-draft` initial-release behavior and use `--root..HEAD`.
  const latestTag = getLatestTag(repoRoot, config.tagPattern);
  const from = flags.from ?? latestTag ?? "--root";
  const to = flags.to ?? "HEAD";
  const initialRelease = from === "--root";

  // Validate refs. `--root` is an internal sentinel, not a git ref.
  if (!initialRelease) {
    const fromCheck = validateGitRef(from);
    if (!fromCheck.ok) {
      return { ok: false, error: `invalid --from ref: ${fromCheck.reason}` };
    }
  }
  const toCheck = validateGitRef(to);
  if (!toCheck.ok) {
    return { ok: false, error: `invalid --to ref: ${toCheck.reason}` };
  }

  // Collect commits.
  let gitCommits: GitCommit[];
  if (initialRelease) {
    const rootResult = await runCommand("git", ["rev-list", "--max-parents=0", to], {
      cwd: repoRoot,
      timeoutMs: 10_000,
    });
    if (rootResult.ok && rootResult.stdout.trim()) {
      const rootSha = rootResult.stdout.trim().split("\n")[0] as string;
      const collected = await collectCommits(repoRoot, rootSha, to, {
        maxCommits: config.output.maxCommits,
        maxBodyChars: config.output.maxCommitBodyChars,
      });
      gitCommits = collected.commits;
    } else {
      gitCommits = [];
    }
  } else {
    const collected = await collectCommits(repoRoot, from, to, {
      maxCommits: config.output.maxCommits,
      maxBodyChars: config.output.maxCommitBodyChars,
    });
    gitCommits = collected.commits;
  }

  if (gitCommits.length === 0) {
    return {
      ok: false,
      error: `No commits found in range ${from}..${to}. Nothing to put in the changelog.`,
    };
  }

  // Classify, suggest version, render.
  const changes = classifyCommits(gitCommits, { config });
  const parsedPrevious = !initialRelease ? (parseSemver(from) ?? undefined) : undefined;
  const versionSuggestion = suggestNextVersion(changes, {
    config,
    previous: parsedPrevious,
  });

  const audience = (flags.audience ?? config.defaultAudience) as any;
  const format = (flags.format ?? "keep-a-changelog") as any;
  const template = getTemplate(audience, format);

  const draft = renderDraft(changes, template, {
    version: versionSuggestion.tag,
    previousTag: !initialRelease ? from : undefined,
    targetRef: to,
    generatedAt: new Date().toISOString(),
    suggestedBump: versionSuggestion.bump,
    config,
  });

  // Detect Keep a Changelog from existing file.
  const existingContent = await readChangelogOrEmpty(changelogPath);
  const keepAChangelog = existingContent ? detectChangelogStyle(existingContent) : false;

  return {
    ok: true,
    version: versionSuggestion.tag,
    markdown: draft.markdown,
    keepAChangelog,
    from,
    to,
  };
}

/** Read a changelog file, returning empty string on missing file. */
async function readChangelogOrEmpty(path: string): Promise<string> {
  try {
    return await readFile(path, "utf8");
  } catch {
    return "";
  }
}

/** Detect whether the current process is running in CI mode. */
function detectCi(): boolean {
  const flags = [
    process.env.CI,
    process.env.GITHUB_ACTIONS,
    process.env.GITLAB_CI,
    process.env.CIRCLECI,
    process.env.BUILDKITE,
    process.env.JENKINS_URL,
    process.env.TF_BUILD,
  ];
  return flags.some((value) => typeof value === "string" && value.length > 0);
}
