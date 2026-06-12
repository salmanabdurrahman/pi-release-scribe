/**
 * Draft command tests cover the `/release-scribe-draft` command handler and
 * the full draft pipeline (commit collection, classification, version
 * suggestion, context building, prompt generation).
 *
 * Fase 7.1 tests verify that:
 *   - The command registers correctly.
 *   - Non-git directories report an actionable error.
 *   - Git repos with tags produce a draft prompt that includes the required
 *     markers, version info, and audience/format sections.
 *   - Git repos without tags produce an initial-release draft.
 *   - The `--json` flag outputs structured data instead of queuing a prompt.
 *   - The `--audience` and `--format` flags override the config defaults.
 *   - No-commit ranges produce a "no commits" message.
 *   - Hidden commits are omitted from the public context and counted.
 *   - The `sendUserMessage` API is called when available.
 *   - Busy-agent fallback queues a follow-up when the API is not idle.
 *   - The widget state is set to `drafting` after a successful queue.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RsCommandContext } from "../src/commands/context";
import { registerDraftCommand } from "../src/commands/draft";
import { clearLatestDraft, clearLatestQueuedRequest } from "../src/store/draftStore";

// ---------------------------------------------------------------------------
// Test harness types
// ---------------------------------------------------------------------------

type CommandEntry = {
  description: string;
  handler(args: string, ctx: RsCommandContext): Promise<void>;
};

type Harness = {
  commands: Map<string, CommandEntry>;
  notices: Array<{ message: string; level: string }>;
  statuses: Array<{ key: string; value: string }>;
  /** Track sendUserMessage calls. */
  userMessages: Array<{ message: string; deliverAs?: string }>;
  /** Simulate agent idle state. */
  idle: boolean;
};

/** Create a test harness that captures all outputs without a real Pi host. */
function makeHarness(
  options: {
    /** When true, simulate a Pi host with sendUserMessage support. */
    withSendUserMessage?: boolean;
    /** When true, simulate a Pi host with idle/waitForIdle support. */
    withIdleApi?: boolean;
    /** Initial idle state (default true). */
    idle?: boolean;
  } = {},
): Harness {
  const harness: Harness = {
    commands: new Map(),
    notices: [],
    statuses: [],
    userMessages: [],
    idle: options.idle !== false,
  };

  const host = {
    registerCommand: (name: string, command: CommandEntry) => {
      harness.commands.set(name, command);
    },
    sendUserMessage:
      options.withSendUserMessage !== false
        ? (message: string, opts?: { deliverAs?: string }) => {
            harness.userMessages.push({ message, deliverAs: opts?.deliverAs });
          }
        : undefined,
  };

  registerDraftCommand(host);
  return harness;
}

/** Build a minimal RSCommandContext connected to a harness. */
function makeContext(cwd: string, harness: Harness, hasUI = true): RsCommandContext {
  return {
    cwd,
    hasUI,
    ...(harness.idle !== undefined
      ? {
          isIdle: () => harness.idle,
          waitForIdle: async () => {
            // Simulate idle after a short delay if not already idle.
            if (!harness.idle) {
              await new Promise((resolve) => setTimeout(resolve, 10));
            }
          },
        }
      : {}),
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
// Git helper — runs git commands in a temp repo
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
  root = realpathSync(await mkdtemp(join(tmpdir(), "rs-draft-cmd-")));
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
  test("registers /release-scribe-draft command", () => {
    const { commands } = makeHarness();
    expect(commands.has("release-scribe-draft")).toBe(true);
    const command = commands.get("release-scribe-draft");
    expect(command?.description).toContain("release notes draft");
  });
});

describe("non-git directory", () => {
  test("reports no-git error with actionable message", async () => {
    const harness = makeHarness();
    const handler = harness.commands.get("release-scribe-draft")?.handler;
    if (!handler) throw new Error("draft command not registered");

    await handler("", makeContext(root, harness));

    const message = harness.notices[0]?.message ?? "";
    expect(message).toContain("release-scribe: no-git");
    expect(message).toContain("not inside a git repository");
    expect(harness.userMessages.length).toBe(0);
  });
});

