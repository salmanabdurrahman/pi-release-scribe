/**
 * GitHub REST API client for release operations (GITHUB_TOKEN fallback).
 *
 * Fase 11.1 provides an alternative to `ghCli.ts` when the GitHub CLI is
 * not installed or authenticated. This module:
 *
 *   - Reads `GITHUB_TOKEN` (or `GH_TOKEN`) from `process.env`.
 *   - Calls the GitHub Releases API directly via `fetch`.
 *   - Supports create draft, create release, and update existing release.
 *   - Requires explicit `owner/repo` identification (from git remote or
 *     caller-provided values).
 *   - Never stores tokens — reads from env on every call.
 *   - Bounded output: status info only, no raw API blobs.
 *
 * The publish command (fase 11.2) should try `ghCli.ts` first and fall
 * back to this module when `gh` is unavailable, as long as a token is
 * present.
 */

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** GitHub API configuration extracted from environment or caller. */
export interface GitHubApiConfig {
  /** GitHub API token (from `GITHUB_TOKEN` or `GH_TOKEN`). */
  token: string;
  /** Repository owner (e.g. `my-org`). */
  owner: string;
  /** Repository name (e.g. `my-repo`). */
  repo: string;
  /** Base URL for the API. Defaults to `https://api.github.com`. */
  baseUrl?: string;
}

/** Options for creating a release via the API. */
export interface ApiCreateReleaseOptions {
  /** Tag to release (e.g. `v1.3.0`). */
  tag: string;
  /** Release title. Defaults to tag. */
  title?: string;
  /** Markdown body for the release. */
  body: string;
  /** When true, create as a draft (default). */
  draft?: boolean;
  /** When true, mark as prerelease. Auto-detected from tag when omitted. */
  prerelease?: boolean;
  /** Target branch/commitish. */
  targetCommitish?: string;
  /** Whether to generate release notes from the commit range. */
  generateReleaseNotes?: boolean;
}

/** Options for updating a release via the API. */
export interface ApiUpdateReleaseOptions {
  /** The release ID to update (returned from create or get-by-tag). */
  releaseId: number;
  /** Tag to release. */
  tag: string;
  /** Markdown body for the release. */
  body?: string;
  /** New title. */
  title?: string;
  /** When true, mark as draft. */
  draft?: boolean;
  /** When true, mark as prerelease. */
  prerelease?: boolean;
}

/** Result from the GitHub Releases API. */
export interface ApiReleaseResult {
  ok: boolean;
  tag: string;
  draft: boolean;
  prerelease: boolean;
  /** True when the release was created (HTTP 201). */
  created: boolean;
  /** True when the release was updated (HTTP 200 on PATCH). */
  updated: boolean;
  /** Release URL returned by the API. */
  url?: string;
  /** API response HTML URL. */
  htmlUrl?: string;
  /** API response upload URL. */
  uploadUrl?: string;
  /** Human-readable error message. */
  error?: string;
  /** Release ID for subsequent updates. */
  releaseId?: number;
}

/** Check whether a `GITHUB_TOKEN` (or `GH_TOKEN`) is set in the environment. */
export function hasGitHubToken(): boolean {
  return isNonEmptyString(process.env.GITHUB_TOKEN) || isNonEmptyString(process.env.GH_TOKEN);
}

/** Read the GitHub token from the environment, preferring `GITHUB_TOKEN`. */
export function getGitHubToken(): string | undefined {
  return process.env.GITHUB_TOKEN || process.env.GH_TOKEN || undefined;
}

/**
 * Build API config from env + owner/repo.
 * Returns `undefined` when no token is available.
 */
export function buildApiConfig(owner: string, repo: string): GitHubApiConfig | undefined {
  const token = getGitHubToken();
  if (!token) return undefined;
  return { token, owner, repo };
}

// ---------------------------------------------------------------------------
// Release operations
// ---------------------------------------------------------------------------

/**
 * Create a GitHub Release via the REST API.
 *
 * POST /repos/{owner}/{repo}/releases
 */
