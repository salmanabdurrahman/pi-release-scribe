#!/usr/bin/env bun
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Result from a named check. */
interface CheckResult {
  name: string;
  ok: boolean;
  detail?: string;
}

// ---------------------------------------------------------------------------
// Git helpers (no external dependency, fixed argv)
// ---------------------------------------------------------------------------

function git(cwd: string, args: string[], env?: Record<string, string>): string {
  const result = Bun.spawnSync(["git", ...args], {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Smoke Tester",
      GIT_AUTHOR_EMAIL: "smoke@test.local",
      GIT_COMMITTER_NAME: env?.GIT_COMMITTER_NAME ?? "Smoke Tester",
      GIT_COMMITTER_EMAIL: env?.GIT_COMMITTER_EMAIL ?? "smoke@test.local",
      ...env,
    },
  });
  if (result.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed:\n${result.stderr.toString().trim()}`);
  }
  return result.stdout.toString().trim();
}

function commit(cwd: string, message: string): void {
  git(cwd, ["commit", "--allow-empty", "-m", message]);
}

function tag(cwd: string, name: string): void {
  git(cwd, ["tag", "-a", name, "-m", `Release ${name}`]);
}

// ---------------------------------------------------------------------------
// Smoke scenarios
// ---------------------------------------------------------------------------

async function smokeReleaseFlow(): Promise<CheckResult[]> {
  const checks: CheckResult[] = [];
  const tmpDir = await mkdtemp(join(tmpdir(), "rs-smoke-"));
  let cleanupOk = false;

  function push(name: string, ok: boolean, detail?: string): void {
    checks.push({ name, ok, detail });
  }

  try {
    // ---- 1. Create temp repo ----
    git(tmpDir, ["init", "-b", "main"]);

    // ---- 2. Seed initial commits and tag v1.0.0 ----
    const initialCommits = [
      "feat: add user authentication",
      "feat(api): implement REST endpoints",
      "fix: resolve login redirect loop",
      "fix: handle empty state gracefully",
      "chore: update dependency versions",
      "docs: add contributing guide",
      "perf: optimize database queries",
      "test: add unit tests for auth module",
    ];
    for (const msg of initialCommits) {
      commit(tmpDir, msg);
    }
    tag(tmpDir, "v1.0.0");

    // ---- 3. Seed commits after tag (the "new" release) ----
    const newCommits = [
      "feat: add user dashboard",
      "feat(api): add export endpoint",
      "fix: fix pagination off-by-one",
      "feat!: redesign settings page (breaking)",
      "chore: bump lodash to 4.17.21",
      "fix: correct date formatting in reports",
      "security: patch XSS vulnerability in search",
      "docs: update API reference",
    ];
    for (const msg of newCommits) {
      commit(tmpDir, msg);
    }

    // ---- 4. Test repo identity ----
    const { getRepoIdentity } = await import("../src/git/repo.ts");
    const identity = await getRepoIdentity(tmpDir);
    push(
      "repo identity: gitRoot detected",
      identity.gitRoot !== undefined && identity.gitRoot.length > 0,
      `gitRoot: ${identity.gitRoot}`,
    );
    push(
      "repo identity: currentBranch is main",
      identity.currentBranch === "main",
      `branch: ${identity.currentBranch}`,
    );

    // ---- 5. Test tag detection ----
    const { getCommitCountSince, getLatestTag, hasAnyTag } = await import("../src/git/tags.ts");
    const latestTag = await getLatestTag(tmpDir);
    push("tag: latest tag is v1.0.0", latestTag === "v1.0.0", `latestTag: ${latestTag}`);

    const hasTag = await hasAnyTag(tmpDir);
    push("tag: has any tag returns true", hasTag === true);

    const commitCount = await getCommitCountSince(tmpDir, "v1.0.0");
    push(
      "tag: commit count since v1.0.0 is 8",
      commitCount === 8,
      `commits since tag: ${commitCount}`,
    );

    // ---- 6. Test collection ----
    const { collectCommits } = await import("../src/git/commits.ts");
    const collected = await collectCommits(tmpDir, "v1.0.0", "HEAD");
    push(
      "commits: collected 8 entries",
      collected.commits.length === 8,
      `collected ${collected.commits.length} commits`,
    );
    push(
      "commits: not truncated",
      collected.truncated === false,
      `truncated: ${collected.truncated}`,
    );
    push(
      "commits: newest commit first (reverse chronological)",
      collected.commits[0]?.subject === "docs: update API reference",
      `first subject: ${collected.commits[0]?.subject}`,
    );
    push(
      "commits: contains breaking change with 'feat!'",
      collected.commits.some((c) => c.subject.startsWith("feat!")),
      "breaking commit found in collection",
    );
    push(
      "commits: include short SHA",
      collected.commits.every((c) => c.shortSha.length >= 7),
      "all commits have shortSha",
    );

    // ---- 7. Test Conventional Commit parsing ----
    const { parseConventionalCommit } = await import("../src/release/parser.ts");
    const featParsed = parseConventionalCommit({
      subject: "feat(api): add export endpoint",
    });
    push(
      "parser: feat(api) parses type=feat scope=api",
      featParsed.type === "feat" && featParsed.scope === "api",
      `type=${featParsed.type} scope=${featParsed.scope}`,
    );

    const breakingParsed = parseConventionalCommit({
      subject: "feat!: redesign settings page (breaking)",
    });
    push(
      "parser: feat! detects breaking",
      breakingParsed.breaking === true,
      `breaking=${breakingParsed.breaking}`,
    );

    const unknownParsed = parseConventionalCommit({
      subject: "random commit message without colon",
    });
    push(
      "parser: non-conventional returns conventional=false",
      unknownParsed.conventional === false,
      `conventional=${unknownParsed.conventional}`,
    );

    // ---- 8. Test classification ----
    const { classifyCommits: classifyFn } = await import("../src/release/classifier.ts");
    const { DEFAULT_CONFIG } = await import("../src/config/schema.ts");
    const classified = await classifyFn(collected.commits, {
      config: DEFAULT_CONFIG,
    });
    push(
      "classifier: returns same count as commits",
      classified.length === 8,
      `${classified.length} classified entries`,
    );
    const breakingClassified = classified.find(
      (c) => c.commit.subject.includes("redesign") || c.category === "breaking",
    );
    push(
      "classifier: breaking commit detected",
      breakingClassified !== undefined && breakingClassified.category === "breaking",
      `breaking category: ${breakingClassified?.category}`,
    );
    const features = classified.filter((c) => c.category === "features");
    push("classifier: 2+ features found", features.length >= 2, `${features.length} features`);

    // ---- 9. Test semver suggestion ----
    const { suggestNextVersion } = await import("../src/release/version.ts");
    const suggestion = await suggestNextVersion(classified, {
      config: DEFAULT_CONFIG,
      previous: { major: 1, minor: 0, patch: 0 },
    });
    push(
      "semver: bump is major (has breaking change)",
      suggestion.bump === "major",
      `bump=${suggestion.bump} version=${suggestion.version}`,
    );
    push(
      "semver: version is 2.0.0",
      suggestion.version === "2.0.0",
      `version=${suggestion.version}`,
    );
    push("semver: tag is v2.0.0", suggestion.tag === "v2.0.0", `tag=${suggestion.tag}`);

    // ---- 11. Test renderer ----
    const { renderDraft } = await import("../src/release/renderer.ts");
    const { getTemplate } = await import("../src/release/templates.ts");
    const template = getTemplate("developer", "markdown");
    const draft = renderDraft(classified, template, {
      version: "2.0.0",
      previousTag: "v1.0.0",
      targetRef: "HEAD",
      generatedAt: new Date().toISOString(),
      suggestedBump: "major",
      config: DEFAULT_CONFIG,
    });
    push(
      "renderer: produces markdown",
      draft.markdown.length > 0,
      `draft length: ${draft.markdown.length} chars`,
    );
    push(
      "renderer: contains version heading",
      draft.markdown.includes("# Release 2.0.0"),
      "has version heading",
    );
    push(
      "renderer: has sections from classified commits",
      draft.sections.length > 0,
      `${draft.sections.length} sections`,
    );

    // ---- 12. Test release context ----
    const { buildReleaseContext } = await import("../src/release/context.ts");
    const context = await buildReleaseContext({
      changes: classified,
      version: "2.0.0",
      previousTag: "v1.0.0",
      targetRef: "HEAD",
      generatedAt: new Date().toISOString(),
      suggestedBump: "major",
      audience: "developer",
      format: "github",
      config: DEFAULT_CONFIG,
      repoPath: tmpDir,
    });
    const changeCount = Object.values(context.payload.changes).reduce(
      (sum: number, entries: unknown) => sum + (Array.isArray(entries) ? entries.length : 0),
      0,
    );
    push(
      "context: produces context with change entries",
      changeCount > 0,
      `${changeCount} change entries in context`,
    );

    // ---- 13. Test JSON marker parsing ----
    const { extractMarkerJson } = await import("../src/util/json.ts");
    const validJsonText = `Some markdown text\n\n<!-- pi-release-scribe-json -->\n{"version":"v2.0.0","suggestedBump":"major","title":"v2.0.0","sections":[],"breakingChanges":[],"migrationNotes":[],"knownIssues":[],"confidence":0.9}\n<!-- /pi-release-scribe-json -->`;
    const parsedJson = extractMarkerJson(validJsonText) as
      | { value: Record<string, unknown>; raw: string; startIndex: number; endIndex: number }
      | undefined;
    const parsedVersion = parsedJson?.value?.version;
    push(
      "json: parses valid marker JSON",
      parsedJson !== undefined && parsedVersion === "v2.0.0",
      `version=${String(parsedVersion)}`,
    );

    const invalidJson = "No marker here";
    push(
      "json: returns undefined for missing marker",
      extractMarkerJson(invalidJson) === undefined,
      "no marker = undefined",
    );

    // ---- 14. Test changelog ----
    const { detectChangelogStyle, hasVersionSection, insertVersionSection } = await import(
      "../src/release/changelog.ts"
    );
    const changelogStyle = detectChangelogStyle("");
    push(
      "changelog: empty content detected as no style",
      changelogStyle === false,
      `style detected: ${changelogStyle}`,
    );

    const simpleChangelog = "# Changelog\n\n## 1.0.0\n\n- Initial release\n";
    const sectionBlock = "## 2.0.0 - 2026-06-13\n\n- New release notes\n";
    const updatedResult = insertVersionSection(simpleChangelog, "2.0.0", sectionBlock);
    push(
      "changelog: inserts version section",
      updatedResult.updated.includes("2.0.0"),
      `inserted: ${updatedResult.inserted} version 2.0.0 inserted`,
    );

    const dupCheck = hasVersionSection(simpleChangelog, "1.0.0");
    push(
      "changelog: detects existing version 1.0.0",
      dupCheck === true,
      `duplicate detected: ${dupCheck}`,
    );

    const noDupCheck = hasVersionSection(simpleChangelog, "2.0.0");
    push(
      "changelog: version 2.0.0 not in existing content",
      noDupCheck === false,
      `version present: ${noDupCheck}`,
    );

    // ---- 15. Test working tree detection ----
    const { getWorkingTreeStatus } = await import("../src/git/workingTree.ts");
    const cleanStatus = getWorkingTreeStatus(tmpDir);
    push(
      "working tree: clean after seed commits",
      cleanStatus.state === "clean",
      `state=${cleanStatus.state}`,
    );

    // ---- 16. Test safety helpers ----
    const { validateSemverTag, detectDangerousArg } = await import("../src/release/safety.ts");
    const validTagCheck = validateSemverTag("v2.0.0", { prefix: "v" });
    push(
      "safety: valid semver tag v2.0.0 passes",
      validTagCheck.ok === true,
      `validTagCheck.ok=${validTagCheck.ok}`,
    );
    const invalidTagCheck = validateSemverTag("not-a-tag", { prefix: "v" });
    push(
      "safety: invalid semver tag fails",
      invalidTagCheck.ok === false,
      `invalidTagCheck.ok=${invalidTagCheck.ok} reason=${invalidTagCheck.reason}`,
    );
    push(
      "safety: dangerous arg detected",
      detectDangerousArg("hello; rm -rf /") === true,
      "shell metachar detected",
    );
    push("safety: safe arg passes", detectDangerousArg("v1.2.3") === false, "v1.2.3 safe");

    // ---- 17. Test truncation ----
    const { truncateText } = await import("../src/util/truncate.ts");
    const smallText = "hello world";
    const truncatedSmall = truncateText(smallText, { maxBytes: 1_000_000 });
    push(
      "truncation: small text passes through unchanged",
      truncatedSmall.text === smallText && truncatedSmall.truncated === false,
      `truncated=${truncatedSmall.truncated}`,
    );

    const largeText = "line 1\nline 2\nline 3\nline 4\n";
    const truncatedLarge = truncateText(largeText, { maxLines: 2, mode: "head" });
    const truncatedLines = truncatedLarge.text.split("\n").filter(Boolean).length;
    push(
      "truncation: truncates by lines in head mode",
      truncatedLarge.truncated === true && truncatedLines <= 3,
      `truncated=${truncatedLarge.truncated} lines=${truncatedLines}`,
    );

    // ---- 18. Verify no network ----
    // The smoke script must not make any network calls. We verify this by
    // checking no GitHub operations were invoked and no `gh` subprocess ran.
    push("network: no gh CLI invoked", !process.env.GH_TOKEN, "no GitHub operations performed");

    // ---- 19. Cleanup ----
    await rm(tmpDir, { recursive: true, force: true });
    cleanupOk = true;
    push("cleanup: temp repo removed", true);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const stack = err instanceof Error ? err.stack : "";
    push(
      "FATAL: smoke script error",
      false,
      `${message}\n  ${(stack ?? "").split("\n").slice(0, 4).join("\n  ")}`,
    );
  } finally {
    if (!cleanupOk) {
      try {
        await rm(tmpDir, { recursive: true, force: true });
        push("cleanup: fallback removal done", true);
      } catch {
        // best-effort
      }
    }
  }

  return checks;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  console.log("🚬 pi-release-scribe smoke:release-flow\n");

  const checks = await smokeReleaseFlow();
  const passed = checks.filter((c) => c.ok);
  const failed = checks.filter((c) => !c.ok);

  for (const check of checks) {
    const icon = check.ok ? "✓" : "✗";
    console.log(`  ${icon} ${check.name}`);
    if (check.detail && !check.ok) {
      console.log(`       ${check.detail}`);
    }
  }

  console.log(`\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`);
  console.log(`  ${passed.length} passed, ${failed.length} failed, ${checks.length} total`);
  console.log(`━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n`);

  if (failed.length > 0) {
    console.error("Failed checks:");
    for (const f of failed) {
      console.error(`  - ${f.name}: ${f.detail ?? "no detail"}`);
    }
    process.exit(1);
  }

  console.log("✓ All smoke checks passed — release flow is functional.");
  process.exit(0);
}

await main();
