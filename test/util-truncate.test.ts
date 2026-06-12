/** Tests for the truncation helper used by every tool/command output. */

import { describe, expect, test } from "bun:test";
import {
  byteLength,
  countLines,
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  DEFAULT_MODE,
  truncateText,
} from "../src/util/truncate";

describe("truncateText", () => {
  test("passes through short text without modification", () => {
    const result = truncateText("hello\nworld");
    expect(result.text).toBe("hello\nworld");
    expect(result.truncated).toBe(false);
    expect(result.truncatedBy).toBe("none");
    expect(result.totalBytes).toBe(byteLength("hello\nworld"));
    expect(result.totalLines).toBe(2);
    expect(result.outputBytes).toBe(result.totalBytes);
    expect(result.outputLines).toBe(result.totalLines);
  });

  test("defaults to 50KB / 2000 lines", () => {
    expect(DEFAULT_MAX_BYTES).toBe(50_000);
    expect(DEFAULT_MAX_LINES).toBe(2_000);
    expect(DEFAULT_MODE).toBe("tail");
  });

  test("truncates by lines with default tail mode", () => {
    const input = Array.from({ length: 10 }, (_, index) => `line ${index}`).join("\n");
    const result = truncateText(input, { maxLines: 3 });
    expect(result.truncated).toBe(true);
    expect(result.truncatedBy).toBe("lines");
    // Three trailing content lines survive; the marker line is a layout
    // separator, not part of the original content.
    expect(result.text).toContain("line 9");
    expect(result.text).toContain("line 8");
    expect(result.text).toContain("line 7");
    expect(result.text).toContain("[truncated]");
    expect(result.text).not.toContain("line 6\n");
    expect(result.text).not.toMatch(/^line 0/mu);
  });

  test("truncates by lines with head mode when requested", () => {
    const input = Array.from({ length: 10 }, (_, index) => `line ${index}`).join("\n");
    const result = truncateText(input, { maxLines: 3, mode: "head" });
    expect(result.truncated).toBe(true);
    expect(result.text).toContain("line 0");
    expect(result.text).toContain("line 1");
    expect(result.text).toContain("line 2");
    expect(result.text).toContain("[truncated]");
    expect(result.text).not.toContain("line 9");
  });

  test("truncates by bytes when content fits lines but exceeds byte limit", () => {
    const input = "x".repeat(1_000);
    const result = truncateText(input, { maxBytes: 100 });
    expect(result.truncated).toBe(true);
    expect(result.truncatedBy).toBe("bytes");
    expect(byteLength(result.text)).toBeLessThanOrEqual(120); // marker overhead
    expect(result.outputBytes).toBeLessThanOrEqual(120);
  });

  test("byte-mode tail keeps the most recent content", () => {
    const input = `${"a".repeat(200)}TAIL`;
    const result = truncateText(input, { maxBytes: 50, mode: "tail" });
    expect(result.text.endsWith("TAIL")).toBe(true);
    expect(result.text).toContain("[truncated]");
  });

  test("byte-mode head keeps the leading content", () => {
    const input = `HEAD${"a".repeat(200)}`;
    const result = truncateText(input, { maxBytes: 50, mode: "head" });
    expect(result.text.startsWith("HEAD")).toBe(true);
    expect(result.text).toContain("[truncated]");
  });

  test("handles empty input gracefully", () => {
    const result = truncateText("");
    expect(result.text).toBe("");
    expect(result.totalBytes).toBe(0);
    expect(result.totalLines).toBe(0);
    expect(result.truncated).toBe(false);
  });

  test("treats non-string input as empty", () => {
    const result = truncateText(null as unknown as string);
    expect(result.text).toBe("");
    expect(result.truncated).toBe(false);
  });

  test("clamps invalid limits to safe minimums", () => {
    // Negative limits are clamped to 1, so a single-char input is kept as
    // long as its byte length fits the (clamped) byte budget.
    const small = truncateText("a", { maxBytes: 0, maxLines: 0 });
    expect(small.text).toBe("a");
    expect(small.truncated).toBe(false);
  });

  test("counts trailing newline correctly", () => {
    expect(countLines("")).toBe(0);
    expect(countLines("a")).toBe(1);
    expect(countLines("a\n")).toBe(1);
    expect(countLines("a\nb")).toBe(2);
    expect(countLines("a\nb\n")).toBe(2);
  });
});
