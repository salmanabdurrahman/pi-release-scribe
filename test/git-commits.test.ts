/**
 * Commit collection tests cover the bounded `git log <from>..<to>` parser
 * used by the release range flow.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  collectCommits,
  collectCommitsFromRoot,
  DEFAULT_MAX_BODY_CHARS,
  DEFAULT_MAX_COMMITS,
  detectMergeCommit,
  detectSquashCommit,
  extractIssueRefs,
  extractPrRefs,
  parseCommitLog,
} from "../src/git/commits";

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
  root = realpathSync(await mkdtemp(join(tmpdir(), "rs-commits-")));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("collectCommits", () => {
  test("returns empty list for an empty range", async () => {
    initRepo(root, "main");
    git(root, ["commit", "--allow-empty", "-m", "init"]);
    git(root, ["tag", "v0.1.0"]);

    const result = await collectCommits(root, "v0.1.0", "v0.1.0");
    expect(result.commits).toEqual([]);
    expect(result.truncated).toBe(false);
    expect(result.bodyTruncated).toBe(false);
    expect(result.returned).toBe(0);
  });

  test("returns empty list for a non-git directory", async () => {
    const result = await collectCommits(root, "v0.1.0", "HEAD");
    expect(result.commits).toEqual([]);
    expect(result.returned).toBe(0);
  });

  test("initial release with one commit includes root commit", async () => {
    initRepo(root, "main");
    git(root, ["commit", "--allow-empty", "-m", "feat: initial release"]);

    const result = await collectCommitsFromRoot(root, "HEAD");
    expect(result.returned).toBe(1);
    expect(result.commits[0]?.subject).toBe("feat: initial release");
  });

  test("initial release with multiple commits keeps root commit", async () => {
    initRepo(root, "main");
    git(root, ["commit", "--allow-empty", "-m", "feat: initial release"]);
    git(root, ["commit", "--allow-empty", "-m", "fix: polish docs"]);

    const result = await collectCommitsFromRoot(root, "HEAD");
    expect(result.returned).toBe(2);
    expect(result.commits.map((commit) => commit.subject)).toEqual([
      "fix: polish docs",
      "feat: initial release",
    ]);
  });

  test("throws a clear error for invalid refs", async () => {
    initRepo(root, "main");
    git(root, ["commit", "--allow-empty", "-m", "init"]);

    await expect(collectCommits(root, "v9.9.9", "HEAD")).rejects.toThrow("unknown revision");
  });

  test("collects commits in reverse chronological order with full metadata", async () => {
    initRepo(root, "main");
    git(root, ["commit", "--allow-empty", "-m", "init"]);
    git(root, ["tag", "v0.1.0"]);
    git(root, ["commit", "--allow-empty", "-m", "feat: add login (#123)"]);
    git(root, ["commit", "--allow-empty", "-m", "fix: handle #456"]);
    git(root, ["commit", "--allow-empty", "-m", "chore: bump deps"]);

    const result = await collectCommits(root, "v0.1.0", "HEAD");
    expect(result.returned).toBe(3);
    expect(result.truncated).toBe(false);
    expect(result.bodyTruncated).toBe(false);

    const [first, second, third] = result.commits;
    expect(first?.subject).toBe("chore: bump deps");
    expect(second?.subject).toBe("fix: handle #456");
    expect(third?.subject).toBe("feat: add login (#123)");

    for (const commit of result.commits) {
      expect(commit.sha).toMatch(/^[0-9a-f]{40}$/u);
      expect(commit.shortSha).toMatch(/^[0-9a-f]{7,12}$/u);
      expect(commit.authorName).toBe("Release Scribe Test");
      expect(commit.authorEmail).toBe("test@example.com");
      expect(commit.date).toMatch(/^\d{4}-\d{2}-\d{2}T/u);
      expect(commit.isMergeCommit).toBe(false);
      expect(commit.isSquashCommit).toBe(false);
    }
  });

  test("extracts PR refs from `(#123)` form", async () => {
    initRepo(root, "main");
    git(root, ["commit", "--allow-empty", "-m", "init"]);
    git(root, ["tag", "v0.1.0"]);
    git(root, ["commit", "--allow-empty", "-m", "feat: combo (#12, #34)"]);

    const result = await collectCommits(root, "v0.1.0", "HEAD");
    const [commit] = result.commits;
    expect(commit?.prRefs).toEqual(["#12", "#34"]);
  });

  test("extracts issue refs from subject and body", async () => {
    initRepo(root, "main");
    git(root, ["commit", "--allow-empty", "-m", "init"]);
    git(root, ["tag", "v0.1.0"]);
    // `-F` from a file with a blank line between subject and body so git
    // records a real commit body (which is what `%b` emits).
    const msgFile = join(root, "msg.txt");
    await writeFile(msgFile, "fix: handle GH-77\n\nCloses #88 and references ISSUE-99.\n");
    git(root, ["commit", "--allow-empty", "-F", msgFile]);

    const result = await collectCommits(root, "v0.1.0", "HEAD");
    const [commit] = result.commits;
    expect(commit?.issueRefs).toEqual(["GH-77", "#88", "ISSUE-99"]);
  });

  test("detects merge commits by subject prefix", async () => {
    initRepo(root, "main");
    git(root, ["commit", "--allow-empty", "-m", "init on main"]);
    // Resolve HEAD to a SHA so the range argument can stay clear of
    // shell metacharacters like `~` (the safety helper rejects `~`).
    const baseSha = git(root, ["rev-parse", "HEAD"]).stdout.trim();
    // Create a feature branch and merge it back so the merge commit is
    // recorded in the parent repo.
    git(root, ["checkout", "-b", "feature"]);
    git(root, ["commit", "--allow-empty", "-m", "feat: feature work"]);
    git(root, ["checkout", "main"]);
    git(root, ["merge", "--no-ff", "feature", "-m", "Merge branch 'feature'"]);

    const result = await collectCommits(root, baseSha, "HEAD");
    const merge = result.commits.find((commit) => commit.isMergeCommit);
    expect(merge?.subject).toMatch(/^merge /iu);
  });

  test("detects squash commits by `squash!` subject prefix", async () => {
    initRepo(root, "main");
    git(root, ["commit", "--allow-empty", "-m", "init"]);
    git(root, ["tag", "v0.1.0"]);
    git(root, ["commit", "--allow-empty", "-m", "squash! add hello"]);

    const result = await collectCommits(root, "v0.1.0", "HEAD");
    const [commit] = result.commits;
    expect(commit?.isSquashCommit).toBe(true);
  });

  test("truncates large bodies and reports bodyTruncated", async () => {
    initRepo(root, "main");
    git(root, ["commit", "--allow-empty", "-m", "init"]);
    git(root, ["tag", "v0.1.0"]);
    // `-F` with a blank line so the body is actually recorded.
    const longBody = `${"x".repeat(5_000)}`;
    const msgFile = join(root, "msg.txt");
    await writeFile(msgFile, `feat: huge commit\n\n${longBody}\n`);
    git(root, ["commit", "--allow-empty", "-F", msgFile]);

    const result = await collectCommits(root, "v0.1.0", "HEAD", {
      maxBodyChars: 64,
    });
    expect(result.bodyTruncated).toBe(true);
    const [commit] = result.commits;
    expect(commit?.body?.length ?? 0).toBeLessThanOrEqual(64);
  });

  test("enforces maxCommits and reports truncated", async () => {
    initRepo(root, "main");
    git(root, ["commit", "--allow-empty", "-m", "init"]);
    git(root, ["tag", "v0.1.0"]);
    for (let i = 0; i < 10; i += 1) {
      git(root, ["commit", "--allow-empty", `-m`, `feat: change ${i}`]);
    }

    const result = await collectCommits(root, "v0.1.0", "HEAD", {
      maxCommits: 4,
    });
    expect(result.returned).toBe(4);
    expect(result.truncated).toBe(true);
  });
});

describe("parser helpers", () => {
  test("parseCommitLog returns empty for empty input", () => {
    const result = parseCommitLog("", { maxCommits: 10, maxBodyChars: 100 });
    expect(result.commits).toEqual([]);
    expect(result.returned).toBe(0);
  });

  test("parseCommitLog skips malformed records", () => {
    const malformed = "\x1e\x1fonly-four-fields";
    const result = parseCommitLog(malformed, { maxCommits: 10, maxBodyChars: 100 });
    expect(result.commits).toEqual([]);
  });

  test("extractIssueRefs returns unique refs in first-appearance order", () => {
    const refs = extractIssueRefs("fix #1 and #2; revisit #1; see GH-3 and ISSUE-4");
    expect(refs).toEqual(["#1", "#2", "GH-3", "ISSUE-4"]);
  });

  test("extractPrRefs pulls numbers from `(#N, #M)` form", () => {
    const refs = extractPrRefs("feat: combo (#1, #2)");
    expect(refs).toEqual(["#1", "#2"]);
  });

  test("detectMergeCommit handles common merge prefixes", () => {
    expect(detectMergeCommit("Merge branch 'foo'")).toBe(true);
    expect(detectMergeCommit("Merge: foo bar")).toBe(true);
    expect(detectMergeCommit("feat: something")).toBe(false);
  });

  test("detectSquashCommit handles body markers", () => {
    expect(detectSquashCommit("Squash! add hello", "")).toBe(true);
    expect(detectSquashCommit("feat: hi", "Squashed commit of the following:")).toBe(true);
    expect(detectSquashCommit("feat: hi", "regular body")).toBe(false);
  });
});

describe("default ceilings", () => {
  test("match the default output budgets", () => {
    expect(DEFAULT_MAX_COMMITS).toBe(500);
    expect(DEFAULT_MAX_BODY_CHARS).toBe(2_000);
  });
});
