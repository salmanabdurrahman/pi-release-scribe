/**
 * Diff summary tests cover the bounded `git diff --name-status` and
 * `--stat` parsers used by the release range flow in fase 4.4.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_MAX_FILES,
  parseNameStatus,
  parseStatOutput,
  summarizeDiff,
} from "../src/git/diff";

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
  root = realpathSync(await mkdtemp(join(tmpdir(), "rs-diff-")));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("summarizeDiff", () => {
  test("returns empty summary when range has no commits", async () => {
    initRepo(root, "main");
    git(root, ["commit", "--allow-empty", "-m", "init"]);
    git(root, ["tag", "v0.1.0"]);

    const summary = await summarizeDiff(root, "v0.1.0", "v0.1.0");
    expect(summary.empty).toBe(true);
    expect(summary.files).toEqual([]);
    expect(summary.migrationFiles).toEqual([]);
  });

  test("captures added, modified, and deleted files with stat counts", async () => {
    initRepo(root, "main");
    // Seed the v0.1.0 release with a tracked file.
    await writeFile(join(root, "keep.txt"), "v1\n");
    await writeFile(join(root, "remove_me.txt"), "v1\n");
    git(root, ["add", "."]);
    git(root, ["commit", "-m", "seed"]);
    git(root, ["tag", "v0.1.0"]);

    // Range changes: add added.txt, modify keep.txt, remove remove_me.txt.
    await writeFile(join(root, "added.txt"), "new\n");
    await writeFile(join(root, "keep.txt"), "v1\nv2\nv3\n");
    git(root, ["rm", "remove_me.txt"]);
    git(root, ["add", "added.txt", "keep.txt"]);
    git(root, ["commit", "-m", "apply changes"]);

    const summary = await summarizeDiff(root, "v0.1.0", "HEAD");
    expect(summary.empty).toBe(false);

    const added = summary.files.find((file) => file.path === "added.txt");
    expect(added?.kind).toBe("added");
    expect(added?.additions).toBeGreaterThan(0);

    const modified = summary.files.find((file) => file.path === "keep.txt");
    expect(modified?.kind).toBe("modified");
    expect(modified?.additions).toBeGreaterThan(0);

    const deleted = summary.files.find((file) => file.path === "remove_me.txt");
    expect(deleted?.kind).toBe("deleted");
  });

  test("flags migration-related filenames", async () => {
    initRepo(root, "main");
    git(root, ["commit", "--allow-empty", "-m", "init"]);
    git(root, ["tag", "v0.1.0"]);

    await mkdir(join(root, "migrations"), { recursive: true });
    await writeFile(join(root, "migrations", "001_init.sql"), "CREATE TABLE foo (id int);\n");
    await writeFile(join(root, "migrate_2024_01.ts"), "export const migrate = true;\n");
    await writeFile(join(root, "feature.ts"), "export const feature = true;\n");
    git(root, ["add", "-A"]);
    git(root, ["commit", "-m", "add migrations and feature"]);

    const summary = await summarizeDiff(root, "v0.1.0", "HEAD");
    expect(summary.migrationFiles).toContain("migrations/001_init.sql");
    expect(summary.migrationFiles).toContain("migrate_2024_01.ts");
    expect(summary.migrationFiles).not.toContain("feature.ts");
  });

  test("enforces maxFiles and reports truncated", async () => {
    initRepo(root, "main");
    git(root, ["commit", "--allow-empty", "-m", "init"]);
    git(root, ["tag", "v0.1.0"]);

    for (let i = 0; i < 10; i += 1) {
      await writeFile(join(root, `file_${i}.txt`), `change ${i}\n`);
    }
    git(root, ["add", "-A"]);
    git(root, ["commit", "-m", "bulk add"]);

    const summary = await summarizeDiff(root, "v0.1.0", "HEAD", { maxFiles: 3 });
    expect(summary.files).toHaveLength(3);
    expect(summary.truncated).toBe(true);
  });
});

describe("parser helpers", () => {
  test("parseNameStatus handles added, modified, deleted lines", () => {
    const input = ["A\tnew.ts", "M\tapp.ts", "D\tlegacy.ts"].join("\n");
    const parsed = parseNameStatus(input);
    expect(parsed).toEqual([
      { kind: "added", path: "new.ts" },
      { kind: "modified", path: "app.ts" },
      { kind: "deleted", path: "legacy.ts" },
    ]);
  });

  test("parseNameStatus returns oldPath and path for rename lines", () => {
    const input = "R100\told/name.ts\tnew/name.ts";
    const parsed = parseNameStatus(input);
    expect(parsed).toEqual([{ kind: "renamed", oldPath: "old/name.ts", path: "new/name.ts" }]);
  });

  test("parseNameStatus ignores malformed lines", () => {
    const parsed = parseNameStatus("garbage\nM");
    expect(parsed).toEqual([]);
  });

  test("parseStatOutput extracts additions and deletions per file", () => {
    const input = [
      " src/a.ts |  4 +++-",
      " src/b.ts | 10 +++++++---",
      " 2 files changed, 7 insertions(+), 5 deletions(-)",
    ].join("\n");
    const parsed = parseStatOutput(input);
    expect(parsed.get("src/a.ts")).toEqual({ additions: 3, deletions: 1 });
    expect(parsed.get("src/b.ts")).toEqual({ additions: 7, deletions: 3 });
  });

  test("parseStatOutput returns empty map for empty input", () => {
    expect(parseStatOutput("").size).toBe(0);
  });
});

describe("default ceilings", () => {
  test("DEFAULT_MAX_FILES is bounded for the release context budget", () => {
    expect(DEFAULT_MAX_FILES).toBe(200);
  });
});
