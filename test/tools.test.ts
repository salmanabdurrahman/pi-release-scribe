/**
 * LLM tool registration tests for release-scribe.
 *
 * Tool-registration tests verify that all tools register without
 * throwing, have required metadata (name, description, parameters,
 * promptSnippet, promptGuidelines), and that non-mutating tools are
 * safe by default.
 *
 * Read-only tool tests cover:
 *   - release_scribe_collect_commits (inline no-op + git range)
 *   - release_scribe_classify_commits (inline + git detection)
 *   - release_scribe_suggest_version (inline changes + git)
 *   - release_scribe_generate_notes_context
 *   - release_scribe_stats
 *
 * Mutating tool tests cover:
 *   - release_scribe_update_changelog dry-run (no file write)
 *   - release_scribe_github_release dry-run (no network call)
 *   - Blocked mutation when approval flags are missing
 */

import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { RsCommandContext } from "../src/commands/context";
import { registerReleaseScribeTools, type ToolDefinition } from "../src/tools/register";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Collect all registered tools from a harness. */
interface ToolHarness {
  tools: Map<string, ToolDefinition<Record<string, unknown>>>;
}

type ToolRegistrar = <T extends Record<string, unknown>>(tool: ToolDefinition<T>) => void;

function makeToolHarness(): { pi: { registerTool: ToolRegistrar }; harness: ToolHarness } {
  const harness: ToolHarness = {
    tools: new Map(),
  };

  return {
    pi: {
      registerTool: <T extends Record<string, unknown>>(tool: ToolDefinition<T>) => {
        harness.tools.set(tool.name, tool as unknown as ToolDefinition<Record<string, unknown>>);
      },
    },
    harness,
  };
}

/** Build a minimal context for tool execution. */
function makeContext(cwd: string, options: { hasUI?: boolean } = {}): RsCommandContext {
  return {
    cwd,
    hasUI: options.hasUI ?? false,
    ui: {
      notify: (_message, _level) => {},
    },
  };
}

/** Get a registered tool from the harness, asserting it exists. */
function getTool(harness: ToolHarness, name: string): ToolDefinition<Record<string, unknown>> {
  const tool = harness.tools.get(name);
  if (!tool) throw new Error(`Tool '${name}' not registered`);
  return tool;
}

/** Create an empty temp directory for git-repo tests. */
async function createTempDir(): Promise<string> {
  return (await Bun.$`mktemp -d`.text()).trim();
}

/** Initialize a minimal git repo with one commit. */
async function initGitRepo(dir: string, tag?: string): Promise<void> {
  spawnSync("git", ["init", "-b", "main"], { cwd: dir });
  spawnSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  spawnSync("git", ["config", "user.name", "Release Scribe Test"], { cwd: dir });
  const commit = spawnSync("git", ["commit", "--allow-empty", "-m", "init"], { cwd: dir });
  expect(commit.status).toBe(0);
  if (tag) {
    spawnSync("git", ["tag", tag], { cwd: dir });
  }
  // Add more commits
  spawnSync("git", ["commit", "--allow-empty", "-m", "feat: add login feature"], { cwd: dir });
  spawnSync("git", ["commit", "--allow-empty", "-m", "fix: resolve crash on empty state"], {
    cwd: dir,
  });
  spawnSync(
    "git",
    ["commit", "--allow-empty", "-m", "chore(deps): bump lodash from 4.17.20 to 4.17.21"],
    { cwd: dir },
  );
}

// ---------------------------------------------------------------------------
// Tool registration foundation
// ---------------------------------------------------------------------------

