/**
 * LLM tool registration for release-scribe.
 *
 * Fase 8.1 establishes the central tool registrar. All tools use TypeBox
 * schemas for parameter validation and share a bounded text-result helper
 * so no tool can leak more than 50 KB of output. Non-mutating tools
 * (fase 8.2) are safe by default; mutating tools (fase 8.3) default to
 * dry-run and require explicit `apply`, `publish`, or `push` flags.
 *
 * Each tool includes:
 *   - `name`: snake_case identifier the LLM calls.
 *   - `label`: short UI label for tool listings.
 *   - `description`: what the tool does (shown to the LLM).
 *   - `promptSnippet`: one-line invocation cue.
 *   - `promptGuidelines`: list of when-to-use rules for the system prompt.
 *   - `parameters`: TypeBox schema.
 *   - `execute`: async handler returning `ToolResult`.
 *
 * Tools follow the same pattern as `pi-code-review-graph`'s tool
 * registration (see `../pi-code-review-graph/src/tools/register.ts`).
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { Type } from "typebox";
import type { RsCommandContext } from "../commands/context.ts";
import { buildReleaseScribeStatus } from "../commands/status.ts";
import { loadConfig } from "../config/load.ts";
import type { RsConfig } from "../config/schema.ts";
import { collectCommits, type GitCommit } from "../git/commits.ts";
import { getRepoIdentity } from "../git/repo.ts";
import { getLatestTag } from "../git/tags.ts";
import { classifyCommits } from "../release/classifier.ts";
import { buildReleaseContext } from "../release/context.ts";
import { resolveRepoBoundPath, validateSemverTag } from "../release/safety.ts";
import { parseSemver, suggestNextVersion } from "../release/version.ts";

/** Shared context type for all release-scribe tools. */
export interface RsToolContext extends RsCommandContext {}

/** Tool result shape matching Pi's expected return type. */
export interface ToolResult {
  content: Array<{ type: "text"; text: string }>;
  details: Record<string, unknown>;
}

/** Generic tool definition with typed parameters. */
export interface ToolDefinition<TParams extends Record<string, unknown>> {
  name: string;
  label: string;
  description: string;
  promptSnippet: string;
  promptGuidelines: string[];
  parameters: unknown;
  execute(
    toolCallId: string,
    params: TParams,
    signal: AbortSignal | undefined,
    onUpdate: ((update: Partial<ToolResult>) => void) | undefined,
    ctx: RsToolContext,
  ): Promise<ToolResult>;
}

// ---------------------------------------------------------------------------
// Registration entry point
// ---------------------------------------------------------------------------

/** Register all release-scribe LLM tools. */
export function registerReleaseScribeTools(pi: {
  registerTool?<T extends Record<string, unknown>>(tool: ToolDefinition<T>): void;
}): void {
  if (!pi.registerTool) return;

  // --- Read-only tools (fase 8.2) ---
  pi.registerTool(collectCommitsTool());
  pi.registerTool(classifyCommitsTool());
  pi.registerTool(suggestVersionTool());
  pi.registerTool(generateNotesContextTool());
  pi.registerTool(statsTool());

  // --- Mutating tools (fase 8.3) ---
  pi.registerTool(updateChangelogTool());
  pi.registerTool(githubReleaseTool());
}

// ---------------------------------------------------------------------------
// MAX_TOOL_CHARS — bounded output ceiling
// ---------------------------------------------------------------------------

/** Hard ceiling for tool text output, matching Pi's 50 KB limit. */
export const MAX_TOOL_CHARS = 50_000;

/** Build a bounded `ToolResult` from any serializable value. */
export function textResult(value: unknown, details: Record<string, unknown> = {}): ToolResult {
  const raw = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  const text = raw.length > MAX_TOOL_CHARS ? `${raw.slice(0, MAX_TOOL_CHARS)}\n[truncated]` : raw;
  return {
    content: [{ type: "text", text }],
    details: { ...details, truncated: raw.length > MAX_TOOL_CHARS },
  };
}

/** Build a text result for an error path. */
let fileMutationQueue: Promise<unknown> = Promise.resolve();

async function withFileMutationQueue<T>(fn: () => Promise<T>): Promise<T> {
  const previous = fileMutationQueue;
  let release!: () => void;
  fileMutationQueue = new Promise<void>((resolveQueue) => {
    release = resolveQueue;
  });
  await previous.catch(() => undefined);
  try {
    return await fn();
  } finally {
    release();
  }
}

