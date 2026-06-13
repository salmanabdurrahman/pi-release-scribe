import { describe, expect, test } from "bun:test";
import { findUnknownFlags, parseCommandArgs } from "../src/util/args";

describe("parseCommandArgs", () => {
  test("parses quoted args", () => {
    expect(parseCommandArgs("v1.0.0 --title \"My Release\" --notes 'Hello world'").args).toEqual([
      "v1.0.0",
      "--title",
      "My Release",
      "--notes",
      "Hello world",
    ]);
  });

  test("reports unclosed quote", () => {
    expect(parseCommandArgs('--title "oops').error).toContain("Unclosed");
  });

  test("finds unknown flags", () => {
    expect(findUnknownFlags(["--ok", "--bad"], new Set(["--ok"]))).toEqual(["--bad"]);
  });
});
