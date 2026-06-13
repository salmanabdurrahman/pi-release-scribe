import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_CONFIG } from "../src/config/schema";
import type { ClassifiedChange } from "../src/release/model";
import {
  buildPackageChangelogSections,
  buildPackageReleaseGroups,
  detectWorkspaces,
} from "../src/release/monorepo";

function makeRepo(): string {
  return mkdtempSync(join(tmpdir(), "release-scribe-monorepo-"));
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function change(
  subject: string,
  scope: string,
  category: ClassifiedChange["category"],
): ClassifiedChange {
  return {
    commit: {
      sha: `${scope}000000000000000000000000000000000000000`,
      shortSha: `${scope.slice(0, 3)}0000`,
      subject,
      authorName: "Tester",
      date: "2026-06-13T00:00:00Z",
      breaking: category === "breaking",
      issueRefs: ["#42"],
      prRefs: ["#7"],
      scope,
    },
    category,
    audience: "public",
    confidence: 1,
    reason: "test",
  };
}

describe("monorepo release helpers", () => {
  test("detects npm workspace packages from package.json metadata", () => {
    const repo = makeRepo();
    mkdirSync(join(repo, "packages/api"), { recursive: true });
    mkdirSync(join(repo, "packages/web"), { recursive: true });
    writeJson(join(repo, "package.json"), { private: true, workspaces: ["packages/*"] });
    writeJson(join(repo, "packages/api/package.json"), { name: "@acme/api", version: "1.2.3" });
    writeJson(join(repo, "packages/web/package.json"), { name: "@acme/web", version: "0.4.0" });

    const info = detectWorkspaces(repo);

    expect(info.workspaces.map((workspace) => workspace.name)).toEqual(["@acme/api", "@acme/web"]);
    expect(info.workspaces.map((workspace) => workspace.path)).toEqual([
      "packages/api",
      "packages/web",
    ]);
  });

  test("groups changes per package and suggests package versions", () => {
    const groups = buildPackageReleaseGroups({
      changes: [
        change("feat(api): add token refresh", "api", "features"),
        change("fix(web): handle empty release list", "web", "fixes"),
        change("docs: update root readme", "docs", "docs"),
      ],
      workspaces: [
        { name: "@acme/api", path: "packages/api", version: "1.2.3" },
        { name: "@acme/web", path: "packages/web", version: "0.4.0" },
      ],
      config: DEFAULT_CONFIG,
    });

    expect(groups).toHaveLength(2);
    expect(groups[0]?.package.name).toBe("@acme/api");
    expect(groups[0]?.version.tag).toBe("v1.3.0");
    expect(groups[1]?.package.name).toBe("@acme/web");
    expect(groups[1]?.version.tag).toBe("v0.4.1");
  });

  test("builds package-scoped changelog sections", () => {
    const groups = buildPackageReleaseGroups({
      changes: [change("feat(api): add token refresh", "api", "features")],
      workspaces: [{ name: "@acme/api", path: "packages/api", version: "1.2.3" }],
      config: DEFAULT_CONFIG,
    });

    const sections = buildPackageChangelogSections(groups);

    expect(sections).toEqual([
      {
        heading: "@acme/api (v1.3.0)",
        items: [
          {
            text: "feat(api): add token refresh",
            commits: ["api0000"],
            prRefs: ["7"],
            issueRefs: ["42"],
          },
        ],
      },
    ]);
  });
});
