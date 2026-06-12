/**
 * Status widget for the release-scribe footer in the Pi TUI.
 *
 * Fase 2.4 introduces a small, no-op-safe helper that maps a release-scribe
 * state to a footer label and pushes it through the host UI's `setStatus`
 * hook when available. The widget is intentionally tiny: it owns the state
 * vocabulary and label formatting, but it never computes the state itself.
 * Commands (status, draft, publish) call into the widget after they decide
 * which state applies, keeping concerns separated and the widget testable
 * in isolation.
 *
 * Non-UI hosts (headless invocations, tests) can pass `undefined` for the
 * UI handle, in which case the helper is a no-op.
 */

import type { RsCommandContext } from "../commands/context.ts";

/** Display states for the release-scribe footer. */
export type ReleaseScribeState = "ready" | "no-tag" | "drafting" | "disabled" | "error" | "no-git";

/** Map a widget state to its footer label. */
export function statusLabel(state: ReleaseScribeState): string {
  return `release-scribe: ${state}`;
}

/**
 * Set the release-scribe footer status. No-op when the host UI does not
 * expose a `setStatus` helper, so callers can wire the widget into any
 * command handler without per-call guards.
 */
export function setReleaseScribeStatus(
  ui: RsCommandContext["ui"] | undefined,
  state: ReleaseScribeState,
): void {
  ui?.setStatus?.("release-scribe", statusLabel(state));
}

/** Clear the release-scribe footer status when the host supports it. */
export function clearReleaseScribeStatus(ui: RsCommandContext["ui"] | undefined): void {
  ui?.setStatus?.("release-scribe", undefined);
}

/** All states the widget recognises; exported for tests and command hosts. */
export const RELEASE_SCRIBE_STATES: readonly ReleaseScribeState[] = [
  "ready",
  "no-tag",
  "drafting",
  "disabled",
  "error",
  "no-git",
];
