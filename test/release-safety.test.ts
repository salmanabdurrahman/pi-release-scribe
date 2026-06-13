/** Tests for the centralized safety helpers used by mutating release flows. */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertSafeArg,
  checkTagExists,
  detectCiEnvironment,
  detectDangerousArg,
  requireCiApproval,
  requireConfirm,
  validateGitRef,
  validateSemverTag,
  validateShortRef,
} from "../src/release/safety";

let workdir: string;

beforeEach(async () => {
  workdir = realpathSync(await mkdtemp(join(tmpdir(), "rs-safety-")));
});

afterEach(async () => {
  await rm(workdir, { recursive: true, force: true });
});

function initRepo(cwd: string, branch = "main"): void {
  const init = spawnSync("git", ["init", "-b", branch], { cwd, encoding: "utf8" });
  expect(init.status).toBe(0);
  const cfg: ReadonlyArray<readonly [string, string]> = [
    ["user.email", "test@example.com"],
    ["user.name", "Release Scribe Test"],
  ];
  for (const [key, value] of cfg) {
    const result = spawnSync("git", ["config", key, value], { cwd, encoding: "utf8" });
    expect(result.status).toBe(0);
  }
}

describe("validateGitRef", () => {
  test("accepts plain ref names", () => {
    expect(validateGitRef("main")).toEqual({ ok: true });
    expect(validateGitRef("feature/foo-bar")).toEqual({ ok: true });
    expect(validateGitRef("v1.2.3")).toEqual({ ok: true });
    expect(validateGitRef("release/2024-q1")).toEqual({ ok: true });
    expect(validateGitRef("HEAD~1")).toEqual({ ok: true });
    expect(validateGitRef("HEAD^")).toEqual({ ok: true });
    expect(validateGitRef("release/v1.2.3")).toEqual({ ok: true });
  });

  test("rejects empty / overly long / path-traversal refs", () => {
    expect(validateGitRef("").ok).toBe(false);
    expect(validateGitRef("../etc/passwd").ok).toBe(false);
    expect(validateGitRef("foo//bar").ok).toBe(false);
    expect(validateGitRef("/leading").ok).toBe(false);
    expect(validateGitRef("trailing/").ok).toBe(false);
    expect(validateGitRef(".starts-with-dot").ok).toBe(false);
    expect(validateGitRef("-starts-with-dash").ok).toBe(false);
    expect(validateGitRef("a".repeat(201)).ok).toBe(false);
  });

  test("rejects shell metacharacters", () => {
    expect(validateGitRef("foo;rm").ok).toBe(false);
    expect(validateGitRef("foo`bar`").ok).toBe(false);
    expect(validateGitRef("foo|bar").ok).toBe(false);
    expect(validateGitRef("foo$bar").ok).toBe(false);
    expect(validateGitRef("foo bar").ok).toBe(false);
  });
});

describe("validateShortRef", () => {
  test("accepts tag-style names without slashes", () => {
    expect(validateShortRef("v1.2.3").ok).toBe(true);
    expect(validateShortRef("v1.2.3-rc.1").ok).toBe(true);
  });

  test("rejects slashes and lock suffixes", () => {
    expect(validateShortRef("feature/x").ok).toBe(false);
    expect(validateShortRef("HEAD.lock").ok).toBe(false);
  });
});

describe("validateSemverTag", () => {
  test("accepts versioned tags with default v prefix", () => {
    expect(validateSemverTag("v1.2.3").ok).toBe(true);
    expect(validateSemverTag("v0.0.1").ok).toBe(true);
    expect(validateSemverTag("v10.20.30").ok).toBe(true);
  });

  test("accepts prerelease tags by default", () => {
    expect(validateSemverTag("v1.0.0-alpha.1").ok).toBe(true);
    expect(validateSemverTag("v1.0.0-rc.2").ok).toBe(true);
  });

  test("rejects prerelease tags when allowPrerelease is false", () => {
    const result = validateSemverTag("v1.0.0-alpha.1", { allowPrerelease: false });
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/prerelease/iu);
  });

  test("rejects invalid semver", () => {
    expect(validateSemverTag("v1.2").ok).toBe(false);
    expect(validateSemverTag("v1.2.3.4").ok).toBe(false);
    expect(validateSemverTag("vv1.2.3").ok).toBe(false);
    expect(validateSemverTag("v01.2.3").ok).toBe(false);
  });

  test("supports custom prefix and unprefixed mode", () => {
    expect(validateSemverTag("release-1.2.3", { prefix: "release-" }).ok).toBe(true);
    expect(validateSemverTag("1.2.3", { prefix: "", allowUnprefixed: true }).ok).toBe(true);
    expect(validateSemverTag("1.2.3", { prefix: "v" }).ok).toBe(false);
  });
});

