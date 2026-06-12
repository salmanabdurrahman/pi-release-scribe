/** Tests for the marker-delimited JSON parser used by draft capture. */

import { describe, expect, test } from "bun:test";
import {
  buildMarkerJson,
  DEFAULT_CLOSE_MARKER,
  DEFAULT_OPEN_MARKER,
  extractMarkerJson,
  stripMarkerJson,
} from "../src/util/json";

describe("extractMarkerJson", () => {
  test("extracts JSON between default markers", () => {
    const markdown = `# Release notes

Highlights here.

${DEFAULT_OPEN_MARKER}
{"version":"1.2.3","audience":"developer"}
${DEFAULT_CLOSE_MARKER}

Thanks!`;

    const result = extractMarkerJson<{ version: string; audience: string }>(markdown);
    expect(result?.value).toEqual({ version: "1.2.3", audience: "developer" });
    expect(result?.raw).toContain("1.2.3");
    expect(result?.parseError).toBeUndefined();
  });

  test("returns undefined when no markers are present", () => {
    const result = extractMarkerJson("# Just markdown");
    expect(result).toBeUndefined();
  });

  test("returns parse error when opening marker has no closing marker", () => {
    const markdown = `${DEFAULT_OPEN_MARKER}\n{"x":1}`;
    const result = extractMarkerJson(markdown);
    expect(result).toBeDefined();
    expect(result?.value).toBeUndefined();
    expect(result?.parseError).toMatch(/closing marker is missing/iu);
  });

  test("returns parse error when JSON is malformed", () => {
    const markdown = `${DEFAULT_OPEN_MARKER}
{not valid json
${DEFAULT_CLOSE_MARKER}`;
    const result = extractMarkerJson(markdown);
    expect(result).toBeDefined();
    expect(result?.value).toBeUndefined();
    expect(result?.parseError).toBeDefined();
    expect(result?.raw).toContain("not valid json");
  });

  test("returns parse error when block is empty", () => {
    const markdown = `${DEFAULT_OPEN_MARKER}\n${DEFAULT_CLOSE_MARKER}`;
    const result = extractMarkerJson(markdown);
    expect(result).toBeDefined();
    expect(result?.value).toBeUndefined();
    expect(result?.parseError).toMatch(/empty/iu);
  });

  test("preserves surrounding markdown content via stripMarkerJson", () => {
    const markdown = `# Heading

Some prose.

${DEFAULT_OPEN_MARKER}
{"ok":true}
${DEFAULT_CLOSE_MARKER}

Footer stays.`;

    const stripped = stripMarkerJson(markdown);
    expect(stripped).toContain("# Heading");
    expect(stripped).toContain("Some prose.");
    expect(stripped).toContain("Footer stays.");
    expect(stripped).not.toContain(DEFAULT_OPEN_MARKER);
    expect(stripped).not.toContain(DEFAULT_CLOSE_MARKER);
    expect(stripped).not.toContain('"ok":true');
  });

  test("respects custom markers when provided", () => {
    const custom = "<!-- custom-open -->";
    const customClose = "<!-- /custom-open -->";
    const markdown = `${custom}\n{"a":1}\n${customClose}`;

    const result = extractMarkerJson(markdown, { open: custom, close: customClose });
    expect(result?.value).toEqual({ a: 1 });
  });

  test("ignores extra prose around the markers when only one pair exists", () => {
    const markdown = [
      "# Title",
      "Lorem ipsum.",
      DEFAULT_OPEN_MARKER,
      '{"items":[1,2,3]}',
      DEFAULT_CLOSE_MARKER,
      "More prose.",
    ].join("\n");
    const result = extractMarkerJson<{ items: number[] }>(markdown);
    expect(result?.value).toEqual({ items: [1, 2, 3] });
  });

  test("buildMarkerJson round-trips through extractMarkerJson", () => {
    const payload = { version: "v2.0.0", highlights: ["a", "b"] };
    const markdown = `# Heading\n\n${buildMarkerJson(payload)}\n\nFooter.`;
    const result = extractMarkerJson<typeof payload>(markdown);
    expect(result?.value).toEqual(payload);
  });
});
