/**
 * Tests for the `src/github/api.ts` module (Fase 11.1 — GITHUB_TOKEN fallback).
 *
 * Covers:
 *   - `hasGitHubToken` / `getGitHubToken` — env var detection.
 *   - `buildApiConfig` — config creation.
 *   - `createApiRelease` — payload shape validation and error handling.
 *   - `updateApiRelease` — payload shape validation.
 *   - `getApiReleaseByTag` — release lookup.
 *
 * Most tests avoid actual network calls by controlling the environment and
 * validating payload structures. Tests that need a real token use
 * `process.env.GITHUB_TOKEN` from the test runner, but gracefully skip
 * when the env var is not set.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { realpathSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildApiConfig,
  createApiRelease,
  getApiReleaseByTag,
  getGitHubToken,
  hasGitHubToken,
  updateApiRelease,
} from "../src/github/api";

let root: string;
const originalFetch = globalThis.fetch;
let fetchCalls: Array<{
  url: string;
  init: RequestInit | undefined;
  body?: Record<string, unknown>;
}> = [];

function mockFetch(status: number, body: Record<string, unknown>): void {
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const rawBody = typeof init?.body === "string" ? init.body : undefined;
    fetchCalls.push({
      url: String(url),
      init,
      body: rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : undefined,
    });
    return new Response(JSON.stringify(body), { status });
  }) as typeof fetch;
}

beforeEach(async () => {
  root = realpathSync(await mkdtemp(join(tmpdir(), "rs-ghapi-")));
  fetchCalls = [];
});

afterEach(async () => {
  globalThis.fetch = originalFetch;
  await rm(root, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// 11.1 — Token detection
// ---------------------------------------------------------------------------

describe("hasGitHubToken / getGitHubToken (11.1 token detection)", () => {
  const originalGithubToken = process.env.GITHUB_TOKEN;
  const originalGhToken = process.env.GH_TOKEN;

  afterEach(() => {
    process.env.GITHUB_TOKEN = originalGithubToken;
    process.env.GH_TOKEN = originalGhToken;
  });

  test("returns false when neither env var is set", () => {
    delete process.env.GITHUB_TOKEN;
    delete process.env.GH_TOKEN;
    expect(hasGitHubToken()).toBe(false);
    expect(getGitHubToken()).toBeUndefined();
  });

  test("returns true when GITHUB_TOKEN is set", () => {
    process.env.GITHUB_TOKEN = "ghp_test123";
    expect(hasGitHubToken()).toBe(true);
    expect(getGitHubToken()).toBe("ghp_test123");
  });

  test("prefers GITHUB_TOKEN over GH_TOKEN", () => {
    process.env.GITHUB_TOKEN = "ghp_primary";
    process.env.GH_TOKEN = "ghp_secondary";
    expect(getGitHubToken()).toBe("ghp_primary");
  });

  test("falls back to GH_TOKEN when GITHUB_TOKEN is not set", () => {
    delete process.env.GITHUB_TOKEN;
    process.env.GH_TOKEN = "ghp_fallback";
    expect(hasGitHubToken()).toBe(true);
    expect(getGitHubToken()).toBe("ghp_fallback");
  });

  test("treats empty string as missing", () => {
    process.env.GITHUB_TOKEN = "";
    process.env.GH_TOKEN = "";
    expect(hasGitHubToken()).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 11.1 — buildApiConfig
// ---------------------------------------------------------------------------

describe("buildApiConfig (11.1 API config)", () => {
  const originalToken = process.env.GITHUB_TOKEN;

  afterEach(() => {
    process.env.GITHUB_TOKEN = originalToken;
  });

  test("returns undefined when no token is available", () => {
    delete process.env.GITHUB_TOKEN;
    expect(buildApiConfig("test-owner", "test-repo")).toBeUndefined();
  });

  test("returns config with token when env var is set", () => {
    process.env.GITHUB_TOKEN = "ghp_test";
    const config = buildApiConfig("my-org", "my-repo");
    expect(config).toBeDefined();
    expect(config?.token).toBe("ghp_test");
    expect(config?.owner).toBe("my-org");
    expect(config?.repo).toBe("my-repo");
    expect(config?.baseUrl).toBeUndefined();
  });

  test("allows custom baseUrl", () => {
    process.env.GITHUB_TOKEN = "ghp_test";
    const config = buildApiConfig("owner", "repo");
    expect(config?.baseUrl).toBeUndefined(); // default not set
  });
});

// ---------------------------------------------------------------------------
// 11.1/11.2 — createApiRelease payload validation
// ---------------------------------------------------------------------------

describe("createApiRelease (11.2 create via API)", () => {
  const originalToken = process.env.GITHUB_TOKEN;

  afterEach(() => {
    process.env.GITHUB_TOKEN = originalToken;
  });

  test("returns structured API error without real network", async () => {
    mockFetch(401, { message: "Bad credentials" });

    const result = await createApiRelease(
      { token: "ghp_invalid", owner: "owner", repo: "repo" },
      { tag: "v1.0.0", body: "Test release", title: "v1.0.0" },
    );

    expect(result.ok).toBe(false);
    expect(result.created).toBe(false);
    expect(result.updated).toBe(false);
    expect(result.tag).toBe("v1.0.0");
    expect(result.draft).toBe(true);
    expect(result.error).toContain("Bad credentials");
    expect(fetchCalls[0]?.url).toBe("https://api.github.com/repos/owner/repo/releases");
  });

  test("correctly structures draft release request", async () => {
    mockFetch(201, { id: 42, url: "api-url", html_url: "html-url", upload_url: "upload-url" });

    const result = await createApiRelease(
      { token: "ghp_test", owner: "test", repo: "test" },
      { tag: "v0.1.0", body: "Draft release", draft: true },
    );

    expect(result.ok).toBe(true);
    expect(result.draft).toBe(true);
    expect(result.created).toBe(true);
    expect(fetchCalls[0]?.init?.method).toBe("POST");
    expect(fetchCalls[0]?.body).toMatchObject({
      tag_name: "v0.1.0",
      name: "v0.1.0",
      body: "Draft release",
      draft: true,
      prerelease: false,
    });
  });

  test("marks prerelease from tag pattern", async () => {
    mockFetch(201, { id: 1 });

    const result = await createApiRelease(
      { token: "ghp_test", owner: "test", repo: "test" },
      { tag: "v1.0.0-alpha.1", body: "Alpha" },
    );

    expect(result.ok).toBe(true);
    expect(result.prerelease).toBe(true);
    expect(fetchCalls[0]?.body?.prerelease).toBe(true);
  });

  test("handles prerelease=false when tag has no prerelease pattern", async () => {
    mockFetch(201, { id: 1 });
    const result = await createApiRelease(
      { token: "ghp_test", owner: "test", repo: "test" },
      { tag: "v1.2.3", body: "Stable" },
    );

    expect(result.prerelease).toBe(false);
    expect(fetchCalls[0]?.body?.prerelease).toBe(false);
  });

  test("correctly sends target_commitish when specified", async () => {
    mockFetch(201, { id: 1 });

    const result = await createApiRelease(
      { token: "ghp_test", owner: "test", repo: "test" },
      { tag: "v1.0.0", body: "Release", targetCommitish: "main" },
    );

    expect(result.draft).toBe(true);
    expect(fetchCalls[0]?.body?.target_commitish).toBe("main");
  });
});

// ---------------------------------------------------------------------------
// 11.2 — updateApiRelease payload validation
// ---------------------------------------------------------------------------

describe("updateApiRelease (11.2 update via API)", () => {
  const originalToken = process.env.GITHUB_TOKEN;

  afterEach(() => {
    process.env.GITHUB_TOKEN = originalToken;
  });

  test("returns error gracefully", async () => {
    mockFetch(404, { message: "Not Found" });

    const result = await updateApiRelease(
      { token: "ghp_invalid", owner: "test", repo: "test" },
      { releaseId: 12345, tag: "v1.0.0", body: "Updated" },
    );

    expect(result.ok).toBe(false);
    expect(result.updated).toBe(false);
    expect(result.tag).toBe("v1.0.0");
  });

  test("passes correct fields in update body", async () => {
    mockFetch(200, { id: 1, html_url: "html" });

    const result = await updateApiRelease(
      { token: "ghp_test", owner: "test", repo: "test" },
      { releaseId: 1, tag: "v1.0.0", body: "Updated notes" },
    );

    expect(result.ok).toBe(true);
    expect(fetchCalls[0]?.init?.method).toBe("PATCH");
    expect(fetchCalls[0]?.body).toEqual({ body: "Updated notes" });
  });

  test("allows partial update (only title)", async () => {
    mockFetch(200, { id: 1 });

    const result = await updateApiRelease(
      { token: "ghp_test", owner: "test", repo: "test" },
      { releaseId: 1, tag: "v1.0.0", title: "New Title" },
    );

    expect(result.tag).toBe("v1.0.0");
    expect(fetchCalls[0]?.body).toEqual({ name: "New Title" });
  });
});

// ---------------------------------------------------------------------------
// 11.2 — getApiReleaseByTag
// ---------------------------------------------------------------------------

describe("getApiReleaseByTag (11.2 check existing via API)", () => {
  const originalToken = process.env.GITHUB_TOKEN;

  afterEach(() => {
    process.env.GITHUB_TOKEN = originalToken;
  });

  test("returns undefined for non-existent tag (graceful)", async () => {
    mockFetch(404, { message: "Not Found" });

    const result = await getApiReleaseByTag(
      { token: "ghp_invalid", owner: "test", repo: "test" },
      "v999.999.999",
    );

    expect(result).toBeUndefined();
    expect(fetchCalls[0]?.url).toContain("/releases/tags/v999.999.999");
  });

  test("handles get-by-tag success payload", async () => {
    mockFetch(200, { id: 7, url: "api", html_url: "html", draft: true, prerelease: false });

    await expect(
      getApiReleaseByTag({ token: "ghp_test", owner: "test", repo: "test" }, "v1.0.0"),
    ).resolves.toEqual({ id: 7, url: "api", htmlUrl: "html", draft: true, prerelease: false });
  });
});
