import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Audience } from "../config/schema.ts";
import type { ReleaseDraft } from "./model.ts";

const TEMPLATE_DIR = ".pi/release-scribe/templates";
const VARIABLE_PATTERN = /\{\{\s*([a-zA-Z0-9_.]+)\s*\}\}/gu;

export interface LocalTemplate {
  name: string;
  path: string;
  text: string;
  variables: string[];
}

export const ALLOWED_TEMPLATE_VARIABLES = new Set([
  "version",
  "title",
  "summary",
  "compareUrl",
  "markdown",
  "contributors",
  "generatedAt",
]);

export function loadLocalTemplate(repoRoot: string, name: string): LocalTemplate | undefined {
  const safeName = validateTemplateName(name);
  const path = join(repoRoot, TEMPLATE_DIR, `${safeName}.md`);
  if (!existsSync(path)) return undefined;
  const text = readFileSync(path, "utf8");
  const variables = extractTemplateVariables(text);
  validateTemplateVariables(variables);
  return { name: safeName, path, text, variables };
}

export function resolveTemplateName(audience: Audience, explicit?: string): string {
  return explicit ?? audience;
}

export function renderLocalTemplate(template: LocalTemplate, draft: ReleaseDraft): string {
  const values: Record<string, string> = {
    version: draft.version,
    title: draft.title,
    summary: draft.summary,
    compareUrl: draft.compareUrl ?? "",
    markdown: draft.markdown,
    contributors: draft.contributors.join(", "),
    generatedAt: draft.generatedAt,
  };
  return template.text.replace(VARIABLE_PATTERN, (_match, key: string) => values[key] ?? "");
}

export function extractTemplateVariables(text: string): string[] {
  const variables = [...text.matchAll(VARIABLE_PATTERN)]
    .map((match) => match[1])
    .filter((variable): variable is string => typeof variable === "string" && variable.length > 0);
  return [...new Set(variables)];
}

export function validateTemplateVariables(variables: readonly string[]): void {
  const invalid = variables.filter((variable) => !ALLOWED_TEMPLATE_VARIABLES.has(variable));
  if (invalid.length > 0) {
    throw new Error(`Invalid release-scribe template variable(s): ${invalid.join(", ")}`);
  }
}

function validateTemplateName(name: string): string {
  if (!/^[a-zA-Z0-9_-]+$/u.test(name)) {
    throw new Error("Template name must contain only letters, numbers, dashes, and underscores.");
  }
  return name;
}
