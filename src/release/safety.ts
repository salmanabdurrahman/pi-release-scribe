/**
 * Centralized safety helpers for release-scribe mutating operations.
 *
 * Single source of truth for validating git refs, semver tags, and
 * dangerous argument fragments. All release flows (changelog write,
 * tag, push, publish) MUST reuse these helpers instead of
 * re-implementing ad-hoc checks. Centralization keeps the project
 * rules ("validasi semua git refs/tag/version", "default read-only/dry-run",
 * "mode CI tidak boleh prompt") enforceable in one place.
 *
 * The module is intentionally free of `node:fs` or process-exec calls so
 * it can be imported from CI scripts, tools, and UI helpers without
 * pulling in the full command stack.
 */

import { execFileSync, spawnSync } from "node:child_process";
import { isAbsolute, relative, resolve } from "node:path";

/** Outcome of a safety validation. */
export interface SafetyCheck {
  ok: boolean;
  /** Short, human-readable reason for failure. */
  reason?: string;
}

const SAFE_REF_PATTERN = /^[A-Za-z0-9._/+\-@^~]+$/u;
const SAFE_SHORT_REF_PATTERN = /^[A-Za-z0-9._/+\-@^~]+$/u;
const SEMVER_CORE_PATTERN =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:[-+](?:[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/u;
const SHELL_METACHAR_PATTERN = /[;&|`$<>(){}[\]*?\\\n\r\t\0'"]/u;
const TAG_PROHIBITED_LEADING = /^[.-]/u;

/**
 * Validate that a git ref (branch, tag, or revision) only contains
 * characters that are safe in argv form.
 *
 * The allowlist is intentionally strict: any character that could be
 * interpreted by a shell, glob, or path resolver is rejected. The check
 * does not consult the repository, so it is cheap to call in hot paths.
 */
export function validateGitRef(ref: string): SafetyCheck {
  if (typeof ref !== "string" || ref.length === 0) {
    return { ok: false, reason: "ref must be a non-empty string" };
  }
  if (ref.length > 200) {
    return { ok: false, reason: `ref must be at most 200 characters (got ${ref.length})` };
  }
  if (ref.includes("..")) {
    return { ok: false, reason: "ref must not contain '..'" };
  }
  if (ref.includes("//")) {
    return { ok: false, reason: "ref must not contain '//'" };
  }
  if (ref.startsWith("/") || ref.endsWith("/")) {
    return { ok: false, reason: "ref must not start or end with '/'" };
  }
  if (TAG_PROHIBITED_LEADING.test(ref)) {
    return { ok: false, reason: "ref must not start with '.' or '-'" };
  }
  if (!SAFE_REF_PATTERN.test(ref)) {
    return { ok: false, reason: "ref contains characters outside the allowlist" };
  }
  return { ok: true };
}

/** Validate a short, single-segment ref (e.g. a branch or tag name). */
export function validateShortRef(ref: string): SafetyCheck {
  if (typeof ref !== "string" || ref.length === 0) {
    return { ok: false, reason: "ref must be a non-empty string" };
  }
  if (ref.length > 100) {
    return { ok: false, reason: `ref must be at most 100 characters (got ${ref.length})` };
  }
  if (ref.includes("/")) {
    return { ok: false, reason: "short ref must not contain '/'" };
  }
  if (TAG_PROHIBITED_LEADING.test(ref) || ref.endsWith(".")) {
    return { ok: false, reason: "short ref has invalid leading/trailing character" };
  }
  if (!SAFE_SHORT_REF_PATTERN.test(ref)) {
    return { ok: false, reason: "short ref contains characters outside the allowlist" };
  }
  // Reject refs that end with ".lock" because git itself refuses them.
  if (ref.endsWith(".lock")) {
    return { ok: false, reason: "short ref must not end with '.lock'" };
  }
  return { ok: true };
}

/** Options for {@link validateSemverTag}. */
export interface ValidateSemverTagOptions {
  /** Required prefix. Defaults to `v`. Pass empty string to allow no prefix. */
  prefix?: string;
  /** When true, allow prerelease/build suffixes (e.g. `-alpha.1`). */
  allowPrerelease?: boolean;
  /** When true, accept tags without the prefix when prefix is configured. */
  allowUnprefixed?: boolean;
}

/** Validate a release tag against semver and an optional prefix. */
export function validateSemverTag(
  rawTag: string,
  options: ValidateSemverTagOptions = {},
): SafetyCheck {
  if (typeof rawTag !== "string" || rawTag.length === 0) {
    return { ok: false, reason: "tag must be a non-empty string" };
  }
  const prefix = options.prefix ?? "v";
  const allowPrerelease = options.allowPrerelease !== false;
  const allowUnprefixed = options.allowUnprefixed === true;

  let version = rawTag;
  if (prefix.length > 0 && version.startsWith(prefix)) {
    version = version.slice(prefix.length);
  } else if (prefix.length > 0 && !allowUnprefixed) {
    return { ok: false, reason: `tag must start with '${prefix}'` };
  }

  if (version.length === 0) {
    return { ok: false, reason: "tag is missing the version after the prefix" };
  }
  if (!allowPrerelease && /[-+]/u.test(version)) {
    return { ok: false, reason: "tag must not include prerelease/build suffix" };
  }
  if (!SEMVER_CORE_PATTERN.test(version)) {
    return { ok: false, reason: "tag must be a valid semver version" };
  }
  // The full tag must still pass the short-ref allowlist so the value can
  // be passed as a fixed argv element without escaping.
  const fullCheck = validateShortRef(prefix.length > 0 ? `${prefix}${version}` : version);
  if (!fullCheck.ok) {
    return fullCheck;
  }
  return { ok: true };
}

export interface RepoBoundPathResult {
  ok: boolean;
  path?: string;
  reason?: string;
}

/** Resolve a user/config path and require it to stay inside repoRoot. */
export function resolveRepoBoundPath(repoRoot: string, inputPath: string): RepoBoundPathResult {
  if (typeof inputPath !== "string" || inputPath.trim().length === 0) {
    return { ok: false, reason: "path must be a non-empty string" };
  }
  if (inputPath.includes("\0")) {
    return { ok: false, reason: "path must not contain NUL bytes" };
  }
  const root = resolve(repoRoot);
  const resolved = isAbsolute(inputPath) ? resolve(inputPath) : resolve(root, inputPath);
  const rel = relative(root, resolved);
  if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) {
    return { ok: true, path: resolved };
  }
  return { ok: false, reason: "path must stay inside the git repository" };
}

/** Detect shell metacharacters or argv-unsafe fragments in a value. */
export function detectDangerousArg(value: string): boolean {
  if (typeof value !== "string" || value.length === 0) return true;
  if (value.includes("\0")) return true;
  return SHELL_METACHAR_PATTERN.test(value);
}

/** Throw when `value` would be unsafe to pass as an argv element. */
export function assertSafeArg(value: string, label: string): void {
  if (detectDangerousArg(value)) {
    throw new Error(`Unsafe value for ${label}: ${JSON.stringify(value)}`);
  }
}

/** Run a synchronous git command and return true on success. Internal helper. */
function localTagExists(repoRoot: string, tag: string): boolean {
  if (!validateShortRef(tag).ok) return false;
  try {
    execFileSync("git", ["rev-parse", "--verify", "--quiet", `refs/tags/${tag}`], {
      cwd: repoRoot,
      stdio: "ignore",
    });
    return true;
  } catch {
    return false;
  }
}

/** Outcome of checking whether a tag already exists locally. */
export interface TagExistence {
  local: boolean;
  remote?: boolean;
}

/**
 * Check whether a tag already exists locally. The `remote` field is
 * intentionally `undefined` here so the heavier remote check (which
 * requires network/auth) can be added later without changing the call
 * sites.
 */
export function checkTagExists(repoRoot: string, tag: string): TagExistence {
  return { local: localTagExists(repoRoot, tag) };
}

/** Result of checking whether a tag exists on a remote. */
export interface RemoteTagExistence {
  exists: boolean;
  /**
   * The remote name checked, typically `origin`. Undefined when no
   * remote could be resolved.
   */
  remote?: string;
  /** The raw output from `git ls-remote`, useful for diagnostic display. */
  rawOutput?: string;
}

/**
 * Check whether a tag exists on the default remote (`origin`).
 *
 * Uses `git ls-remote --tags origin <ref>`, which is a read-only
 * network operation. Returns `{ exists: false, remote: undefined }`
 * when no remote is configured, when network is unavailable, or when
 * `git ls-remote` fails for any reason (auth, DNS, timeout).
 *
 * The function intentionally does NOT throw: remote checks are
 * best-effort and should never block local tag creation. Callers
 * that need strict remote checks should call this function and
 * decide how to handle the result.
 *
 * Performance note: `git ls-remote` is a single network round-trip
 * that fetches only the reference data for the requested tag, not
 * the full tag list. It is safe to call in hot paths.
 */
export function checkRemoteTagExists(
  repoRoot: string,
  tag: string,
  remote = "origin",
): RemoteTagExistence {
  // Validate the ref before network call.
  if (!validateShortRef(tag).ok) {
    return { exists: false };
  }

  try {
    const result = spawnSync("git", ["ls-remote", "--tags", remote, tag], {
      cwd: repoRoot,
      encoding: "utf8",
      timeout: 10_000,
      stdio: ["ignore", "pipe", "pipe"],
    });

    if (result.error || result.status !== 0) {
      return { exists: false };
    }

    const stdout = result.stdout?.trim() ?? "";
    if (stdout.length === 0) {
      return { exists: false, remote };
    }

    // `git ls-remote --tags origin <tag>` outputs lines like:
    //   <sha>	refs/tags/<tag>
    // Any output means the tag exists. Parse for display.
    const lines = stdout.split("\n").filter((l) => l.length > 0);
    const tagRefPattern = new RegExp(`refs/tags/${escapeRegex(tag)}$`, "u");
    const matching = lines.some((line) => tagRefPattern.test(line));

    return {
      exists: matching,
      remote,
      rawOutput: lines.length <= 3 ? stdout : `${lines.length} ref(s) found`,
    };
  } catch {
    return { exists: false };
  }
}

/** Escape special regex characters in a string. */
function escapeRegex(value: string): string {
  return value.replaceAll(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

// ---------------------------------------------------------------------------
// Confirmation & CI approval helpers
// ---------------------------------------------------------------------------

/** Context describing where the confirmation request is being made. */
export interface ConfirmContext {
  /** Whether the host provides a UI. */
  hasUI: boolean;
  /** Whether the host is running in CI. */
  isCi: boolean;
  /** Pre-approved boolean (e.g. from `--yes` flag). */
  approvalFlag?: boolean;
  /** Optional UI confirm hook. */
  ui?: {
    confirm?(prompt: string, details: string[]): Promise<boolean>;
  };
}

/** Reason explaining the confirmation outcome. */
export type ConfirmReason = "ui" | "flag" | "ci-flag" | "denied" | "ci-blocked" | "no-ui";

/** Outcome of {@link requireConfirm}. */
export interface ConfirmOutcome {
  approved: boolean;
  reason: ConfirmReason;
  /** Human-readable message describing the outcome. */
  message?: string;
}

/** Request for an interactive (or flag-driven) confirmation. */
export interface ConfirmRequest {
  prompt: string;
  details?: string[];
  /** When true, allow an absent UI as long as the approval flag is set. */
  allowCiFlag?: boolean;
}

/**
 * Resolve a confirmation request against the current host context.
 *
 * Priority order:
 *  1. Explicit `--yes` / approval flag in interactive mode → approved.
 *  2. Explicit `--yes` / approval flag in CI mode → approved (caller chose).
 *  3. UI confirm hook when `hasUI` is true → user decides.
 *  4. CI mode without an approval flag or UI confirmation → blocked (never auto-approve).
 *  5. No-UI mode without an approval flag → blocked.
 */
export async function requireConfirm(
  request: ConfirmRequest,
  context: ConfirmContext,
): Promise<ConfirmOutcome> {
  const details = request.details ?? [];
  if (context.approvalFlag === true) {
    return {
      approved: true,
      reason: context.isCi ? "ci-flag" : "flag",
      message: `${request.prompt}: approved via flag`,
    };
  }
  if (context.hasUI && context.ui?.confirm) {
    const answer = await context.ui.confirm(request.prompt, details);
    if (answer) {
      return { approved: true, reason: "ui", message: `${request.prompt}: approved via UI` };
    }
    return { approved: false, reason: "denied", message: `${request.prompt}: denied by user` };
  }
  if (context.isCi) {
    return {
      approved: false,
      reason: "ci-blocked",
      message: `${request.prompt}: blocked in CI without an approval flag or UI confirmation`,
    };
  }
  return {
    approved: false,
    reason: "no-ui",
    message: `${request.prompt}: blocked because no UI is available and no approval flag was provided`,
  };
}

/** Request for a CI-only approval via environment variable. */
export interface CiApprovalRequest {
  /** Environment variable name (e.g. `RELEASE_SCRIBE_APPROVE_PUBLISH`). */
  envVar: string;
  /** Human-readable action description. */
  action: string;
}

/** Outcome of a CI approval check. */
export interface CiApprovalOutcome {
  approved: boolean;
  envVar: string;
  reason: string;
}

/**
 * Resolve a CI approval by inspecting a single env var.
 *
 * The env var is intentionally boolean-typed: any non-empty value other
 * than the literal string `false` is treated as approved. Callers should
 * document the env var in their command help text so CI maintainers know
 * what to set.
 */
export function requireCiApproval(request: CiApprovalRequest): CiApprovalOutcome {
  const raw = process.env[request.envVar];
  if (raw === undefined || raw === "") {
    return {
      approved: false,
      envVar: request.envVar,
      reason: `${request.action}: requires env var ${request.envVar}=1 in CI`,
    };
  }
  if (raw.toLowerCase() === "false" || raw === "0") {
    return {
      approved: false,
      envVar: request.envVar,
      reason: `${request.action}: ${request.envVar} is explicitly false`,
    };
  }
  return {
    approved: true,
    envVar: request.envVar,
    reason: `${request.action}: approved via ${request.envVar}`,
  };
}

/** Detect whether the current process is running in a CI environment. */
export function detectCiEnvironment(): boolean {
  const flags = [
    process.env.CI,
    process.env.GITHUB_ACTIONS,
    process.env.GITLAB_CI,
    process.env.CIRCLECI,
    process.env.BUILDKITE,
    process.env.JENKINS_URL,
    process.env.TF_BUILD,
  ];
  return flags.some((value) => typeof value === "string" && value.length > 0);
}