export async function createApiRelease(
  config: GitHubApiConfig,
  options: ApiCreateReleaseOptions,
): Promise<ApiReleaseResult> {
  const baseUrl = config.baseUrl ?? "https://api.github.com";
  const isDraft = options.draft !== false;
  const isPrerelease = options.prerelease ?? /-(alpha|beta|rc|pre)/i.test(options.tag);
  const title = options.title ?? options.tag;

  const body: Record<string, unknown> = {
    tag_name: options.tag,
    name: title,
    body: options.body,
    draft: isDraft,
    prerelease: isPrerelease,
  };
  if (options.targetCommitish) body.target_commitish = options.targetCommitish;
  if (options.generateReleaseNotes) body.generate_release_notes = true;

  try {
    const response = await fetch(`${baseUrl}/repos/${config.owner}/${config.repo}/releases`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.token}`,
        Accept: "application/vnd.github+json",
        "User-Agent": "pi-release-scribe",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });

    const responseBody = safeParseJson(await response.text()) as
      | Record<string, unknown>
      | undefined;

    if (!response.ok) {
      const errorMsg = extractApiError(responseBody, response.status);
      return {
        ok: false,
        tag: options.tag,
        draft: isDraft,
        prerelease: isPrerelease,
        created: false,
        updated: false,
        error: errorMsg,
      };
    }

    return {
      ok: true,
      tag: options.tag,
      draft: isDraft,
      prerelease: isPrerelease,
      created: true,
      updated: false,
      url: stringField(responseBody, "url"),
      htmlUrl: stringField(responseBody, "html_url"),
      uploadUrl: stringField(responseBody, "upload_url"),
      releaseId: numberField(responseBody, "id"),
    };
  } catch (err) {
    return {
      ok: false,
      tag: options.tag,
      draft: isDraft,
      prerelease: isPrerelease,
      created: false,
      updated: false,
      error: `API request failed: ${(err as Error).message}`,
    };
  }
}

/**
 * Update an existing GitHub Release via the REST API.
 *
 * PATCH /repos/{owner}/{repo}/releases/{release_id}
 */
export async function updateApiRelease(
  config: GitHubApiConfig,
  options: ApiUpdateReleaseOptions,
): Promise<ApiReleaseResult> {
  const baseUrl = config.baseUrl ?? "https://api.github.com";
  const isDraft = options.draft ?? false;
  const isPrerelease = options.prerelease ?? false;

  const body: Record<string, unknown> = {};
  if (options.title !== undefined) body.name = options.title;
  if (options.body !== undefined) body.body = options.body;
  if (options.draft !== undefined) body.draft = isDraft;
  if (options.prerelease !== undefined) body.prerelease = isPrerelease;

  try {
    const response = await fetch(
      `${baseUrl}/repos/${config.owner}/${config.repo}/releases/${options.releaseId}`,
      {
        method: "PATCH",
        headers: {
          Authorization: `Bearer ${config.token}`,
          Accept: "application/vnd.github+json",
          "User-Agent": "pi-release-scribe",
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
      },
    );

    const responseBody = safeParseJson(await response.text()) as
      | Record<string, unknown>
      | undefined;

    if (!response.ok) {
      const errorMsg = extractApiError(responseBody, response.status);
      return {
        ok: false,
        tag: options.tag,
        draft: isDraft,
        prerelease: isPrerelease,
        created: false,
        updated: false,
        error: errorMsg,
      };
    }

    return {
      ok: true,
      tag: options.tag,
      draft: isDraft,
      prerelease: isPrerelease,
      created: false,
      updated: true,
      url: stringField(responseBody, "url"),
      htmlUrl: stringField(responseBody, "html_url"),
      uploadUrl: stringField(responseBody, "upload_url"),
      releaseId: numberField(responseBody, "id"),
    };
  } catch (err) {
    return {
      ok: false,
      tag: options.tag,
      draft: isDraft,
      prerelease: isPrerelease,
      created: false,
      updated: false,
      error: `API update failed: ${(err as Error).message}`,
    };
  }
}

/**
 * Look up a release by tag name via the REST API.
 *
 * GET /repos/{owner}/{repo}/releases/tags/{tag}
 * Returns `undefined` when the release does not exist.
 */
export async function getApiReleaseByTag(
  config: GitHubApiConfig,
  tag: string,
): Promise<
  { id: number; url: string; htmlUrl: string; draft: boolean; prerelease: boolean } | undefined
> {
  const baseUrl = config.baseUrl ?? "https://api.github.com";

  try {
    const response = await fetch(
      `${baseUrl}/repos/${config.owner}/${config.repo}/releases/tags/${encodeURIComponent(tag)}`,
      {
        headers: {
          Authorization: `Bearer ${config.token}`,
          Accept: "application/vnd.github+json",
          "User-Agent": "pi-release-scribe",
        },
        signal: AbortSignal.timeout(10_000),
      },
    );

    if (response.status === 404) return undefined;
    if (!response.ok) return undefined;

    const data = safeParseJson(await response.text()) as Record<string, unknown> | undefined;
    if (!data) return undefined;

    const id = numberField(data, "id");
    if (id === undefined) return undefined;

    return {
      id,
      url: stringField(data, "url") ?? "",
      htmlUrl: stringField(data, "html_url") ?? "",
      draft: data.draft === true,
      prerelease: data.prerelease === true,
    };
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function safeParseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function stringField(obj: Record<string, unknown> | undefined, field: string): string | undefined {
  if (!obj) return undefined;
  const value = obj[field];
  return typeof value === "string" ? value : undefined;
}

function numberField(obj: Record<string, unknown> | undefined, field: string): number | undefined {
  if (!obj) return undefined;
  const value = obj[field];
  return typeof value === "number" ? value : undefined;
}

function extractApiError(body: Record<string, unknown> | undefined, status: number): string {
  if (body && typeof body.message === "string") {
    const msg = body.message;
    const errors = body.errors;
    if (Array.isArray(errors) && errors.length > 0) {
      const details = errors
        .map((e: unknown) => {
          if (typeof e === "object" && e !== null) {
            return (e as Record<string, unknown>).message ?? JSON.stringify(e);
          }
          return String(e);
        })
        .join("; ");
      return `GitHub API ${status}: ${msg} (${details})`;
    }
    return `GitHub API ${status}: ${msg}`;
  }
  return `GitHub API returned HTTP ${status}`;
}
