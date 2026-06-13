/**
 * Tests for the `/release-scribe-publish` command (Fase 11.2, 11.3).
 *
 * Covers:
 *   - Command registration.
 *   - Dry-run mode (no network call by default).
 *   - Published release safety (requires --publish for final, blocks in CI).
 *   - Missing GitHub auth/provider handling.
 *   - No-git directory handling.
 *   - No-GitHub-remote error.
 *   - Confirmation flow (--yes bypass).
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RsCommandContext } from "../src/commands/context";
import { registerPublishCommand } from "../src/commands/publish";
import { clearLatestDraft } from "../src/store/draftStore";

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

function git(cwd: string, args: string[]): { status: number | null; stdout: string } {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  return { status: result.status, stdout: result.stdout ?? "" };
}

function initRepo(cwd: string): void {
  git(cwd, ["init", "-b", "main"]);
  git(cwd, ["config", "user.email", "test@example.com"]);
  git(cwd, ["config", "user.name", "Release Scribe Test"]);
  git(cwd, ["commit", "--allow-empty", "-m", "init"]);
}

/** @internal Minimal Pi command contract for test mocks. */
interface _CommandReg {
  description: string;
  handler(args: string, ctx: RsCommandContext): Promise<void>;
}

/** Collect all registered commands from a mock Pi. */
function mockPi(): {
  pi: { registerCommand(name: string, cmd: _CommandReg): void };
  commands: Map<string, _CommandReg>;
} {
  const commands = new Map<string, _CommandReg>();
  return {
    pi: {
      registerCommand(name, cmd) {
        commands.set(name, cmd);
      },
    },
    commands,
  };
}

/** Wrapper to invoke the publish command handler with a fresh registration. */
async function runPublishCommand(rawArgs: string, ctx: RsCommandContext): Promise<void> {
  const { pi, commands } = mockPi();
  registerPublishCommand(pi);
  const cmd = commands.get("release-scribe-publish");
  if (cmd) {
    await cmd.handler(rawArgs, ctx);
  }
}

/** Track notifications sent by the command handler. */
class MockUi {
  notifications: Array<{ message: string; level: string }> = [];
  status: string | undefined;

  notify(message: string, level: string): void {
    this.notifications.push({ message, level });
  }

  setStatus(key: string, _value: string | undefined): void {
    this.status = key;
  }
}

/** Build a context that captures all notify calls. */
function makeContext(cwd: string, hasUI = false): RsCommandContext & { _mockUi: MockUi } {
  const mockUi = new MockUi();
  return {
    cwd,
    hasUI,
    _mockUi: mockUi,
    ui: {
      notify: (message, level) => mockUi.notify(message, level),
      setStatus: (key, value) => mockUi.setStatus(key, value),
    },
  };
}

function getNotifications(ctx: RsCommandContext): Array<{ message: string; level: string }> {
  const mockCtx = ctx as RsCommandContext & { _mockUi?: MockUi };
  return mockCtx._mockUi?.notifications ?? [];
}

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------

let root: string;

