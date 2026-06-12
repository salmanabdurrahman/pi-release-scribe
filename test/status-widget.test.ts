/** Status widget tests verify state vocabulary, label mapping, and no-op safety. */

import { describe, expect, test } from "bun:test";
import {
  clearReleaseScribeStatus,
  RELEASE_SCRIBE_STATES,
  type ReleaseScribeState,
  setReleaseScribeStatus,
  statusLabel,
} from "../src/ui/statusWidget";

describe("statusLabel", () => {
  test.each<[ReleaseScribeState, string]>([
    ["ready", "release-scribe: ready"],
    ["no-tag", "release-scribe: no-tag"],
    ["drafting", "release-scribe: drafting"],
    ["disabled", "release-scribe: disabled"],
    ["error", "release-scribe: error"],
    ["no-git", "release-scribe: no-git"],
  ])("maps state %s to %s", (state, expected) => {
    expect(statusLabel(state)).toBe(expected);
  });
});

describe("setReleaseScribeStatus", () => {
  test("pushes footer label through ctx.ui.setStatus when present", () => {
    const calls: Array<{ key: string; value: string | undefined }> = [];
    setReleaseScribeStatus(
      {
        notify: () => undefined,
        setStatus: (key, value) => {
          if (value !== undefined) calls.push({ key, value });
        },
      },
      "ready",
    );
    expect(calls).toEqual([{ key: "release-scribe", value: "release-scribe: ready" }]);
  });

  test("is a no-op when ui is undefined (non-UI host)", () => {
    expect(() => setReleaseScribeStatus(undefined, "ready")).not.toThrow();
  });

  test("is a no-op when ui exposes only notify (no setStatus)", () => {
    expect(() => setReleaseScribeStatus({ notify: () => undefined }, "disabled")).not.toThrow();
  });
});

describe("clearReleaseScribeStatus", () => {
  test("passes undefined to setStatus when present", () => {
    let receivedKey: string | undefined;
    let receivedValue: string | undefined;
    clearReleaseScribeStatus({
      notify: () => undefined,
      setStatus: (key, value) => {
        receivedKey = key;
        receivedValue = value;
      },
    });
    expect(receivedKey).toBe("release-scribe");
    expect(receivedValue).toBeUndefined();
  });

  test("is a no-op when ui is undefined", () => {
    expect(() => clearReleaseScribeStatus(undefined)).not.toThrow();
  });
});

describe("RELEASE_SCRIBE_STATES", () => {
  test("includes all documented states", () => {
    expect(RELEASE_SCRIBE_STATES).toContain("ready");
    expect(RELEASE_SCRIBE_STATES).toContain("no-tag");
    expect(RELEASE_SCRIBE_STATES).toContain("drafting");
    expect(RELEASE_SCRIBE_STATES).toContain("disabled");
    expect(RELEASE_SCRIBE_STATES).toContain("error");
    expect(RELEASE_SCRIBE_STATES).toContain("no-git");
  });

  test("has stable, non-empty order", () => {
    expect(RELEASE_SCRIBE_STATES.length).toBeGreaterThan(0);
    for (const state of RELEASE_SCRIBE_STATES) {
      expect(typeof state).toBe("string");
      expect(state.length).toBeGreaterThan(0);
    }
  });
});
