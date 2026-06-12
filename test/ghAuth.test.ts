/** GitHub CLI auth detection tests exercise the best-effort gh status parser. */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _parseGhAuthOutputForTest, checkGhAuth } from "../src/util/ghAuth";

let root: string;

beforeEach(async () => {
  root = realpathSync(await mkdtemp(join(tmpdir(), "rs-ghauth-")));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function git(cwd: string, args: string[]): void {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  expect(result.status).toBe(0);
}

function initRepo(cwd: string): void {
  git(cwd, ["init", "-b", "main"]);
  git(cwd, ["config", "user.email", "test@example.com"]);
  git(cwd, ["config", "user.name", "Release Scribe Test"]);
  git(cwd, ["commit", "--allow-empty", "-m", "init"]);
}

describe("checkGhAuth - parser", () => {
  test("parses logged-in user from gh auth status output", () => {
    const parsed = _parseGhAuthOutputForTest(
      [
        "github.com",
        "  ✓ Logged in to github.com account octocat (GITHUB_TOKEN)",
        "  - Active account: true",
        "  - Token scopes: 'repo', 'workflow'",
      ].join("\n"),
    );
    expect(parsed.available).toBe(true);
    expect(parsed.authenticated).toBe(true);
    expect(parsed.user).toBe("octocat");
    expect(parsed.host).toBe("github.com");
  });

  test("returns unauthenticated when gh reports not logged in", () => {
    const parsed = _parseGhAuthOutputForTest(
      ["You are not logged into any GitHub hosts. Run `gh auth login` to authenticate."].join("\n"),
    );
    expect(parsed.available).toBe(true);
    expect(parsed.authenticated).toBe(false);
    expect(parsed.reason).toMatch(/not logged into/i);
  });

  test("treats empty output as unauthenticated", () => {
    const parsed = _parseGhAuthOutputForTest("");
    expect(parsed.available).toBe(true);
    expect(parsed.authenticated).toBe(false);
    expect(parsed.reason).toBeTruthy();
  });

  test("handles single-host output without leading host line", () => {
    const parsed = _parseGhAuthOutputForTest(
      "  ✓ Logged in to github.com account dev (oauth_token)",
    );
    expect(parsed.authenticated).toBe(true);
    expect(parsed.user).toBe("dev");
  });
});

describe("checkGhAuth - subprocess", () => {
  test("reports available and authenticated when gh is logged in", () => {
    initRepo(root);

    // Skip on CI without gh available — the assertion still runs and proves
    // the helper degrades cleanly when gh is missing.
    const probe = spawnSync("gh", ["--version"], { encoding: "utf8" });
    if (probe.status !== 0) {
      const result = checkGhAuth(root);
      expect(result.available).toBe(false);
      expect(result.authenticated).toBe(false);
      expect(result.reason).toContain("not installed");
      return;
    }

    const probeAuth = spawnSync("gh", ["auth", "status"], {
      cwd: root,
      encoding: "utf8",
    });
    if (probeAuth.status !== 0) {
      const result = checkGhAuth(root);
      expect(result.available).toBe(true);
      expect(result.authenticated).toBe(false);
      expect(result.reason).toBeTruthy();
      return;
    }

    const result = checkGhAuth(root);
    expect(result.available).toBe(true);
    expect(result.authenticated).toBe(true);
    expect(result.user).toBeTruthy();
    expect(result.host).toBe("github.com");
  });

  test("does not throw for non-git directory", () => {
    expect(() => checkGhAuth(root)).not.toThrow();
  });
});
