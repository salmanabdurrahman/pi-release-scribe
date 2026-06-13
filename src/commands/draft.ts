/**
 * `/release-scribe-draft` command generates a release notes draft from
 * the Git commit range since the latest tag (or an explicit `--from` / `--to`
 * range) and queues it as a user message for the assistant to render.
 *
 * Fase 7.1 implements the full draft pipeline:
 *   1. Parse command args (--from, --to, --audience, --format, --json).
 *   2. Detect repo identity and config.
 *   3. Resolve the commit range (latest tag → HEAD, or explicit refs).
 *   4. Collect commits bounded by config.
 *   5. Parse + classify commits.
 *   6. Suggest the next semver version.
 *   7. Build bounded release context and LLM prompt.
 *   8. Queue prompt via `sendUserMessage` (or print when `--json`).
 *   9. Store draft metadata for the panel (fase 7.3).
 *
 * The command is safe in non-UI / headless mode: when `hasUI` is false and
 * `--json` is not set, it prints the context payload to stdout via notify
 * and reports the draft status to the widget.
 *
 * Busy-agent handling: when the host exposes `waitForIdle` / `isIdle`,
 * the command waits briefly before queuing so the prompt arrives in a
 * responsive state. If the agent never becomes idle, the prompt is queued
 * anyway as a follow-up message (less disruptive than ignoring it).
 */

import { loadConfig } from "../config/load.ts";
import type { RsConfig } from "../config/schema.ts";
import { collectCommits } from "../git/commits.ts";
import { getRepoIdentity } from "../git/repo.ts";
import { getLatestTag } from "../git/tags.ts";
import { classifyCommits } from "../release/classifier.ts";
import { buildReleaseContext } from "../release/context.ts";
import { buildDraftPrompt } from "../release/prompt.ts";
import { validateGitRef } from "../release/safety.ts";
import { suggestNextVersion } from "../release/version.ts";
import { setLatestQueuedRequest } from "../store/draftStore.ts";
import { setReleaseScribeStatus } from "../ui/statusWidget.ts";
import { parseCommandArgs } from "../util/args.ts";
import type { RsCommandContext } from "./context.ts";

/** Minimal Pi host interface required by the draft command registrar. */
interface DraftCommandHost {
  registerCommand(
    name: string,
    command: {
      description: string;
      handler(args: string, ctx: RsCommandContext): Promise<void>;
    },
  ): void;
  sendUserMessage?(
    message: string,
    options?: { deliverAs?: "steer" | "followUp" },
  ): void | Promise<void>;
}

/** Parsed draft command flags. */
interface DraftFlags {
  from?: string;
  to?: string;
  audience?: string;
  format?: string;
  json: boolean;
}

/** Outcome of a draft command invocation. */
export interface DraftCommandResult {
  ok: boolean;
  version: string;
  versionTag: string;
  previousTag?: string;
  targetRef: string;
  audience: string;
  format: string;
  commitCount: number;
  hiddenCount: number;
  truncated: boolean;
  warnings: string[];
  /** True when the prompt was queued via sendUserMessage. */
  prompted: boolean;
  /** True when the agent was busy and the message was queued as follow-up. */
  followUp: boolean;
  /** Full prompt text when `--json` was requested. */
  promptText?: string;
}

