/** cli#1137: a suite that stops printing is killed, named, and leaves no children. */
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REPO, SILENCE_LIMIT_MS, silenceLimitMs } from "../../../scripts/test-suite.mjs";

const LAUNCHER = join(REPO, "scripts", "test-suite.mjs");

/** A test file that prints one line and then blocks synchronously for 10 minutes. */
const BLOCKING_FIXTURE = [
  'import { test } from "bun:test";',
  'import { spawnSync } from "node:child_process";',
  'test("blocks", () => {',
  '  console.log("BLOCKING-FIXTURE-LAST-LINE");',
  '  spawnSync("sleep", ["600"]);',
  '  console.log("BLOCKING-FIXTURE-UNREACHABLE");',
  "}, 600_000);",
  "",
].join("\n");

/** A test file that prints every 2 s for 8 s: under a 3 s limit it must survive. */
const CHATTY_FIXTURE = [
  'import { test } from "bun:test";',
  'test("chatty", async () => {',
  "  for (let i = 0; i < 4; i += 1) {",
  "    console.log(`CHATTY-${i}`);",
  "    await new Promise((resolve) => setTimeout(resolve, 2000));",
  "  }",
  "}, 20_000);",
  "",
].join("\n");

type Run = { status: number | null; output: string; dir: string };

/** Run one fixture suite through the launcher, with its own HOME and report dir. */
function runFixture(name: string, fixture: string, prefix: string, silenceMs: string, timeout: number): Run {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const home = mkdtempSync(join(tmpdir(), `${prefix}home-`));
  writeFileSync(join(dir, `${name}.test.ts`), fixture);
  const res = spawnSync(process.execPath, [LAUNCHER, "fixture", `./${name}.test.ts`], {
    cwd: dir,
    env: {
      ...process.env,
      HOME: home,
      TPS_TEST_REPORT_DIR: join(dir, "reports"),
      TPS_TEST_SILENCE_MS: silenceMs,
    },
    encoding: "utf8",
    timeout,
  });
  rmSync(home, { recursive: true, force: true });
  return { status: res.status, output: `${res.stdout ?? ""}${res.stderr ?? ""}`, dir };
}

/** PIDs of `sleep 600` processes on this host, whatever their parent. */
function sleep600Pids(): Set<string> {
  const res = spawnSync("ps", ["-eo", "pid=,args="], { encoding: "utf8" });
  expect(res.status, res.stderr ?? "").toBe(0);
  const pids = new Set<string>();
  for (const line of (res.stdout ?? "").split("\n")) {
    const match = line.trim().match(/^(\d+)\s+sleep 600$/);
    if (match?.[1]) pids.add(match[1]);
  }
  return pids;
}

describe("test-suite.mjs silence watchdog (cli#1137)", () => {
  test("the silent suite is killed within the lowered limit and named with its last line and tree", () => {
    const run = runFixture("blocking", BLOCKING_FIXTURE, "cli1137-kill-", "3000", 120_000);
    try {
      expect(run.status, run.output).not.toBe(0);
      expect(run.output).toMatch(/test-suite: no output for \d+ s in fixture \u2014 killed/);
      expect(run.output).toContain("BLOCKING-FIXTURE-LAST-LINE");
      expect(run.output).toContain("sleep 600");
      expect(run.output).not.toContain("BLOCKING-FIXTURE-UNREACHABLE");
    } finally {
      rmSync(run.dir, { recursive: true, force: true });
    }
  }, 150_000);

  test("after the kill, no sleep process from that test survives", () => {
    const before = sleep600Pids();
    const run = runFixture("blocking", BLOCKING_FIXTURE, "cli1137-survivors-", "3000", 120_000);
    try {
      expect(run.status, run.output).not.toBe(0);
      const survivors = [...sleep600Pids()].filter((pid) => !before.has(pid));
      expect(survivors, `sleep PIDs left behind: ${survivors.join(", ")}`).toEqual([]);
    } finally {
      rmSync(run.dir, { recursive: true, force: true });
    }
  }, 150_000);

  test("a suite that prints at least every 2 s for 8 s is not killed under a 3 s limit", () => {
    const run = runFixture("chatty", CHATTY_FIXTURE, "cli1137-chatty-", "3000", 120_000);
    try {
      expect(run.status, run.output).toBe(0);
      expect(run.output).toContain("CHATTY-3");
      expect(run.output).not.toContain("killed");
    } finally {
      rmSync(run.dir, { recursive: true, force: true });
    }
  }, 150_000);
});

describe("test-suite.mjs silence limit override (cli#1137)", () => {
  test("the default is 180 s", () => {
    expect(SILENCE_LIMIT_MS).toBe(180_000);
    expect(silenceLimitMs({})).toBe(180_000);
  });

  test("an override of 10x the default leaves 180 s", () => {
    expect(silenceLimitMs({ TPS_TEST_SILENCE_MS: String(10 * SILENCE_LIMIT_MS) })).toBe(SILENCE_LIMIT_MS);
  });

  test("a lower override is honoured and an unusable one falls back to the default", () => {
    expect(silenceLimitMs({ TPS_TEST_SILENCE_MS: "3000" })).toBe(3000);
    expect(silenceLimitMs({ TPS_TEST_SILENCE_MS: "0" })).toBe(SILENCE_LIMIT_MS);
    expect(silenceLimitMs({ TPS_TEST_SILENCE_MS: "-1" })).toBe(SILENCE_LIMIT_MS);
    expect(silenceLimitMs({ TPS_TEST_SILENCE_MS: "not-a-number" })).toBe(SILENCE_LIMIT_MS);
  });
});