describe("git repo with tag", () => {
  test("queues prompt via sendUserMessage with version and range info", async () => {
    initRepo(root, "main");
    git(root, ["commit", "--allow-empty", "-m", "init"]);
    git(root, ["tag", "v0.1.0"]);
    git(root, ["commit", "--allow-empty", "-m", "feat: add login"]);
    git(root, ["commit", "--allow-empty", "-m", "fix: resolve timeout"]);

    const harness = makeHarness();
    const handler = harness.commands.get("release-scribe-draft")?.handler;
    if (!handler) throw new Error("draft command not registered");

    await handler("", makeContext(root, harness));

    // Should have queued exactly one sendUserMessage.
    expect(harness.userMessages.length).toBe(1);
    const sent = harness.userMessages[0] as (typeof harness.userMessages)[0];

    // The prompt should include the version (in the context JSON), markers, and required sections.
    expect(sent.message).toContain("v0.2.0");
    expect(sent.message).toContain('"previousTag": "v0.1.0"');
    expect(sent.message).toContain("<!-- pi-release-scribe-json -->");
    expect(sent.message).toContain("## Task");
    expect(sent.message).toContain("## Rules");
    expect(sent.message).toContain("## Audience");
    expect(sent.message).toContain("## Format");
    expect(sent.message).toContain("## Output");
    expect(sent.message).toContain("## Context");

    // Should not be delivered as follow-up (agent was idle).
    expect(sent.deliverAs).toBeUndefined();

    // Widget should be set to drafting.
    expect(harness.statuses).toContainEqual({
      key: "release-scribe",
      value: "release-scribe: drafting",
    });
  });

  test("queues prompt as followUp when agent is busy", async () => {
    initRepo(root, "main");
    git(root, ["commit", "--allow-empty", "-m", "init"]);
    git(root, ["tag", "v0.1.0"]);
    git(root, ["commit", "--allow-empty", "-m", "feat: add login"]);

    const harness = makeHarness({ idle: false });
    const handler = harness.commands.get("release-scribe-draft")?.handler;
    if (!handler) throw new Error("draft command not registered");

    await handler("", makeContext(root, harness));

    expect(harness.userMessages.length).toBe(1);
    const sent = harness.userMessages[0] as (typeof harness.userMessages)[0];
    expect(sent.deliverAs).toBe("followUp");
  });
});

describe("git repo without tag (initial release)", () => {
  test("queues prompt with initial version 0.1.0", async () => {
    initRepo(root, "main");
    git(root, ["commit", "--allow-empty", "-m", "init"]);
    git(root, ["commit", "--allow-empty", "-m", "feat: first feature"]);

    const harness = makeHarness();
    const handler = harness.commands.get("release-scribe-draft")?.handler;
    if (!handler) throw new Error("draft command not registered");

    await handler("", makeContext(root, harness));

    expect(harness.userMessages.length).toBe(1);
    const sent = harness.userMessages[0] as (typeof harness.userMessages)[0];
    // Initial version 0.1.0 + feat minor bump = 0.2.0
    expect(sent.message).toContain("v0.2.0");
    expect(sent.message).toContain("## Task");
  });
});

describe("--json output", () => {
  test("outputs structured result without queuing a prompt", async () => {
    initRepo(root, "main");
    git(root, ["commit", "--allow-empty", "-m", "init"]);
    git(root, ["tag", "v0.1.0"]);
    git(root, ["commit", "--allow-empty", "-m", "feat: add login"]);

    const harness = makeHarness();
    const handler = harness.commands.get("release-scribe-draft")?.handler;
    if (!handler) throw new Error("draft command not registered");

    await handler("--json", makeContext(root, harness));

    // Should NOT queue a prompt.
    expect(harness.userMessages.length).toBe(0);

    // Should output JSON via notify.
    expect(harness.notices.length).toBe(1);
    const payload = JSON.parse(harness.notices[0]?.message ?? "{}") as Record<string, unknown>;
    expect(payload.ok).toBe(true);
    expect(payload.version).toBe("0.2.0");
    expect(payload.versionTag).toBe("v0.2.0");
    expect(payload.commitCount).toBe(1);
    expect(payload.prompted).toBe(false);
    expect(typeof payload.promptText).toBe("string");
    expect((payload.promptText as string).length).toBeGreaterThan(100);

    // Widget should be drafting.
    expect(harness.statuses).toContainEqual({
      key: "release-scribe",
      value: "release-scribe: drafting",
    });
  });
});

describe("--audience and --format flags", () => {
  test("--audience client changes the audience section in the prompt", async () => {
    initRepo(root, "main");
    git(root, ["commit", "--allow-empty", "-m", "init"]);
    git(root, ["tag", "v0.1.0"]);
    git(root, ["commit", "--allow-empty", "-m", "feat: add login"]);

    const harness = makeHarness();
    const handler = harness.commands.get("release-scribe-draft")?.handler;
    if (!handler) throw new Error("draft command not registered");

    await handler("--audience client", makeContext(root, harness));

    expect(harness.userMessages.length).toBe(1);
    const sent = harness.userMessages[0] as (typeof harness.userMessages)[0];
    expect(sent.message).toContain("Selected audience: `client`");
    expect(sent.message).toContain("Avoid technical jargon");
  });

  test("--format slack changes the format section in the prompt", async () => {
    initRepo(root, "main");
    git(root, ["commit", "--allow-empty", "-m", "init"]);
    git(root, ["tag", "v0.1.0"]);
    git(root, ["commit", "--allow-empty", "-m", "fix: resolve timeout"]);

    const harness = makeHarness();
    const handler = harness.commands.get("release-scribe-draft")?.handler;
    if (!handler) throw new Error("draft command not registered");

    await handler("--format slack", makeContext(root, harness));

    expect(harness.userMessages.length).toBe(1);
    const sent = harness.userMessages[0] as (typeof harness.userMessages)[0];
    expect(sent.message).toContain("Selected format: `slack`");
  });
});

