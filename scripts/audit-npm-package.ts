/**
 * Pre-publish guard for npm package contents and dependency metadata.
 *
 * The guard builds `dist`, runs npm's official dry-run pack inspection, and
 * fails when local runtime artifacts or dependency metadata drift into an
 * unsafe publish shape.
 */

import { readFile } from "node:fs/promises";
import { $ } from "bun";

interface PackEntry {
  files?: Array<{ path: string }>;
}

interface PackageJson {
  module?: string;
  files?: string[];
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  pi?: { extensions?: string[] };
}

const REQUIRED_PEER_DEPENDENCIES = new Set(["@earendil-works/pi-coding-agent", "typebox"]);
const PUBLIC_DOCS = new Set([
  "docs/PRIVACY_SECURITY.md",
  "docs/CI_GITHUB_ACTIONS.md",
  "docs/RELEASE.md",
]);
const FORBIDDEN_PACK_PATTERNS = [
  /^\.pi\//u,
  /^references\//u,
  /^scripts\/(?!release-scribe-ci\.ts$)/u,
  /^test\//u,
  /^tasks\//u,
  /^node_modules\//u,
  /^docs\/(?!PRIVACY_SECURITY\.md$|CI_GITHUB_ACTIONS\.md$|RELEASE\.md$)/u,
  /(^|\/)\.env/u,
  /\.db(?:-|$|\.)/u,
  /\.sqlite(?:3)?(?:-|$|\.)/u,
  /\.log$/u,
  /\.tgz$/u,
];

await $`bun run build`;

const packageJson = JSON.parse(await readFile("package.json", "utf8")) as PackageJson;
validateDependencyMetadata(packageJson);

const dryRun = await $`npm pack --dry-run --ignore-scripts --json`.text();
const [pack] = JSON.parse(dryRun) as PackEntry[];
if (!pack) {
  throw new Error("npm pack dry-run returned no package metadata.");
}
const files = pack.files?.map((file) => file.path).sort() ?? [];

if (files.length === 0) {
  throw new Error("npm pack dry-run returned no files.");
}

for (const path of files) {
  if (FORBIDDEN_PACK_PATTERNS.some((pattern) => pattern.test(path))) {
    throw new Error(`Forbidden file in npm pack dry-run: ${path}`);
  }
}

for (const required of [
  "package.json",
  "README.md",
  "LICENSE",
  "dist/index.ts",
  "scripts/release-scribe-ci.ts",
  ...PUBLIC_DOCS,
]) {
  if (!files.includes(required)) {
    throw new Error(`Required file missing from npm pack dry-run: ${required}`);
  }
}

if (packageJson.module !== "./dist/index.ts") {
  throw new Error("package.json module must resolve to packaged ./dist/index.ts.");
}

const ciScript = packageJson.scripts?.["release-scribe:ci"];
if (ciScript !== "bun scripts/release-scribe-ci.ts") {
  throw new Error("package.json release-scribe:ci must point to packaged source script.");
}

const filesWhitelist = packageJson.files ?? [];
for (const publicDoc of PUBLIC_DOCS) {
  if (!filesWhitelist.includes(publicDoc)) {
    throw new Error(`Public doc missing from package.json files whitelist: ${publicDoc}`);
  }
}

console.log(`npm package audit passed: ${files.length} files`);

function validateDependencyMetadata(packageJson: PackageJson): void {
  const runtimeDeps = new Set(Object.keys(packageJson.dependencies ?? {}));
  const devDeps = new Set(Object.keys(packageJson.devDependencies ?? {}));
  const peerDeps = new Set(Object.keys(packageJson.peerDependencies ?? {}));

  // MVP ships with zero runtime dependencies
  if (runtimeDeps.size > 0) {
    throw new Error(
      `Runtime dependencies should be empty for MVP, found: ${[...runtimeDeps].join(", ")}`,
    );
  }

  for (const dependency of REQUIRED_PEER_DEPENDENCIES) {
    if (!peerDeps.has(dependency)) {
      throw new Error(`Missing peer dependency: ${dependency}`);
    }
  }

  // Dev-only deps must not appear in runtime deps
  const devOnlyDeps = ["@biomejs/biome", "@types/bun"];
  for (const dependency of devOnlyDeps) {
    if (runtimeDeps.has(dependency)) {
      throw new Error(`Dev-only dependency listed as runtime dependency: ${dependency}`);
    }
    if (!devDeps.has(dependency)) {
      console.warn(
        `Warning: expected dev dependency not found: ${dependency} (may have been removed intentionally)`,
      );
    }
  }

  const extensions = packageJson.pi?.extensions ?? [];
  if (!extensions.includes("./dist/index.ts")) {
    throw new Error("package.json pi.extensions must include ./dist/index.ts.");
  }
}
