/**
 * Repo-local config loader and writer for pi-release-scribe.
 *
 * Config lives at `.pi/release-scribe.json`. The loader merges user-provided
 * values with `DEFAULT_CONFIG`, validates types, and returns a stable shape
 * usable across commands and tools.
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DEFAULT_CONFIG, type RsConfig, validateAndMergeConfig } from "./schema.ts";

/** Return repo-local config file path. */
export function getConfigPath(repoRoot: string): string {
  return join(repoRoot, ".pi", "release-scribe.json");
}

/** Load config from disk, merge defaults, validate shape, and expose path. */
export async function loadConfig(
  repoRoot: string,
): Promise<{ path: string; config: RsConfig; exists: boolean }> {
  const path = getConfigPath(repoRoot);
  const raw = await tryReadText(path);

  if (raw === undefined) {
    return { path, config: structuredClone(DEFAULT_CONFIG), exists: false };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`Invalid release-scribe config JSON at ${path}: ${(error as Error).message}`);
  }

  return { path, config: validateAndMergeConfig(parsed, path), exists: true };
}

/** Persist config as pretty JSON under the repo-local config path. */
export async function writeConfig(repoRoot: string, config: RsConfig): Promise<string> {
  const path = getConfigPath(repoRoot);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(config, null, 2)}\n`, "utf8");
  return path;
}

/** Create default config file when missing. Does not overwrite existing file. */
export async function ensureDefaultConfig(
  repoRoot: string,
): Promise<{ path: string; config: RsConfig; created: boolean }> {
  const loaded = await loadConfig(repoRoot);
  if (loaded.exists) {
    return { path: loaded.path, config: loaded.config, created: false };
  }

  await writeConfig(repoRoot, loaded.config);
  return { path: loaded.path, config: loaded.config, created: true };
}

async function tryReadText(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
}