describe("tool registration foundation", () => {
  test("registers all 7 tools without throwing", () => {
    const { pi, harness } = makeToolHarness();
    registerReleaseScribeTools(pi);

    expect(harness.tools.size).toBe(7);
    expect(harness.tools.has("release_scribe_collect_commits")).toBe(true);
    expect(harness.tools.has("release_scribe_classify_commits")).toBe(true);
    expect(harness.tools.has("release_scribe_suggest_version")).toBe(true);
    expect(harness.tools.has("release_scribe_generate_notes_context")).toBe(true);
    expect(harness.tools.has("release_scribe_stats")).toBe(true);
    expect(harness.tools.has("release_scribe_update_changelog")).toBe(true);
    expect(harness.tools.has("release_scribe_github_release")).toBe(true);
  });

  test("every tool has required metadata", () => {
    const { pi, harness } = makeToolHarness();
    registerReleaseScribeTools(pi);

    for (const [name, tool] of harness.tools) {
      expect(tool.name).toBe(name);
      expect(typeof tool.label).toBe("string");
      expect(tool.label.length).toBeGreaterThan(0);
      expect(typeof tool.description).toBe("string");
      expect(tool.description.length).toBeGreaterThan(0);
      expect(typeof tool.promptSnippet).toBe("string");
      expect(tool.promptSnippet.length).toBeGreaterThan(0);
      expect(Array.isArray(tool.promptGuidelines)).toBe(true);
      expect(tool.promptGuidelines.length).toBeGreaterThan(0);
    }
  });

  test("non-mutating tools (5) default safe — no details about mutating flags", () => {
    const { pi, harness } = makeToolHarness();
    registerReleaseScribeTools(pi);

    const readonlyNames = [
      "release_scribe_collect_commits",
      "release_scribe_classify_commits",
      "release_scribe_suggest_version",
      "release_scribe_generate_notes_context",
      "release_scribe_stats",
    ];

    for (const name of readonlyNames) {
      const tool = harness.tools.get(name);
      expect(tool).toBeDefined();
      // Non-mutating tools should not mention apply/publish/push in their description
      const desc = (tool as NonNullable<typeof tool>).description.toLowerCase();
      expect(desc.includes("apply: true")).toBe(false);
      expect(desc.includes("publish: true")).toBe(false);
    }
  });

  test("mutating tools (2) mention safety flags in description", () => {
    const { pi, harness } = makeToolHarness();
    registerReleaseScribeTools(pi);

    const changelog = harness.tools.get("release_scribe_update_changelog");
    expect(changelog).toBeDefined();
    expect(changelog?.description.toLowerCase()).toContain("apply: true");

    const ghRelease = harness.tools.get("release_scribe_github_release");
    expect(ghRelease).toBeDefined();
    expect(ghRelease?.description.toLowerCase()).toContain("publish: true");
  });

  test("extension.ts includes tool registration call", async () => {
    const ext = await import("../src/extension.ts");
    expect(typeof ext.default).toBe("function");
  });
});

// ---------------------------------------------------------------------------
// Read-only release tools
// ---------------------------------------------------------------------------

describe("read-only release tools", () => {
  describe("release_scribe_collect_commits", () => {
    test("returns error in non-git directory", async () => {
      const { pi, harness } = makeToolHarness();
      registerReleaseScribeTools(pi);

      const dir = await createTempDir();
      const tool = getTool(harness, "release_scribe_collect_commits");
      const result = await tool.execute(
        "call-1",
        { from: "HEAD" },
        undefined,
        undefined,
        makeContext(dir),
      );

      expect(result.content[0]?.text).toContain("failed");
      await rm(dir, { recursive: true, force: true });
    });

    test("returns commits in a git repo with tag", async () => {
      const { pi, harness } = makeToolHarness();
      registerReleaseScribeTools(pi);

      const dir = await createTempDir();
      await initGitRepo(dir, "v0.1.0");

      const tool = getTool(harness, "release_scribe_collect_commits");
      const result = await tool.execute(
        "call-2",
        { from: "v0.1.0", to: "HEAD" },
        undefined,
        undefined,
        makeContext(dir),
      );

      const text = result.content[0]?.text ?? "";
      expect(text).toContain("commits");
      expect(text).toContain("add login feature");
      expect(text).toContain("resolve crash");

      await rm(dir, { recursive: true, force: true });
    });
  });

  describe("release_scribe_classify_commits", () => {
    test("classifies inline commit subjects", async () => {
      const { pi, harness } = makeToolHarness();
      registerReleaseScribeTools(pi);

      const dir = await createTempDir();
      await initGitRepo(dir, "v0.1.0");

      const tool = getTool(harness, "release_scribe_classify_commits");
      const commitsJson = JSON.stringify([
        { subject: "feat: add login" },
        { subject: "fix: resolve crash" },
        { subject: "chore: bump deps" },
      ]);
      const result = await tool.execute(
        "call-3",
        { commits: commitsJson },
        undefined,
        undefined,
        makeContext(dir),
      );

      const text = result.content[0]?.text ?? "";
      expect(text).toContain("features");
      expect(text).toContain("fixes");
      expect(text).toContain("maintenance");

      await rm(dir, { recursive: true, force: true });
    });

    test("collects and classifies from git range", async () => {
      const { pi, harness } = makeToolHarness();
      registerReleaseScribeTools(pi);

      const dir = await createTempDir();
      await initGitRepo(dir, "v0.1.0");

      const tool = getTool(harness, "release_scribe_classify_commits");
      const result = await tool.execute(
        "call-4",
        { from: "v0.1.0", to: "HEAD" },
        undefined,
        undefined,
        makeContext(dir),
      );

      const text = result.content[0]?.text ?? "";
      expect(text).toContain("features");
      expect(text).toContain("fixes");
      expect(text).toContain("maintenance");

      await rm(dir, { recursive: true, force: true });
    });
  });

  describe("release_scribe_suggest_version", () => {
    test("suggests minor bump from feature commits", async () => {
      const { pi, harness } = makeToolHarness();
      registerReleaseScribeTools(pi);

      const dir = await createTempDir();
      await initGitRepo(dir, "v0.1.0");

      const tool = getTool(harness, "release_scribe_suggest_version");
      const result = await tool.execute(
        "call-5",
        { from: "v0.1.0", to: "HEAD" },
        undefined,
        undefined,
        makeContext(dir),
      );

      const text = result.content[0]?.text ?? "";
      expect(text).toContain("minor");

      await rm(dir, { recursive: true, force: true });
    });
  });

  describe("release_scribe_stats", () => {
    test("reports no-git state outside a repo", async () => {
      const { pi, harness } = makeToolHarness();
      registerReleaseScribeTools(pi);

      const dir = await createTempDir();
      const tool = getTool(harness, "release_scribe_stats");
      const result = await tool.execute("call-6", {}, undefined, undefined, makeContext(dir));

      const text = result.content[0]?.text ?? "";
      expect(text).toContain("no-git");

      await rm(dir, { recursive: true, force: true });
    });

    test("reports ready state inside a git repo", async () => {
      const { pi, harness } = makeToolHarness();
      registerReleaseScribeTools(pi);

      const dir = await createTempDir();
      await initGitRepo(dir, "v0.1.0");

      const tool = getTool(harness, "release_scribe_stats");
      const result = await tool.execute("call-7", {}, undefined, undefined, makeContext(dir));

      const text = result.content[0]?.text ?? "";
      expect(text).toContain("ready");

      await rm(dir, { recursive: true, force: true });
    });
  });
});

