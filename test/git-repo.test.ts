/** Git repo discovery tests verify branch, remote, and GitHub parsing helpers. */

import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  getCurrentBranch,
  getDefaultRemote,
  getGitRoot,
  getRepoIdentity,
  isGitRepo,
  parseGitHubRemote,
} from "../src/git/repo";

async function makeTempDir(prefix: string): Promise<string> {
  // Resolve symlinks so macOS `/var/folders/...` matches git's `/private/var/...`
  // realpath output and assertion comparisons stay consistent.
  return realpathSync(await mkdtemp(join(tmpdir(), prefix)));
}

function git(
  cwd: string,
  args: string[],
): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

function initRepo(cwd: string, branch = "main"): void {
  const init = git(cwd, ["init", "-b", branch]);
  expect(init.status).toBe(0);
  const email = git(cwd, ["config", "user.email", "test@example.com"]);
  expect(email.status).toBe(0);
  const name = git(cwd, ["config", "user.name", "Release Scribe Test"]);
  expect(name.status).toBe(0);
}

describe("git helpers - non-git directory", () => {
  test("isGitRepo and getGitRoot return falsy for non-git directory", async () => {
    const cwd = await makeTempDir("rs-repo-nongit-");
    try {
      expect(isGitRepo(cwd)).toBe(false);
      expect(getGitRoot(cwd)).toBeUndefined();
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
});

describe("git helpers - git repo", () => {
  test("resolves nested cwd to git root", async () => {
    const root = await makeTempDir("rs-repo-nested-");
    const nested = join(root, "packages", "app");
    await mkdir(nested, { recursive: true });
    initRepo(root, "main");
    try {
      expect(isGitRepo(nested)).toBe(true);
      expect(getGitRoot(nested)).toBe(root);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("getCurrentBranch returns branch name on a normal checkout", async () => {
    const root = await makeTempDir("rs-repo-branch-");
    initRepo(root, "develop");
    try {
      expect(getCurrentBranch(root)).toBe("develop");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("getCurrentBranch returns undefined for detached HEAD", async () => {
    const root = await makeTempDir("rs-repo-detached-");
    initRepo(root, "main");
    const commit = git(root, ["commit", "--allow-empty", "-m", "init"]);
    expect(commit.status).toBe(0);
    const head = git(root, ["rev-parse", "HEAD"]);
    expect(head.status).toBe(0);
    const sha = head.stdout.trim();
    const detach = git(root, ["checkout", "--detach", sha]);
    expect(detach.status).toBe(0);
    try {
      expect(getCurrentBranch(root)).toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("getDefaultRemote prefers origin", async () => {
    const root = await makeTempDir("rs-repo-origin-");
    initRepo(root, "main");
    git(root, ["remote", "add", "origin", "https://github.com/acme/widget.git"]);
    git(root, ["remote", "add", "upstream", "https://github.com/other/widget.git"]);
    try {
      expect(getDefaultRemote(root)).toBe("https://github.com/acme/widget.git");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("getDefaultRemote falls back to first remote when no origin", async () => {
    const root = await makeTempDir("rs-repo-first-remote-");
    initRepo(root, "main");
    git(root, ["remote", "add", "upstream", "https://github.com/acme/widget.git"]);
    try {
      expect(getDefaultRemote(root)).toBe("https://github.com/acme/widget.git");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("getDefaultRemote returns undefined when no remotes configured", async () => {
    const root = await makeTempDir("rs-repo-noremote-");
    initRepo(root, "main");
    try {
      expect(getDefaultRemote(root)).toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("parseGitHubRemote", () => {
  test.each([
    ["https://github.com/acme/widget.git", "acme", "widget"],
    ["https://github.com/acme/widget", "acme", "widget"],
    ["https://github.com/acme/widget/", "acme", "widget"],
    ["git@github.com:acme/widget.git", "acme", "widget"],
    ["git@github.com:acme/widget", "acme", "widget"],
    ["ssh://git@github.com/acme/widget.git", "acme", "widget"],
    ["git://github.com/acme/widget.git", "acme", "widget"],
  ])("parses %s", (input, owner, repo) => {
    expect(parseGitHubRemote(input)).toEqual({ host: "github.com", owner, repo });
  });

  test("returns undefined for non-github host", () => {
    expect(parseGitHubRemote("https://gitlab.com/acme/widget.git")).toBeUndefined();
    expect(parseGitHubRemote("git@gitlab.com:acme/widget.git")).toBeUndefined();
  });

  test("returns undefined for empty or whitespace input", () => {
    expect(parseGitHubRemote("")).toBeUndefined();
    expect(parseGitHubRemote("   ")).toBeUndefined();
  });

  test("returns undefined for malformed input", () => {
    expect(parseGitHubRemote("not a url")).toBeUndefined();
    expect(parseGitHubRemote("github.com:acme")).toBeUndefined();
  });
});

describe("getRepoIdentity", () => {
  test("returns full identity for git repo with github remote", async () => {
    const root = await makeTempDir("rs-repo-identity-full-");
    initRepo(root, "main");
    git(root, ["remote", "add", "origin", "git@github.com:acme/widget.git"]);
    try {
      const identity = getRepoIdentity(root);
      expect(identity.isGitRepo).toBe(true);
      expect(identity.gitRoot).toBe(root);
      expect(identity.repoRoot).toBe(root);
      expect(identity.currentBranch).toBe("main");
      expect(identity.defaultRemote).toBe("git@github.com:acme/widget.git");
      expect(identity.github).toEqual({
        host: "github.com",
        owner: "acme",
        repo: "widget",
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("falls back to cwd for non-git directory", async () => {
    const cwd = await makeTempDir("rs-repo-identity-nongit-");
    try {
      const identity = getRepoIdentity(cwd);
      expect(identity.isGitRepo).toBe(false);
      expect(identity.gitRoot).toBe(cwd);
      expect(identity.repoRoot).toBe(cwd);
      expect(identity.currentBranch).toBeUndefined();
      expect(identity.defaultRemote).toBeUndefined();
      expect(identity.github).toBeUndefined();
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  test("resolves identity from nested cwd to git root", async () => {
    const root = await makeTempDir("rs-repo-identity-nested-");
    const nested = join(root, "a", "b", "c");
    await mkdir(nested, { recursive: true });
    initRepo(root, "main");
    try {
      const identity = getRepoIdentity(nested);
      expect(identity.isGitRepo).toBe(true);
      expect(identity.gitRoot).toBe(root);
      expect(identity.repoRoot).toBe(root);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("keeps defaultRemote but leaves github undefined for non-github remote", async () => {
    const root = await makeTempDir("rs-repo-identity-gitlab-");
    initRepo(root, "main");
    git(root, ["remote", "add", "origin", "https://gitlab.com/acme/widget.git"]);
    try {
      const identity = getRepoIdentity(root);
      expect(identity.defaultRemote).toBe("https://gitlab.com/acme/widget.git");
      expect(identity.github).toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
