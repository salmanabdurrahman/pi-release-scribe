/**
 * Release panel tests cover the `/release-scribe-panel` command for
 * displaying the latest draft (fase 7.3).
 *
 * Tests verify:
 *   - Command registration.
 *   - No-draft fallback (in-memory empty, no local files).
 *   - Queued request state (assistant hasn't responded yet).
 *   - Draft display via text output (non-UI mode).
 *   - Draft display via editor hook (UI mode).
 *   - Structured JSON summary display.
 *   - Parse warning display when JSON marker is malformed.
 *   - Non-UI host does not throw.
 *   - Stored draft with version, audience, format, and contributors.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { RsCommandContext } from "../src/commands/context";
import {
  clearLatestDraft,
  clearLatestQueuedRequest,
  setLatestDraft,
  setLatestQueuedRequest,
} from "../src/store/draftStore";
import { registerPanelCommand } from "../src/ui/releasePanel";

// ---------------------------------------------------------------------------
// Test harness
// ---------------------------------------------------------------------------

type CommandEntry = {
  description: string;
  handler(args: string, ctx: RsCommandContext): Promise<void>;
};

type Harness = {
  commands: Map<string, CommandEntry>;
  notices: Array<{ message: string; level: string }>;
  statuses: Array<{ key: string; value: string }>;
  /** Captured editor calls. */
  editors: Array<{ title: string; content: string }>;
};

function makeHarness(): Harness {
  const harness: Harness = {
    commands: new Map(),
    notices: [],
    statuses: [],
    editors: [],
  };

  registerPanelCommand({
    registerCommand: (name, command) => {
      harness.commands.set(name, command);
    },
  });

  return harness;
}

function makeContext(
  harness: Harness,
  overrides: { hasUI?: boolean; withEditor?: boolean } = {},
): RsCommandContext {
  const hasUI = overrides.hasUI !== false;
  const withEditor = overrides.withEditor !== false;

  return {
    cwd: "/tmp/test-repo",
    hasUI,
    ui: {
      notify: (message, level) => {
        harness.notices.push({ message, level });
      },
      setStatus: (key, value) => {
        if (value !== undefined) harness.statuses.push({ key, value });
      },
      ...(withEditor
        ? {
            editor: (title: string, content: string) => {
              harness.editors.push({ title, content });
            },
          }
        : {}),
    },
  };
}

// ---------------------------------------------------------------------------
// Setup / teardown
// ---------------------------------------------------------------------------

beforeEach(() => {
  clearLatestDraft();
  clearLatestQueuedRequest();
});

