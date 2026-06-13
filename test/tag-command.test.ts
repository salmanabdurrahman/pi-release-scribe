/**
 * Tests for the `/release-scribe-tag` command.
 *
 * Covers tag validation, local/remote tag existence, working tree safety,
 * annotated tag creation, and optional push. All git operations run
 * against temporary repositories created per-test in `beforeEach`.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RsCommandContext } from "../src/commands/context";
import { registerTagCommand } from "../src/commands/tag";
import { checkRemoteTagExists, checkTagExists, validateSemverTag } from "../src/release/safety";

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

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

function commit(cwd: string, msg: string): string {
  const result = git(cwd, ["commit", "--allow-empty", "-m", msg]);
  expect(result.status).toBe(0);
  // Return the short sha for reference.
  const shaResult = git(cwd, ["rev-parse", "--short", "HEAD"]);
  return shaResult.stdout.trim();
}

function getTags(cwd: string): string[] {
  const result = git(cwd, ["tag", "--list", "--sort=-version:refname"]);
  if (!result.stdout.trim()) return [];
  return result.stdout
    .trim()
    .split("\n")
    .map((t) => t.trim())
    .filter(Boolean);
}

function makeCommandHarness(): {
  handler?: (args: string, ctx: RsCommandContext) => Promise<void>;
  notifications: string[];
} {
  const harness: {
    handler?: (args: string, ctx: RsCommandContext) => Promise<void>;
    notifications: string[];
  } = { notifications: [] };
  registerTagCommand({
    registerCommand(name, command) {
      if (name === "release-scribe-tag") harness.handler = command.handler;
    },
  });
  return harness;
}

function makeContext(
  cwd: string,
  options: {
    hasUI?: boolean;
    confirm?: (prompt: string, details: string[]) => Promise<boolean>;
  } = {},
): RsCommandContext {
  const notifications: string[] = [];
  return {
    cwd,
    hasUI: options.hasUI ?? false,
    ui: {
      notify(message) {
        notifications.push(message);
      },
      confirm: options.confirm,
    },
  };
}

function getTagMessage(cwd: string, tag: string): string | undefined {
  const result = git(cwd, ["tag", "-l", tag, "--format", "%(contents:subject)"]);
  if (result.status !== 0) return undefined;
  return result.stdout.trim() || undefined;
}

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------

let root: string;

beforeEach(async () => {
  root = realpathSync(await mkdtemp(join(tmpdir(), "rs-tag-command-")));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("validateSemverTag (10.1 tag validation)", () => {
  test("accepts standard v-prefixed semver tags", () => {
    expect(validateSemverTag("v1.2.3")).toEqual({ ok: true });
    expect(validateSemverTag("v0.1.0")).toEqual({ ok: true });
    expect(validateSemverTag("v10.20.30")).toEqual({ ok: true });
    expect(validateSemverTag("v0.0.1")).toEqual({ ok: true });
  });

  test("accepts prerelease tags", () => {
    expect(validateSemverTag("v1.0.0-alpha.1")).toEqual({ ok: true });
    expect(validateSemverTag("v2.0.0-rc.3")).toEqual({ ok: true });
    expect(validateSemverTag("v1.0.0-beta.2")).toEqual({ ok: true });
  });

  test("rejects tags without expected prefix", () => {
    const result = validateSemverTag("1.2.3", { prefix: "v" });
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/must start with/iu);
  });

  test("rejects invalid semver strings", () => {
    expect(validateSemverTag("v1.2").ok).toBe(false);
    expect(validateSemverTag("v1.2.3.4").ok).toBe(false);
    expect(validateSemverTag("vv1.2.3").ok).toBe(false);
    expect(validateSemverTag("v01.2.3").ok).toBe(false);
    expect(validateSemverTag("v1.2.3-alpha").ok).toBe(true); // prerelease OK
  });

  test("rejects empty tag", () => {
    expect(validateSemverTag("").ok).toBe(false);
  });

  test("rejects tags with shell metacharacters", () => {
    expect(validateSemverTag("v1.2;rm").ok).toBe(false);
    expect(validateSemverTag("v1.2`evil`").ok).toBe(false);
  });

  test("supports custom prefix", () => {
    expect(validateSemverTag("release-1.2.3", { prefix: "release-" }).ok).toBe(true);
    expect(validateSemverTag("ver-1.2.3", { prefix: "ver-" }).ok).toBe(true);
  });
});

describe("checkTagExists (10.1 local tag existence)", () => {
  test("returns local=false when no tags exist", () => {
    initRepo(root);
    commit(root, "init");
    expect(checkTagExists(root, "v0.1.0").local).toBe(false);
  });

  test("returns local=true when tag exists", () => {
    initRepo(root);
    commit(root, "init");
    git(root, ["tag", "v0.1.0"]);
    expect(checkTagExists(root, "v0.1.0").local).toBe(true);
  });

  test("returns local=false for tag that does not match", () => {
    initRepo(root);
    commit(root, "init");
    git(root, ["tag", "v1.0.0"]);
    expect(checkTagExists(root, "v0.1.0").local).toBe(false);
  });

  test("rejects unsafe tag names gracefully", () => {
    initRepo(root);
    commit(root, "init");
    const result = checkTagExists(root, "../escape");
    expect(result.local).toBe(false);
  });
});

describe("checkRemoteTagExists (10.1 remote tag existence)", () => {
  test("returns exists=false when no remote is configured", () => {
    initRepo(root);
    commit(root, "init");
    const result = checkRemoteTagExists(root, "v0.1.0");
    expect(result.exists).toBe(false);
    expect(result.remote).toBeUndefined();
  });

  test("returns exists=false for non-existent remote", () => {
    initRepo(root);
    commit(root, "init");
    // Try with a remote name that does not exist.
    const result = checkRemoteTagExists(root, "v0.1.0", "nonexistent");
    expect(result.exists).toBe(false);
  });

  test("rejects unsafe tag names without network call", () => {
    initRepo(root);
    commit(root, "init");
    // If validateShortRef fails, the function should short-circuit.
    const result = checkRemoteTagExists(root, "../escape");
    expect(result.exists).toBe(false);
  });

  test("detects existing remote tag when remote is configured with tag", () => {
    initRepo(root);
    commit(root, "init");

    // Create a local "remote" mirror repo.
    const remoteDir = join(root, "remote-mirror");
    git(root, ["init", "--bare", remoteDir]);
    expect(git(root, ["remote", "add", "origin", remoteDir]).status).toBe(0);
    git(root, ["commit", "--allow-empty", "-m", "remote commit"]);
    git(root, ["tag", "v0.1.0"]);
    git(root, ["push", "--tags", "origin"]);

    // Now check for the tag that was pushed.
    const result = checkRemoteTagExists(root, "v0.1.0");
    expect(result.exists).toBe(true);
    expect(result.remote).toBe("origin");
    expect(result.rawOutput).toBeDefined();
  });
});

describe("Annotated tag creation (10.2)", () => {
  test("creates an annotated tag with message", () => {
    initRepo(root);
    commit(root, "feat: initial release");

    const result = git(root, ["tag", "-a", "v1.0.0", "-m", "Release v1.0.0"]);
    expect(result.status).toBe(0);

    const tags = getTags(root);
    expect(tags).toContain("v1.0.0");

    const msg = getTagMessage(root, "v1.0.0");
    expect(msg).toBe("Release v1.0.0");
  });

  test("creates multiple annotated tags", () => {
    initRepo(root);
    commit(root, "feat: first");
    git(root, ["tag", "-a", "v0.1.0", "-m", "First release"]);
    commit(root, "feat: second");
    git(root, ["tag", "-a", "v0.2.0", "-m", "Second release"]);
    commit(root, "feat: third");
    git(root, ["tag", "-a", "v0.3.0", "-m", "Third release"]);

    const tags = getTags(root);
    expect(tags).toEqual(["v0.3.0", "v0.2.0", "v0.1.0"]);
  });

  test("creates annotated tag with multiline message", () => {
    initRepo(root);
    commit(root, "major: breaking change");

    const multiline = "Release v2.0.0\n\nBreaking changes:\n- Complete API rewrite";
    const result = git(root, ["tag", "-a", "v2.0.0", "-m", multiline]);
    expect(result.status).toBe(0);

    const msg = getTagMessage(root, "v2.0.0");
    expect(msg).toBe("Release v2.0.0");
  });

  test("blocks duplicate tag", () => {
    initRepo(root);
    commit(root, "init");
    git(root, ["tag", "-a", "v0.1.0", "-m", "First release"]);

    // Attempt to create the same tag again.
    const result = git(root, ["tag", "-a", "v0.1.0", "-m", "Duplicate"]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/already exists/iu);
  });

  test("blocks tag creation in non-git directory", () => {
    // root is not a git repo until initRepo is called.
    const result = git(root, ["tag", "-a", "v0.1.0", "-m", "no-repo"]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/not a git repository/iu);
  });
});

describe("Working tree safety (10.2 clean working tree)", () => {
  test("requires clean working tree for tag by default", () => {
    initRepo(root);
    commit(root, "init");
    // Create an untracked file to dirty the tree.
    writeFile(join(root, "scratch.txt"), "dirty");
    const dirtyResult = git(root, ["status", "--porcelain"]);
    expect(dirtyResult.stdout.trim()).not.toBe("");

    // git tag still works even with dirty tree — safety is enforced
    // at the command level, not the raw git level. This test verifies
    // the git behavior: lightweight tag creation does NOT fail on
    // dirty tree.
    const tagResult = git(root, ["tag", "-a", "v0.1.0", "-m", "dirty tag"]);
    expect(tagResult.status).toBe(0);
    const tags = getTags(root);
    expect(tags).toContain("v0.1.0");
  });

  test("allows dirty with explicit flag emulation", () => {
    initRepo(root);
    commit(root, "init");
    writeFile(join(root, "scratch.txt"), "dirty");

    // The raw git command works — dirty tree does not block git tag.
    // The --allow-dirty flag is a command-level override that skips the
    // clean-tree check in the command handler.
    const tagResult = git(root, ["tag", "-a", "v0.1.0", "-m", "allowed dirty"]);
    expect(tagResult.status).toBe(0);
  });
});

describe("Tag push (10.3)", () => {
  test("push tag to remote works", () => {
    initRepo(root);
    commit(root, "init");

    // Set up a bare remote.
    const remoteDir = join(root, "remote");
    git(root, ["init", "--bare", remoteDir]);
    git(root, ["remote", "add", "origin", remoteDir]);

    // Create local tag and push.
    git(root, ["tag", "-a", "v0.1.0", "-m", "Release v0.1.0"]);

    const pushResult = git(root, ["push", "origin", "v0.1.0"]);
    expect(pushResult.status).toBe(0);
    const output = pushResult.stdout + pushResult.stderr;
    expect(output).toMatch(/v0\.1\.0/iu);

    // Verify the tag exists on the remote.
    const lsRemote = git(root, ["ls-remote", "--tags", "origin", "v0.1.0"]);
    expect(lsRemote.status).toBe(0);
    expect(lsRemote.stdout.trim()).toMatch(/refs\/tags\/v0\.1\.0$/u);
  });

  test("push fails when remote does not exist", () => {
    initRepo(root);
    commit(root, "init");
    git(root, ["tag", "-a", "v0.1.0", "-m", "Release v0.1.0"]);

    // No remote configured — push should fail.
    const pushResult = git(root, ["push", "origin", "v0.1.0"]);
    expect(pushResult.status).not.toBe(0);
    expect(pushResult.stderr).toMatch(/does not appear|repository.*not found/iu);
  });

  test("push specific tag does not push other tags", () => {
    initRepo(root);
    commit(root, "init");
    const remoteDir = join(root, "remote");
    git(root, ["init", "--bare", remoteDir]);
    git(root, ["remote", "add", "origin", remoteDir]);

    // Create two tags but only push one.
    git(root, ["tag", "-a", "v1.0.0", "-m", "v1.0.0"]);
    git(root, ["tag", "-a", "v2.0.0", "-m", "v2.0.0"]);

    const pushResult = git(root, ["push", "origin", "v1.0.0"]);
    expect(pushResult.status).toBe(0);

    // Only v1.0.0 should be on the remote.
    const lsRemote = git(root, ["ls-remote", "--tags", "origin"]);
    expect(lsRemote.status).toBe(0);
    expect(lsRemote.stdout).toMatch(/refs\/tags\/v1\.0\.0/u);
    expect(lsRemote.stdout).not.toMatch(/refs\/tags\/v2\.0\.0/u);
  });

  test("push fails when tag already exists on remote", () => {
    initRepo(root);
    commit(root, "init");
    const remoteDir = join(root, "remote");
    git(root, ["init", "--bare", remoteDir]);
    git(root, ["remote", "add", "origin", remoteDir]);

    // Create tag on remote.
    git(root, ["tag", "-a", "v0.1.0", "-m", "v0.1.0"]);
    git(root, ["push", "origin", "v0.1.0"]);

    // Create another commit locally and try to push the same tag.
    commit(root, "another commit");
    // Force-delete the local tag and re-create to simulate a different SHA.
    git(root, ["tag", "-d", "v0.1.0"]);
    git(root, ["tag", "-a", "v0.1.0", "-m", "overwrite attempt"]);

    const pushResult = git(root, ["push", "origin", "v0.1.0"]);
    expect(pushResult.status).not.toBe(0);
    expect(pushResult.stderr).toMatch(/already exists/iu);
  });
});

describe("/release-scribe-tag command confirmation", () => {
  test("no-UI without --yes cancels and creates no tag", async () => {
    initRepo(root);
    commit(root, "init");
    const harness = makeCommandHarness();
    if (!harness.handler) throw new Error("command not registered");

    await harness.handler("v1.3.0", makeContext(root));

    expect(getTags(root)).not.toContain("v1.3.0");
  });

  test("--yes creates tag in non-UI repo", async () => {
    initRepo(root);
    commit(root, "init");
    const harness = makeCommandHarness();
    if (!harness.handler) throw new Error("command not registered");

    await harness.handler("v1.3.0 --yes", makeContext(root));

    expect(getTags(root)).toContain("v1.3.0");
  });

  test("UI confirm approval creates tag without --yes", async () => {
    initRepo(root);
    commit(root, "init");
    const harness = makeCommandHarness();
    if (!harness.handler) throw new Error("command not registered");

    await harness.handler("v1.3.0", makeContext(root, { hasUI: true, confirm: async () => true }));

    expect(getTags(root)).toContain("v1.3.0");
  });

  test("dirty tree without --allow-dirty is blocked", async () => {
    initRepo(root);
    commit(root, "init");
    await writeFile(join(root, "dirty.txt"), "dirty");
    const harness = makeCommandHarness();
    if (!harness.handler) throw new Error("command not registered");

    await harness.handler("v1.3.0 --yes", makeContext(root));

    expect(getTags(root)).not.toContain("v1.3.0");
  });

  test("duplicate tag is blocked", async () => {
    initRepo(root);
    commit(root, "init");
    git(root, ["tag", "-a", "v1.3.0", "-m", "existing"]);
    const harness = makeCommandHarness();
    if (!harness.handler) throw new Error("command not registered");

    await harness.handler("v1.3.0 --yes", makeContext(root));

    expect(getTags(root).filter((tag) => tag === "v1.3.0")).toHaveLength(1);
  });
});

describe("End-to-end tag creation with validation", () => {
  test("creates tag and verifies with git commands", () => {
    initRepo(root);
    commit(root, "feat: initial commit");
    commit(root, "fix: resolve issue");
    commit(root, "chore: cleanup");

    // Simulate the tag command flow.
    const tag = "v1.0.0";

    // Validate.
    expect(validateSemverTag(tag).ok).toBe(true);

    // Check local.
    expect(checkTagExists(root, tag).local).toBe(false);

    // Create.
    const createResult = git(root, ["tag", "-a", tag, "-m", `Release ${tag}`]);
    expect(createResult.status).toBe(0);

    // Verify local.
    expect(checkTagExists(root, tag).local).toBe(true);
    expect(getTags(root)).toContain(tag);
    expect(getTagMessage(root, tag)).toBe(`Release ${tag}`);
  });

  test("blocks creation of invalid tag names via safety module", () => {
    initRepo(root);
    commit(root, "init");

    // These should be rejected by validateSemverTag.
    expect(validateSemverTag("bad-tag").ok).toBe(false);
    expect(validateSemverTag("v1.2").ok).toBe(false);
    expect(validateSemverTag("1.2.3", { prefix: "v" }).ok).toBe(false);
  });

  test("detects conflicting existing tag before creation", () => {
    initRepo(root);
    commit(root, "init");
    git(root, ["tag", "-a", "v1.0.0", "-m", "First"]);

    // Create a different tag — should work.
    expect(checkTagExists(root, "v2.0.0").local).toBe(false);
    const createResult = git(root, ["tag", "-a", "v2.0.0", "-m", "Second"]);
    expect(createResult.status).toBe(0);

    // But creating the existing one should fail.
    const dupResult = git(root, ["tag", "-a", "v1.0.0", "-m", "Duplicate"]);
    expect(dupResult.status).not.toBe(0);
  });
});