/** Register the release-scribe-draft command. */
export function registerDraftCommand(pi: DraftCommandHost): void {
  pi.registerCommand("release-scribe-draft", {
    description:
      "Generate a release notes draft from git commit history and queue it as " +
      "an assistant prompt. Supports --from, --to, --audience, --format, and --json.",
    handler: async (rawArgs, ctx) => {
      // 1. Parse flags
      const flags = parseDraftFlags(rawArgs);

      // 2. Resolve audience / format from config defaults when not provided.
      const identity = getRepoIdentity(ctx.cwd);

      // 3. Load config (best-effort; use defaults on failure).
      const loaded = await safeLoadConfig(identity.repoRoot);
      const config = loaded.config;

      const audience = flags.audience ?? config.defaultAudience;
      const format = flags.format ?? config.defaultFormat;

      if (!identity.isGitRepo) {
        setReleaseScribeStatus(ctx.ui, "no-git");
        ctx.ui.notify(
          [
            "release-scribe: no-git",
            "reason: current directory is not inside a git repository",
            `cwd: ${ctx.cwd}`,
            "Run from inside a git repository to create a release draft.",
          ].join("\n"),
          "warning",
        );
        return;
      }

      // 4. Resolve the commit range.
      const range = await resolveRange(identity.repoRoot, flags, config);

      if (!range.ok) {
        setReleaseScribeStatus(ctx.ui, "error");
        ctx.ui.notify(["release-scribe: error", `reason: ${range.error}`].join("\n"), "error");
        return;
      }

      // 5. Collect commits bounded by config.
      //    For initial release (--root), collect all commits reachable from HEAD.
      const collected =
        range.from === "--root"
          ? await collectAllCommits(identity.repoRoot, range.to, config)
          : await collectCommits(identity.repoRoot, range.from, range.to, {
              maxCommits: config.output.maxCommits,
              maxBodyChars: config.output.maxCommitBodyChars,
            });

      if (collected.commits.length === 0) {
        setReleaseScribeStatus(ctx.ui, "ready");
        const lines = [
          "release-scribe: no commits",
          `range: ${range.from}..${range.to}`,
          "",
          "No commits found in the specified range.",
          range.from === range.to
            ? "The from and to refs are the same — try `--from` with the previous release tag."
            : "All commits since the last tag may already be released or the range is empty.",
        ];
        ctx.ui.notify(lines.join("\n"), "info");
        return;
      }

      // 6. Classify commits.
      const changes = classifyCommits(collected.commits, { config });

      // 7. Suggest version.
      const versionSuggestion = suggestNextVersion(changes, {
        config,
        previous: range.previousTagVersion,
      });

      // 8. Build release context.
      const compareUrl = buildCompareUrl(identity, range.from, range.to);
      const context = buildReleaseContext({
        changes,
        version: versionSuggestion.tag,
        previousTag: range.previousTag ?? range.from,
        targetRef: range.to,
        generatedAt: new Date().toISOString(),
        suggestedBump: versionSuggestion.bump,
        audience: audience as any,
        format: format as any,
        compareUrl,
        repoPath: identity.repoRoot,
        migrationNotes: [],
        knownIssues: [],
        config,
      });

      // 9. Build prompt.
      const prompt = buildDraftPrompt({
        context,
        audience: audience as any,
        format: format as any,
        generatedAt: new Date().toISOString(),
        config,
      });

      // 10. Handle --json output.
      if (flags.json) {
        const result: DraftCommandResult = {
          ok: true,
          version: versionSuggestion.version,
          versionTag: versionSuggestion.tag,
          previousTag: range.previousTag ?? range.from,
          targetRef: range.to,
          audience,
          format,
          commitCount: collected.returned,
          hiddenCount: context.hiddenCount,
          truncated: context.truncated,
          warnings: context.warnings,
          prompted: false,
          followUp: false,
          promptText: prompt.text,
        };
        setReleaseScribeStatus(ctx.ui, "drafting");
        ctx.ui.notify(JSON.stringify(result, null, 2), "info");
        return;
      }

      // 11. Queue the prompt via sendUserMessage.
      let followUp = false;

      if (typeof pi.sendUserMessage === "function") {
        // Handle busy agent: wait briefly if the host exposes waitForIdle.
        if (typeof ctx.waitForIdle === "function" && typeof ctx.isIdle === "function") {
          if (!ctx.isIdle()) {
            await Promise.race([
              ctx.waitForIdle(),
              sleep(5_000), // Wait max 5 seconds for idle.
            ]);
          }
          if (!ctx.isIdle()) {
            // Agent still busy after waiting — queue as followUp.
            pi.sendUserMessage(prompt.text, { deliverAs: "followUp" });
            followUp = true;
          } else {
            pi.sendUserMessage(prompt.text);
          }
        } else {
          // No idle API — send directly.
          pi.sendUserMessage(prompt.text);
        }
      } else {
        // No sendUserMessage API — print context result text.
        setReleaseScribeStatus(ctx.ui, "drafting");
        const lines = [
          "release-scribe: draft prepared (no sendUserMessage API)",
          "",
          `version: ${versionSuggestion.tag}`,
          `range: ${range.from}..${range.to}`,
          `commits: ${collected.returned}`,
          `audience: ${audience}`,
          `format: ${format}`,
          `suggestedBump: ${versionSuggestion.bump}`,
          "",
          "Prompt preview:",
          "",
          context.text.length > 5_000 ? `${context.text.slice(0, 5_000)}...` : context.text,
        ];
        ctx.ui.notify(lines.join("\n"), "info");
        return;
      }

      // 12. Store draft metadata for panel (fase 7.3).
      // The markdown and structured data arrive via message_end hook (7.2).
      // Here we store only the request metadata so the panel can show
      // "Draft queued" state before the assistant responds.
      setLatestQueuedRequest({
        version: versionSuggestion.tag,
        previousTag: range.previousTag ?? range.from,
        targetRef: range.to,
        audience,
        format,
        queuedAt: new Date().toISOString(),
        delivered: !followUp,
      });

      setReleaseScribeStatus(ctx.ui, "drafting");

      // 13. Report to user.
      const lines = [
        `release-scribe: draft queued (${followUp ? "follow-up" : "direct"})`,
        "",
        `version: ${versionSuggestion.tag}`,
        `range: ${range.from}..${range.to}`,
        `commits: ${collected.returned}`,
        `audience: ${audience}`,
        `format: ${format}`,
        `suggestedBump: ${versionSuggestion.bump} (${versionSuggestion.reason})`,
      ];

      if (context.hiddenCount > 0) {
        lines.push(`hidden: ${context.hiddenCount} commit(s) omitted from public context`);
      }
      if (context.truncated) {
        lines.push(
          `truncated: context reduced from ${context.totalBytes} to ${context.outputBytes} bytes`,
        );
      }
      if (followUp) {
        lines.push("");
        lines.push("The agent was busy; the prompt will be delivered as a follow-up message.");
      }
      if (context.warnings.length > 0) {
        for (const warning of context.warnings) {
          lines.push(`warning: ${warning}`);
        }
      }

      ctx.ui.notify(lines.join("\n"), "info");
    },
  });
}

