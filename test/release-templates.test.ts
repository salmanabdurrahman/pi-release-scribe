/**
 * Tests for the release notes template system.
 *
 * Fase 6.1 verifies that:
 *   - Every audience × format combination resolves to a Template
 *   - Format overrides win over audience overrides
 *   - The json format yields a json-only template with no sections
 *   - Slack and client modes collapse small items
 *   - Headings are resolved through the override chain
 */

import { describe, expect, test } from "bun:test";
import type { Audience, OutputFormat } from "../src/config/schema";
import { getTemplate, listAudiences, listFormats, resolveHeading } from "../src/release/templates";

describe("getTemplate — composition", () => {
  test("defaults to developer/markdown style when explicitly requested", () => {
    const template = getTemplate("developer", "markdown");
    expect(template.audience).toBe("developer");
    expect(template.format).toBe("markdown");
    expect(template.jsonOnly).toBe(false);
    expect(template.headings.features).toBe("New Features");
  });

  test("applies audience override for client mode", () => {
    const template = getTemplate("client", "markdown");
    expect(template.combineSmallItems).toBe(true);
    expect(template.dropLowImpactMaintenance).toBe(true);
    expect(template.renderContributors).toBe(true);
    expect(template.linkStrategy).toBe("none");
    expect(template.headings.features).toBe("What's new");
  });

  test("applies audience override for executive mode", () => {
    const template = getTemplate("executive", "markdown");
    expect(template.combineSmallItems).toBe(true);
    expect(template.renderContributors).toBe(false);
    expect(template.maxBulletLength).toBe(120);
  });

  test("applies audience override for internal mode", () => {
    const template = getTemplate("internal", "markdown");
    expect(template.linkStrategy).toBe("short");
    expect(template.renderContributors).toBe(true);
    expect(template.sectionOrder).toContain("tests");
  });

  test("format override wins over audience for github", () => {
    const template = getTemplate("client", "github");
    // client disables compareUrl, but github enables it
    expect(template.renderCompareUrl).toBe(true);
    expect(template.renderChecklist).toBe(true);
    // client still wins for combineSmallItems because format does not override
    expect(template.combineSmallItems).toBe(true);
  });

  test("format override wins over audience for json", () => {
    const template = getTemplate("developer", "json");
    expect(template.jsonOnly).toBe(true);
    expect(template.sectionOrder).toEqual([]);
    expect(template.renderHighlights).toBe(false);
    expect(template.renderTitleBlock).toBe(false);
  });

  test("slack format adds emoji headings", () => {
    const template = getTemplate("developer", "slack");
    expect(template.headings.highlights).toContain(":rocket:");
    expect(template.headings.features).toContain(":sparkles:");
    expect(template.dropLowImpactMaintenance).toBe(true);
  });

  test("keep-a-changelog format overrides headings", () => {
    const template = getTemplate("developer", "keep-a-changelog");
    expect(template.headings.features).toBe("Added");
    expect(template.headings.fixes).toBe("Fixed");
    expect(template.renderTitleBlock).toBe(false);
  });
});

describe("getTemplate — coverage matrix", () => {
  test("every audience × format combination returns a valid template", () => {
    for (const audience of listAudiences()) {
      for (const format of listFormats()) {
        const template = getTemplate(audience, format);
        expect(template.audience).toBe(audience);
        expect(template.format).toBe(format);
        expect(Array.isArray(template.sectionOrder)).toBe(true);
        expect(typeof template.headings).toBe("object");
      }
    }
  });

  test("returned template is a fresh object (mutations do not leak)", () => {
    const a = getTemplate("developer", "markdown");
    const b = getTemplate("developer", "markdown");
    a.sectionOrder.push("fictional" as (typeof a.sectionOrder)[number]);
    expect(b.sectionOrder).not.toContain("fictional");
  });
});

describe("resolveHeading", () => {
  test("returns template heading when set", () => {
    const template = getTemplate("client", "markdown");
    expect(resolveHeading(template, "features")).toBe("What's new");
  });

  test("falls back to default heading when missing", () => {
    const template = getTemplate("developer", "markdown");
    // `checklist` is not a developer template heading in BASE but is
    // overriden by github — use a non-override format to assert fallback
    const slack = getTemplate("developer", "slack");
    expect(resolveHeading(slack, "dependencies")).toBe("Dependencies");
    // For developer/markdown, checklist is missing so the default kicks in
    expect(resolveHeading(template, "checklist")).toBe("Release Checklist");
  });
});

describe("listAudiences / listFormats", () => {
  test("returns the full PRD audience set", () => {
    const audiences: Audience[] = listAudiences();
    expect(audiences).toContain("developer");
    expect(audiences).toContain("client");
    expect(audiences).toContain("internal");
    expect(audiences).toContain("executive");
  });

  test("returns the full PRD format set", () => {
    const formats: OutputFormat[] = listFormats();
    expect(formats).toContain("markdown");
    expect(formats).toContain("github");
    expect(formats).toContain("keep-a-changelog");
    expect(formats).toContain("slack");
    expect(formats).toContain("json");
  });
});
