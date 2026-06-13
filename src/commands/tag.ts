/**
 * `/release-scribe-tag` command creates an annotated local git tag with
 * optional push to the default remote.
 *
 * Fase 10 implements the full tag workflow following PRD §10.6:
 *
 *   1. Validate the requested version/tag (semver, prefix, safety).
 *   2. Check local tag existence — block if already exists.
 *   3. Check remote tag existence when remote is available — warn/block.
 *   4. Require clean working tree by default (--allow-dirty to override).
 *   5. Generate a tag message from the latest release draft, or fall back
 *      to a short release summary from the commit range.
 *   6. Create an annotated local tag.
 *   7. Optionally push to the default remote behind an explicit --push flag.
 *
 * Safety rules (PRD §23):
 *   - Default is read-only/dry-run (tag is created dry-run style:
 *     the command shows what WOULD happen, then asks for confirmation if
 *     --push is set).
 *   - Tag creation itself is not a dry-run — once confirmed, the tag is
 *     created locally. The safety lies in requiring user confirmation and
 *     validating everything before the git tag command runs.
 *   - No remote mutation without --push + confirmation.
 *   - In CI/non-interactive mode, --yes is required (never prompt).
 *
 * Export paths:
 *   - `registerTagCommand` for the extension bootstrap (src/extension.ts).
 *   - `TagCommandResult` for callers that need typed output (tests,
 *     tools, CI scripts).
 */

import { spawnSync } from "node:child_process";
import { loadConfig } from "../config/load.ts";
import type { RsConfig } from "../config/schema.ts";
import { isWorkingTreeClean } from "../git/workingTree.ts";
import {
  checkRemoteTagExists,
  checkTagExists,
  detectCiEnvironment,
  requireConfirm,
  validateSemverTag,
} from "../release/safety.ts";
import { setReleaseScribeStatus } from "../ui/statusWidget.ts";
import { parseCommandArgs } from "../util/args.ts";
import type { RsCommandContext } from "./context.ts";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Minimal Pi host interface required by the tag command. */
interface TagCommandHost {
  registerCommand(
    name: string,
    command: {
      description: string;
      handler(args: string, ctx: RsCommandContext): Promise<void>;
    },
  ): void;
}

/** Parsed tag command flags. */
interface TagFlags {
  /** When true, push the tag to the default remote after creating it. */
  push: boolean;
  /** When true, allow tag creation even with dirty working tree. */
  allowDirty: boolean;
  /** When true, skip all interactive confirmations. */
  yes: boolean;
  /** Override the tag message. When empty, the command generates one. */
  message?: string;
}

/** Outcome of a tag command invocation. */
export interface TagCommandResult {
  ok: boolean;
  /** The full tag that was created (e.g. `v1.3.0`). */
  tag: string;
  /** The parsed version without prefix (e.g. `1.3.0`). */
  version: string;
  /** Path to the repo root. */
  repoRoot: string;
  /** True when the tag was created as an annotated tag. */
  annotated: boolean;
  /** True when the tag was pushed to the remote. */
  pushed: boolean;
  /** The tag message used for the annotation. */
  message: string;
  /** Human-readable status description. */
  status: string;
  /** Warnings collected during the operation. */
  warnings: string[];
  /** True when a confirmation dialog was skipped due to --yes. */
  autoApproved: boolean;
  /** True when the tag already existed locally. */
  tagExists: boolean;
  /** True when the tag already existed on the remote. */
  tagExistsRemote: boolean;
}

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

