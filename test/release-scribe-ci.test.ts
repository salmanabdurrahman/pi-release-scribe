/**
 * Tests for the release-scribe CI script (Fase 12.2).
 *
 * Covers:
 *   - Script exits with non-zero when required --tag is missing.
 *   - Script exits with non-zero for invalid tags.
 *   - Script exits with non-zero when run outside a git repo.
 *   - Script writes draft files when no flags block it.
 *   - Script skips GitHub release when --no-github is set.
 *   - --no-draft-files skips writing draft files.
 *   - Script handles empty commit range gracefully.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Absolute path to the CI script (project root, resolved at import time).
const CI_SCRIPT_PATH = join(import.meta.dir, "..", "scripts", "release-scribe-ci.ts");

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

function runBunScript(
  scriptArgs: string[],
  cwd: string,
  timeoutMs = 20_000,
): { ok: boolean; code: number; stdout: string; stderr: string } {
  // Use absolute path so Bun resolves from any cwd.
  const result = Bun.spawnSync(["bun", "run", CI_SCRIPT_PATH, "--", ...scriptArgs], {
    cwd,
    timeout: timeoutMs,
  });

  const stdout = result.stdout.toString();
  const stderr = result.stderr.toString();
  const code = result.exitCode ?? 1;

  return { ok: code === 0, code, stdout, stderr };
}

function git(cwd: string, args: string[]): void {
  const result = Bun.spawnSync(["git", ...args], {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@test.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@test.com",
    },
  });
  if (result.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString()}`);
  }
}

async function createTestRepo(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "rs-ci-test-"));
  git(dir, ["init", "-b", "main"]);

  for (const msg of [
    "feat: initial commit",
    "fix: fix critical bug",
    "feat(api): add new endpoint",
    "chore: update deps",
    "docs: update readme",
    "fix: resolve edge case",
  ]) {
    git(dir, ["commit", "--allow-empty", "-m", msg]);
  }

  git(dir, ["tag", "v1.0.0"]);

  for (const msg of ["feat: add user dashboard", "fix: fix login redirect", "chore: bump lodash"]) {
    git(dir, ["commit", "--allow-empty", "-m", msg]);
  }

  return dir;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("release-scribe:ci script (subprocess)", () => {
  let repoDir: string;

  beforeEach(async () => {
    repoDir = await createTestRepo();
  });

  afterEach(async () => {
    await rm(repoDir, { recursive: true, force: true });
  });

  test("exits with non-zero when --tag is missing", () => {
    const result = runBunScript([], repoDir);
    expect(result.ok).toBe(false);
    expect(result.stdout).toContain("error");
  });

  test("exits with non-zero for invalid tag", () => {
    const result = runBunScript(["--tag", "not-a-valid-tag"], repoDir);
    expect(result.ok).toBe(false);
    expect(result.stdout).toContain("Invalid tag");
  });

  test("rejects token CLI arg to avoid secret leakage", () => {
    const result = runBunScript(["--tag", "v1.1.0", "--token", "secret"], repoDir);
    expect(result.ok).toBe(false);
    expect(result.stdout).toContain("--token is not supported");
  });

  test("rejects unknown flags", () => {
    const result = runBunScript(["--tag", "v1.1.0", "--wat"], repoDir);
    expect(result.ok).toBe(false);
    expect(result.stdout).toContain("Unknown flag: --wat");
  });

  test("exits with non-zero when run outside a git repo", async () => {
    const nonRepoDir = await mkdtemp(join(tmpdir(), "rs-ci-not-repo-"));
    try {
      const result = runBunScript(["--tag", "v1.2.0"], nonRepoDir);
      expect(result.ok).toBe(false);
      expect(result.stdout).toContain("not inside a git repository");
    } finally {
      await rm(nonRepoDir, { recursive: true, force: true });
    }
  });

  test("writes draft files with valid tag", () => {
    const result = runBunScript(
      ["--tag", "v1.1.0", "--draft", "--yes", "--no-github"],
      repoDir,
      30_000,
    );
    expect(result.ok).toBe(true);

    const mdPath = join(repoDir, ".pi", "release-scribe", "latest-draft.md");
    const jsonPath = join(repoDir, ".pi", "release-scribe", "latest-draft.json");

    expect(existsSync(mdPath)).toBe(true);
    expect(existsSync(jsonPath)).toBe(true);
  });

  test("--no-draft-files skips writing draft files", () => {
    const result = runBunScript(
      ["--tag", "v1.1.0", "--draft", "--yes", "--no-github", "--no-draft-files"],
      repoDir,
      30_000,
    );
    expect(result.ok).toBe(true);

    const mdPath = join(repoDir, ".pi", "release-scribe", "latest-draft.md");
    expect(existsSync(mdPath)).toBe(false);
  });

  test("handles empty commit range gracefully", async () => {
    const emptyDir = await mkdtemp(join(tmpdir(), "rs-ci-empty-"));
    try {
      git(emptyDir, ["init", "-b", "main"]);
      git(emptyDir, ["commit", "--allow-empty", "-m", "init"]);
      git(emptyDir, ["tag", "v1.0.0"]);

      const result = runBunScript(
        ["--tag", "v1.1.0", "--draft", "--yes", "--no-github", "--from", "v1.0.0", "--to", "HEAD"],
        emptyDir,
        30_000,
      );
      expect(result.ok).toBe(true);
      expect(result.stdout).toContain("commits: 0");
    } finally {
      await rm(emptyDir, { recursive: true, force: true });
    }
  });

  test("produces valid markdown draft", async () => {
    const result = runBunScript(
      ["--tag", "v1.1.0", "--draft", "--yes", "--no-github"],
      repoDir,
      30_000,
    );
    expect(result.ok).toBe(true);

    const mdPath = join(repoDir, ".pi", "release-scribe", "latest-draft.md");
    expect(existsSync(mdPath)).toBe(true);

    const content = await Bun.readableStreamToText(Bun.file(mdPath).stream());
    expect(content.length).toBeGreaterThan(0);
    expect(content).toContain("v1.1.0");
  });
});
