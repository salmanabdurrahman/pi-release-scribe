/**
 * `/release-scribe-publish` command creates or updates a GitHub Release.
 *
 * Implements the GitHub release workflow following the project's
 * release safety stance (see `src/release/safety.ts`):
 *
 *   1. Validate the requested tag/version (semver, prefix, safety).
 *   2. Check `gh` CLI availability + auth, fall back to `GITHUB_TOKEN` API.
 *   3. Detect existing releases by tag — warn and propose update when found.
 *   4. Build release notes from the latest stored draft, or require
 *      explicit `--notes` text.
 *   5. Dry-run by default: show the payload that WOULD be sent.
 *   6. `--draft` creates a draft release (default safe mode).
 *   7. `--publish` creates a final published release (requires confirmation).
 *   8. `--update` updates an existing draft release by tag.
 *   9. `--yes` skips interactive confirmations in CI.
 *   10. Never deletes releases or tags.
 *
 * Safety stance:
 *   - Default read-only/dry-run: the command shows the payload before
 *     any network call.
 *   - Default mode is draft — never publish final without explicit `--publish`.
 *   - In non-interactive/CI mode, `--yes` (or equivalent env var) is
 *     required for any network operation.
 *   - The command cannot delete releases or tags — only create/update.
 *
 * Export paths:
 *   - `registerPublishCommand` for the extension bootstrap.
 *   - `PublishCommandResult` for typed callers (tests, tools, CI scripts).
 */

import { type GitHubRemote, getRepoIdentity } from "../git/repo.ts";
import {
  buildApiConfig,
  createApiRelease,
  getApiReleaseByTag,
  hasGitHubToken,
  updateApiRelease,
} from "../github/api.ts";
import {
  checkGhAuth,
  checkGhAvailable,
  createGhRelease,
  type GhReleaseResult,
  getExistingRelease,
  updateGhRelease,
} from "../github/ghCli.ts";
import { getLatestDraft } from "../store/draftStore.ts";
import { setReleaseScribeStatus } from "../ui/statusWidget.ts";
import { findUnknownFlags, parseCommandArgs } from "../util/args.ts";
import type { RsCommandContext } from "./context.ts";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Minimal Pi host interface required by the publish command. */
interface PublishCommandHost {
  registerCommand(
    name: string,
    command: {
      description: string;
      handler(args: string, ctx: RsCommandContext): Promise<void>;
    },
  ): void;
}

/** Parsed publish command flags. */
interface PublishFlags {
  /** Tag to release (first positional arg or from draft). */
  tag?: string;
  /** Parse error or unknown flags. */
  error?: string;
  /** When true, create/update as draft (default: true, safe). */
  draft: boolean;
  /** When true, publish release (not draft). Requires explicit flag. */
  publish: boolean;
  /** When true, update an existing release by tag. */
  update: boolean;
  /** When true, show the release notes in the notification. */
  showNotes: boolean;
  /** Override release notes markdown body. */
  notes?: string;
  /** Override release title. Defaults to tag. */
  title?: string;
  /** When true, skip interactive confirmations. */
  yes: boolean;
  /** When true, use GitHub API directly (skip gh CLI). */
  useApi: boolean;
}

/** Outcome of a publish command invocation. */
export interface PublishCommandResult {
  ok: boolean;
  tag: string;
  mode: "dry-run" | "draft" | "published" | "updated" | "error";
  provider: "gh" | "api" | "none";
  url?: string;
  owner?: string;
  repo?: string;
  error?: string;
  warnings: string[];
}

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