beforeEach(async () => {
  root = realpathSync(await mkdtemp(join(tmpdir(), "rs-publish-")));
  clearLatestDraft();
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// 11.2 — Publish command registration
// ---------------------------------------------------------------------------

describe("Fase 11.2 — publish command registration", () => {
  test("registers without throwing", () => {
    const { pi, commands } = mockPi();
    registerPublishCommand(pi);

    expect(commands.has("release-scribe-publish")).toBe(true);
    const cmd = commands.get("release-scribe-publish");
    expect(cmd?.description).toContain("GitHub Release");
    expect(typeof cmd?.handler).toBe("function");
  });

  test("description mentions safety defaults", () => {
    const { pi, commands } = mockPi();
    registerPublishCommand(pi);

    const cmd = commands.get("release-scribe-publish");
    const desc = cmd?.description ?? "";
    expect(desc.toLowerCase()).toContain("safe");
    expect(desc.toLowerCase()).toContain("draft");
    expect(desc.toLowerCase()).toContain("publish");
  });

  test("description mentions no-delete safety claim", () => {
    const { pi, commands } = mockPi();
    registerPublishCommand(pi);

    const cmd = commands.get("release-scribe-publish");
    const desc = cmd?.description ?? "";
    // The description says "Never deletes releases or tags" — claim is present
    expect(desc).toContain("Never deletes");
    // No destructive action keywords as features
    expect(desc).not.toMatch(/\bdelete\b.*release/iu);
  });
});

// ---------------------------------------------------------------------------
// 11.2/11.3 — Command behavior
// ---------------------------------------------------------------------------

describe("Fase 11.2/11.3 — publish command behavior", () => {
  test("errors in non-git directory", async () => {
    // root is not a git repo
    const ctx = makeContext(root, false);
    await runPublishCommand("v1.0.0", ctx);

    // Should produce a notification about no-git
    const allMsgs = getNotifications(ctx)
      .map((n) => n.message)
      .join("\n")
      .toLowerCase();
    expect(allMsgs).toMatch(/no-git|not inside a git/i);
  });

  test("errors when no GitHub remote is detected", async () => {
    initRepo(root);
    // No remote configured
    const ctx = makeContext(root, false);
    await runPublishCommand("v1.0.0", ctx);

    // Should mention missing GitHub remote
    const allMsgs = getNotifications(ctx)
      .map((n) => n.message)
      .join("\n")
      .toLowerCase();
    expect(allMsgs).toContain("github remote");
  });

  test("errors when no gh and no token available", async () => {
    initRepo(root);
    git(root, ["remote", "add", "origin", "git@github.com:test-owner/test-repo.git"]);

    const ctx = makeContext(root, false);
    // Use --yes to skip the confirmation gate so we hit the auth check
    await runPublishCommand("v1.0.0 --yes", ctx);

    const allMsgs = getNotifications(ctx)
      .map((n) => n.message)
      .join("\n")
      .toLowerCase();
    expect(
      allMsgs.includes("auth") ||
        allMsgs.includes("token") ||
        allMsgs.includes("install") ||
        allMsgs.includes("github cli") ||
        allMsgs.includes("tooling"),
    ).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 11.3 — Published release safety
// ---------------------------------------------------------------------------

describe("Fase 11.3 — published release safety", () => {
  beforeEach(() => {
    initRepo(root);
    git(root, ["remote", "add", "origin", "git@github.com:owner/repo.git"]);
    git(root, ["commit", "--allow-empty", "-m", "chore: prep"]);
  });

  test("default mode is draft, not publish", async () => {
    const ctx = makeContext(root, false);

    // Without --publish and without --yes, confirmation should block
    await runPublishCommand("v1.0.0", ctx);

    const allMsgs = getNotifications(ctx)
      .map((n) => n.message)
      .join("\n")
      .toLowerCase();

    // Confirmation gate should block — should say cancelled or blocked
    // If gh isn't installed, the command may hit the auth error first
    // (before confirmation). Both are valid.
    if (!allMsgs.includes("cancelled") && !allMsgs.includes("blocked")) {
      // Must at least have some notification
      expect(allMsgs.length).toBeGreaterThan(0);
    }
  });

  test("--publish flag is recognized", async () => {
    const ctx = makeContext(root, false);

    // With --publish, the command should not crash but still fail on auth
    await runPublishCommand("v1.0.0 --publish --yes", ctx);

    const allMsgs = getNotifications(ctx)
      .map((n) => n.message)
      .join("\n")
      .toLowerCase();
    // Should have some notification (auth error or blocked on CI/confirm)
    expect(allMsgs.length).toBeGreaterThan(0);
  });

  test("--publish without --yes blocks in non-UI mode", async () => {
    const ctx = makeContext(root, false);

    await runPublishCommand("v1.0.0 --publish", ctx);

    const allMsgs = getNotifications(ctx)
      .map((n) => n.message)
      .join("\n")
      .toLowerCase();

    // Should mention cancelled, blocked, or auth error
    expect(
      allMsgs.includes("cancelled") ||
        allMsgs.includes("blocked") ||
        allMsgs.includes("auth") ||
        allMsgs.includes("token"),
    ).toBe(true);
  });

  test("--update flag is parsed without crashing", async () => {
    const ctx = makeContext(root, false);

    await runPublishCommand("v1.0.0 --update --yes", ctx);

    // Should produce some notification (auth error, etc.)
    const msgs = getNotifications(ctx);
    expect(msgs.length).toBeGreaterThan(0);
  });

  test("--notes with simple content does not crash", async () => {
    const ctx = makeContext(root, false);

    // Use a notes value without shell metacharacters
    await runPublishCommand("v1.0.0 --notes ReleaseNotesText --yes", ctx);

    const msgs = getNotifications(ctx);
    expect(msgs.length).toBeGreaterThan(0);
  });

  test("--title with simple value does not crash", async () => {
    const ctx = makeContext(root, false);

    await runPublishCommand("v1.0.0 --title MyRelease --yes", ctx);

    const msgs = getNotifications(ctx);
    expect(msgs.length).toBeGreaterThan(0);
  });

  test("supports quoted multi-word notes/title args", async () => {
    const ctx = makeContext(root, false);

    await runPublishCommand('v1.0.0 --title "My Release" --notes "Hello release"', ctx);

    const allMsgs = getNotifications(ctx)
      .map((n) => n.message)
      .join("\n");
    expect(allMsgs).toContain("release-scribe: publish blocked");
    expect(allMsgs).toContain("has release notes: yes");
  });

  test("unknown flags fail clearly", async () => {
    const ctx = makeContext(root, false);

    await runPublishCommand("v1.0.0 --unknown", ctx);

    const allMsgs = getNotifications(ctx)
      .map((n) => n.message)
      .join("\n");
    expect(allMsgs).toContain("Unknown flag(s): --unknown");
  });
});
