/**
 * `/release-scribe-status` command surfaces a release-scribe health snapshot
 * for the current working directory.
 *
 * Fase 2.3 expands the minimal fase 1.3 status into a useful health check
 * that reports git root, current branch, latest tag, commit count since the
 * tag, working tree state, config path/enabled state, GitHub remote
 * detection, and best-effort `gh` CLI auth state. The command supports a
 * `--json` flag for machine-readable output so future commands (CI scripts,
 * LLM tools) can reuse the same data shape.
 *
 * The widget state is computed here and pushed through `statusWidget` so the
 * footer always reflects the same state the textual report describes.
 */

import { spawnSync } from "node:child_process";
import { getConfigPath, loadConfig } from "../config/load.ts";
import { getRepoIdentity } from "../git/repo.ts";
import { getCommitCountSince, getLatestTag, hasAnyTag } from "../git/tags.ts";
import { getWorkingTreeStatus, type WorkingTreeStatus } from "../git/workingTree.ts";
import { type ReleaseScribeState, setReleaseScribeStatus } from "../ui/statusWidget.ts";
import { checkGhAuth, type GhAuthStatus } from "../util/ghAuth.ts";
import type { RsCommandContext } from "./context.ts";

/** Minimal Pi host interface required by the status command registrar. */
interface StatusCommandHost {
  registerCommand(
    name: string,
    command: {
      description: string;
      handler(args: string, ctx: RsCommandContext): Promise<void>;
    },
  ): void;
}

/** Structured payload returned by the status command. */
export interface ReleaseScribeStatus {
  state: ReleaseScribeState;
  repoRoot: string;
  gitRoot?: string;
  currentBranch?: string;
  latestTag?: string;
  commitCountSinceTag?: number;
  totalCommits?: number;
  workingTree: {
    state: WorkingTreeStatus["state"];
    entries: string[];
  };
  config: {
    path: string;
    enabled: boolean;
    exists: boolean;
  };
  github?: {
    remote: string;
    owner: string;
    repo: string;
  };
  ghAuth: GhAuthStatus;
}

/** Register the release-scribe-status command. */
export function registerStatusCommand(pi: StatusCommandHost): void {
  pi.registerCommand("release-scribe-status", {
    description: "Show release-scribe status, latest tag, and config health for the current repo.",
    handler: async (args, ctx) => {
      const jsonOutput = args.includes("--json");
      const status = await buildReleaseScribeStatus(ctx);

      if (jsonOutput) {
        setReleaseScribeStatus(ctx.ui, status.state);
        ctx.ui.notify(JSON.stringify(status, null, 2), "info");
        return;
      }

      setReleaseScribeStatus(ctx.ui, status.state);
      const lines = formatStatusLines(status, ctx.hasUI === true);
      const level = status.state === "error" ? "error" : "info";
      ctx.ui.notify(lines.join("\n"), level);
    },
  });
}

/**
 * Build a structured status snapshot for the current working directory.
 *
 * Exported so command tests, LLM tools, and CI scripts can reuse the same
 * data shape. The function never throws: every failure path is encoded in
 * the returned `state` and structured fields.
 */
