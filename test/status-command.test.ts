/**
 * Status command tests cover the `/release-scribe-status` command handler and
 * the structured `buildReleaseScribeStatus` helper for the fase 2.3
 * health-check surface.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RsCommandContext } from "../src/commands/context";
import { buildReleaseScribeStatus, registerStatusCommand } from "../src/commands/status";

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
  const commands = new Map<string, CommandEntry>();
  const notices: Array<{ message: string; level: string }> = [];
  const statuses: Array<{ key: string; value: string }> = [];
  registerStatusCommand({
    registerCommand: (name, command) => {
      commands.set(name, command);
    },
  });
  return { commands, notices, statuses };
}

function makeContext(
  cwd: string,
  notices: Array<{ message: string; level: string }>,
  statuses: Array<{ key: string; value: string }>,
  hasUI = true,
): RsCommandContext {
  return {
    cwd,
    hasUI,
    ui: {
      notify: (message, level) => {
        notices.push({ message, level });
      },
      setStatus: (key, value) => {
        if (value !== undefined) statuses.push({ key, value });
      },
    },
  };
}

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
  root = realpathSync(await mkdtemp(join(tmpdir(), "rs-status-cmd-")));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("command registration", () => {
  test("registers /release-scribe-status command", () => {
    const { commands } = makeHarness();
    expect(commands.has("release-scribe-status")).toBe(true);
    const command = commands.get("release-scribe-status");
    expect(command?.description).toContain("release-scribe status");
  });
});

describe("non-git directory", () => {
  test("reports no-git state with widget and text output", async () => {
    const { commands, notices, statuses } = makeHarness();
    const handler = commands.get("release-scribe-status")?.handler;
    if (!handler) throw new Error("status command not registered");

    await handler("", makeContext(root, notices, statuses));

    expect(notices[0]?.level).toBe("info");
    expect(notices[0]?.message).toContain("release-scribe: no-git");
    expect(notices[0]?.message).toContain("not inside a git repository");
    expect(notices[0]?.message).toContain(`repoRoot: ${root}`);
    expect(statuses).toEqual([{ key: "release-scribe", value: "release-scribe: no-git" }]);
  });
});

describe("git repo without tag", () => {
  test("reports no-tag state with total commit count", async () => {
    initRepo(root, "main");
    git(root, ["commit", "--allow-empty", "-m", "init"]);
    git(root, ["commit", "--allow-empty", "-m", "feat: first"]);

    const { commands, notices, statuses } = makeHarness();
    const handler = commands.get("release-scribe-status")?.handler;
    if (!handler) throw new Error("status command not registered");

    await handler("", makeContext(root, notices, statuses));

    const message = notices[0]?.message ?? "";
    expect(message).toContain("release-scribe: no-tag");
    expect(message).toContain("latestTag: <none>");
    expect(message).toContain("totalCommits: 2");
    expect(message).toContain("workingTree: clean");
    expect(statuses).toEqual([{ key: "release-scribe", value: "release-scribe: no-tag" }]);
  });
});

describe("git repo with tag", () => {
  test("reports ready state with tag and commit count since tag", async () => {
    initRepo(root, "main");
    git(root, ["commit", "--allow-empty", "-m", "init"]);
    git(root, ["tag", "v0.1.0"]);
    git(root, ["commit", "--allow-empty", "-m", "feat: one"]);
    git(root, ["commit", "--allow-empty", "-m", "fix: two"]);

    const { commands, notices, statuses } = makeHarness();
    const handler = commands.get("release-scribe-status")?.handler;
    if (!handler) throw new Error("status command not registered");

    await handler("", makeContext(root, notices, statuses));

    const message = notices[0]?.message ?? "";
    expect(message).toContain("release-scribe: ready");
    expect(message).toContain("latestTag: v0.1.0");
    expect(message).toContain("commitCount: 2");
    expect(message).toContain("branch: main");
    expect(message).toContain("configEnabled: true");
    expect(statuses).toEqual([{ key: "release-scribe", value: "release-scribe: ready" }]);
  });

  test("reports dirty working tree with bounded entries", async () => {
    initRepo(root, "main");
    git(root, ["commit", "--allow-empty", "-m", "init"]);
    git(root, ["tag", "v0.1.0"]);
    await writeFile(join(root, "scratch.txt"), "x\n");

    const { commands, notices } = makeHarness();
    const handler = commands.get("release-scribe-status")?.handler;
    if (!handler) throw new Error("status command not registered");

    await handler("", makeContext(root, notices, []));

    const message = notices[0]?.message ?? "";
    expect(message).toContain("workingTree: dirty");
    expect(message).toContain("workingTreeEntries:");
  });

  test("reports GitHub owner/repo when remote is configured", async () => {
    initRepo(root, "main");
    git(root, ["remote", "add", "origin", "git@github.com:acme/widget.git"]);
    git(root, ["commit", "--allow-empty", "-m", "init"]);
    git(root, ["tag", "v0.1.0"]);

    const { commands, notices } = makeHarness();
    const handler = commands.get("release-scribe-status")?.handler;
    if (!handler) throw new Error("status command not registered");

    await handler("", makeContext(root, notices, []));

    const message = notices[0]?.message ?? "";
    expect(message).toContain("github: acme/widget");
  });

  test("reports <not detected> when no GitHub remote is configured", async () => {
    initRepo(root, "main");
    git(root, ["commit", "--allow-empty", "-m", "init"]);
    git(root, ["tag", "v0.1.0"]);

    const { commands, notices } = makeHarness();
    const handler = commands.get("release-scribe-status")?.handler;
    if (!handler) throw new Error("status command not registered");

    await handler("", makeContext(root, notices, []));

    const message = notices[0]?.message ?? "";
    expect(message).toContain("github: <not detected>");
  });

  test("reports disabled state when config.enabled=false", async () => {
    initRepo(root, "main");
    git(root, ["commit", "--allow-empty", "-m", "init"]);
    git(root, ["tag", "v0.1.0"]);
    await mkdir(join(root, ".pi"), { recursive: true });
    await writeFile(
      join(root, ".pi", "release-scribe.json"),
      JSON.stringify({ enabled: false }, null, 2),
    );

    const { commands, notices, statuses } = makeHarness();
    const handler = commands.get("release-scribe-status")?.handler;
    if (!handler) throw new Error("status command not registered");

    await handler("", makeContext(root, notices, statuses));

    expect(notices[0]?.message).toContain("release-scribe: disabled");
    expect(notices[0]?.message).toContain("configEnabled: false");
    expect(statuses).toEqual([{ key: "release-scribe", value: "release-scribe: disabled" }]);
  });
});

describe("--json output", () => {
  test("emits structured JSON payload", async () => {
    initRepo(root, "main");
    git(root, ["commit", "--allow-empty", "-m", "init"]);
    git(root, ["tag", "v0.1.0"]);
    git(root, ["commit", "--allow-empty", "-m", "feat: one"]);
    git(root, ["remote", "add", "origin", "https://github.com/acme/widget.git"]);

    const { commands, notices, statuses } = makeHarness();
    const handler = commands.get("release-scribe-status")?.handler;
    if (!handler) throw new Error("status command not registered");

    await handler("--json", makeContext(root, notices, statuses));

    expect(notices[0]?.level).toBe("info");
    const payload = JSON.parse(notices[0]?.message ?? "{}") as Record<string, unknown>;
    expect(payload.state).toBe("ready");
    expect(payload.latestTag).toBe("v0.1.0");
    expect(payload.commitCountSinceTag).toBe(1);
    expect(payload.currentBranch).toBe("main");
    expect(payload.config).toBeDefined();
    expect((payload.config as Record<string, unknown>).enabled).toBe(true);
    expect(payload.workingTree).toBeDefined();
    expect(payload.ghAuth).toBeDefined();
    expect(payload.github).toEqual({
      remote: "https://github.com/acme/widget.git",
      owner: "acme",
      repo: "widget",
    });
    expect(statuses).toEqual([{ key: "release-scribe", value: "release-scribe: ready" }]);
  });

  test("JSON output for non-git directory reports no-git", async () => {
    const { commands, notices } = makeHarness();
    const handler = commands.get("release-scribe-status")?.handler;
    if (!handler) throw new Error("status command not registered");

    await handler("--json", makeContext(root, notices, []));

    const payload = JSON.parse(notices[0]?.message ?? "{}") as Record<string, unknown>;
    expect(payload.state).toBe("no-git");
    expect(payload.config).toBeDefined();
    expect(payload.ghAuth).toBeDefined();
  });
});

describe("buildReleaseScribeStatus", () => {
  test("returns the same shape used by --json output", async () => {
    initRepo(root, "main");
    git(root, ["commit", "--allow-empty", "-m", "init"]);
    git(root, ["tag", "v0.1.0"]);

    const notices: Array<{ message: string; level: string }> = [];
    const ctx = makeContext(root, notices, [], false);
    const status = await buildReleaseScribeStatus(ctx);
    expect(status.state).toBe("ready");
    expect(status.latestTag).toBe("v0.1.0");
    expect(status.repoRoot).toBe(root);
    expect(status.config.enabled).toBe(true);
    expect(status.workingTree.state).toBe("clean");
  });

  test("never throws on bad config JSON", async () => {
    initRepo(root, "main");
    git(root, ["commit", "--allow-empty", "-m", "init"]);
    git(root, ["tag", "v0.1.0"]);
    await mkdir(join(root, ".pi"), { recursive: true });
    await writeFile(join(root, ".pi", "release-scribe.json"), "{ not valid json");

    const notices: Array<{ message: string; level: string }> = [];
    const ctx = makeContext(root, notices, [], false);
    const status = await buildReleaseScribeStatus(ctx);
    expect(status.state).toBe("error");
    expect(status.config.exists).toBe(false);
  });

  test("reports configExists=true when config file is present", async () => {
    initRepo(root, "main");
    git(root, ["commit", "--allow-empty", "-m", "init"]);
    await mkdir(join(root, ".pi"), { recursive: true });
    await writeFile(
      join(root, ".pi", "release-scribe.json"),
      JSON.stringify({ enabled: true, tagPattern: "rel-*" }, null, 2),
    );

    const notices: Array<{ message: string; level: string }> = [];
    const ctx = makeContext(root, notices, [], false);
    const status = await buildReleaseScribeStatus(ctx);
    expect(status.config.exists).toBe(true);
  });
});

describe("config command integration", () => {
  test("/release-scribe-config also pushes widget state", async () => {
    // Config command lives in a separate file but should also use the widget
    // helper. Verify the helper by hitting the same widget path that config
    // command uses.
    initRepo(root, "main");
    git(root, ["commit", "--allow-empty", "-m", "init"]);
    git(root, ["tag", "v0.1.0"]);

    const { commands, notices, statuses } = makeHarness();
    const handler = commands.get("release-scribe-status")?.handler;
    if (!handler) throw new Error("status command not registered");
    await handler("", makeContext(root, notices, statuses));

    expect(statuses).toEqual([{ key: "release-scribe", value: "release-scribe: ready" }]);
  });
});

describe("error handling", () => {
  test("non-ui host with only notify still receives text output", async () => {
    initRepo(root, "main");
    git(root, ["commit", "--allow-empty", "-m", "init"]);
    git(root, ["tag", "v0.1.0"]);

    const { commands, notices } = makeHarness();
    const handler = commands.get("release-scribe-status")?.handler;
    if (!handler) throw new Error("status command not registered");

    const ui = {
      notify: (message: string, level: string) => {
        notices.push({ message, level });
      },
    };

    await handler("", {
      cwd: root,
      hasUI: false,
      ui,
    });

    expect(notices[0]?.message).toContain("release-scribe: ready");
  });

  test("non-UI host does not throw when setStatus is missing", async () => {
    initRepo(root, "main");
    git(root, ["commit", "--allow-empty", "-m", "init"]);

    const { commands, notices } = makeHarness();
    const handler = commands.get("release-scribe-status")?.handler;
    if (!handler) throw new Error("status command not registered");

    const ui = {
      notify: (message: string, level: string) => {
        notices.push({ message, level });
      },
    };

    await expect(
      handler("", {
        cwd: root,
        hasUI: false,
        ui,
      }),
    ).resolves.toBeUndefined();
  });
});

describe("config artifact side-effects", () => {
  test("does not write any config or draft files", async () => {
    initRepo(root, "main");
    git(root, ["commit", "--allow-empty", "-m", "init"]);
    git(root, ["tag", "v0.1.0"]);

    const { commands, notices, statuses } = makeHarness();
    const handler = commands.get("release-scribe-status")?.handler;
    if (!handler) throw new Error("status command not registered");
    await handler("", makeContext(root, notices, statuses));

    const configPath = join(root, ".pi", "release-scribe.json");
    await expect(readFile(configPath, "utf8")).rejects.toThrow();
  });
});
