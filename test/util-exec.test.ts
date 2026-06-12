/** Tests for the safe subprocess executor used by all release flows. */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { realpathSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCommand } from "../src/util/exec";

interface TestScripts {
  slow: string;
  loud: string;
  loudStderr: string;
  env: string;
}

let workdir: string;
let scripts: TestScripts;

beforeEach(async () => {
  workdir = realpathSync(await mkdtemp(join(tmpdir(), "rs-exec-")));

  // Trap SIGTERM so the child exits promptly during timeout tests.
  const slow = join(workdir, "slow.sh");
  await writeFile(slow, "#!/usr/bin/env bash\ntrap 'exit 143' TERM\nsleep 5\necho done\n", {
    mode: 0o755,
  });

  // Generates a known-large amount of stdout for the maxBuffer test.
  const loud = join(workdir, "loud.sh");
  await writeFile(loud, "#!/usr/bin/env bash\nyes a | head -c 4096\n", { mode: 0o755 });

  // Prints stdout and stderr in fixed order, then exits 3.
  const loudStderr = join(workdir, "loud-stderr.sh");
  await writeFile(loudStderr, "#!/usr/bin/env bash\nprintf out\nprintf err 1>&2\nexit 3\n", {
    mode: 0o755,
  });

  // Prints the value of a single env var (RS_TEST_VAR) to stdout.
  const env = join(workdir, "print-env.sh");
  await writeFile(env, "#!/usr/bin/env bash\nprintf '%s' \"$RS_TEST_VAR\"\n", {
    mode: 0o755,
  });

  scripts = { slow, loud, loudStderr, env };
});

afterEach(async () => {
  await rm(workdir, { recursive: true, force: true });
});

describe("runCommand", () => {
  test("captures stdout and exit code for a successful command", async () => {
    const result = await runCommand("printf", ["%s%s", "hello", "world"]);
    expect(result.ok).toBe(true);
    expect(result.code).toBe(0);
    expect(result.signal).toBeNull();
    expect(result.stdout).toBe("helloworld");
    expect(result.stderr).toBe("");
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
    expect(result.timedOut).toBe(false);
    expect(result.spawnError).toBe(false);
  });

  test("captures stderr and reports non-zero exit as failure", async () => {
    const result = await runCommand("sh", [scripts.loudStderr], { cwd: workdir });
    expect(result.ok).toBe(false);
    expect(result.code).toBe(3);
    expect(result.stdout).toBe("out");
    expect(result.stderr).toBe("err");
    expect(result.errorMessage).toContain("exit 3");
    expect(result.errorMessage).toContain("err");
  });

  test("runs the child in the configured cwd", async () => {
    const result = await runCommand("pwd", [], { cwd: workdir });
    expect(result.ok).toBe(true);
    expect(result.stdout.trim()).toBe(workdir);
  });

  test("kills the child when the timeout elapses", async () => {
    const start = Date.now();
    const result = await runCommand("sh", [scripts.slow], { cwd: workdir, timeoutMs: 300 });
    const elapsed = Date.now() - start;
    expect(result.timedOut).toBe(true);
    expect(result.ok).toBe(false);
    expect(elapsed).toBeLessThan(3_000);
  });

  test("respects a pre-aborted signal", async () => {
    const controller = new AbortController();
    controller.abort();
    const result = await runCommand("sh", [scripts.slow], {
      cwd: workdir,
      signal: controller.signal,
    });
    expect(result.ok).toBe(false);
    expect(result.signal !== null || result.timedOut).toBe(true);
  });

  test("rejects a missing binary with a clear spawn error", async () => {
    const result = await runCommand("definitely-not-a-real-binary-xyz", ["--version"]);
    expect(result.ok).toBe(false);
    expect(result.spawnError).toBe(true);
    expect(result.errorMessage).toMatch(/ENOENT|spawn failed/iu);
  });

  test("rejects argv fragments that contain shell metacharacters", () => {
    expect(() => runCommand("printf", ["a;rm", "-rf"])).toThrow(/shell metacharacter/iu);
  });

  test("rejects empty binary name", async () => {
    await expect(runCommand("", ["echo"])).rejects.toThrow(/non-empty/iu);
  });

  test("bounds stdout when the configured maxBuffer is small", async () => {
    const result = await runCommand("sh", [scripts.loud], {
      cwd: workdir,
      maxBuffer: 256,
    });
    expect(result.ok).toBe(false);
    expect(result.bufferExceeded).toBe(true);
    expect(result.stdout).toContain("[stdout truncated at 256 bytes]");
  });

  test("forwards stdin input to the child", async () => {
    const result = await runCommand("cat", [], { input: "ping\n" });
    expect(result.ok).toBe(true);
    expect(result.stdout).toBe("ping\n");
  });

  test("merges custom env on top of process.env", async () => {
    const result = await runCommand("sh", [scripts.env], {
      cwd: workdir,
      env: { RS_TEST_VAR: "abc" },
    });
    expect(result.ok).toBe(true);
    expect(result.stdout).toBe("abc");
  });
});