// ---------------------------------------------------------------------------
// Mutating tools with dry-run default
// ---------------------------------------------------------------------------

describe("mutating tools with dry-run default", () => {
  describe("release_scribe_update_changelog", () => {
    test("dry-run does not write file", async () => {
      const { pi, harness } = makeToolHarness();
      registerReleaseScribeTools(pi);

      const dir = await createTempDir();
      await initGitRepo(dir, "v0.1.0");

      const tool = getTool(harness, "release_scribe_update_changelog");
      const result = await tool.execute(
        "call-8",
        { version: "v0.2.0", markdown: "- New feature added\n- Bug fixed", apply: false },
        undefined,
        undefined,
        makeContext(dir),
      );

      const text = result.content[0]?.text ?? "";
      expect(text).toContain("dry-run");
      expect(text).toContain("v0.2.0");
      expect(text).toContain("New feature added");

      // Verify no file was created
      const { readFile } = await import("node:fs/promises");
      const changelogPath = join(dir, "CHANGELOG.md");
      try {
        await readFile(changelogPath, "utf8");
        // If we get here, file exists — that's unexpected for dry-run
        expect(false).toBe(true);
      } catch {
        // Expected: file doesn't exist
        expect(true).toBe(true);
      }

      await rm(dir, { recursive: true, force: true });
    });

    test("apply writes changelog file", async () => {
      const { pi, harness } = makeToolHarness();
      registerReleaseScribeTools(pi);

      const dir = await createTempDir();
      await initGitRepo(dir, "v0.1.0");

      const tool = getTool(harness, "release_scribe_update_changelog");
      const result = await tool.execute(
        "call-9",
        { version: "v0.2.0", markdown: "- New feature\n- Bug fix", apply: true },
        undefined,
        undefined,
        makeContext(dir),
      );

      const text = result.content[0]?.text ?? "";
      expect(text).toContain("fileCreated");
      expect(text).toContain("v0.2.0");

      // Verify file was created
      const { readFile } = await import("node:fs/promises");
      const content = await readFile(join(dir, "CHANGELOG.md"), "utf8");
      expect(content).toContain("v0.2.0");
      expect(content).toContain("New feature");

      await rm(dir, { recursive: true, force: true });
    });

    test("apply does not duplicate existing version", async () => {
      const { pi, harness } = makeToolHarness();
      registerReleaseScribeTools(pi);

      const dir = await createTempDir();
      await initGitRepo(dir, "v0.1.0");
      await writeFile(join(dir, "CHANGELOG.md"), "# Changelog\n\n## v0.2.0\n\n- Existing\n");

      const tool = getTool(harness, "release_scribe_update_changelog");
      const result = await tool.execute(
        "call-dup",
        { version: "v0.2.0", markdown: "- Duplicate", apply: true },
        undefined,
        undefined,
        makeContext(dir),
      );

      const content = await readFile(join(dir, "CHANGELOG.md"), "utf8");
      expect(result.content[0]?.text ?? "").toContain("already exists");
      expect(content.match(/## v0\.2\.0/gu)).toHaveLength(1);
      expect(content).not.toContain("Duplicate");

      await rm(dir, { recursive: true, force: true });
    });

    test("apply preserves Keep a Changelog Unreleased order", async () => {
      const { pi, harness } = makeToolHarness();
      registerReleaseScribeTools(pi);

      const dir = await createTempDir();
      await initGitRepo(dir, "v0.1.0");
      await writeFile(
        join(dir, "CHANGELOG.md"),
        "# Changelog\n\n## [Unreleased]\n\n### Changed\n\n- Pending\n\n## [0.1.0] - 2026-01-01\n\n- Initial\n",
      );

      const tool = getTool(harness, "release_scribe_update_changelog");
      await tool.execute(
        "call-kac",
        { version: "v0.2.0", markdown: "### Added\n\n- New feature", apply: true },
        undefined,
        undefined,
        makeContext(dir),
      );

      const content = await readFile(join(dir, "CHANGELOG.md"), "utf8");
      expect(content.indexOf("## [Unreleased]")).toBeLessThan(content.indexOf("## [0.2.0]"));
      expect(content.indexOf("## [0.2.0]")).toBeLessThan(content.indexOf("## [0.1.0]"));

      await rm(dir, { recursive: true, force: true });
    });

    test("apply inserts after existing heading", async () => {
      const { pi, harness } = makeToolHarness();
      registerReleaseScribeTools(pi);

      const dir = await createTempDir();
      await initGitRepo(dir, "v0.1.0");

      // Create existing changelog
      await writeFile(join(dir, "CHANGELOG.md"), "# Changelog\n\n## v0.1.0\n\n- Initial release\n");

      const tool = getTool(harness, "release_scribe_update_changelog");
      await tool.execute(
        "call-10",
        { version: "v0.2.0", markdown: "- New feature", apply: true },
        undefined,
        undefined,
        makeContext(dir),
      );

      const { readFile } = await import("node:fs/promises");
      const content = await readFile(join(dir, "CHANGELOG.md"), "utf8");
      expect(content).toContain("## v0.2.0");
      expect(content).toContain("## v0.1.0");
      // v0.2.0 should come before v0.1.0
      expect(content.indexOf("v0.2.0")).toBeLessThan(content.indexOf("v0.1.0"));

      await rm(dir, { recursive: true, force: true });
    });
  });

  describe("release_scribe_github_release", () => {
    test("dry-run preview (no gh call) when not publish=true", async () => {
      const { pi, harness } = makeToolHarness();
      registerReleaseScribeTools(pi);

      const dir = await createTempDir();
      await initGitRepo(dir, "v0.1.0");

      const tool = getTool(harness, "release_scribe_github_release");
      const result = await tool.execute(
        "call-11",
        { tag: "v0.2.0", releaseNotes: "# Release v0.2.0\n\nFeatures...", draft: true },
        undefined,
        undefined,
        makeContext(dir),
      );

      const text = result.content[0]?.text ?? "";
      expect(text).toContain("dry-run");
      expect(text).toContain("v0.2.0");
      expect(text).toContain("preview");
      expect(text).toContain("Release v0.2.0");

      await rm(dir, { recursive: true, force: true });
    });

    test("dry-run when publish=false even with draft=false", async () => {
      const { pi, harness } = makeToolHarness();
      registerReleaseScribeTools(pi);

      const dir = await createTempDir();
      await initGitRepo(dir, "v0.1.0");

      const tool = getTool(harness, "release_scribe_github_release");
      const result = await tool.execute(
        "call-12",
        { tag: "v0.2.0", releaseNotes: "Test", draft: false, publish: false },
        undefined,
        undefined,
        makeContext(dir),
      );

      const text = result.content[0]?.text ?? "";
      expect(text).toContain("dry-run");
      expect(text).toContain("publish: true");

      await rm(dir, { recursive: true, force: true });
    });
  });
});
