/** Regression tests for assistant response persistence. */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import releaseScribeExtension from "../src/extension";
import {
  clearLatestDraft,
  clearLatestQueuedRequest,
  getLatestDraft,
  setLatestQueuedRequest,
} from "../src/store/draftStore";

let tempRepo: string | undefined;

beforeEach(async () => {
  clearLatestDraft();
  clearLatestQueuedRequest();
  tempRepo = await mkdtemp(join(tmpdir(), "release-scribe-test-"));
});

afterEach(async () => {
  clearLatestDraft();
  clearLatestQueuedRequest();
  if (tempRepo) await rm(tempRepo, { recursive: true, force: true });
  tempRepo = undefined;
});

describe("message_end draft persistence", () => {
  test("writes latest draft markdown and JSON files", async () => {
    if (!tempRepo) throw new Error("temp repo missing");

    const handlers = new Map<string, (payload: unknown) => void | Promise<void>>();
    await releaseScribeExtension({
      registerCommand: () => {},
      registerTool: () => {},
      on: (event, handler) => {
        handlers.set(event, handler);
      },
    });

    setLatestQueuedRequest({
      repoRoot: tempRepo,
      version: "v0.2.0",
      previousTag: "v0.1.0",
      targetRef: "HEAD",
      audience: "developer",
      format: "github",
      queuedAt: new Date().toISOString(),
      delivered: false,
    });

    const response = [
      "# Release v0.2.0",
      "",
      "Highlights here.",
      "",
      "<!-- pi-release-scribe-json -->",
      JSON.stringify({
        version: "v0.2.0",
        suggestedBump: "minor",
        title: "Release v0.2.0",
        summary: "Highlights here.",
        sections: [],
        breakingChanges: [],
        migrationNotes: [],
        knownIssues: [],
        omittedCommits: [],
        confidence: 0.9,
      }),
      "<!-- /pi-release-scribe-json -->",
    ].join("\n");

    const messageEnd = handlers.get("message_end");
    if (!messageEnd) throw new Error("message_end hook not registered");
    await messageEnd({ text: response });

    const markdown = await readFile(
      join(tempRepo, ".pi", "release-scribe", "latest-draft.md"),
      "utf8",
    );
    const json = JSON.parse(
      await readFile(join(tempRepo, ".pi", "release-scribe", "latest-draft.json"), "utf8"),
    ) as Record<string, unknown>;

    expect(markdown).toContain("# Release v0.2.0");
    expect(markdown).toContain("Highlights here.");
    expect(markdown).not.toContain("pi-release-scribe-json");
    expect(json.version).toBe("v0.2.0");
    expect(json.suggestedBump).toBe("minor");

    const latest = getLatestDraft();
    expect(latest?.version).toBe("v0.2.0");
    expect(latest?.previousTag).toBe("v0.1.0");
    expect(latest?.audience).toBe("developer");
    expect(latest?.format).toBe("github");
  });
});
