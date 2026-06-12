/** Config loader tests verify default fallback, merging, and persistence. */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureDefaultConfig, getConfigPath, loadConfig, writeConfig } from "../src/config/load";
import { DEFAULT_CONFIG } from "../src/config/schema";

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "rs-config-load-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("loadConfig", () => {
  test("returns defaults when config file is missing", async () => {
    const result = await loadConfig(root);
    expect(result.exists).toBe(false);
    expect(result.path).toBe(getConfigPath(root));
    expect(result.config).toEqual(DEFAULT_CONFIG);
  });

  test("merges partial user config with defaults", async () => {
    await mkdir(join(root, ".pi"), { recursive: true });
    const configPath = getConfigPath(root);
    await writeFile(configPath, JSON.stringify({ enabled: false, output: { maxCommits: 10 } }));

    const result = await loadConfig(root);
    expect(result.exists).toBe(true);
    expect(result.config.enabled).toBe(false);
    expect(result.config.output.maxCommits).toBe(10);
    expect(result.config.output.maxContextChars).toBe(DEFAULT_CONFIG.output.maxContextChars);
    expect(result.config.tagPattern).toBe(DEFAULT_CONFIG.tagPattern);
  });

  test("rejects invalid JSON with actionable error referencing path", async () => {
    await mkdir(join(root, ".pi"), { recursive: true });
    await writeFile(getConfigPath(root), "{ not valid json");

    await expect(loadConfig(root)).rejects.toThrow(/Invalid release-scribe config JSON/);
  });

  test("rejects invalid shape with field-level error context", async () => {
    await mkdir(join(root, ".pi"), { recursive: true });
    await writeFile(getConfigPath(root), JSON.stringify({ enabled: "yes" }));

    await expect(loadConfig(root)).rejects.toThrow(/enabled: expected boolean/);
  });

  test("returns a deep clone, not a reference to DEFAULT_CONFIG", async () => {
    const result = await loadConfig(root);
    expect(result.config).not.toBe(DEFAULT_CONFIG);
    expect(result.config.semver).not.toBe(DEFAULT_CONFIG.semver);
  });
});

describe("writeConfig", () => {
  test("persists pretty JSON under repo root", async () => {
    const path = await writeConfig(root, {
      ...DEFAULT_CONFIG,
      tagPattern: "rel-*",
    });
    const raw = await readFile(path, "utf8");
    expect(raw).toContain('"tagPattern": "rel-*"');
    expect(raw.endsWith("\n")).toBe(true);
  });

  test("creates parent .pi directory when missing", async () => {
    const path = await writeConfig(root, DEFAULT_CONFIG);
    const raw = await readFile(path, "utf8");
    expect(JSON.parse(raw)).toEqual(DEFAULT_CONFIG);
  });
});

describe("ensureDefaultConfig", () => {
  test("creates default file when missing", async () => {
    const result = await ensureDefaultConfig(root);
    expect(result.created).toBe(true);
    const persisted = JSON.parse(await readFile(result.path, "utf8"));
    expect(persisted).toEqual(DEFAULT_CONFIG);
  });

  test("does not overwrite existing config", async () => {
    await mkdir(join(root, ".pi"), { recursive: true });
    const configPath = getConfigPath(root);
    const original = { ...DEFAULT_CONFIG, tagPattern: "user-*" };
    await writeFile(configPath, JSON.stringify(original, null, 2));

    const result = await ensureDefaultConfig(root);
    expect(result.created).toBe(false);
    const persisted = JSON.parse(await readFile(configPath, "utf8"));
    expect(persisted.tagPattern).toBe("user-*");
  });
});