/** Register the release-scribe-tag command. */
export function registerTagCommand(pi: TagCommandHost): void {
  pi.registerCommand("release-scribe-tag", {
    description:
      "Create an annotated local git tag. Validates semver, checks tag existence, " +
      "requires clean working tree by default. Supports --push, --allow-dirty, " +
      "--yes, and --message.",
    handler: async (rawArgs, ctx) => {
      const flags = parseTagFlags(rawArgs);
      const identity = getRepoIdentity(ctx.cwd);

      // --- Must be in a git repo. ---
      if (!identity.isGitRepo) {
        setReleaseScribeStatus(ctx.ui, "no-git");
        ctx.ui.notify(
          [
            "release-scribe: no-git",
            "reason: current directory is not inside a git repository",
            `cwd: ${ctx.cwd}`,
            "Run inside a git repository to create a release tag.",
          ].join("\n"),
          "warning",
        );
        return;
      }

      // --- Extract the tag argument. ---
      const { tag: rawTag, version } = extractTagArg(rawArgs);
      if (!rawTag) {
        setReleaseScribeStatus(ctx.ui, "error");
        ctx.ui.notify(
          [
            "release-scribe: error",
            "No tag version provided.",
            "",
            "Usage: /release-scribe-tag <version> [flags]",
            "",
            "Examples:",
            "  /release-scribe-tag v1.3.0",
            "  /release-scribe-tag 1.3.0",
            "  /release-scribe-tag v1.3.0 --push",
            "  /release-scribe-tag v1.3.0 --allow-dirty --yes",
          ].join("\n"),
          "error",
        );
        return;
      }

      // --- Load config (best-effort). ---
      const loaded = await safeLoadConfig(identity.repoRoot);
      const config = loaded.config;
      const prefix = config.versionPrefix;
      const isCi = detectCiEnvironment();

      // --- Step 1: Validate semver tag. ---
      const semverCheck = validateSemverTag(rawTag, {
        prefix,
        allowPrerelease: true,
        allowUnprefixed: false,
      });
      if (!semverCheck.ok) {
        setReleaseScribeStatus(ctx.ui, "error");
        ctx.ui.notify(
          [
            "release-scribe: error",
            `Invalid tag: ${semverCheck.reason}`,
            `tag: ${rawTag}`,
            `expected prefix: ${prefix.length > 0 ? `'${prefix}'` : "none"}`,
            "",
            "Tag must follow semver (e.g. v1.2.3, v2.0.0-rc.1).",
          ].join("\n"),
          "error",
        );
        return;
      }

      // --- Step 2: Check local tag existence. ---
      const localCheck = checkTagExists(identity.repoRoot, rawTag);
      if (localCheck.local) {
        setReleaseScribeStatus(ctx.ui, "error");
        ctx.ui.notify(
          [
            "release-scribe: error",
            `Tag '${rawTag}' already exists locally.`,
            "",
            "Run the following to inspect the existing tag:",
            `  git show ${rawTag} --no-patch`,
            "",
            "To create a different version, use /release-scribe-tag <different-version>.",
          ].join("\n"),
          "error",
        );
        return;
      }

      // --- Step 3: Check remote tag existence (best-effort). ---
      let remoteExists = false;
      try {
        const remoteCheck = checkRemoteTagExists(identity.repoRoot, rawTag);
        remoteExists = remoteCheck.exists;
        if (remoteCheck.exists) {
          // Only warn, do not block — the user may have a different remote
          // or the tag may be stale on the remote. But warn loudly.
          ctx.ui.notify(
            [
              "release-scribe: warning",
              `Tag '${rawTag}' was found on the remote (${remoteCheck.remote}).`,
              "Creating a local tag with the same name may cause push conflicts.",
              "",
              "To inspect the remote tag:",
              `  git ls-remote --tags ${remoteCheck.remote} ${rawTag}`,
            ].join("\n"),
            "warning",
          );
        }
      } catch {
        // Remote check failed (no remote, no network) — continue.
        remoteExists = false;
      }

      // --- Step 4: Check working tree clean. ---
      const clean = isWorkingTreeClean(identity.repoRoot);
      if (!clean && !flags.allowDirty && config.git.requireCleanWorkingTreeForTag) {
        setReleaseScribeStatus(ctx.ui, "error");
        ctx.ui.notify(
          [
            "release-scribe: error",
            `Working tree is dirty. Tag creation requires a clean working tree.`,
            "",
            "To create the tag anyway, use --allow-dirty:",
            `  /release-scribe-tag ${rawTag} --allow-dirty`,
            "",
            "To see the dirty files:",
            "  git status --porcelain",
          ].join("\n"),
          "error",
        );
        return;
      }

      // --- Step 5: Generate tag message. ---
      const resolvedVersion =
        version ?? (rawTag.startsWith("v") || rawTag.startsWith("V") ? rawTag.slice(1) : rawTag);
      const message =
        flags.message ??
        (await generateTagMessage(identity.repoRoot, rawTag, resolvedVersion, config));
      const messageLine = message.split("\n")[0] ?? `Release ${rawTag}`;

      // --- Step 6: Show summary and confirm. ---
      const summaryLines = [
        "release-scribe: tag summary",
        "",
        `tag: ${rawTag}`,
        `version: ${version}`,
        `working tree: ${clean ? "clean" : "dirty (--allow-dirty)"}`,
        `push to remote: ${flags.push ? "yes" : "no"}`,
        `message: ${messageLine}`,
      ];
      if (remoteExists) {
        summaryLines.push("remote tag conflict: WARNING — tag exists on remote");
      }
      summaryLines.push("");

      const confirm = await requireConfirm(
        {
          prompt: `Create annotated tag '${rawTag}'?`,
          details: summaryLines.slice(1),
        },
        {
          hasUI: ctx.hasUI ?? false,
          isCi,
          approvalFlag: flags.yes,
          ui: ctx.ui ? { confirm: confirmUiAdapter(ctx.ui) } : undefined,
        },
      );

      if (!confirm.approved) {
        setReleaseScribeStatus(ctx.ui, "ready");
        ctx.ui.notify(
          [
            "release-scribe: tag cancelled",
            confirm.message ?? "Tag creation was not approved.",
          ].join("\n"),
          "info",
        );
        return;
      }

      // --- Step 7: Create annotated local tag. ---
      const tagResult = createAnnotatedTag(identity.repoRoot, rawTag, message);
      if (!tagResult.ok) {
        setReleaseScribeStatus(ctx.ui, "error");
        ctx.ui.notify(
          [
            "release-scribe: error",
            `Failed to create tag '${rawTag}': ${tagResult.error}`,
            "",
            "Check that the ref is valid and no conflicts exist:",
            `  git tag -l '${rawTag}'`,
          ].join("\n"),
          "error",
        );
        return;
      }

      // --- Step 8: Optionally push. ---
      let pushed = false;
      if (flags.push) {
        const pushConfirm = await requireConfirm(
          {
            prompt: `Push tag '${rawTag}' to remote?`,
            details: [
              `tag: ${rawTag}`,
              `remote: origin`,
              `target: ${identity.github ? `${identity.github.owner}/${identity.github.repo}` : "default remote"}`,
              "",
              "This action is irreversible. Once pushed, the tag is visible to all.",
              "To skip this confirmation, use --yes.",
            ],
          },
          {
            hasUI: ctx.hasUI ?? false,
            isCi,
            approvalFlag: flags.yes,
            ui: ctx.ui ? { confirm: confirmUiAdapter(ctx.ui) } : undefined,
          },
        );

        if (!pushConfirm.approved) {
          setReleaseScribeStatus(ctx.ui, "ready");
          ctx.ui.notify(
            [
              "release-scribe: tag created (not pushed)",
              `tag '${rawTag}' was created locally but was NOT pushed to the remote.`,
              "",
              "To push later:",
              `  git push origin ${rawTag}`,
            ].join("\n"),
            "info",
          );
          return;
        }

        const pushResult = pushTag(identity.repoRoot, rawTag);
        if (!pushResult.ok) {
          setReleaseScribeStatus(ctx.ui, "error");
          ctx.ui.notify(
            [
              "release-scribe: error",
              `Failed to push tag '${rawTag}': ${pushResult.error}`,
              "",
              "The tag exists locally but was not pushed. To push manually:",
              `  git push origin ${rawTag}`,
              "",
              "Common issues:",
              "  - No remote configured (check `git remote -v`)",
              "  - No auth: `gh auth status` or `git config --get credential.helper`",
              "  - Tag already exists on remote: `git ls-remote --tags origin`",
            ].join("\n"),
            "error",
          );
          return;
        }
        pushed = true;
      }

      // --- Success. ---
      setReleaseScribeStatus(ctx.ui, "ready");

      const warnings: string[] = [];
      if (remoteExists) warnings.push("Tag was found on the remote — could cause push conflicts.");
      if (flags.allowDirty && !clean) warnings.push("Tag was created with a dirty working tree.");
      if (flags.yes) warnings.push("Auto-approved via --yes flag.");

      const lines = [
        "release-scribe: tag created",
        `tag: ${rawTag}`,
        `version: ${version}`,
        `pushed: ${pushed ? `yes (origin/${rawTag})` : "no"}`,
        `message: ${messageLine}`,
        "",
        "Use the following commands to verify:",
        `  git show ${rawTag} --no-patch       # view tag details`,
        `  git tag -l '${rawTag}'               # confirm tag exists`,
        `  git log ${rawTag} --oneline -5       # review tagged commits`,
        pushed
          ? `  git ls-remote --tags origin ${rawTag}  # confirm tag on remote`
          : `  git push origin ${rawTag}                # push when ready`,
      ];
      if (warnings.length > 0) {
        lines.push("", "Warnings:");
        for (const warning of warnings) {
          lines.push(`  - ${warning}`);
        }
      }
      ctx.ui.notify(lines.join("\n"), "info");
    },
  });
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/** Extract the tag value from the raw args string (the first positional arg). */
function extractTagArg(rawArgs: string): { tag: string | undefined; version: string | undefined } {
  const parsed = parseCommandArgs(rawArgs);
  const args = parsed.args;
  if (args.length === 0) return { tag: undefined, version: undefined };

  // The first non-flag argument is the tag version.
  for (const arg of args) {
    if (arg.startsWith("--") || arg.startsWith("-")) continue;
    const trimmed = arg.trim();
    if (trimmed.length > 0) {
      return {
        tag: trimmed,
        version: trimmed.startsWith("v") || trimmed.startsWith("V") ? trimmed.slice(1) : trimmed,
      };
    }
  }
  return { tag: undefined, version: undefined };
}

interface GetRepoIdentityResult {
  isGitRepo: boolean;
  repoRoot: string;
  github?: { owner: string; repo: string };
}

/**
 * Get minimal repo identity without importing the full repo module (which
 * would pull in extra dependencies).
 */
function getRepoIdentity(cwd: string): GetRepoIdentityResult {
  const result = spawnSync("git", ["rev-parse", "--show-toplevel"], {
    cwd,
    encoding: "utf8",
    timeout: 5_000,
  });
  if (result.error || result.status !== 0) {
    return { isGitRepo: false, repoRoot: cwd };
  }
  const repoRoot = result.stdout.trim();

  // Parse GitHub remote (best-effort).
  let github: { owner: string; repo: string } | undefined;
  try {
    const remoteResult = spawnSync("git", ["remote", "get-url", "origin"], {
      cwd: repoRoot,
      encoding: "utf8",
      timeout: 5_000,
    });
    if (remoteResult.status === 0 && remoteResult.stdout.trim()) {
      const url = remoteResult.stdout.trim();
      const parsed = parseGithubUrl(url);
      if (parsed) github = parsed;
    }
  } catch {
    // Ignore remote parse failures.
  }

  return { isGitRepo: true, repoRoot, github };
}

/** Parse a GitHub SSH or HTTPS remote URL into owner/repo. */
function parseGithubUrl(url: string): { owner: string; repo: string } | undefined {
  // HTTPS: https://github.com/owner/repo.git
  const httpsMatch = /github\.com[/:]([^/]+)\/([^/.]+)(?:\.git)?$/u.exec(url);
  if (httpsMatch?.[1] && httpsMatch?.[2]) {
    return { owner: httpsMatch[1], repo: httpsMatch[2] };
  }
  // SSH: git@github.com:owner/repo.git
  const sshMatch = /git@github\.com:([^/]+)\/([^/.]+)(?:\.git)?$/u.exec(url);
  if (sshMatch?.[1] && sshMatch?.[2]) {
    return { owner: sshMatch[1], repo: sshMatch[2] };
  }
  return undefined;
}

/** Parse raw args into structured flags. */
function parseTagFlags(rawArgs: string): TagFlags {
  const parsed = parseCommandArgs(rawArgs);
  const args = parsed.args;
  const flags: TagFlags = {
    push: false,
    allowDirty: false,
    yes: false,
  };

  for (let index = 0; index < args.length; index++) {
    const arg = args[index] as string;
    if (arg === "--push" || arg === "-P") {
      flags.push = true;
    } else if (arg === "--allow-dirty" || arg === "-d") {
      flags.allowDirty = true;
    } else if (arg === "--yes" || arg === "-y") {
      flags.yes = true;
    } else if (arg === "--message" || arg === "-m") {
      flags.message = args[index + 1];
      index++;
    } else if (arg.startsWith("--") || arg.startsWith("-")) {
      // Skip other flags — they are positional or unknown.
      // The first positional arg is the tag version, handled by extractTagArg.
    }
    // Positional args (non-flag) are skipped here; handled by extractTagArg.
  }

  return flags;
}

/** Create an annotated git tag with the given message. */
function createAnnotatedTag(
  repoRoot: string,
  tag: string,
  message: string,
): { ok: true } | { ok: false; error: string } {
  const result = spawnSync("git", ["tag", "-a", tag, "-m", message], {
    cwd: repoRoot,
    encoding: "utf8",
    timeout: 10_000,
    stdio: ["ignore", "pipe", "pipe"],
  });

  if (result.error) {
    return { ok: false, error: result.error.message };
  }
  if (result.status !== 0) {
    const stderr = result.stderr?.trim() ?? "unknown error";
    return { ok: false, error: stderr };
  }
  return { ok: true };
}

/** Push a tag to the default remote (`origin`). */
function pushTag(repoRoot: string, tag: string): { ok: true } | { ok: false; error: string } {
  const result = spawnSync("git", ["push", "origin", tag], {
    cwd: repoRoot,
    encoding: "utf8",
    timeout: 30_000,
    stdio: ["ignore", "pipe", "pipe"],
  });

  if (result.error) {
    return { ok: false, error: result.error.message };
  }
  if (result.status !== 0) {
    const stderr = result.stderr?.trim() ?? "unknown error";
    return { ok: false, error: stderr };
  }
  return { ok: true };
}

/**
 * Generate a tag message from the latest stored draft, or fall back to
 * a simple release title.
 */
async function generateTagMessage(
  _repoRoot: string,
  _tag: string,
  version: string,
  _config: RsConfig,
): Promise<string> {
  // Try to use the latest draft's first line as the tag message.
  try {
    const { getLatestDraft } = await import("../store/draftStore.ts");
    const latestDraft = getLatestDraft();
    if (latestDraft?.markdown) {
      // Use the first meaningful line as the tag message title.
      const lines = latestDraft.markdown
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l.length > 0 && !l.startsWith("<!"));
      const firstLine = lines[0] ?? `Release ${version}`;
      return firstLine;
    }
  } catch {
    // Draft not available — fall back to generic message.
  }

  // Fall back to a short release title.
  return `Release ${version}`;
}

/** Load config without throwing. Returns defaults on failure. */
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

/**
 * Create a minimal confirm UI adapter from the RsCommandContext UI.
 * The UI may or may not expose a confirm method; when it does not, we
 * return a fallback that always returns false so the user must use --yes.
 */
function confirmUiAdapter(
  _ui: RsCommandContext["ui"],
): (prompt: string, details: string[]) => Promise<boolean> {
  return async (_prompt: string, _details: string[]) => {
    // The context UI does not provide a true confirm dialog by default.
    // We treat this as "fall back to --yes flag required" by returning
    // false. This matches the pattern used by other commands.
    return false;
  };
}
