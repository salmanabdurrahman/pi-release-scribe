/** Working tree status tests cover clean/dirty detection used by status command. */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  getShallowCloneStatus,
  getWorkingTreeStatus,
  isShallowClone,
  isWorkingTreeClean,
} from "../src/git/workingTree";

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
  root = realpathSync(await mkdtemp(join(tmpdir(), "rs-wt-")));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("isWorkingTreeClean", () => {
  test("returns true for clean repo", async () => {
    initRepo(root, "main");
    git(root, ["commit", "--allow-empty", "-m", "init"]);

    expect(isWorkingTreeClean(root)).toBe(true);
  });

  test("returns false for dirty repo with untracked files", async () => {
    initRepo(root, "main");
    git(root, ["commit", "--allow-empty", "-m", "init"]);
    await writeFile(join(root, "scratch.txt"), "leftover\n");

    expect(isWorkingTreeClean(root)).toBe(false);
  });

  test("returns false for dirty repo with modified tracked file", async () => {
    initRepo(root, "main");
    await writeFile(join(root, "tracked.txt"), "original\n");
    git(root, ["add", "tracked.txt"]);
    git(root, ["commit", "-m", "add tracked"]);
    await writeFile(join(root, "tracked.txt"), "modified\n");

    expect(isWorkingTreeClean(root)).toBe(false);
  });

  test("returns false for non-git directory (unknown state, not clean)", async () => {
    expect(isWorkingTreeClean(root)).toBe(false);
  });
});

describe("getWorkingTreeStatus", () => {
  test("returns clean state with no entries", async () => {
    initRepo(root, "main");
    git(root, ["commit", "--allow-empty", "-m", "init"]);

    const status = getWorkingTreeStatus(root);
    expect(status.state).toBe("clean");
    expect(status.entries).toEqual([]);
  });

  test("returns dirty state with bounded entries", async () => {
    initRepo(root, "main");
    await writeFile(join(root, "a.txt"), "a\n");
    await writeFile(join(root, "b.txt"), "b\n");
    await writeFile(join(root, "c.txt"), "c\n");
    await writeFile(join(root, "d.txt"), "d\n");
    await writeFile(join(root, "e.txt"), "e\n");
    await writeFile(join(root, "f.txt"), "f\n");

    const status = getWorkingTreeStatus(root, 3);
    expect(status.state).toBe("dirty");
    expect(status.entries).toHaveLength(3);
  });

  test("returns unknown state for non-git directory", async () => {
    const status = getWorkingTreeStatus(root);
    expect(status.state).toBe("unknown");
    expect(status.entries).toEqual([]);
  });

  test("truncates long path list when limit is small", async () => {
    initRepo(root, "main");
    await writeFile(join(root, "alpha.txt"), "a\n");
    await writeFile(join(root, "beta.txt"), "b\n");

    const status = getWorkingTreeStatus(root, 1);
    expect(status.state).toBe("dirty");
    expect(status.entries).toHaveLength(1);
  });
});

describe("shallow clone detection", () => {
  test("returns shallow=false for a normal full clone", async () => {
    initRepo(root, "main");
    git(root, ["commit", "--allow-empty", "-m", "init"]);

    const status = getShallowCloneStatus(root);
    expect(status.shallow).toBe(false);
    expect(status.unknown).toBe(false);
    expect(status.hint).toBeUndefined();
  });

  test("returns shallow=true with actionable hint when repo is shallow", async () => {
    // Create a "remote" with real history, then shallow-clone it locally.
    // `git clone --depth N` ignores the depth flag for local paths on some
    // git versions, so we use a `file://` URL to force a real shallow clone.
    const source = join(root, "source");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(source, { recursive: true });
    initRepo(source, "main");
    git(source, ["commit", "--allow-empty", "-m", "init"]);
    git(source, ["commit", "--allow-empty", "-m", "feat: hello"]);

    const clone = join(root, "clone");
    const cloneResult = git(root, ["clone", "--depth", "1", `file://${source}`, clone]);
    expect(cloneResult.status).toBe(0);

    const status = getShallowCloneStatus(clone);
    expect(status.shallow).toBe(true);
    expect(status.hint).toContain("shallow clone");
    expect(status.hint).toContain("fetch-depth: 0");
  });

  test("isShallowClone convenience helper agrees with the structured result", async () => {
    initRepo(root, "main");
    git(root, ["commit", "--allow-empty", "-m", "init"]);
    expect(isShallowClone(root)).toBe(false);
  });

  test("returns unknown=true for non-git directory", async () => {
    const status = getShallowCloneStatus(root);
    expect(status.shallow).toBe(false);
    expect(status.unknown).toBe(true);
    expect(status.hint).toBeUndefined();
  });
});