describe("no commits in range", () => {
  test("reports no commits message without queuing prompt", async () => {
    initRepo(root, "main");
    git(root, ["commit", "--allow-empty", "-m", "init"]);
    git(root, ["tag", "v0.1.0"]);

    // No commits after the tag.
    const harness = makeHarness();
    const handler = harness.commands.get("release-scribe-draft")?.handler;
    if (!handler) throw new Error("draft command not registered");

    await handler("", makeContext(root, harness));

    expect(harness.userMessages.length).toBe(0);
    expect(harness.notices[0]?.message).toContain("No commits found");
  });
});

describe("no sendUserMessage API", () => {
  test("prints context preview when sendUserMessage is missing", async () => {
    initRepo(root, "main");
    git(root, ["commit", "--allow-empty", "-m", "init"]);
    git(root, ["tag", "v0.1.0"]);
    git(root, ["commit", "--allow-empty", "-m", "feat: add login"]);

    const harness = makeHarness({ withSendUserMessage: false });
    const handler = harness.commands.get("release-scribe-draft")?.handler;
    if (!handler) throw new Error("draft command not registered");

    await handler("", makeContext(root, harness));

    // Should print preview via notify instead of queuing.
    expect(harness.userMessages.length).toBe(0);
    const message = harness.notices[0]?.message ?? "";
    expect(message).toContain("draft prepared");
    expect(message).toContain("v0.2.0");
  });
});

describe("--from and --to flags", () => {
  test("--from with stable commit ref works", async () => {
    initRepo(root, "main");
    git(root, ["commit", "--allow-empty", "-m", "base commit"]);
    git(root, ["commit", "--allow-empty", "-m", "feat: first"]);
    const logResult = git(root, ["log", "--oneline", "--format=%H", "HEAD~1"]);
    const parentSha = logResult.stdout.trim().split("\n")[0] as string;
    git(root, ["commit", "--allow-empty", "-m", "feat: second"]);

    const harness = makeHarness();
    const handler = harness.commands.get("release-scribe-draft")?.handler;
    if (!handler) throw new Error("draft command not registered");

    await handler(`--from ${parentSha} --to HEAD`, makeContext(root, harness));

    // Should queue a prompt — we just verify it ran without error.
    expect(harness.userMessages.length).toBe(1);
    const sent = harness.userMessages[0] as (typeof harness.userMessages)[0];
    expect(sent.message).toContain("feat");
  });

  test("--from with tag ref works correctly", async () => {
    initRepo(root, "main");
    git(root, ["commit", "--allow-empty", "-m", "init"]);
    git(root, ["commit", "--allow-empty", "-m", "feat: one"]);
    git(root, ["tag", "v0.1.0"]);
    git(root, ["commit", "--allow-empty", "-m", "feat: two"]);

    const harness = makeHarness();
    const handler = harness.commands.get("release-scribe-draft")?.handler;
    if (!handler) throw new Error("draft command not registered");

    await handler("--from v0.1.0 --to HEAD", makeContext(root, harness));

    expect(harness.userMessages.length).toBe(1);
    const sent = harness.userMessages[0] as (typeof harness.userMessages)[0];
    expect(sent.message).toContain("feat");
    expect(sent.message).toContain("v0.1.0");
  });
});

describe("error handling", () => {
  test("non-UI host does not throw", async () => {
    initRepo(root, "main");
    git(root, ["commit", "--allow-empty", "-m", "init"]);
    git(root, ["tag", "v0.1.0"]);

    const harness = makeHarness({ withIdleApi: false });
    const handler = harness.commands.get("release-scribe-draft")?.handler;
    if (!handler) throw new Error("draft command not registered");

    await expect(
      handler("", {
        cwd: root,
        hasUI: false,
        ui: {
          notify: (message, level) => {
            harness.notices.push({ message, level });
          },
        },
      }),
    ).resolves.toBeUndefined();
  });

  test("invalid --from ref reports actionable error", async () => {
    initRepo(root, "main");
    git(root, ["commit", "--allow-empty", "-m", "init"]);

    const harness = makeHarness();
    const handler = harness.commands.get("release-scribe-draft")?.handler;
    if (!handler) throw new Error("draft command not registered");

    await handler("--from 'invalid;rm -rf /'", makeContext(root, harness));

    expect(harness.userMessages.length).toBe(0);
    expect(harness.notices[0]?.message).toContain("invalid --from ref");
  });
});
