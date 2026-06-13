import { statSync } from "node:fs";
import { basename } from "node:path";
import type { GitHubApiConfig } from "./api.ts";

export interface ReleaseAssetUploadPlan {
  file: string;
  name: string;
  size: number;
  allowed: boolean;
  reason?: string;
}

export function planReleaseAssetUploads(
  files: readonly string[],
  allowlist: readonly string[],
): ReleaseAssetUploadPlan[] {
  return files.map((file) => {
    const name = basename(file);
    const allowed = allowlist.some((pattern) => matchesAssetPattern(name, pattern));
    let size = 0;
    try {
      size = statSync(file).size;
    } catch {
      return { file, name, size, allowed: false, reason: "file not found" };
    }
    return { file, name, size, allowed, reason: allowed ? undefined : "not in asset allowlist" };
  });
}

export async function uploadReleaseAsset(input: {
  config: GitHubApiConfig;
  uploadUrl: string;
  fileName: string;
  contentType?: string;
  data: Blob | ArrayBuffer | Uint8Array;
}): Promise<{ ok: boolean; name: string; url?: string; error?: string }> {
  const cleanUrl = input.uploadUrl.replace(/\{.*$/u, "");
  const url = `${cleanUrl}?name=${encodeURIComponent(input.fileName)}`;
  const response = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${input.config.token}`,
      Accept: "application/vnd.github+json",
      "Content-Type": input.contentType ?? "application/octet-stream",
      "User-Agent": "pi-release-scribe",
    },
    body: input.data,
    signal: AbortSignal.timeout(30_000),
  });
  const text = await response.text();
  if (!response.ok) return { ok: false, name: input.fileName, error: text.slice(0, 500) };
  const json = safeJson(text);
  return {
    ok: true,
    name: input.fileName,
    url: typeof json?.browser_download_url === "string" ? json.browser_download_url : undefined,
  };
}

function matchesAssetPattern(name: string, pattern: string): boolean {
  if (pattern === name) return true;
  if (pattern.startsWith("*.")) return name.endsWith(pattern.slice(1));
  return false;
}

function safeJson(text: string): Record<string, unknown> | undefined {
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}