afterEach(() => {
  clearLatestDraft();
  clearLatestQueuedRequest();
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("command registration", () => {
  test("registers /release-scribe-panel command", () => {
    const { commands } = makeHarness();
    expect(commands.has("release-scribe-panel")).toBe(true);
    const command = commands.get("release-scribe-panel");
    expect(command?.description).toContain("release notes draft");
  });
});

describe("no draft available", () => {
  test("reports 'no draft available' with hint to run draft command", async () => {
    const harness = makeHarness();
    const handler = harness.commands.get("release-scribe-panel")?.handler;
    if (!handler) throw new Error("panel command not registered");

    await handler("", makeContext(harness));

    expect(harness.notices[0]?.message).toContain("no draft available");
    expect(harness.notices[0]?.message).toContain("/release-scribe-draft");
  });
});

describe("queued request state", () => {
  test("reports queued draft when assistant hasn't responded yet", async () => {
    setLatestQueuedRequest({
      version: "v1.3.0",
      previousTag: "v1.2.0",
      targetRef: "HEAD",
      audience: "developer",
      format: "github",
      queuedAt: new Date().toISOString(),
      delivered: true,
    });

    const harness = makeHarness();
    const handler = harness.commands.get("release-scribe-panel")?.handler;
    if (!handler) throw new Error("panel command not registered");

    await handler("", makeContext(harness));

    expect(harness.notices[0]?.message).toContain("draft queued");
    expect(harness.notices[0]?.message).toContain("v1.3.0");
    expect(harness.notices[0]?.message).toContain("developer");
  });

  test("reports pending delivery when queued but not delivered", async () => {
    setLatestQueuedRequest({
      version: "v2.0.0",
      targetRef: "HEAD",
      audience: "client",
      format: "markdown",
      queuedAt: new Date().toISOString(),
      delivered: false,
    });

    const harness = makeHarness();
    const handler = harness.commands.get("release-scribe-panel")?.handler;
    if (!handler) throw new Error("panel command not registered");

    await handler("", makeContext(harness));

    expect(harness.notices[0]?.message).toContain("draft queued");
    expect(harness.notices[0]?.message).toContain("pending");
  });
});

describe("draft display - text mode", () => {
  test("displays draft markdown in non-UI mode", async () => {
    setLatestDraft({
      version: "v1.3.0",
      previousTag: "v1.2.0",
      targetRef: "HEAD",
      markdown: "# Release v1.3.0\n\nHighlights here.",
      storedAt: new Date().toISOString(),
      audience: "developer",
      format: "github",
    });

    const harness = makeHarness();
    const handler = harness.commands.get("release-scribe-panel")?.handler;
    if (!handler) throw new Error("panel command not registered");

    await handler("", makeContext(harness, { hasUI: false }));

    expect(harness.notices[0]?.message).toContain("draft panel");
    expect(harness.notices[0]?.message).toContain("v1.3.0");
    expect(harness.notices[0]?.message).toContain("v1.2.0");
    expect(harness.notices[0]?.message).toContain("developer");
    expect(harness.notices[0]?.message).toContain("github");
    expect(harness.notices[0]?.message).toContain("Highlights here");
  });

  test("displays structured JSON summary when available", async () => {
    setLatestDraft({
      version: "v1.3.0",
      previousTag: "v1.2.0",
      targetRef: "HEAD",
      markdown: "# Release v1.3.0\n\nNew feature.",
      storedAt: new Date().toISOString(),
      audience: "developer",
      format: "github",
      structured: {
        version: "v1.3.0",
        suggestedBump: "minor",
        title: "Release v1.3.0",
        summary: "Includes 1 feature.",
        sections: [{ heading: "New Features", items: ["Added login"] }],
        breakingChanges: [],
        migrationNotes: [],
        knownIssues: [],
        omittedCommits: [],
        confidence: 0.9,
        contributors: ["Alice", "Bob"],
      },
    });

    const harness = makeHarness();
    const handler = harness.commands.get("release-scribe-panel")?.handler;
    if (!handler) throw new Error("panel command not registered");

    await handler("", makeContext(harness, { hasUI: false }));

    const message = harness.notices[0]?.message ?? "";
    expect(message).toContain("v1.3.0");
    expect(message).toContain("minor");
    expect(message).toContain("Alice");
    expect(message).toContain("Bob");
  });

  test("shows parseWarning when indicated", async () => {
    setLatestDraft({
      version: "v1.3.0",
      targetRef: "HEAD",
      markdown: "# v1.3.0\n\nSome notes.",
      storedAt: new Date().toISOString(),
      audience: "developer",
      format: "markdown",
      parseWarning: true,
    });

    const harness = makeHarness();
    const handler = harness.commands.get("release-scribe-panel")?.handler;
    if (!handler) throw new Error("panel command not registered");

    await handler("", makeContext(harness, { hasUI: false }));

    expect(harness.notices[0]?.message).toContain("could not be parsed");
  });
});

describe("draft display - editor mode", () => {
  test("opens editor when UI and editor hook are available", async () => {
    setLatestDraft({
      version: "v1.3.0",
      targetRef: "HEAD",
      markdown: "# Release v1.3.0\n\nFeature A.\nFeature B.",
      storedAt: new Date().toISOString(),
      audience: "developer",
      format: "github",
      structured: {
        version: "v1.3.0",
        suggestedBump: "minor",
        sections: [{ heading: "Features", items: ["Feature A", "Feature B"] }],
        confidence: 0.95,
      },
    });

    const harness = makeHarness();
    const handler = harness.commands.get("release-scribe-panel")?.handler;
    if (!handler) throw new Error("panel command not registered");

    await handler("", makeContext(harness, { hasUI: true, withEditor: true }));

    // Editor should have been called instead of notify.
    expect(harness.editors.length).toBe(1);
    expect(harness.editors[0]?.title).toBe("Release Notes Draft");
    const content = harness.editors[0]?.content ?? "";
    expect(content).toContain("v1.3.0");
    expect(content).toContain("Feature A");
    expect(content).toContain("minor");
    expect(content).toContain("0.95");
    expect(content).toContain("## Release Notes");

    // Should NOT output via notify in editor mode.
    expect(harness.notices.length).toBe(0);
  });

  test("opens editor with parseWarning indicators", async () => {
    setLatestDraft({
      version: "v1.3.0",
      targetRef: "HEAD",
      markdown: "# v1.3.0\n\nSome notes.",
      storedAt: new Date().toISOString(),
      audience: "developer",
      format: "markdown",
      parseWarning: true,
    });

    const harness = makeHarness();
    const handler = harness.commands.get("release-scribe-panel")?.handler;
    if (!handler) throw new Error("panel command not registered");

    await handler("", makeContext(harness, { hasUI: true, withEditor: true }));

    expect(harness.editors.length).toBe(1);
    expect(harness.editors[0]?.content).toContain("could not be parsed");
  });
});

describe("error handling", () => {
  test("non-UI host with minimal ui object does not throw", async () => {
    setLatestDraft({
      version: "v1.0.0",
      targetRef: "HEAD",
      markdown: "# v1.0.0\n\nNotes.",
      storedAt: new Date().toISOString(),
      audience: "developer",
      format: "markdown",
    });

    const harness = makeHarness();
    const handler = harness.commands.get("release-scribe-panel")?.handler;
    if (!handler) throw new Error("panel command not registered");

    await expect(
      handler("", {
        cwd: "/tmp/test",
        hasUI: false,
        ui: {
          notify: (message, level) => {
            harness.notices.push({ message, level });
          },
        },
      }),
    ).resolves.toBeUndefined();
  });
});
