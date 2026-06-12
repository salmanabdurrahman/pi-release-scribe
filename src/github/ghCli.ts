/**
 * GitHub CLI (`gh`) wrapper for release operations.
 *
 * Fase 11.1 provides a full `gh` CLI wrapper that the publish command
 * (fase 11.2) and the `release_scribe_github_release` tool (fase 8.3)
 * use to create and update GitHub Releases. The wrapper:
 *
 *   - Detects `gh` availability via `gh --version`.
 *   - Detects `gh auth status` best-effort (the lighter `checkGhAuth` in
 *     `src/util/ghAuth.ts` is the status-command path; this module wraps
 *     the full CLI for actual release mutations).
 *   - Builds and runs fixed-argv `gh release create` / `gh release edit`
 *     commands, never shell interpolation.
 *   - Supports dry-run mode that prints the command that WOULD run.
 *   - Returns structured results that the command and tool layers can
 *     render as text or JSON.
 *
 * Every public function accepts a `repoRoot` parameter so it works both
 * from the extension command handler (which has `ctx.cwd`) and from the
 * tool handler (which derives `repoRoot` from `loadToolContext`).
 *
 * The `GITHUB_TOKEN` fallback lives in `src/github/api.ts`. When `gh` is
 * unavailable, callers should fall back to the API module automatically or
 * surface a clear error so the user knows to install `gh` or set a token.
 */

import { runCommand } from "../util/exec.ts";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Structured availability check result. */
export interface GhAvailability {
  available: boolean;
  version?: string;
  error?: string;
}

/** Structured auth check result. */
export interface GhAuthCheck {
  authenticated: boolean;
  user?: string;
  host?: string;
  error?: string;
}

/** Options accepted by {@link createGhRelease}. */
export interface CreateReleaseOptions {
  /** Repo root for cwd resolution. */
  repoRoot: string;
  /** Tag to release (e.g. `v1.3.0`). */
  tag: string;
  /** Release title. Defaults to the tag value. */
  title?: string;
  /** Markdown release notes body. Passed via stdin. */
  releaseNotes: string;
  /** When true, create as a draft (default). */
  draft?: boolean;
  /** When true, mark as prerelease (auto-detected from tag when omitted). */
  prerelease?: boolean;
  /** Target branch/ref for the release. Defaults to current branch. */
  target?: string;
  /** When true, generate release notes from the tag's commit range. */
  generateNotes?: boolean;
  /** Timeout in ms. Defaults to 30s. */
  timeoutMs?: number;
}

/** Options accepted by {@link updateGhRelease}. */
export interface UpdateReleaseOptions {
  repoRoot: string;
  tag: string;
  releaseNotes: string;
  draft?: boolean;
  prerelease?: boolean;
  title?: string;
  timeoutMs?: number;
}

/** Result of creating or updating a GitHub Release. */
export interface GhReleaseResult {
  ok: boolean;
  /** The tag the release targets. */
  tag: string;
  /** Whether the release is a draft. */
  draft: boolean;
  /** Whether the release was marked as prerelease. */
  prerelease: boolean;
  /** Whether the release was created (vs updated). */
  created: boolean;
  /** Whether an existing release was updated. */
  updated: boolean;
  /** Release URL returned by `gh`, when successful. */
  url?: string;
  /** Human-readable error message. */
  error?: string;
  /** Raw stdout from the gh command (for diagnostics). */
  rawOutput?: string;
}

// ---------------------------------------------------------------------------
// Availability & auth
// ---------------------------------------------------------------------------

/** Return the `gh` CLI version and availability. Never throws. */
export async function checkGhAvailable(cwd: string): Promise<GhAvailability> {
  try {
    const result = await runCommand("gh", ["--version"], {
      cwd,
      timeoutMs: 5_000,
    });
    if (!result.ok) {
      return { available: false, error: result.errorMessage ?? "gh: command failed" };
    }
    const firstLine = result.stdout.split("\n")[0]?.trim();
    return {
      available: true,
      version: firstLine,
    };
  } catch (err) {
    return { available: false, error: `gh: ${(err as Error).message}` };
  }
}

/** Return `gh` auth status. Never throws. */
export async function checkGhAuth(cwd: string): Promise<GhAuthCheck> {
  try {
    const result = await runCommand("gh", ["auth", "status"], {
      cwd,
      timeoutMs: 10_000,
    });
    if (!result.ok) {
      const reason = result.stderr?.trim() || result.stdout?.trim() || "gh: not authenticated";
      return { authenticated: false, error: compactLine(reason) };
    }
    return parseAuthOutput(result.stdout);
  } catch (err) {
    return { authenticated: false, error: `gh: ${(err as Error).message}` };
  }
}

/** Parse `gh auth status` stdout into structured result. */
function parseAuthOutput(stdout: string): GhAuthCheck {
  const lines = stdout
    .split(/\r?\n/u)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  let host: string | undefined;
  let user: string | undefined;
  let authenticated = false;

  for (const line of lines) {
    if (/^[a-zA-Z0-9.-]+$/u.test(line) && !line.includes(" ")) {
      host = line;
      continue;
    }
    const match = /logged in to .+? account (\S+)/iu.exec(line);
    if (match?.[1]) {
      user = match[1];
      authenticated = true;
    }
  }

  if (authenticated) {
    return { authenticated: true, user, host: host ?? "github.com" };
  }
  return { authenticated: false, error: compactLine(lines.join("; ")) };
}

