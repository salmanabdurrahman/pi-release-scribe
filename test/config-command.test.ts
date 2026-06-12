/** Config command tests verify the /release-scribe-config command handler. */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

function makeHarness(): Harness {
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

function makeContext(
  cwd: string,
  notices: Array<{ message: string; level: string }>,
  statuses: Array<{ key: string; value: string }>,
): RsCommandContext {
  return {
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
  };
}

async function makeTempRepo(prefix: string): Promise<string> {
  // Resolve symlinks so file paths and git's reported root match across
  // platforms (notably macOS, where tmpdir is exposed under `/var/folders/...`
  // but git resolves the underlying `/private/var/folders/...` realpath).
  const root = realpathSync(await mkdtemp(join(tmpdir(), prefix)));
  const init = spawnSync("git", ["init", "-b", "main"], { cwd: root });
  expect(init.status).toBe(0);
  spawnSync("git", ["config", "user.email", "test@example.com"], { cwd: root });
  spawnSync("git", ["config", "user.name", "Release Scribe Test"], { cwd: root });
  return root;
}

let tempRepo: string;

beforeEach(async () => {
  tempRepo = await makeTempRepo("rs-cmd-config-");
});

afterEach(async () => {
  await rm(tempRepo, { recursive: true, force: true });
});

describe("extension registration", () => {
  test("registers /release-scribe-config command", () => {
    const { commands } = makeHarness();
    expect(commands.has("release-scribe-config")).toBe(true);
    const command = commands.get("release-scribe-config");
    expect(command?.description).toContain("release-scribe config");
  });
});

describe("/release-scribe-config handler", () => {
  test("previews defaults when config is missing", async () => {
    const { commands, notices, statuses } = makeHarness();
    const handler = commands.get("release-scribe-config")?.handler;
    if (!handler) throw new Error("config command not registered");

    await handler("", makeContext(tempRepo, notices, statuses));

    const message = notices[0]?.message ?? "";
    expect(notices[0]?.level).toBe("info");
    expect(message).toContain("release-scribe: config");
    expect(message).toContain("config missing, previewing defaults");
    expect(message).toContain("tagPattern: v*");
    expect(message).toContain("defaultAudience: developer");
    expect(message).toContain("defaultFormat: github");
    expect(message).toContain("output.maxCommits: 500");
    expect(statuses).toEqual([{ key: "release-scribe", value: "release-scribe: ready" }]);
  });

  test("--create writes default file when missing", async () => {
    const { commands, notices } = makeHarness();
    const handler = commands.get("release-scribe-config")?.handler;
    if (!handler) throw new Error("config command not registered");

    await handler("--create", makeContext(tempRepo, notices, []));

    const message = notices[0]?.message ?? "";
    expect(message).toContain("result: created default config file");
    const configPath = join(tempRepo, ".pi", "release-scribe.json");
    const persisted = JSON.parse(await readFile(configPath, "utf8"));
    expect(persisted.tagPattern).toBe("v*");
    expect(persisted.output.maxCommits).toBe(500);
  });

  test("--create does not overwrite existing config", async () => {
    const configPath = join(tempRepo, ".pi", "release-scribe.json");
    await mkdir(join(tempRepo, ".pi"), { recursive: true });
    await writeFile(configPath, JSON.stringify({ enabled: false, tagPattern: "rel-*" }, null, 2));

    const { commands, notices } = makeHarness();
    const handler = commands.get("release-scribe-config")?.handler;
    if (!handler) throw new Error("config command not registered");

    await handler("--create", makeContext(tempRepo, notices, []));

    const message = notices[0]?.message ?? "";
    expect(message).toContain("config already exists, kept existing");
    const persisted = JSON.parse(await readFile(configPath, "utf8"));
    expect(persisted.tagPattern).toBe("rel-*");
    expect(persisted.enabled).toBe(false);
  });

  test("loads existing config and reports disabled when enabled=false", async () => {
    const configPath = join(tempRepo, ".pi", "release-scribe.json");
    await mkdir(join(tempRepo, ".pi"), { recursive: true });
    await writeFile(configPath, JSON.stringify({ enabled: false, tagPattern: "rel-*" }, null, 2));

    const { commands, notices, statuses } = makeHarness();
    const handler = commands.get("release-scribe-config")?.handler;
    if (!handler) throw new Error("config command not registered");

    await handler("", makeContext(tempRepo, notices, statuses));

    const message = notices[0]?.message ?? "";
    expect(message).toContain("loaded existing config");
    expect(message).toContain("tagPattern: rel-*");
    expect(message).toContain("enabled: false");
    expect(statuses).toEqual([{ key: "release-scribe", value: "release-scribe: disabled" }]);
  });

  test("reports error for invalid config shape", async () => {
    const configPath = join(tempRepo, ".pi", "release-scribe.json");
    await mkdir(join(tempRepo, ".pi"), { recursive: true });
    await writeFile(configPath, JSON.stringify({ enabled: "yes" }));

    const { commands, notices, statuses } = makeHarness();
    const handler = commands.get("release-scribe-config")?.handler;
    if (!handler) throw new Error("config command not registered");

    await handler("", makeContext(tempRepo, notices, statuses));

    expect(notices[0]?.level).toBe("error");
    expect(notices[0]?.message).toContain("release-scribe: error");
    expect(notices[0]?.message).toContain("enabled: expected boolean");
    expect(statuses).toEqual([{ key: "release-scribe", value: "release-scribe: error" }]);
  });

  test("reports no-git state for non-git directory", async () => {
    const tempDir = realpathSync(await mkdtemp(join(tmpdir(), "rs-cmd-config-nongit-")));
    try {
      const { commands, notices, statuses } = makeHarness();
      const handler = commands.get("release-scribe-config")?.handler;
      if (!handler) throw new Error("config command not registered");

      await handler("", makeContext(tempDir, notices, statuses));

      expect(notices[0]?.level).toBe("warning");
      expect(notices[0]?.message).toContain("release-scribe: no-git");
      expect(notices[0]?.message).toContain("not inside a git repository");
      expect(statuses).toEqual([{ key: "release-scribe", value: "release-scribe: no-git" }]);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});