export async function buildReleaseScribeStatus(
  ctx: RsCommandContext,
): Promise<ReleaseScribeStatus> {
  const identity = getRepoIdentity(ctx.cwd);
  const configPath = getConfigPath(identity.repoRoot);

  // Default to `no-git` and refine once we know more about the repo.
  let state: ReleaseScribeState = "no-git";
  let latestTag: string | undefined;
  let commitCountSinceTag: number | undefined;
  let totalCommits: number | undefined;
  let workingTree: ReleaseScribeStatus["workingTree"] = { state: "unknown", entries: [] };

  if (identity.isGitRepo) {
    state = "ready";
    const tag = getLatestTag(identity.repoRoot);
    if (tag) {
      latestTag = tag;
      commitCountSinceTag = getCommitCountSince(identity.repoRoot, tag);
    } else if (hasAnyTag(identity.repoRoot)) {
      // Defensive: getLatestTag should not be undefined when any tag exists.
      state = "ready";
    } else {
      // Git repo with no tag yet — initial release mode.
      state = "no-tag";
    }

    // `HEAD..HEAD` is always empty, so we count all reachable commits from
    // HEAD for the no-tag case. When a tag exists, we still surface the
    // total reachable count as a secondary metric.
    totalCommits = getTotalCommitCount(identity.repoRoot);

    workingTree = getWorkingTreeStatus(identity.repoRoot);
  }

  // Config load is best-effort: invalid files map to an error state without
  // crashing the entire status command.
  let configEnabled = true;
  let configExists = false;
  try {
    const loaded = await loadConfig(identity.repoRoot);
    configEnabled = loaded.config.enabled;
    configExists = loaded.exists;
    if (identity.isGitRepo && !configEnabled) {
      state = "disabled";
    }
  } catch {
    // Preserve earlier `state` for non-git, otherwise mark error so the
    // status command surfaces the config issue instead of swallowing it.
    if (identity.isGitRepo) {
      state = "error";
    }
  }

  const ghAuth = identity.isGitRepo
    ? checkGhAuth(identity.repoRoot)
    : { available: false, authenticated: false, reason: "gh: skipped (non-git directory)" };

  return {
    state,
    repoRoot: identity.repoRoot,
    gitRoot: identity.gitRoot,
    currentBranch: identity.currentBranch,
    latestTag,
    commitCountSinceTag,
    totalCommits,
    workingTree,
    config: {
      path: configPath,
      enabled: configEnabled,
      exists: configExists,
    },
    github: identity.github
      ? {
          remote: identity.defaultRemote ?? "",
          owner: identity.github.owner,
          repo: identity.github.repo,
        }
      : undefined,
    ghAuth,
  };
}

function formatStatusLines(status: ReleaseScribeStatus, hasUI: boolean): string[] {
  const lines: string[] = [`release-scribe: ${status.state}`];

  if (status.state === "no-git") {
    lines.push("reason: current directory is not inside a git repository");
    lines.push(`repoRoot: ${status.repoRoot}`);
    return lines;
  }

  if (status.gitRoot) {
    lines.push(`repoRoot: ${status.gitRoot}`);
  }
  if (status.currentBranch) {
    lines.push(`branch: ${status.currentBranch}`);
  }

  if (status.latestTag) {
    lines.push(`latestTag: ${status.latestTag}`);
    lines.push(
      `commitCount: ${formatCommitCount(status.commitCountSinceTag, status.totalCommits)}`,
    );
  } else {
    lines.push("latestTag: <none>");
    if (status.totalCommits !== undefined) {
      lines.push(`totalCommits: ${status.totalCommits}`);
    }
  }

  lines.push(`workingTree: ${status.workingTree.state}`);
  if (status.workingTree.entries.length > 0) {
    lines.push(`workingTreeEntries: ${status.workingTree.entries.join(", ")}`);
  }

  lines.push(`configPath: ${status.config.path}`);
  lines.push(`configExists: ${status.config.exists}`);
  lines.push(`configEnabled: ${status.config.enabled}`);

  if (status.github) {
    lines.push(`github: ${status.github.owner}/${status.github.repo}`);
  } else {
    lines.push("github: <not detected>");
  }

  lines.push(`ghAuth: ${formatGhAuth(status.ghAuth)}`);
  lines.push(`hasUI: ${hasUI}`);
  return lines;
}

function formatCommitCount(sinceTag: number | undefined, total: number | undefined): string {
  if (sinceTag !== undefined) return String(sinceTag);
  if (total !== undefined) return `${total} (no tag yet)`;
  return "<unknown>";
}

function formatGhAuth(auth: GhAuthStatus): string {
  if (!auth.available) return auth.reason ?? "gh: not installed";
  if (auth.authenticated && auth.user) return `${auth.user} (${auth.host ?? "github.com"})`;
  if (auth.authenticated) return "authenticated";
  return auth.reason ?? "gh: not authenticated";
}

/** Count all commits reachable from HEAD. */
function getTotalCommitCount(cwd: string): number | undefined {
  // `git rev-list --count HEAD` returns the total reachable commit count
  // without depending on a tag. The output is a single integer line.
  // Using `HEAD..HEAD` would be empty, so we must omit the range entirely.
  return runCountGit(cwd, ["rev-list", "--count", "HEAD"]);
}

function runCountGit(cwd: string, args: string[]): number | undefined {
  // Local subprocess helper that runs a fixed-argv git command and parses
  // a single-integer stdout. Kept private because callers outside this
  // module should prefer the public helpers in `src/git/`.
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 5_000,
  });
  if (result.error || result.status !== 0) return undefined;
  const parsed = Number.parseInt(result.stdout.trim(), 10);
  return Number.isFinite(parsed) ? parsed : undefined;
}
