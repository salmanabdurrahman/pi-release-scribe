/**
 * Git repo discovery and identity helpers.
 *
 * Fase 2.1 expands the minimal `isGitRepo` / `getGitRoot` checks used by the
 * fase 1.3 status command with stable branch detection, default remote URL
 * discovery, and a GitHub owner/repo parser. All subprocess invocations use
 * fixed argv arrays and never shell interpolation, and every helper returns
 * `undefined` for non-git directories so callers can degrade gracefully.
 */

import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

/** Parsed GitHub owner/repo derived from a remote URL. */
export interface GitHubRemote {
  host: string;
  owner: string;
  repo: string;
}

/** Stable identity for the current working repository. */
export interface RepoIdentity {
  cwd: string;
  gitRoot: string;
  repoRoot: string;
  isGitRepo: boolean;
  currentBranch?: string;
  defaultRemote?: string;
  github?: GitHubRemote;
}

/** Return whether cwd is inside a git working tree. */
export function isGitRepo(cwd: string): boolean {
  return Boolean(getGitRoot(cwd));
}

/** Return absolute git top-level path or undefined when not a git repo. */
export function getGitRoot(cwd: string): string | undefined {
  return runGitCommand(cwd, ["rev-parse", "--show-toplevel"]);
}

/**
 * Return current branch name, or undefined when detached or unavailable.
 *
 * `git symbolic-ref --short HEAD` resolves to the active branch name on a
 * normal checkout and fails (or prints `HEAD`) when the working tree is in
 * detached HEAD state. Treat both outcomes as no-branch.
 */
export function getCurrentBranch(cwd: string): string | undefined {
  const value = runGitCommand(cwd, ["symbolic-ref", "--short", "HEAD"]);
  if (!value || value === "HEAD") return undefined;
  return value;
}

/**
 * Return the default remote URL.
 *
 * Prefers `origin` when present. Falls back to the first listed remote when
 * `origin` is not configured. Returns `undefined` for non-git directories or
 * repos without any remote.
 */
export function getDefaultRemote(cwd: string): string | undefined {
  const origin = runGitCommand(cwd, ["remote", "get-url", "origin"]);
  if (origin) return origin;

  const listOutput = runGitCommand(cwd, ["remote"]);
  if (!listOutput) return undefined;

  const first = listOutput
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!first) return undefined;

  return runGitCommand(cwd, ["remote", "get-url", first]);
}

/** Parse a remote URL into GitHub owner/repo when it points to github.com. */
export function parseGitHubRemote(url: string): GitHubRemote | undefined {
  const trimmed = url.trim();
  if (!trimmed) return undefined;

  // scp-style SSH: [user@]host:owner/repo[.git]
  const scpMatch =
    /^(?:[a-zA-Z0-9._-]+@)?(?<host>[a-zA-Z0-9.-]+):(?<owner>[^/\s]+)\/(?<repo>[^/\s]+?)(?:\.git)?$/u.exec(
      trimmed,
    );
  if (scpMatch?.groups) {
    const { host, owner, repo } = scpMatch.groups;
    if (!host || !owner || !repo) return undefined;
    return finalizeRemote(host, owner, repo);
  }

  // protocol://[user@]host/owner/repo[.git]
  const urlMatch =
    /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/(?:[a-zA-Z0-9._-]+@)?(?<host>[a-zA-Z0-9.-]+)\/(?<rest>.+?)\/?$/u.exec(
      trimmed,
    );
  if (urlMatch?.groups) {
    const { host, rest } = urlMatch.groups;
    if (!host || !rest) return undefined;
    const stripped = rest.replace(/\.git$/u, "");
    const segments = stripped.split("/").filter((segment) => segment.length > 0);
    if (segments.length < 2) return undefined;
    const owner = segments[0];
    const repo = segments[segments.length - 1];
    if (!owner || !repo) return undefined;
    return finalizeRemote(host, owner, repo);
  }

  return undefined;
}

function finalizeRemote(host: string, owner: string, repo: string): GitHubRemote | undefined {
  if (host.toLowerCase() !== "github.com") return undefined;
  const normalizedOwner = owner.trim();
  const normalizedRepo = repo.trim();
  if (!normalizedOwner || !normalizedRepo) return undefined;
  return { host: host.toLowerCase(), owner: normalizedOwner, repo: normalizedRepo };
}

/**
 * Resolve full repo identity for cwd.
 *
 * Falls back to `cwd` for non-git directories and always returns a stable
 * shape, so callers can safely destructure optional fields.
 */
export function getRepoIdentity(cwd: string): RepoIdentity {
  const normalizedCwd = resolve(cwd);
  const gitRoot = getGitRoot(normalizedCwd);
  const isGitRepo = Boolean(gitRoot);
  const repoRoot = gitRoot ?? normalizedCwd;

  if (!isGitRepo) {
    return { cwd: normalizedCwd, gitRoot: repoRoot, repoRoot, isGitRepo };
  }

  const currentBranch = getCurrentBranch(repoRoot);
  const defaultRemote = getDefaultRemote(repoRoot);
  const github = defaultRemote ? parseGitHubRemote(defaultRemote) : undefined;

  return {
    cwd: normalizedCwd,
    gitRoot: repoRoot,
    repoRoot,
    isGitRepo,
    currentBranch,
    defaultRemote,
    github,
  };
}

/** Run a fixed-argv git command and return trimmed stdout on success. */
function runGitCommand(cwd: string, args: string[]): string | undefined {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 5_000,
  });

  if (result.error || result.status !== 0) {
    return undefined;
  }

  const value = result.stdout.trim();
  return value.length > 0 ? value : undefined;
}
