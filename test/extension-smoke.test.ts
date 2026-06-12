/** Extension smoke tests verify registration works in minimal Pi-like hosts. */

import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { rm } from "node:fs/promises";
import extension from "../index";
import type { RsCommandContext } from "../src/commands/context";

type CommandEntry = {
  description: string;
  handler(args: string, ctx: RsCommandContext): Promise<void>;
};

type Harness = {
  commands: Map<string, CommandEntry>;
  notices: Array<{ message: string; level: string }>;
  statuses: Array<{ key: string; value: string }>;
};

function makePiHarness(): Harness {
  const commands = new Map<string, CommandEntry>();
  const notices: Array<{ message: string; level: string }> = [];
  const statuses: Array<{ key: string; value: string }> = [];

  void extension({
    registerCommand: (name, command) => {
      commands.set(name, command);
    },
    on: () => undefined,
  });

  return { commands, notices, statuses };
}

describe("extension factory", () => {
  test("registers /release-scribe-status without throwing", async () => {
    const { commands } = makePiHarness();
    expect(commands.has("release-scribe-status")).toBe(true);
    const status = commands.get("release-scribe-status");
    expect(status?.description).toContain("release-scribe status");
  });
});

describe("/release-scribe-status handler", () => {
  test("reports no-git state for non-git directory", async () => {
    const { commands, notices, statuses } = makePiHarness();
    const cwd = (await Bun.$`mktemp -d`.text()).trim();

    const handler = commands.get("release-scribe-status")?.handler;
    if (!handler) throw new Error("status command not registered");

    await handler("", {
      cwd,
      hasUI: true,
      ui: {
        notify: (message, level) => {
          notices.push({ message, level });
        },
        setStatus: (key, value) => {
          if (value !== undefined) statuses.push({ key, value });
        },
      },
    });

    const message = notices[0]?.message ?? "";
    expect(notices[0]?.level).toBe("info");
    expect(message).toContain("release-scribe: no-git");
    expect(message).toContain("reason: current directory is not inside a git repository");
    expect(statuses).toEqual([{ key: "release-scribe", value: "release-scribe: no-git" }]);

    await rm(cwd, { recursive: true, force: true });
  });

  test("reports ready state with tag inside a git repo", async () => {
    const { commands, notices, statuses } = makePiHarness();
    const cwd = (await Bun.$`mktemp -d`.text()).trim();

    const init = spawnSync("git", ["init", "-b", "main"], { cwd });
    expect(init.status).toBe(0);
    spawnSync("git", ["config", "user.email", "test@example.com"], { cwd });
    spawnSync("git", ["config", "user.name", "Release Scribe Test"], { cwd });
    const commit = spawnSync("git", ["commit", "--allow-empty", "-m", "init"], { cwd });
    expect(commit.status).toBe(0);
    const tag = spawnSync("git", ["tag", "v0.1.0"], { cwd });
    expect(tag.status).toBe(0);

    const handler = commands.get("release-scribe-status")?.handler;
    if (!handler) throw new Error("status command not registered");

    await handler("", {
      cwd,
      hasUI: false,
      ui: {
        notify: (message, level) => {
          notices.push({ message, level });
        },
        setStatus: (key, value) => {
          if (value !== undefined) statuses.push({ key, value });
        },
      },
    });

    const message = notices[0]?.message ?? "";
    expect(message).toContain("release-scribe: ready");
    expect(message).toMatch(/repoRoot: \/.+/u);
    expect(message).toContain("branch: main");
    expect(message).toContain("latestTag: v0.1.0");
    expect(message).toContain("commitCount: 0");
    expect(message).toContain("workingTree: clean");
    expect(message).toContain("configEnabled: true");
    expect(message).toContain("hasUI: false");
    expect(statuses).toEqual([{ key: "release-scribe", value: "release-scribe: ready" }]);

    await rm(cwd, { recursive: true, force: true });
  });

  test("works when ui exposes only notify (non-UI host)", async () => {
    const { commands, notices } = makePiHarness();
    const cwd = (await Bun.$`mktemp -d`.text()).trim();

    const handler = commands.get("release-scribe-status")?.handler;
    if (!handler) throw new Error("status command not registered");

    await expect(
      handler("", {
        cwd,
        hasUI: false,
        ui: {
          notify: (message, level) => {
            notices.push({ message, level });
          },
        },
      }),
    ).resolves.toBeUndefined();

    expect(notices[0]?.message).toContain("release-scribe: no-git");

    await rm(cwd, { recursive: true, force: true });
  });
});