export function errorResult(error: string, details: Record<string, unknown> = {}): ToolResult {
  return {
    content: [{ type: "text", text: `${error}` }],
    details: { ...details, error },
  };
}

// ---------------------------------------------------------------------------
// Helper: load config + repo identity for tool context
// ---------------------------------------------------------------------------

interface ToolRepoContext {
  repoRoot: string;
  config: RsConfig;
}

async function loadToolContext(ctx: RsToolContext): Promise<ToolRepoContext> {
  const identity = getRepoIdentity(ctx.cwd);
  if (!identity.isGitRepo) {
    throw new Error("Not inside a git repository. Run release-scribe from a git repo.");
  }
  const loaded = await loadConfig(identity.repoRoot);
  return { repoRoot: identity.repoRoot, config: loaded.config };
}

// ---------------------------------------------------------------------------
// Tool definitions
// ---------------------------------------------------------------------------

/**
 * 8.2.1 — release_scribe_collect_commits
 *
 * Collect commits from a git range with bounded metadata. The LLM uses this
 * to inspect what changed without running git commands directly.
 */
function collectCommitsTool(): ToolDefinition<{
  from: string;
  to?: string;
  maxCommits?: number;
}> {
  return {
    name: "release_scribe_collect_commits",
    label: "Collect Commits",
    description:
      "Collect commits from a git range (from..to) with bounded metadata. " +
      "Returns a list of commits with sha, subject, author, date, and refs. " +
      "Supports initial-release mode with --root as the from value. Bounded to maxCommits.",
    promptSnippet:
      "Collect commits from a git range with bounded metadata. Use --root as from for initial release.",
    promptGuidelines: [
      "Use release_scribe_collect_commits when the LLM needs to inspect commit history without direct git access.",
      "Set from to the previous tag (or --root for initial release) and to to HEAD by default.",
    ],
    parameters: Type.Object({
      from: Type.String({
        description:
          "Start ref for the commit range (tag, branch, SHA, or --root for initial release)",
      }),
      to: Type.Optional(Type.String({ description: "End ref (default HEAD)", default: "HEAD" })),
      maxCommits: Type.Optional(
        Type.Number({ description: "Max commits to collect (default config value)", default: 500 }),
      ),
    }),
    execute: async (_id, params, _signal, onUpdate, ctx) => {
      try {
        onUpdate?.({ content: [{ type: "text", text: "Collecting commits..." }] });
        const { repoRoot, config } = await loadToolContext(ctx);
        const to = params.to ?? "HEAD";
        const maxCommits = params.maxCommits ?? config.output.maxCommits;

        let result: Awaited<ReturnType<typeof collectCommits>>;
        if (params.from === "--root") {
          // Initial release mode — collect all commits reachable from HEAD.
          const { runCommand } = await import("../util/exec.ts");
          const rootResult = await runCommand("git", ["rev-list", "--max-parents=0", to], {
            cwd: repoRoot,
            timeoutMs: 10_000,
          });
          if (!rootResult.ok || !rootResult.stdout.trim()) {
            return textResult({ commits: [], truncated: false, returned: 0 });
          }
          const rootSha = rootResult.stdout.trim().split("\n")[0];
          if (!rootSha) {
            return textResult({ commits: [], truncated: false, returned: 0 });
          }
          result = await collectCommits(repoRoot, rootSha, to, {
            maxCommits,
            maxBodyChars: config.output.maxCommitBodyChars,
          });
        } else {
          result = await collectCommits(repoRoot, params.from, to, {
            maxCommits,
            maxBodyChars: config.output.maxCommitBodyChars,
          });
        }

        return textResult(
          {
            from: params.from,
            to,
            commits: result.commits.map((c) => ({
              sha: c.sha,
              shortSha: c.shortSha,
              subject: c.subject,
              body: c.body?.slice(0, 500),
              authorName: c.authorName,
              date: c.date,
              prRefs: c.prRefs,
              issueRefs: c.issueRefs,
              isMergeCommit: c.isMergeCommit,
              isSquashCommit: c.isSquashCommit,
            })),
            returned: result.returned,
            truncated: result.truncated,
          },
          { returned: result.returned, truncated: result.truncated },
        );
      } catch (err) {
        return errorResult(`collect_commits failed: ${(err as Error).message}`);
      }
    },
  };
}