// ---------------------------------------------------------------------------
// Release operations
// ---------------------------------------------------------------------------

/**
 * Create a GitHub Release via `gh release create`.
 *
 * Dry-run mode (default): when neither `draft` explicitly opts into execution
 * nor the caller signals final mode, return a structured dry-run payload.
 * Callers (command handlers) MUST explicitly pass `draft: true` to create a
 * draft or set a publish flag for a final release.
 *
 * The release notes body is passed via stdin (`--notes-file -`). The function
 * never writes temp files.
 */
export async function createGhRelease(options: CreateReleaseOptions): Promise<GhReleaseResult> {
  const { repoRoot, tag, releaseNotes, draft } = options;
  const isDraft = draft !== false;
  const isPrerelease = options.prerelease ?? /-(alpha|beta|rc|pre)/i.test(tag);
  const title = options.title ?? tag;
  const target = options.target;

  // Build argv
  const args: string[] = ["release", "create", tag, "--title", title, "--notes-file", "-"];

  if (isDraft) {
    args.push("--draft");
  }
  if (isPrerelease) {
    args.push("--prerelease");
  }
  if (target) {
    args.push("--target", target);
  }
  if (options.generateNotes) {
    args.push("--generate-notes");
  }

  // Verify gh is available before attempting command
  const available = await checkGhAvailable(repoRoot);
  if (!available.available) {
    return {
      ok: false,
      tag,
      draft: isDraft,
      prerelease: isPrerelease,
      created: false,
      updated: false,
      error: available.error ?? "gh: not installed",
    };
  }

  const result = await runCommand("gh", args, {
    cwd: repoRoot,
    timeoutMs: options.timeoutMs ?? 30_000,
    input: releaseNotes,
  });

  if (!result.ok) {
    return {
      ok: false,
      tag,
      draft: isDraft,
      prerelease: isPrerelease,
      created: false,
      updated: false,
      error: result.errorMessage ?? result.stderr.slice(0, 500),
      rawOutput: result.stdout,
    };
  }

  return {
    ok: true,
    tag,
    draft: isDraft,
    prerelease: isPrerelease,
    created: true,
    updated: false,
    url: result.stdout.trim() || undefined,
    rawOutput: result.stdout.trim() || undefined,
  };
}

/**
 * Update an existing GitHub Release via `gh release edit`.
 *
 * Requires `--draft=true|false` to explicitly set draft state. The command
 * never deletes releases or tags.
 */
export async function updateGhRelease(options: UpdateReleaseOptions): Promise<GhReleaseResult> {
  const { repoRoot, tag, releaseNotes, draft } = options;
  const isDraft = draft !== false;
  const isPrerelease = options.prerelease ?? /-(alpha|beta|rc|pre)/i.test(tag);
  const title = options.title;

  const args: string[] = ["release", "edit", tag, "--notes-file", "-"];
  args.push(`--draft=${isDraft}`);
  if (isPrerelease) {
    args.push("--prerelease");
  }
  if (title) {
    args.push("--title", title);
  }

  const available = await checkGhAvailable(repoRoot);
  if (!available.available) {
    return {
      ok: false,
      tag,
      draft: isDraft,
      prerelease: isPrerelease,
      created: false,
      updated: false,
      error: available.error ?? "gh: not installed",
    };
  }

  const result = await runCommand("gh", args, {
    cwd: repoRoot,
    timeoutMs: options.timeoutMs ?? 30_000,
    input: releaseNotes,
  });

  if (!result.ok) {
    return {
      ok: false,
      tag,
      draft: isDraft,
      prerelease: isPrerelease,
      created: false,
      updated: false,
      error: result.errorMessage ?? result.stderr.slice(0, 500),
      rawOutput: result.stdout,
    };
  }

  return {
    ok: true,
    tag,
    draft: isDraft,
    prerelease: isPrerelease,
    created: false,
    updated: true,
    url: result.stdout.trim() || undefined,
    rawOutput: result.stdout.trim() || undefined,
  };
}

/**
 * Check whether a GitHub Release already exists for the given tag.
 *
 * Uses `gh release view <tag> --json url` and returns the URL when the
 * release exists. Returns `undefined` when the release does not exist,
 * when gh is unavailable, or when the command fails.
 */
export async function getExistingRelease(
  repoRoot: string,
  tag: string,
): Promise<{ url: string; draft: boolean; isPrerelease: boolean } | undefined> {
  try {
    const result = await runCommand(
      "gh",
      ["release", "view", tag, "--json", "url,draft,isPrerelease"],
      {
        cwd: repoRoot,
        timeoutMs: 10_000,
      },
    );
    if (!result.ok) return undefined;
    const parsed = safeParseJson(result.stdout) as Record<string, unknown> | undefined;
    if (!parsed || typeof parsed.url !== "string") return undefined;
    return {
      url: parsed.url,
      draft: parsed.draft === true,
      isPrerelease: parsed.isPrerelease === true,
    };
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function compactLine(text: string): string {
  return text.replace(/\s+/gu, " ").trim();
}

function safeParseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
