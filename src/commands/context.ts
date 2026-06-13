/** Shared command context type for release-scribe commands. */

export type RsNotifyLevel = "info" | "warning" | "error";

/** Minimal command context mirroring Pi extension API. */
export interface RsCommandContext {
  cwd: string;
  hasUI?: boolean;
  waitForIdle?(): Promise<void>;
  isIdle?(): boolean;
  /** UI helpers used for lightweight status and notification feedback. */
  ui: {
    notify(message: string, level: RsNotifyLevel): void;
    setStatus?(key: string, value: string | undefined): void;
    setWidget?(key: string, content: string[] | undefined): void;
    editor?(title: string, content: string): void | Promise<void>;
    confirm?(prompt: string, details: string[]): Promise<boolean>;
  };
}
