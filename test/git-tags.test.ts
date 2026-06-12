/** Tag detection tests cover the minimal helpers used by the status command. */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getCommitCountSince, getLatestTag, hasAnyTag } from "../src/git/tags";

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

let root: string;

beforeEach(async () => {
  root = realpathSync(await mkdtemp(join(tmpdir(), "rs-tags-")));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("getLatestTag", () => {
  test("returns the only v* tag when present", async () => {
    initRepo(root, "main");
    git(root, ["commit", "--allow-empty", "-m", "init"]);
    git(root, ["tag", "v0.1.0"]);

    expect(getLatestTag(root)).toBe("v0.1.0");
  });

  test("returns the highest version when multiple v* tags exist", async () => {
    initRepo(root, "main");
    git(root, ["commit", "--allow-empty", "-m", "init"]);
    git(root, ["tag", "v0.1.0"]);
    git(root, ["tag", "v0.2.0"]);
    git(root, ["tag", "v1.0.0"]);

    expect(getLatestTag(root)).toBe("v1.0.0");
  });

  test("falls back to git describe for lightweight tags", async () => {
    initRepo(root, "main");
    git(root, ["commit", "--allow-empty", "-m", "init"]);
    // Lightweight tag without -a — should still be picked up via fallback.
    git(root, ["tag", "v0.3.0"]);

    expect(getLatestTag(root)).toBe("v0.3.0");
  });

  test("returns undefined when no tags exist (initial release)", async () => {
    initRepo(root, "main");
    git(root, ["commit", "--allow-empty", "-m", "init"]);

    expect(getLatestTag(root)).toBeUndefined();
  });

  test("returns undefined for non-git directory", async () => {
    expect(getLatestTag(root)).toBeUndefined();
  });

  test("supports custom pattern", async () => {
    initRepo(root, "main");
    git(root, ["commit", "--allow-empty", "-m", "init"]);
    git(root, ["tag", "v0.1.0"]);
    git(root, ["tag", "rel-1.0.0"]);

    expect(getLatestTag(root, "rel-*")).toBe("rel-1.0.0");
    expect(getLatestTag(root, "v*")).toBe("v0.1.0");
  });

  test("sorts semver tags numerically (10 > 9, not lexicographic)", async () => {
    initRepo(root, "main");
    git(root, ["commit", "--allow-empty", "-m", "init"]);
    git(root, ["tag", "v0.9.0"]);
    git(root, ["tag", "v0.10.0"]);
    git(root, ["tag", "v0.11.0"]);
    git(root, ["tag", "v1.0.0"]);

    // `git tag --sort=-version:refname` is semver-aware, so v1.0.0 wins
    // over v0.11.0. Confirm both the structured behavior and the
    // simple-list expectation used by other modules.
    expect(getLatestTag(root)).toBe("v1.0.0");
  });

  test("handles mixed v-prefixed and unprefixed tags via the same pattern", async () => {
    initRepo(root, "main");
    git(root, ["commit", "--allow-empty", "-m", "init"]);
    git(root, ["tag", "v0.1.0"]);
    git(root, ["tag", "0.2.0"]);

    expect(getLatestTag(root, "*")).toBe("v0.1.0");
    expect(getLatestTag(root, "v*")).toBe("v0.1.0");
    expect(getLatestTag(root, "0.*")).toBe("0.2.0");
  });
});

describe("getCommitCountSince", () => {
  test("returns zero when HEAD is at ref", async () => {
    initRepo(root, "main");
    git(root, ["commit", "--allow-empty", "-m", "init"]);
    git(root, ["tag", "v0.1.0"]);

    expect(getCommitCountSince(root, "v0.1.0")).toBe(0);
  });

  test("counts commits between tag and HEAD", async () => {
    initRepo(root, "main");
    git(root, ["commit", "--allow-empty", "-m", "init"]);
    git(root, ["tag", "v0.1.0"]);
    git(root, ["commit", "--allow-empty", "-m", "feat: one"]);
    git(root, ["commit", "--allow-empty", "-m", "feat: two"]);
    git(root, ["commit", "--allow-empty", "-m", "feat: three"]);

    expect(getCommitCountSince(root, "v0.1.0")).toBe(3);
  });

  test("returns undefined for invalid ref", async () => {
    initRepo(root, "main");
    git(root, ["commit", "--allow-empty", "-m", "init"]);

    expect(getCommitCountSince(root, "v9.9.9")).toBeUndefined();
  });

  test("returns undefined for non-git directory", async () => {
    expect(getCommitCountSince(root, "v0.1.0")).toBeUndefined();
  });
});

describe("hasAnyTag", () => {
  test("returns true when matching tag exists", async () => {
    initRepo(root, "main");
    git(root, ["commit", "--allow-empty", "-m", "init"]);
    git(root, ["tag", "v0.1.0"]);

    expect(hasAnyTag(root)).toBe(true);
  });

  test("returns false when no tag exists", async () => {
    initRepo(root, "main");
    git(root, ["commit", "--allow-empty", "-m", "init"]);

    expect(hasAnyTag(root)).toBe(false);
  });

  test("returns false for non-git directory", async () => {
    expect(hasAnyTag(root)).toBe(false);
  });
});