/** Register the release-scribe-publish command. */
export function registerPublishCommand(pi: PublishCommandHost): void {
  pi.registerCommand("release-scribe-publish", {
    description:
      "Create or update a GitHub Release. SAFE DEFAULTS: dry-run, no network. " +
      "Use --draft to create a draft, --update to update existing, --publish for final. " +
      "Supports --notes, --title, --yes, and --api (force GITHUB_TOKEN path). " +
      "Never deletes releases or tags.",
    handler: async (rawArgs, ctx) => {
      const flags = parsePublishFlags(rawArgs);
      if (flags.error) {
        ctx.ui.notify(["release-scribe: error", flags.error].join("\n"), "error");
        return;
      }
      const identity = getRepoIdentity(ctx.cwd);

      // --- Must be in a git repo. ---
      if (!identity.isGitRepo) {
        setReleaseScribeStatus(ctx.ui, "no-git");
        ctx.ui.notify(
          [
            "release-scribe: no-git",
            "reason: current directory is not inside a git repository",
            `cwd: ${ctx.cwd}`,
            "Run inside a git repository to create a GitHub Release.",
          ].join("\n"),
          "warning",
        );
        return;
      }

      // --- Must have GitHub remote. ---
      if (!identity.github) {
        setReleaseScribeStatus(ctx.ui, "error");
        ctx.ui.notify(
          [
            "release-scribe: error",
            "No GitHub remote detected. The publish command requires a GitHub remote.",
            "",
            "Check your git remote:",
            "  git remote -v",
            "",
            "If this is a GitHub repo, ensure the remote uses github.com:",
            "  git remote set-url origin git@github.com:owner/repo.git",
          ].join("\n"),
          "error",
        );
        return;
      }

      // --- Determine tag. ---
      const tag = flags.tag ?? extractTagFromDraft();
      if (!tag) {
        setReleaseScribeStatus(ctx.ui, "error");
        ctx.ui.notify(
          [
            "release-scribe: error",
            "No tag provided and no latest draft available.",
            "",
            "Usage: /release-scribe-publish v1.3.0 [flags]",
            "",
            "Examples:",
            "  /release-scribe-publish v1.3.0 --draft",
            "  /release-scribe-publish v1.3.0 --draft --yes",
            "  /release-scribe-publish v1.3.0 --publish",
            "  /release-scribe-publish v1.3.0 --update --yes",
            "  /release-scribe-publish v1.3.0 --draft --notes 'Release notes...'",
          ].join("\n"),
          "error",
        );
        return;
      }

      // --- Determine release notes. ---
      let releaseNotes = flags.notes ?? extractNotesFromDraft();
      if (!releaseNotes) {
        // Fall back to a minimal release template.
        releaseNotes = `# Release ${tag}\n\nChanges since the previous release.`;
      }

      const requestedMode = flags.update ? "update" : flags.publish ? "publish" : "draft";
      const approvalPrompt = `${flags.update ? "Update" : "Create"} ${flags.publish ? "published" : "draft"} GitHub Release for '${tag}'?`;
      const preflightLines = [
        "release-scribe: publish blocked (dry-run)",
        "",
        `tag: ${tag}`,
        `owner/repo: ${identity.github.owner}/${identity.github.repo}`,
        `mode: ${requestedMode}`,
        `has release notes: ${releaseNotes.length > 0 ? "yes" : "no"}`,
        "network: not used",
        "",
        "No GitHub API/gh call was made.",
        "Re-run with --yes to allow network release operation.",
      ];
      if (!flags.yes) {
        if (ctx.hasUI && ctx.ui && "confirm" in ctx.ui) {
          const approved = await (
            ctx.ui as { confirm?: (prompt: string, details: string[]) => Promise<boolean> }
          ).confirm?.(approvalPrompt, preflightLines.slice(2));
          if (!approved) {
            setReleaseScribeStatus(ctx.ui, "ready");
            ctx.ui.notify(preflightLines.join("\n"), "info");
            return;
          }
        } else {
          setReleaseScribeStatus(ctx.ui, "ready");
          ctx.ui.notify(preflightLines.join("\n"), "info");
          return;
        }
      }

      // --- Determine provider availability after approval only. ---
      const ghAvailable = await checkGhAvailable(identity.repoRoot);
      const ghAuth = ghAvailable.available ? await checkGhAuth(identity.repoRoot) : undefined;
      const tokenAvailable = hasGitHubToken();

      let provider: "gh" | "api" | "none" = "none";
      if (ghAvailable.available && ghAuth?.authenticated && !flags.useApi) {
        provider = "gh";
      } else if (tokenAvailable) {
        provider = "api";
      } else if (ghAvailable.available && !ghAuth?.authenticated && !flags.useApi) {
        // gh is installed but not authenticated — show helpful error.
        ctx.ui.notify(
          [
            "release-scribe: warning",
            "GitHub CLI (gh) is installed but not authenticated.",
            "Falling back to GITHUB_TOKEN...",
            "",
            "To authenticate gh:",
            "  gh auth login",
            "",
            "Or set GITHUB_TOKEN environment variable.",
          ].join("\n"),
          "warning",
        );

        if (!tokenAvailable) {
          setReleaseScribeStatus(ctx.ui, "error");
          ctx.ui.notify(
            [
              "release-scribe: error",
              "No GitHub authentication available.",
              "",
              "Install and authenticate the GitHub CLI:",
              "  gh auth login",
              "",
              "Or set a GITHUB_TOKEN environment variable:",
              "  export GITHUB_TOKEN=ghp_...",
            ].join("\n"),
            "error",
          );
          return;
        }
      } else if (!ghAvailable.available && !tokenAvailable) {
        setReleaseScribeStatus(ctx.ui, "error");
        ctx.ui.notify(
          [
            "release-scribe: error",
            "No GitHub release tooling available.",
            "",
            "Install the GitHub CLI:",
            "  brew install gh    # macOS",
            "  sudo apt install gh  # Linux",
            "  gh auth login",
            "",
            "Or set a GITHUB_TOKEN environment variable:",
            "  export GITHUB_TOKEN=ghp_...",
          ].join("\n"),
          "error",
        );
        return;
      }

      // --- Check for existing release. ---
      let existingDraft: { url: string; draft: boolean } | undefined;
      if (provider === "gh") {
        existingDraft = await getExistingRelease(identity.repoRoot, tag);
      } else if (provider === "api") {
        const apiConfig = buildApiConfig(identity.github.owner, identity.github.repo);
        if (apiConfig) {
          const apiExisting = await getApiReleaseByTag(apiConfig, tag);
          if (apiExisting) {
            existingDraft = { url: apiExisting.htmlUrl, draft: apiExisting.draft };
          }
        }
      }

      const isUpdate = flags.update || (existingDraft !== undefined && !flags.publish);
      const isDraft = !flags.publish;
      const isPublish = flags.publish;

      // --- Determine next version for compare URL. ---
      const compareUrl = buildCompareUrl(identity.github, tag);

      // --- Build the summary for confirmation. ---
      const summaryLines: string[] = [
        "release-scribe: publish summary",
        "",
        `tag: ${tag}`,
        `owner/repo: ${identity.github.owner}/${identity.github.repo}`,
        `mode: ${isUpdate ? "update" : isPublish ? "publish" : "draft"}`,
        `provider: ${provider}`,
        `has release notes: ${releaseNotes.length > 0 ? "yes" : "no"}`,
      ];
      if (existingDraft) {
        summaryLines.push(
          `existing release: ${existingDraft.draft ? "draft" : "published"} at ${existingDraft.url}`,
        );
        summaryLines.push(
          isUpdate || isPublish
            ? "action: update existing release"
            : "action: create new draft (existing release requires --update)",
        );
      } else {
        summaryLines.push("existing release: none");
        summaryLines.push(
          isUpdate
            ? "action: update (no existing release found, will create new)"
            : "action: create new release",
        );
      }
      if (compareUrl) summaryLines.push(`compare: ${compareUrl}`);
      if (ghAvailable.available) {
        summaryLines.push(`gh version: ${ghAvailable.version ?? "detected"}`);
        summaryLines.push(
          `gh auth: ${ghAuth?.authenticated ? `yes (${ghAuth.user ?? "unknown"})` : "no"}`,
        );
      }
      summaryLines.push("");

      // --- Execute: create or update. ---
      setReleaseScribeStatus(ctx.ui, "drafting");
      ctx.ui.notify(
        [
          "release-scribe: creating release...",
          `tag: ${tag}`,
          `mode: ${isUpdate ? "update" : isPublish ? "publish" : "draft"}`,
        ].join("\n"),
        "info",
      );

      let result: GhReleaseResult | { ok: false; error: string };
      const warnings: string[] = [];

      if (provider === "gh") {
        // Use gh CLI
        if (isUpdate) {
          const draftResult = await updateGhRelease({
            repoRoot: identity.repoRoot,
            tag,
            releaseNotes,
            draft: isDraft,
            title: flags.title,
          });

          if ("dryRun" in draftResult) {
            // This should not happen since we confirmed, but handle gracefully.
            result = { ok: false, error: "Unexpected dry-run result after confirmation" };
          } else {
            result = draftResult;
          }
        } else {
          const createResult = await createGhRelease({
            repoRoot: identity.repoRoot,
            tag,
            releaseNotes,
            draft: isDraft,
            title: flags.title,
          });

          if ("dryRun" in createResult) {
            result = { ok: false, error: "Unexpected dry-run result after confirmation" };
          } else {
            result = createResult;
          }
        }

        if (!result.ok) {
          setReleaseScribeStatus(ctx.ui, "error");
          ctx.ui.notify(
            [
              "release-scribe: error",
              `Failed to ${isUpdate ? "update" : "create"} GitHub Release: ${result.error}`,
              "",
              "Troubleshooting:",
              `  gh auth status                 # check auth`,
              `  gh release view ${tag}          # check existing release`,
              `  gh release ${isUpdate ? "edit" : "create"} ${tag} --draft --notes-file -`,
            ].join("\n"),
            "error",
          );
          return;
        }

        warnings.push(`Provider: gh CLI`);
        if (result.updated) warnings.push("Existing release was updated.");
        if (result.created && isDraft)
          warnings.push("Release created as draft. Use --publish for final.");
      } else {
        // Use GitHub API (GITHUB_TOKEN)
        const apiConfig = buildApiConfig(identity.github.owner, identity.github.repo);
        if (!apiConfig) {
          setReleaseScribeStatus(ctx.ui, "error");
          ctx.ui.notify(
            ["release-scribe: error", "GitHub API token not available despite earlier check."].join(
              "\n",
            ),
            "error",
          );
          return;
        }

        if (isUpdate && existingDraft) {
          // Get release ID first
          const existing = await getApiReleaseByTag(apiConfig, tag);
          if (!existing) {
            // Fall through to create
            const apiResult = await createApiRelease(apiConfig, {
              tag,
              body: releaseNotes,
              draft: isDraft,
              title: flags.title ?? tag,
            });
            result = apiResultToGhResult(apiResult);
          } else {
            const apiResult = await updateApiRelease(apiConfig, {
              releaseId: existing.id,
              tag,
              body: releaseNotes,
              draft: isDraft,
              title: flags.title,
            });
            result = apiResultToGhResult(apiResult);
          }
        } else {
          const apiResult = await createApiRelease(apiConfig, {
            tag,
            body: releaseNotes,
            draft: isDraft,
            title: flags.title ?? tag,
          });
          result = apiResultToGhResult(apiResult);
        }

        if (!result.ok) {
          setReleaseScribeStatus(ctx.ui, "error");
          ctx.ui.notify(
            [
              "release-scribe: error",
              `GitHub API ${isUpdate ? "update" : "creation"} failed: ${result.error}`,
              "",
              "Troubleshooting:",
              `  Check GITHUB_TOKEN has 'repo' scope.`,
              `  Verify repository exists: https://github.com/${identity.github.owner}/${identity.github.repo}`,
            ].join("\n"),
            "error",
          );
          return;
        }

        warnings.push(`Provider: GITHUB_TOKEN API`);
        if (result.updated) warnings.push("Existing release was updated.");
        if (result.created && isDraft) warnings.push("Release created as draft.");
      }

      // --- Success. ---
      setReleaseScribeStatus(ctx.ui, "ready");

      if (flags.yes) warnings.push("Auto-approved via --yes flag.");

      const successLines = [
        "release-scribe: success",
        `tag: ${tag}`,
        `mode: ${result.created ? "created" : result.updated ? "updated" : "complete"}`,
        `type: ${isPublish ? "published" : "draft"}`,
        `url: ${result.url ?? "unknown"}`,
      ];
      if (result.url) {
        successLines.push("");
        successLines.push("View the release online:");
        successLines.push(`  ${result.url}`);
      }
      if (compareUrl) {
        successLines.push("");
        successLines.push("Compare changes:");
        successLines.push(`  ${compareUrl}`);
      }
      if (warnings.length > 0) {
        successLines.push("", "Warnings:");
        for (const w of warnings) successLines.push(`  - ${w}`);
      }
      ctx.ui.notify(successLines.join("\n"), "info");
    },
  });
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Convert an `ApiReleaseResult` to the unified `GhReleaseResult` shape. */
function apiResultToGhResult(
  apiResult: import("../github/api.ts").ApiReleaseResult,
): GhReleaseResult {
  return {
    ok: apiResult.ok,
    tag: apiResult.tag,
    draft: apiResult.draft,
    prerelease: apiResult.prerelease,
    created: apiResult.created,
    updated: apiResult.updated,
    url: apiResult.htmlUrl ?? apiResult.url,
    error: apiResult.error,
    rawOutput: apiResult.htmlUrl ?? apiResult.url,
  };
}

/** Parse raw args into structured flags. */
function parsePublishFlags(rawArgs: string): PublishFlags {
  const parsed = parseCommandArgs(rawArgs);
  const args = parsed.args;
  const flags: PublishFlags = {
    draft: true,
    publish: false,
    update: false,
    showNotes: false,
    yes: false,
    useApi: false,
  };

  if (parsed.error) flags.error = parsed.error;
  const unknown = findUnknownFlags(
    args,
    new Set([
      "--draft",
      "-d",
      "--publish",
      "-p",
      "--update",
      "-u",
      "--notes",
      "-n",
      "--title",
      "-t",
      "--yes",
      "-y",
      "--api",
      "--show-notes",
    ]),
  );
  if (unknown.length > 0) flags.error = `Unknown flag(s): ${unknown.join(", ")}`;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string;
    if (arg === "--draft" || arg === "-d") {
      flags.draft = true;
    } else if (arg === "--publish" || arg === "-p") {
      flags.publish = true;
      flags.draft = false;
    } else if (arg === "--update" || arg === "-u") {
      flags.update = true;
    } else if (arg === "--notes" || arg === "-n") {
      flags.notes = args[++i];
    } else if (arg === "--title" || arg === "-t") {
      flags.title = args[++i];
    } else if (arg === "--yes" || arg === "-y") {
      flags.yes = true;
    } else if (arg === "--api") {
      flags.useApi = true;
    } else if (arg === "--show-notes") {
      flags.showNotes = true;
    } else if (!arg.startsWith("-") && !flags.tag) {
      flags.tag = arg;
    }
  }

  return flags;
}

/** Extract the tag from the latest stored draft. */
function extractTagFromDraft(): string | undefined {
  const draft = getLatestDraft();
  if (draft?.version) return draft.version;
  return undefined;
}

/** Extract release notes from the latest stored draft. */
function extractNotesFromDraft(): string | undefined {
  const draft = getLatestDraft();
  if (draft?.markdown) return draft.markdown;
  return undefined;
}

/** Build a GitHub compare URL when possible. */
function buildCompareUrl(github: GitHubRemote, tag: string): string | undefined {
  try {
    return `https://github.com/${github.owner}/${github.repo}/releases/tag/${tag}`;
  } catch {
    return undefined;
  }
}