/**
 * 8.2.2 — release_scribe_classify_commits
 *
 * Classify commits into release categories. The tool can accept inline
 * commits as a JSON string or use a git range to collect + classify.
 */
function classifyCommitsTool(): ToolDefinition<{
  from?: string;
  to?: string;
  commits?: string;
}> {
  return {
    name: "release_scribe_classify_commits",
    label: "Classify Commits",
    description:
      "Classify commits into release categories (features, fixes, breaking, maintenance, etc.). " +
      "Provide either a git range (from/to) to collect+classify, or pass a JSON array of commit " +
      "subjects as the 'commits' parameter for inline classification. " +
      "Returns each commit with its category, audience, confidence, and reason.",
    promptSnippet: "Classify commits into release categories for release note generation.",
    promptGuidelines: [
      "Use release_scribe_classify_commits to understand what kind of changes exist in a range.",
      "Pass commits directly when you already have them collected, or use from/to to let the tool collect them.",
    ],
    parameters: Type.Object({
      from: Type.Optional(
        Type.String({ description: "Start ref for the commit range (when collecting from git)" }),
      ),
      to: Type.Optional(
        Type.String({ description: "End ref (default HEAD, when collecting from git)" }),
      ),
      commits: Type.Optional(
        Type.String({
          description:
            "JSON array of commit objects with {subject, body?} fields for inline classification. " +
            'Example: [{"subject":"feat: add login"}]',
        }),
      ),
    }),
    execute: async (_id, params, _signal, onUpdate, ctx) => {
      try {
        const { repoRoot, config } = await loadToolContext(ctx);

        let gitCommits: GitCommit[];

        if (params.commits) {
          // Parse inline commits
          try {
            const parsed = JSON.parse(params.commits);
            if (!Array.isArray(parsed)) throw new Error("commits must be a JSON array");
            gitCommits = parsed.map((item: Record<string, unknown>, index: number) => ({
              sha: String(item.sha ?? `inline-${index}`),
              shortSha: String(item.shortSha ?? `inline-${index}`).slice(0, 7),
              subject: String(item.subject ?? ""),
              body: item.body ? String(item.body) : undefined,
              authorName: String(item.authorName ?? "unknown"),
              authorEmail: item.authorEmail ? String(item.authorEmail) : undefined,
              date: String(item.date ?? new Date().toISOString()),
              issueRefs: [],
              prRefs: [],
              isMergeCommit: false,
              isSquashCommit: false,
            }));
          } catch (parseErr) {
            return errorResult(`Invalid commits JSON: ${(parseErr as Error).message}`);
          }
        } else if (params.from) {
          // Collect from git range
          onUpdate?.({
            content: [{ type: "text", text: "Collecting and classifying commits..." }],
          });
          const to = params.to ?? "HEAD";
          const collected = await collectCommits(repoRoot, params.from, to, {
            maxCommits: config.output.maxCommits,
            maxBodyChars: config.output.maxCommitBodyChars,
          });
          gitCommits = collected.commits;
        } else {
          // Auto-detect range: latest tag to HEAD
          onUpdate?.({
            content: [{ type: "text", text: "Detecting range and classifying commits..." }],
          });
          const latestTag = getLatestTag(repoRoot, config.tagPattern);
          const from = latestTag ?? "--root";
          const to = "HEAD";

          if (from === "--root") {
            // Collect all commits from root
            const { runCommand } = await import("../util/exec.ts");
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
        }

        const changes = classifyCommits(gitCommits, { config });

        return textResult(
          {
            total: changes.length,
            changes: changes.map((c) => ({
              shortSha: c.commit.shortSha,
              subject: c.commit.subject,
              category: c.category,
              audience: c.audience,
              confidence: c.confidence,
              reason: c.reason,
              breaking: c.commit.breaking,
              scope: c.commit.scope,
            })),
          },
          { total: changes.length },
        );
      } catch (err) {
        return errorResult(`classify_commits failed: ${(err as Error).message}`);
      }
    },
  };
}

/**
 * 8.2.3 — release_scribe_suggest_version
 *
 * Recommend the next semver version from classified changes.
 */
function suggestVersionTool(): ToolDefinition<{
  changes?: string;
  from?: string;
  to?: string;
}> {
  return {
    name: "release_scribe_suggest_version",
    label: "Suggest Version",
    description:
      "Recommend the next semver version (major/minor/patch/none) based on " +
      "classified commits. Provide a JSON array of classified changes, " +
      "or use from/to to collect+classify first. Returns the suggested " +
      "bump, version string, and tag.",
    promptSnippet: "Suggest the next semver version based on classified commits.",
    promptGuidelines: [
      "Use release_scribe_suggest_version to determine the next release version.",
      "Provide classified changes directly or let the tool collect+classify from a git range.",
    ],
    parameters: Type.Object({
      changes: Type.Optional(
        Type.String({
          description:
            "JSON array of classified changes with {category, subject} fields. " +
            'Example: [{"category":"features","commit":{"subject":"feat: add login"}}]',
        }),
      ),
      from: Type.Optional(
        Type.String({ description: "Start ref for the commit range (when collecting from git)" }),
      ),
      to: Type.Optional(
        Type.String({ description: "End ref (default HEAD, when collecting from git)" }),
      ),
    }),
    execute: async (_id, params, _signal, _onUpdate, ctx) => {
      try {
        const { repoRoot, config } = await loadToolContext(ctx);

        // Determine the previous version (latest tag) for bump base
        const latestTag = getLatestTag(repoRoot, config.tagPattern);
        const previous = latestTag ? parseSemver(latestTag) : undefined;

        if (params.changes) {
          // Parse inline classified changes
          try {
            const parsed = JSON.parse(params.changes);
            if (!Array.isArray(parsed)) throw new Error("changes must be a JSON array");
            const { classifyCommit } = await import("../release/classifier.ts");
            const classified = parsed.map((item: Record<string, unknown>) => {
              // Reconstruct a ClassifiedChange from the inline data
              return classifyCommit(
                {
                  sha: String(item.sha ?? "inline"),
                  shortSha: String(item.shortSha ?? "inline"),
                  subject: String(
                    item.subject ??
                      (item.commit as Record<string, unknown> | undefined)?.subject ??
                      item.commit ??
                      "",
                  ),
                  body: item.body ? String(item.body) : undefined,
                  authorName: String(item.authorName ?? "unknown"),
                  date: String(item.date ?? new Date().toISOString()),
                  issueRefs: [],
                  prRefs: [],
                  isMergeCommit: false,
                  isSquashCommit: false,
                },
                { config },
              );
            });
            const suggestion = suggestNextVersion(classified, { config, previous });
            return textResult(suggestion, {
              bump: suggestion.bump,
              version: suggestion.version,
              tag: suggestion.tag,
            });
          } catch (parseErr) {
            return errorResult(`Invalid changes JSON: ${(parseErr as Error).message}`);
          }
        }

        // Collect + classify from range
        _onUpdate?.({ content: [{ type: "text", text: "Collecting and analyzing commits..." }] });
        const from = params.from ?? latestTag ?? "--root";
        const to = params.to ?? "HEAD";
        let gitCommits: GitCommit[];

        if (from === "--root") {
          const { runCommand } = await import("../util/exec.ts");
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

        const changes = classifyCommits(gitCommits, { config });
        const suggestion = suggestNextVersion(changes, { config, previous });

        return textResult(
          {
            bump: suggestion.bump,
            version: suggestion.version,
            tag: suggestion.tag,
            initialRelease: suggestion.initialRelease,
            reason: suggestion.reason,
          },
          {
            bump: suggestion.bump,
            version: suggestion.version,
            tag: suggestion.tag,
            initialRelease: suggestion.initialRelease,
          },
        );
      } catch (err) {
        return errorResult(`suggest_version failed: ${(err as Error).message}`);
      }
    },
  };
}

/**
 * 8.2.4 — release_scribe_generate_notes_context
 *
 * Build the full release context payload that feeds the LLM prompt.
 */
function generateNotesContextTool(): ToolDefinition<{
  from?: string;
  to?: string;
  version?: string;
  audience?: string;
  format?: string;
}> {
  return {
    name: "release_scribe_generate_notes_context",
    label: "Generate Notes Context",
    description:
      "Build a structured release context payload for LLM-based release note " +
      "generation. Includes classified commits, version suggestion, and " +
      "metadata. Use before asking the LLM to write release notes.",
    promptSnippet: "Build structured release context for LLM-based release note generation.",
    promptGuidelines: [
      "Use release_scribe_generate_notes_context before generating release notes to produce the structured input.",
      "Pass from/to for a specific range, or omit for auto-detect (latest tag to HEAD).",
    ],
    parameters: Type.Object({
      from: Type.Optional(
        Type.String({ description: "Start ref (tag/branch/SHA, default: latest tag)" }),
      ),
      to: Type.Optional(Type.String({ description: "End ref (default HEAD)", default: "HEAD" })),
      version: Type.Optional(Type.String({ description: "Override the suggested version tag" })),
      audience: Type.Optional(
        Type.String({
          description: "Release notes audience: developer|client|internal|executive",
          default: "developer",
        }),
      ),
      format: Type.Optional(
        Type.String({
          description: "Release notes format: markdown|github|keep-a-changelog|slack|json",
          default: "github",
        }),
      ),
    }),
    execute: async (_id, params, _signal, onUpdate, ctx) => {
      try {
        onUpdate?.({ content: [{ type: "text", text: "Building release context..." }] });
        const { repoRoot, config } = await loadToolContext(ctx);
        const identity = getRepoIdentity(ctx.cwd);

        const latestTag = getLatestTag(repoRoot, config.tagPattern);
        const from = params.from ?? latestTag;
        const to = params.to ?? "HEAD";

        if (!from) {
          return errorResult(
            "No tag found and no --from provided. Use --root or an explicit --from ref.",
          );
        }

        let gitCommits: GitCommit[];
        let previousTag: string | undefined;
        let compareUrl: string | undefined;

        if (from === "--root" || from === latestTag) {
          previousTag = latestTag;
        } else {
          previousTag = from;
        }

        if (from === "--root") {
          const { runCommand } = await import("../util/exec.ts");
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
          return textResult({
            meta: { from, to },
            summary: "No commits found in the specified range.",
            changes: [],
            warnings: ["Empty commit range — nothing to release."],
          });
        }

        const changes = classifyCommits(gitCommits, { config });
        const parsedPrevious = previousTag ? parseSemver(previousTag) : undefined;
        const versionSuggestion = suggestNextVersion(changes, {
          config,
          previous: parsedPrevious,
        });
        const version = params.version ?? versionSuggestion.tag;
        const audience = (params.audience ?? config.defaultAudience) as any;
        const format = (params.format ?? config.defaultFormat) as any;

        if (identity.github && previousTag && from !== "--root") {
          compareUrl = `https://github.com/${identity.github.owner}/${identity.github.repo}/compare/${previousTag}...${to}`;
        }

        const context = buildReleaseContext({
          changes,
          version,
          previousTag,
          targetRef: to,
          generatedAt: new Date().toISOString(),
          suggestedBump: versionSuggestion.bump,
          audience,
          format,
          compareUrl,
          repoPath: repoRoot,
          config,
        });

        return textResult(
          {
            meta: context.payload.meta,
            summary: context.payload.summary,
            changes: context.payload.changes,
            hiddenCount: context.payload.hiddenCount,
            warnings: context.payload.warnings,
            versionSuggestion: {
              bump: versionSuggestion.bump,
              version: versionSuggestion.version,
              tag: versionSuggestion.tag,
              reason: versionSuggestion.reason,
            },
          },
          {
            hiddenCount: context.payload.hiddenCount,
            truncated: context.truncated,
            totalChanges: gitCommits.length,
          },
        );
      } catch (err) {
        return errorResult(`generate_notes_context failed: ${(err as Error).message}`);
      }
    },
  };
}

/**
 * 8.2.5 — release_scribe_stats
 *
 * Health check for the current repo — mirrors /release-scribe-status.
 */
function statsTool(): ToolDefinition<Record<string, never>> {
  return {
    name: "release_scribe_stats",
    label: "Release Scribe Stats",
    description:
      "Show release-scribe health snapshot: repo state, latest tag, commit count, " +
      "working tree state, config status, GitHub remote detection, and gh CLI auth.",
    promptSnippet: "Check release-scribe health and configuration status for the current repo.",
    promptGuidelines: [
      "Use release_scribe_stats before other release tools to verify the repo is ready.",
      "Check stats when a release command reports an unexpected error.",
    ],
    parameters: Type.Object({}),
    execute: async (_id, _params, _signal, onUpdate, ctx) => {
      try {
        onUpdate?.({ content: [{ type: "text", text: "Checking release-scribe status..." }] });
        const status = await buildReleaseScribeStatus(ctx);
        return textResult(status, { state: status.state });
      } catch (err) {
        return errorResult(`stats failed: ${(err as Error).message}`);
      }
    },
  };
}

// ---------------------------------------------------------------------------
// 8.3 — Mutating tools (dry-run default)
// ---------------------------------------------------------------------------

/**
 * 8.3.1 — release_scribe_update_changelog
 *
 * Preview/update `CHANGELOG.md` with a new version section. Dry-run by
 * default. Requires `apply: true` to write.
 */
function updateChangelogTool(): ToolDefinition<{
  version: string;
  markdown: string;
  changelogPath?: string;
  apply?: boolean;
}> {
  return {
    name: "release_scribe_update_changelog",
    label: "Update Changelog",
    description:
      "Preview or update CHANGELOG.md with a new version section. " +
      "DRY-RUN by default (no file written). Set apply: true to actually write. " +
      "Inserts the new version section at the top, below the main heading. " +
      "Detects Keep a Changelog style headings when present.",
    promptSnippet: "Preview or update CHANGELOG.md. Dry-run by default; set apply: true to write.",
    promptGuidelines: [
      "Use release_scribe_update_changelog to preview changelog changes before writing.",
      "Always inspect the dry-run output before setting apply: true.",
      "The tool inserts the version section at the top of the changelog.",
    ],
    parameters: Type.Object({
      version: Type.String({ description: "Version heading to insert (e.g. v1.3.0)" }),
      markdown: Type.String({
        description:
          "Markdown section to insert under the version heading. " +
          "Should include the full release notes content for this version.",
      }),
      changelogPath: Type.Optional(
        Type.String({
          description: "Override changelog path (default: CHANGELOG.md in repo root)",
        }),
      ),
      apply: Type.Optional(
        Type.Boolean({
          description: "When true, write the changelog to disk. Default false (dry-run).",
          default: false,
        }),
      ),
    }),
    execute: async (_id, params, _signal, _onUpdate, ctx) => {
      try {
        const { repoRoot, config } = await loadToolContext(ctx);
        const changelogPath = params.changelogPath ?? config.changelogPath;
        const pathCheck = resolveRepoBoundPath(repoRoot, changelogPath);
        if (!pathCheck.ok || !pathCheck.path) {
          return errorResult(`update_changelog blocked: ${pathCheck.reason}`, {
            path: changelogPath,
            blocked: true,
          });
        }
        const fullPath = pathCheck.path;
        const isDryRun = params.apply !== true;

        // Read existing changelog
        let existing = "";
        let fileExists = false;
        try {
          existing = await readFile(fullPath, "utf8");
          fileExists = true;
        } catch {
          // File doesn't exist — we'll create it
        }

        // Build new content
        let updated: string;
        if (!fileExists || !existing.trim()) {
          // New changelog — create with header
          updated = `# Changelog\n\n## ${params.version}\n\n${params.markdown.trim()}\n`;
        } else {
          // Insert after the first heading (usually # Changelog)
          const lines = existing.split("\n");
          const insertIndex = findInsertIndex(lines);
          const before = lines.slice(0, insertIndex).join("\n");
          const after = lines.slice(insertIndex).join("\n");
          const newSection = `\n## ${params.version}\n\n${params.markdown.trim()}\n`;
          updated = before + newSection + after;
        }

        if (isDryRun) {
          // Show diff preview
          const diffLines: string[] = [];
          if (fileExists) {
            diffLines.push("--- dry-run: changelog update preview ---");
            diffLines.push(`Path: ${fullPath}`);
            diffLines.push(`Version: ${params.version}`);
            diffLines.push(
              `Insert after line ${findInsertIndex(existing.split("\n")) + 1} of ${existing.split("\n").length}`,
            );
            diffLines.push("");
            diffLines.push("--- new section ---");
            diffLines.push(`## ${params.version}`);
            diffLines.push("");
            diffLines.push(params.markdown.trim());
            diffLines.push("");
            diffLines.push("--- end preview ---");
            diffLines.push("");
            diffLines.push("Set apply: true to write this changelog.");
          } else {
            diffLines.push("--- dry-run: creating new changelog ---");
            diffLines.push(`Path: ${fullPath}`);
            diffLines.push(`Version: ${params.version}`);
            diffLines.push("");
            diffLines.push("# Changelog");
            diffLines.push("");
            diffLines.push(`## ${params.version}`);
            diffLines.push("");
            diffLines.push(params.markdown.trim());
            diffLines.push("");
            diffLines.push("--- end preview ---");
            diffLines.push("");
            diffLines.push("Set apply: true to create this changelog.");
          }
          return textResult(diffLines.join("\n"), {
            dryRun: true,
            version: params.version,
            path: fullPath,
            fileExists,
            applyRequired: true,
          });
        }

        if (ctx.hasUI && ctx.ui && "confirm" in ctx.ui) {
          const confirmed = await (
            ctx.ui as { confirm?: (prompt: string, details: string[]) => Promise<boolean> }
          ).confirm?.("Apply changelog update?", [
            `path: ${fullPath}`,
            `version: ${params.version}`,
          ]);
          if (!confirmed) {
            return errorResult("update_changelog blocked: UI confirmation denied", {
              blocked: true,
              dryRun: false,
              path: fullPath,
            });
          }
        }

        // Write changelog under queue to avoid parallel file mutations.
        await withFileMutationQueue(async () => {
          await mkdir(dirname(fullPath), { recursive: true });
          await writeFile(fullPath, updated, "utf8");
        });

        const stats = {
          ok: true,
          path: fullPath,
          version: params.version,
          fileCreated: !fileExists,
          previousLines: fileExists ? existing.split("\n").length : 0,
          newLines: updated.split("\n").length,
        };

        return textResult(stats, stats);
      } catch (err) {
        return errorResult(`update_changelog failed: ${(err as Error).message}`);
      }
    },
  };
}

/**
 * Find the index where a new version section should be inserted.
 * Looks for the first blank line after the first H1 heading, or the
 * end of the first paragraph.
 */
function findInsertIndex(lines: string[]): number {
  let foundH1 = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (!foundH1 && line.startsWith("# ")) {
      foundH1 = true;
      continue;
    }
    if (foundH1 && line.trim() === "") {
      return i + 1;
    }
  }
  // Fallback: end of file
  return lines.length;
}

/**
 * 8.3.2 — release_scribe_github_release
 *
 * Create/update a GitHub Release (draft by default). Requires explicit
 * publish flag for final release. Dry-run by default.
 */
function githubReleaseTool(): ToolDefinition<{
  tag: string;
  releaseNotes: string;
  draft?: boolean;
  publish?: boolean;
  update?: boolean;
  approve?: boolean;
}> {
  return {
    name: "release_scribe_github_release",
    label: "GitHub Release",
    description:
      "Create or update a GitHub Release. SAFE DEFAULTS: creates a draft release, " +
      "never publishes without explicit publish: true flag. Use this tool after " +
      "release notes are finalized. Requires gh CLI or GITHUB_TOKEN.",
    promptSnippet:
      "Create or update a GitHub Release. Draft by default. Set publish: true for final release.",
    promptGuidelines: [
      "Use release_scribe_github_release only after release notes are finalized and reviewed.",
      "Default is draft — always safe to inspect. Never set publish: true without confirmation.",
      "Use update: true to update an existing draft release by tag.",
      "The tool will fail clearly if gh is not available or not authenticated.",
    ],
    parameters: Type.Object({
      tag: Type.String({ description: "Git tag for the release (e.g. v1.3.0)" }),
      releaseNotes: Type.String({
        description: "Markdown release notes body for the GitHub Release",
      }),
      draft: Type.Optional(
        Type.Boolean({
          description: "Create as a draft release (default: true, safe)",
          default: true,
        }),
      ),
      publish: Type.Optional(
        Type.Boolean({
          description:
            "Publish the release instead of draft. Requires explicit true. " +
            "Ignored when update is true and the release is already published.",
          default: false,
        }),
      ),
      update: Type.Optional(
        Type.Boolean({
          description: "Update an existing release by tag instead of creating a new one",
          default: false,
        }),
      ),
      approve: Type.Optional(
        Type.Boolean({
          description: "Required with publish/update network operations. Default false.",
          default: false,
        }),
      ),
    }),
    execute: async (_id, params, _signal, onUpdate, ctx) => {
      try {
        const { repoRoot } = await loadToolContext(ctx);
        const tagCheck = validateSemverTag(params.tag, { prefix: "v", allowPrerelease: true });
        if (!tagCheck.ok) {
          return errorResult(`github_release blocked: invalid tag: ${tagCheck.reason}`, {
            blocked: true,
            tag: params.tag,
          });
        }
        const isDraft = params.draft !== false;
        const isPublish = params.publish === true;
        const isUpdate = params.update === true;

        // Default safe mode: when neither publish nor update is explicitly
        // requested, show a dry-run preview regardless of the draft flag.
        // This prevents accidental gh calls due to parameter defaults alone.
        if (!isPublish && !isUpdate) {
          const previewLines = [
            "--- dry-run: GitHub Release preview ---",
            `Tag: ${params.tag}`,
            `Mode: create new draft`,
            `Type: ${isDraft ? "draft" : "published (requires publish: true)"}`,
            "",
            "--- release notes preview (first 2000 characters) ---",
            params.releaseNotes.slice(0, 2000),
            params.releaseNotes.length > 2000 ? "\n[truncated...]" : "",
            "",
            "--- end preview ---",
            "",
            "To proceed, call again with explicit approval.",
            "  For a draft release: set publish: true, draft: true, approve: true.",
            "  For a published release: set publish: true, draft: false, approve: true.",
            "  To update an existing release: set update: true, approve: true.",
          ];
          return textResult(previewLines.join("\n"), {
            dryRun: true,
            tag: params.tag,
            draft: isDraft,
            publish: isPublish,
            update: isUpdate,
          });
        }

        if (params.approve !== true) {
          return errorResult("github_release blocked: network release requires approve: true", {
            blocked: true,
            dryRun: false,
            tag: params.tag,
            publish: isPublish,
            update: isUpdate,
          });
        }

        // Check gh availability
        const { runCommand } = await import("../util/exec.ts");
        const ghCheck = await runCommand("gh", ["--version"], { cwd: repoRoot, timeoutMs: 5_000 });
        if (!ghCheck.ok) {
          return errorResult(
            "GitHub CLI (gh) is not available. Install gh or use GITHUB_TOKEN environment variable.",
          );
        }

        // Check gh auth
        const authCheck = await runCommand("gh", ["auth", "status"], {
          cwd: repoRoot,
          timeoutMs: 10_000,
        });
        if (!authCheck.ok) {
          // Try GITHUB_TOKEN fallback
          const token = process.env.GITHUB_TOKEN;
          if (!token) {
            return errorResult(
              "GitHub CLI is not authenticated and GITHUB_TOKEN is not set. " +
                "Run 'gh auth login' or set GITHUB_TOKEN environment variable.",
            );
          }
        }

        onUpdate?.({
          content: [
            {
              type: "text",
              text: `${isUpdate ? "Updating" : "Creating"} GitHub Release ${params.tag}...`,
            },
          ],
        });

        // Build gh release command
        const ghArgs = ["release", isUpdate ? "edit" : "create"];
        ghArgs.push(params.tag);

        if (isUpdate) {
          // Update existing release — pass notes via stdin
          ghArgs.push("--notes-file", "-");
          if (isPublish) {
            ghArgs.push("--draft=false");
          } else {
            ghArgs.push("--draft=true");
          }
        } else {
          // Create new release
          ghArgs.push("--title", params.tag);
          ghArgs.push("--notes-file", "-");
          if (isDraft && !isPublish) {
            ghArgs.push("--draft");
          }
          // Detect prerelease from tag pattern
          if (/-(alpha|beta|rc)/i.test(params.tag)) {
            ghArgs.push("--prerelease");
          }
        }

        // Target branch for new releases
        if (!isUpdate) {
          // Try to detect default branch
          try {
            const { runCommand: execRun } = await import("../util/exec.ts");
            const branchResult = await execRun("git", ["symbolic-ref", "--short", "HEAD"], {
              cwd: repoRoot,
              timeoutMs: 5_000,
            });
            if (branchResult.ok && branchResult.stdout.trim()) {
              ghArgs.push("--target", branchResult.stdout.trim());
            }
          } catch {
            // Ignore branch detection failure
          }
        }

        // Run gh release command with release notes as stdin
        const result = await runCommand("gh", ghArgs, {
          cwd: repoRoot,
          timeoutMs: 30_000,
          input: params.releaseNotes,
        });

        if (!result.ok) {
          return errorResult(
            `GitHub Release ${isUpdate ? "update" : "creation"} failed: ${result.errorMessage ?? result.stderr.slice(0, 500)}`,
          );
        }

        const output = {
          ok: true,
          tag: params.tag,
          mode: isUpdate ? "updated" : isPublish ? "published" : "draft",
          url: result.stdout.trim(),
          stderr: result.stderr.trim() || undefined,
        };

        return textResult(output, output);
      } catch (err) {
        return errorResult(`github_release failed: ${(err as Error).message}`);
      }
    },
  };
}