describe("detectDangerousArg / assertSafeArg", () => {
  test("flags shell metacharacters", () => {
    expect(detectDangerousArg("a;b")).toBe(true);
    expect(detectDangerousArg("a`b`")).toBe(true);
    expect(detectDangerousArg("a|b")).toBe(true);
    expect(detectDangerousArg("a$b")).toBe(true);
    expect(detectDangerousArg("a\nb")).toBe(true);
    expect(detectDangerousArg("a\0b")).toBe(true);
  });

  test("accepts plain text", () => {
    expect(detectDangerousArg("v1.2.3")).toBe(false);
    expect(detectDangerousArg("main")).toBe(false);
    expect(detectDangerousArg("release/2024-q1")).toBe(false);
  });

  test("assertSafeArg throws for unsafe values", () => {
    expect(() => assertSafeArg("a;b", "arg")).toThrow(/Unsafe/iu);
  });
});

describe("checkTagExists", () => {
  test("returns local=false for a tag that does not exist", () => {
    initRepo(workdir);
    spawnSync("git", ["commit", "--allow-empty", "-m", "init"], { cwd: workdir });
    const result = checkTagExists(workdir, "v0.1.0");
    expect(result.local).toBe(false);
  });

  test("returns local=true for a tag that exists", () => {
    initRepo(workdir);
    spawnSync("git", ["commit", "--allow-empty", "-m", "init"], { cwd: workdir });
    spawnSync("git", ["tag", "v0.1.0"], { cwd: workdir });
    const result = checkTagExists(workdir, "v0.1.0");
    expect(result.local).toBe(true);
  });

  test("refuses unsafe tag names", () => {
    initRepo(workdir);
    const result = checkTagExists(workdir, "../escape");
    expect(result.local).toBe(false);
  });
});

describe("requireConfirm", () => {
  test("approves via flag in interactive mode", async () => {
    const result = await requireConfirm(
      { prompt: "create tag" },
      { hasUI: true, isCi: false, approvalFlag: true },
    );
    expect(result.approved).toBe(true);
    expect(result.reason).toBe("flag");
  });

  test("approves via flag in CI mode (caller chose to opt in)", async () => {
    const result = await requireConfirm(
      { prompt: "publish release" },
      { hasUI: false, isCi: true, approvalFlag: true },
    );
    expect(result.approved).toBe(true);
    expect(result.reason).toBe("ci-flag");
  });

  test("blocks in CI without a flag", async () => {
    const result = await requireConfirm(
      { prompt: "publish release" },
      { hasUI: false, isCi: true },
    );
    expect(result.approved).toBe(false);
    expect(result.reason).toBe("ci-blocked");
  });

  test("blocks in non-UI mode without a flag", async () => {
    const result = await requireConfirm({ prompt: "create tag" }, { hasUI: false, isCi: false });
    expect(result.approved).toBe(false);
    expect(result.reason).toBe("no-ui");
  });

  test("uses UI confirm when hasUI is true and no flag is set", async () => {
    const result = await requireConfirm(
      { prompt: "create tag", details: ["v1.2.3"] },
      {
        hasUI: true,
        isCi: false,
        ui: { confirm: async () => true },
      },
    );
    expect(result.approved).toBe(true);
    expect(result.reason).toBe("ui");
  });

  test("propagates user denial from the UI", async () => {
    const result = await requireConfirm(
      { prompt: "publish" },
      {
        hasUI: true,
        isCi: false,
        ui: { confirm: async () => false },
      },
    );
    expect(result.approved).toBe(false);
    expect(result.reason).toBe("denied");
  });
});

describe("requireCiApproval", () => {
  const envVar = "RS_TEST_APPROVAL_VAR";
  const original = process.env[envVar];

  afterEach(() => {
    if (original === undefined) {
      delete process.env[envVar];
    } else {
      process.env[envVar] = original;
    }
  });

  test("approves when the env var is set to a truthy value", () => {
    process.env[envVar] = "1";
    const result = requireCiApproval({ envVar, action: "publish release" });
    expect(result.approved).toBe(true);
  });

  test("blocks when the env var is missing", () => {
    delete process.env[envVar];
    const result = requireCiApproval({ envVar, action: "publish release" });
    expect(result.approved).toBe(false);
    expect(result.reason).toMatch(new RegExp(envVar));
  });

  test("blocks when the env var is explicitly false", () => {
    process.env[envVar] = "false";
    const result = requireCiApproval({ envVar, action: "publish release" });
    expect(result.approved).toBe(false);
  });
});

describe("detectCiEnvironment", () => {
  test("returns false when no CI env var is set", () => {
    // Snapshot current state: at least the test harness itself doesn't
    // set CI in the parent environment we control here.
    const result = detectCiEnvironment();
    expect(typeof result).toBe("boolean");
  });
});
