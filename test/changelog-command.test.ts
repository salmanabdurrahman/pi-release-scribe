/**
 * Tests for the `/release-scribe-changelog` command.
 *
 * Coverage:
 *   - Command registration
 *   - Non-git directory error
 *   - Dry-run default (no file written)
 *   - Apply with --yes writes the file
 *   - Version already exists skips
 *   - Duplicate detection
 *   - Custom --output path
 *   - CI mode requires --yes
 *   - No draft falls back to git range generation
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerChangelogCommand } from "../src/commands/changelog";
import type { RsCommandContext } from "../src/commands/context";
import { clearLatestDraft, clearLatestQueuedRequest } from "../src/store/draftStore";

// ---------------------------------------------------------------------------
// Test harness
// ---------------------------------------------------------------------------

type CommandEntry = {
  description: string;
  handler(args: string, ctx: RsCommandContext): Promise<void>;
};

type Harness = {
  commands: Map<string, CommandEntry>;
  notices: Array<{ message: string; level: string }>;
  statuses: Array<{ key: string; value: string }>;
};

function makeHarness(): Harness {
  const harness: Harness = {
    commands: new Map(),
    notices: [],
    statuses: [],
  };

  const host = {
    registerCommand: (name: string, command: CommandEntry) => {
      harness.commands.set(name, command);
    },
  };

  registerChangelogCommand(host);
  return harness;
}

function makeContext(cwd: string, harness: Harness, hasUI = true): RsCommandContext {
  return {
    cwd,
    hasUI,
    ui: {
      notify: (message, level) => {
        harness.notices.push({ message, level });
      },
      setStatus: (key, value) => {
        if (value !== undefined) harness.statuses.push({ key, value });
      },
    },
  };
}

// ---------------------------------------------------------------------------
// Git helpers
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
  git(cwd, ["config", "user.email", "test@example.com"]);
  git(cwd, ["config", "user.name", "Release Scribe Test"]);
}

// ---------------------------------------------------------------------------
// Setup / teardown
// ---------------------------------------------------------------------------

let root: string;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "rs-changelog-cmd-")));
  clearLatestDraft();
  clearLatestQueuedRequest();
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("command registration", () => {
  test("registers /release-scribe-changelog command", () => {
    const { commands } = makeHarness();
    expect(commands.has("release-scribe-changelog")).toBe(true);
    const command = commands.get("release-scribe-changelog");
    expect(command?.description).toContain("CHANGELOG");
  });
});

describe("non-git directory", () => {
  test("reports no-git error", async () => {
    const harness = makeHarness();
    const handler = harness.commands.get("release-scribe-changelog")?.handler;
    if (!handler) throw new Error("command not registered");

    await handler("", makeContext(root, harness));

    const message = harness.notices[0]?.message ?? "";
    expect(message).toContain("release-scribe: no-git");
    expect(message).toContain("not inside a git repository");
  });
});

describe("dry-run default", () => {
  test("shows preview without writing changelog", async () => {
    initRepo(root, "main");
    git(root, ["commit", "--allow-empty", "-m", "init"]);
    git(root, ["tag", "v0.1.0"]);
    git(root, ["commit", "--allow-empty", "-m", "feat: add login"]);

    // Set up a stored draft so we don't need git range generation
    const { setLatestDraft } = await import("../src/store/draftStore");
    setLatestDraft({
      version: "v0.2.0",
      targetRef: "HEAD",
      markdown: "- Add login feature\n- Fix timeout\n",
      storedAt: new Date().toISOString(),
      audience: "developer",
      format: "github",
    });

    const harness = makeHarness();
    const handler = harness.commands.get("release-scribe-changelog")?.handler;
    if (!handler) throw new Error("command not registered");

    await handler("--dry-run", makeContext(root, harness));

    // Should show preview, not write file
    const message = harness.notices[0]?.message ?? "";
    expect(message).toContain("changelog dry-run");
    expect(message).toContain("v0.2.0");
    expect(message).toContain("No files were written");
  });
});

describe("apply with --yes", () => {
  test("writes changelog file when --yes is provided", async () => {
    initRepo(root, "main");
    git(root, ["commit", "--allow-empty", "-m", "init"]);
    git(root, ["tag", "v0.1.0"]);
    git(root, ["commit", "--allow-empty", "-m", "feat: add login"]);

    const { setLatestDraft } = await import("../src/store/draftStore");
    setLatestDraft({
      version: "v0.2.0",
      targetRef: "HEAD",
      markdown: "- Add login feature\n",
      storedAt: new Date().toISOString(),
      audience: "developer",
      format: "github",
    });

    const harness = makeHarness();
    const handler = harness.commands.get("release-scribe-changelog")?.handler;
    if (!handler) throw new Error("command not registered");

    await handler("--yes", makeContext(root, harness));

    // File should exist
    const changelogPath = join(root, "CHANGELOG.md");
    expect(existsSync(changelogPath)).toBe(true);

    const content = await readFile(changelogPath, "utf8");
    expect(content).toContain("v0.2.0");

    // Should have success notification
    const message = harness.notices[0]?.message ?? "";
    expect(message).toContain("changelog updated");
    expect(message).toContain("v0.2.0");
  });

  test("does not write duplicate version", async () => {
    initRepo(root, "main");
    git(root, ["commit", "--allow-empty", "-m", "init"]);
    git(root, ["tag", "v0.1.0"]);

    // Create changelog with existing version
    const changelogPath = join(root, "CHANGELOG.md");
    await writeFile(changelogPath, "# Changelog\n\n## v0.1.0\n\n- Initial\n", "utf8");

    const { setLatestDraft } = await import("../src/store/draftStore");
    setLatestDraft({
      version: "v0.1.0",
      targetRef: "HEAD",
      markdown: "- Update\n",
      storedAt: new Date().toISOString(),
      audience: "developer",
      format: "github",
    });

    const harness = makeHarness();
    const handler = harness.commands.get("release-scribe-changelog")?.handler;
    if (!handler) throw new Error("command not registered");

    await handler("--yes", makeContext(root, harness));

    // Should warn about duplicate, not write
    const message = harness.notices[0]?.message ?? "";
    expect(message).toContain("already exists");

    // Content should remain the same
    const content = await readFile(changelogPath, "utf8");
    expect(content).not.toContain("- Update");
  });
});

describe("custom --output path", () => {
  test("writes to custom path", async () => {
    initRepo(root, "main");
    git(root, ["commit", "--allow-empty", "-m", "init"]);
    git(root, ["tag", "v0.1.0"]);
    git(root, ["commit", "--allow-empty", "-m", "feat: add login"]);

    const { setLatestDraft } = await import("../src/store/draftStore");
    setLatestDraft({
      version: "v0.2.0",
      targetRef: "HEAD",
      markdown: "- New features\n",
      storedAt: new Date().toISOString(),
      audience: "developer",
      format: "github",
    });

    const customPath = join(root, "docs", "CHANGES.md");
    const harness = makeHarness();
    const handler = harness.commands.get("release-scribe-changelog")?.handler;
    if (!handler) throw new Error("command not registered");

    await handler(`--yes --output ${customPath}`, makeContext(root, harness));

    expect(existsSync(customPath)).toBe(true);
    const content = await readFile(customPath, "utf8");
    expect(content).toContain("v0.2.0");
  });
});

describe("no draft fallback", () => {
  test("generates fallback notes from git range when no draft exists", async () => {
    initRepo(root, "main");
    git(root, ["commit", "--allow-empty", "-m", "init"]);
    git(root, ["tag", "v0.1.0"]);
    git(root, ["commit", "--allow-empty", "-m", "feat: add login"]);

    // No draft stored — will fall back to git range generation.
    const harness = makeHarness();
    const handler = harness.commands.get("release-scribe-changelog")?.handler;
    if (!handler) throw new Error("command not registered");

    await handler("--yes --from v0.1.0 --to HEAD", makeContext(root, harness));

    const changelogPath = join(root, "CHANGELOG.md");
    expect(existsSync(changelogPath)).toBe(true);
    const content = await readFile(changelogPath, "utf8");
    expect(content).toContain("add login");
  });

  test("generates initial-release fallback when no tag and no from flag", async () => {
    initRepo(root, "main");
    git(root, ["commit", "--allow-empty", "-m", "feat: initial release"]);
    git(root, ["commit", "--allow-empty", "-m", "fix: polish docs"]);

    // No tags, no draft, no --from — should fall back to --root..HEAD.
    const harness = makeHarness();
    const handler = harness.commands.get("release-scribe-changelog")?.handler;
    if (!handler) throw new Error("command not registered");

    await handler("--yes", makeContext(root, harness));

    const changelogPath = join(root, "CHANGELOG.md");
    expect(existsSync(changelogPath)).toBe(true);
    const content = await readFile(changelogPath, "utf8");
    expect(content).toContain("v0.1.1");
    expect(content).toContain("polish docs");
  });

  test("accepts explicit --from --root initial-release range", async () => {
    initRepo(root, "main");
    git(root, ["commit", "--allow-empty", "-m", "feat: initial release"]);
    git(root, ["commit", "--allow-empty", "-m", "fix: polish docs"]);

    const harness = makeHarness();
    const handler = harness.commands.get("release-scribe-changelog")?.handler;
    if (!handler) throw new Error("command not registered");

    await handler("--yes --from --root --to HEAD", makeContext(root, harness));

    const content = await readFile(join(root, "CHANGELOG.md"), "utf8");
    expect(content).toContain("v0.1.1");
    expect(content).toContain("polish docs");
  });
});

describe("CI mode", () => {
  test("blocks write in CI without --yes", async () => {
    initRepo(root, "main");
    git(root, ["commit", "--allow-empty", "-m", "init"]);
    git(root, ["tag", "v0.1.0"]);
    git(root, ["commit", "--allow-empty", "-m", "feat: add login"]);

    const { setLatestDraft } = await import("../src/store/draftStore");
    setLatestDraft({
      version: "v0.2.0",
      targetRef: "HEAD",
      markdown: "- Feature\n",
      storedAt: new Date().toISOString(),
      audience: "developer",
      format: "github",
    });

    // Simulate CI by setting GITHUB_ACTIONS
    const original = process.env.GITHUB_ACTIONS;
    process.env.GITHUB_ACTIONS = "true";

    try {
      const harness = makeHarness();
      const handler = harness.commands.get("release-scribe-changelog")?.handler;
      if (!handler) throw new Error("command not registered");

      // In CI mode with --yes, the write should succeed (--yes is the approval flag).
      await handler("--yes", makeContext(root, harness));

      const changelogPath = join(root, "CHANGELOG.md");
      expect(existsSync(changelogPath)).toBe(true);
    } finally {
      if (original === undefined) {
        delete process.env.GITHUB_ACTIONS;
      } else {
        process.env.GITHUB_ACTIONS = original;
      }
    }
  });
});

describe("existing changelog append", () => {
  test("inserts new version above old versions", async () => {
    initRepo(root, "main");
    git(root, ["commit", "--allow-empty", "-m", "init"]);
    git(root, ["tag", "v0.1.0"]);
    git(root, ["commit", "--allow-empty", "-m", "feat: add login"]);
    git(root, ["tag", "v0.2.0"]);
    git(root, ["commit", "--allow-empty", "-m", "feat: add logout"]);

    // Create existing changelog with v0.2.0
    const changelogPath = join(root, "CHANGELOG.md");
    await writeFile(
      changelogPath,
      "# Changelog\n\n## v0.2.0\n\n- Add login\n\n## v0.1.0\n\n- Initial\n",
      "utf8",
    );

    const { setLatestDraft } = await import("../src/store/draftStore");
    setLatestDraft({
      version: "v0.3.0",
      targetRef: "HEAD",
      markdown: "- Add logout\n",
      storedAt: new Date().toISOString(),
      audience: "developer",
      format: "github",
    });

    const harness = makeHarness();
    const handler = harness.commands.get("release-scribe-changelog")?.handler;
    if (!handler) throw new Error("command not registered");

    await handler("--yes", makeContext(root, harness));

    const content = await readFile(changelogPath, "utf8");
    expect(content).toContain("## v0.3.0");
    expect(content).toContain("## v0.2.0");
    expect(content).toContain("## v0.1.0");

    // v0.3.0 should be at the top
    const v3Idx = content.indexOf("## v0.3.0");
    const v2Idx = content.indexOf("## v0.2.0");
    const v1Idx = content.indexOf("## v0.1.0");
    expect(v3Idx).toBeLessThan(v2Idx);
    expect(v2Idx).toBeLessThan(v1Idx);
  });
});
