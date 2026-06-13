import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { RsConfig } from "../config/schema.ts";
import type { ClassifiedChange, ReleaseDraftSection } from "./model.ts";
import { type NextVersionSuggestion, type SemverVersion, suggestNextVersion } from "./version.ts";

export interface WorkspacePackage {
  name: string;
  path: string;
  version?: string;
  private?: boolean;
}

export interface MonorepoInfo {
  root: string;
  packageManager: "npm" | "pnpm" | "yarn" | "bun" | "unknown";
  workspaces: WorkspacePackage[];
}

export interface PackageReleaseGroup {
  package: WorkspacePackage;
  changes: ClassifiedChange[];
  version: NextVersionSuggestion;
}

export function detectWorkspaces(repoRoot: string): MonorepoInfo {
  const packageJsonPath = join(repoRoot, "package.json");
  const rootPackage = readJsonRecord(packageJsonPath);
  const patterns = collectWorkspacePatterns(repoRoot, rootPackage);
  const workspaces = patterns.flatMap((pattern) => expandWorkspacePattern(repoRoot, pattern));

  return {
    root: repoRoot,
    packageManager: detectPackageManager(repoRoot, rootPackage),
    workspaces: dedupeWorkspaces(workspaces).sort((a, b) => a.path.localeCompare(b.path)),
  };
}

export function groupChangesByPackage(
  changes: readonly ClassifiedChange[],
  workspaces: readonly WorkspacePackage[],
): PackageReleaseGroup["changes"][] {
  return workspaces.map((workspace) =>
    changes.filter((change) => changeMatchesWorkspace(change, workspace)),
  );
}

export function buildPackageReleaseGroups(input: {
  changes: readonly ClassifiedChange[];
  workspaces: readonly WorkspacePackage[];
  config: RsConfig;
}): PackageReleaseGroup[] {
  return input.workspaces
    .map((workspace) => {
      const changes = input.changes.filter((change) => changeMatchesWorkspace(change, workspace));
      if (changes.length === 0) return undefined;
      return {
        package: workspace,
        changes,
        version: suggestNextVersion(changes, {
          config: input.config,
          previous: parseWorkspaceVersion(workspace.version),
        }),
      } satisfies PackageReleaseGroup;
    })
    .filter((group): group is PackageReleaseGroup => group !== undefined);
}

export function buildPackageChangelogSections(
  groups: readonly PackageReleaseGroup[],
): ReleaseDraftSection[] {
  return groups.map((group) => ({
    heading: `${group.package.name} (${group.version.tag})`,
    items: group.changes.map((change) => ({
      text: change.commit.subject,
      commits: [change.commit.shortSha],
      prRefs: change.commit.prRefs.map(stripHash),
      issueRefs: change.commit.issueRefs.map(stripHash),
    })),
  }));
}

function collectWorkspacePatterns(
  repoRoot: string,
  rootPackage: Record<string, unknown> | undefined,
): string[] {
  const patterns: string[] = [];
  const workspaces = rootPackage?.workspaces;
  if (Array.isArray(workspaces)) patterns.push(...workspaces.filter(isString));
  if (isRecord(workspaces) && Array.isArray(workspaces.packages)) {
    patterns.push(...workspaces.packages.filter(isString));
  }
  const pnpm = readFileIfExists(join(repoRoot, "pnpm-workspace.yaml"));
  if (pnpm) patterns.push(...parsePnpmWorkspacePatterns(pnpm));
  return [...new Set(patterns)];
}

function expandWorkspacePattern(repoRoot: string, pattern: string): WorkspacePackage[] {
  const normalized = pattern.replace(/\\/gu, "/").replace(/\/$/u, "");
  if (!normalized.endsWith("/*")) return readWorkspace(repoRoot, normalized);
  const base = normalized.slice(0, -2);
  try {
    return readdirSync(join(repoRoot, base), { withFileTypes: true }).flatMap((entry) => {
      if (!entry.isDirectory()) return [];
      return readWorkspace(repoRoot, `${base}/${entry.name}`);
    });
  } catch {
    return [];
  }
}

function readWorkspace(repoRoot: string, workspacePath: string): WorkspacePackage[] {
  const packagePath = join(repoRoot, workspacePath, "package.json");
  const json = readJsonRecord(packagePath);
  if (!json) return [];
  const name = typeof json.name === "string" ? json.name : workspacePath;
  return [
    {
      name,
      path: workspacePath.replace(/\\/gu, "/"),
      version: isString(json.version) ? json.version : undefined,
      private: json.private === true,
    },
  ];
}

function changeMatchesWorkspace(change: ClassifiedChange, workspace: WorkspacePackage): boolean {
  const scope = change.commit.scope?.toLowerCase();
  const nameParts = workspace.name.toLowerCase().split("/");
  const shortName = nameParts[nameParts.length - 1];
  if (scope && (scope === workspace.name.toLowerCase() || scope === shortName)) return true;
  const subject = change.commit.subject.toLowerCase();
  const path = workspace.path.toLowerCase();
  return (
    subject.includes(`${path}/`) ||
    subject.includes(`[${shortName}]`) ||
    subject.includes(`(${shortName})`)
  );
}

function parsePnpmWorkspacePatterns(text: string): string[] {
  const lines = text.split(/\r?\n/u);
  const patterns: string[] = [];
  let inPackages = false;
  for (const line of lines) {
    if (/^packages:\s*$/u.test(line.trim())) {
      inPackages = true;
      continue;
    }
    if (!inPackages) continue;
    const match = /^\s*-\s*["']?([^"'#]+)["']?/u.exec(line);
    if (match?.[1]) patterns.push(match[1].trim());
  }
  return patterns;
}

function detectPackageManager(
  repoRoot: string,
  rootPackage: Record<string, unknown> | undefined,
): MonorepoInfo["packageManager"] {
  const manager = isString(rootPackage?.packageManager) ? rootPackage.packageManager : "";
  if (manager.startsWith("bun")) return "bun";
  if (manager.startsWith("pnpm")) return "pnpm";
  if (manager.startsWith("yarn")) return "yarn";
  if (manager.startsWith("npm")) return "npm";
  if (existsSync(join(repoRoot, "bun.lock"))) return "bun";
  if (existsSync(join(repoRoot, "pnpm-lock.yaml"))) return "pnpm";
  if (existsSync(join(repoRoot, "yarn.lock"))) return "yarn";
  if (existsSync(join(repoRoot, "package-lock.json"))) return "npm";
  return "unknown";
}

function parseWorkspaceVersion(version: string | undefined): SemverVersion | undefined {
  if (!version) return undefined;
  const match = /^(\d+)\.(\d+)\.(\d+)/u.exec(version);
  if (!match) return undefined;
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) };
}

function dedupeWorkspaces(workspaces: WorkspacePackage[]): WorkspacePackage[] {
  const seen = new Set<string>();
  return workspaces.filter((workspace) => {
    if (seen.has(workspace.path)) return false;
    seen.add(workspace.path);
    return true;
  });
}

function readJsonRecord(path: string): Record<string, unknown> | undefined {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

function readFileIfExists(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function isString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function stripHash(ref: string): string {
  return ref.replace(/^#/u, "");
}