// ---------------------------------------------------------------------------
// Helper functions
// ---------------------------------------------------------------------------

/** Parse raw args string into structured flags. */
function parseDraftFlags(rawArgs: string): DraftFlags {
  const parsed = parseCommandArgs(rawArgs);
  const args = parsed.args;
  const flags: DraftFlags = {
    json: false,
  };

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] as string;
    if (arg === "--from" || arg === "-f") {
      flags.from = args[index + 1];
      index += 1;
    } else if (arg === "--to" || arg === "-t") {
      flags.to = args[index + 1];
      index += 1;
    } else if (arg === "--audience" || arg === "-a") {
      flags.audience = args[index + 1];
      index += 1;
    } else if (arg === "--format" || arg === "-F") {
      flags.format = args[index + 1];
      index += 1;
    } else if (arg === "--json") {
      flags.json = true;
    }
  }

  return flags;
}

/** Resolved commit range. */
interface ResolvedRange {
  ok: true;
  from: string;
  to: string;
  previousTag?: string;
  /** Parsed SemverVersion when previousTag was a valid semver tag. */
  previousTagVersion?: import("../release/version.ts").SemverVersion;
}

interface RangeError {
  ok: false;
  error: string;
}

type RangeResult = ResolvedRange | RangeError;

/** Collect all commits reachable from `to` ref. Used for initial release mode. */
async function collectAllCommits(
  repoRoot: string,
  toRef: string,
  config: RsConfig,
): Promise<import("../git/commits.ts").CollectCommitsResult> {
  // Use `git rev-list --max-parents=0 HEAD` to find the root commit,
  // then pass root SHA as the `from` ref.
  const { runCommand } = await import("../util/exec.ts");
  const rootResult = await runCommand("git", ["rev-list", "--max-parents=0", toRef], {
    cwd: repoRoot,
    timeoutMs: 10_000,
  });
  if (!rootResult.ok || !rootResult.stdout.trim()) {
    return { commits: [], truncated: false, bodyTruncated: false, returned: 0 };
  }
  const rootSha = rootResult.stdout.trim().split("\n")[0] as string;
  if (!rootSha || rootSha.length < 6) {
    return { commits: [], truncated: false, bodyTruncated: false, returned: 0 };
  }
  return collectCommits(repoRoot, rootSha, toRef, {
    maxCommits: config.output.maxCommits,
    maxBodyChars: config.output.maxCommitBodyChars,
  });
}

/** Resolve the commit range from flags, config, and repo state. */
async function resolveRange(
  repoRoot: string,
  flags: DraftFlags,
  config: RsConfig,
): Promise<RangeResult> {
  const to = flags.to ?? "HEAD";

  // Validate explicit refs.
  if (flags.from) {
    const fromCheck = validateGitRef(flags.from);
    if (!fromCheck.ok) {
      return { ok: false, error: `invalid --from ref: ${fromCheck.reason}` };
    }
    const toCheck = validateGitRef(to);
    if (!toCheck.ok) {
      return { ok: false, error: `invalid --to ref: ${toCheck.reason}` };
    }
    return { ok: true, from: flags.from, to, previousTag: flags.from };
  }

  // Detect latest tag.
  const latestTag = getLatestTag(repoRoot, config.tagPattern);
  if (!latestTag) {
    // No tag found — initial release mode. Use all reachable commits.
    // `git log HEAD` (no range) returns everything. We pass `--root` as a
    // special marker; the commit collector handles shallow cases.
    return { ok: true, from: "--root", to };
  }

  const fromTag = latestTag;
  const fromCheck = validateGitRef(fromTag);
  if (!fromCheck.ok) {
    return { ok: false, error: `invalid latest tag ref: ${fromCheck.reason}` };
  }

  const { parseSemver } = await import("../release/version.ts");
  const parsed = parseSemver(fromTag);

  return { ok: true, from: fromTag, to, previousTag: fromTag, previousTagVersion: parsed };
}

/** Build a compare URL when GitHub remote is available. */
function buildCompareUrl(
  identity: ReturnType<typeof getRepoIdentity>,
  from: string,
  to: string,
): string | undefined {
  if (!identity.github || from === "--root") return undefined;
  const { owner, repo } = identity.github;
  return `https://github.com/${owner}/${repo}/compare/${from}...${to}`;
}

/** Load config without throwing — returns defaults on failure. */
async function safeLoadConfig(
  repoRoot: string,
): Promise<{ config: RsConfig; path: string; exists: boolean }> {
  try {
    return await loadConfig(repoRoot);
  } catch {
    const { DEFAULT_CONFIG } = await import("../config/schema.ts");
    return {
      config: structuredClone(DEFAULT_CONFIG),
      path: "",
      exists: false,
    };
  }
}

/** Promise-based sleep helper. */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
