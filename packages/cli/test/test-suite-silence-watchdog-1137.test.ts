/** cli#1137: a suite that stops printing is killed, named, and leaves no process in the suite's process group. */
import { describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REPO, SILENCE_LIMIT_MS, silenceLimitMs } from "../../../scripts/test-suite.mjs";

const LAUNCHER = join(REPO, "scripts", "test-suite.mjs");

/** A test file that prints one line and then blocks synchronously for 10 minutes. */
function blockingFixture(sleepArg: string): string {
  return [
    'import { test } from "bun:test";',
    'import { spawnSync } from "node:child_process";',
    'test("blocks", () => {',
    '  console.log("BLOCKING-FIXTURE-LAST-LINE");',
    `  spawnSync("sleep", ["${sleepArg}"]);`,
    '  console.log("BLOCKING-FIXTURE-UNREACHABLE");',
    "}, 600_000);",
    "",
  ].join("\n");
}

const BLOCKING_FIXTURE = blockingFixture("600");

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

/** A test file that writes only to stderr every ~1 s for 8 s: under a 3 s limit it must survive. */
const STDERR_CHATTY_FIXTURE = [
  'import { test } from "bun:test";',
  'test("stderr-chatty", async () => {',
  "  for (let i = 0; i < 8; i += 1) {",
  "    process.stderr.write(`CHATTY-ERR-${i}\\n`);",
  "    await new Promise((resolve) => setTimeout(resolve, 1000));",
  "  }",
  "}, 20_000);",
  "",
].join("\n");

type Run = { status: number | null; output: string; dir: string };

/** Run one fixture suite through the launcher with node, its own HOME and report dir. */
function runFixture(name: string, fixture: string, prefix: string, silenceMs: string, timeout: number): Run {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const home = mkdtempSync(join(tmpdir(), `${prefix}home-`));
  writeFileSync(join(dir, `${name}.test.ts`), fixture);
  const res = spawnSync("node", [LAUNCHER, "fixture", `./${name}.test.ts`], {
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

/** PIDs of processes whose argv is exactly `sleep <marker>`. */
function markerPids(marker: string): number[] {
  const res = spawnSync("ps", ["-eo", "pid=,args="], { encoding: "utf8" });
  if (res.status !== 0) return [];
  const pids: number[] = [];
  for (const line of (res.stdout ?? "").split("\n")) {
    const [pid, ...args] = line.trim().split(/\s+/);
    if (args.join(" ") === `sleep ${marker}`) pids.push(Number(pid));
  }
  return pids;
}

/** Poll until `fn()` is true or the deadline passes; returns the last value. */
async function waitFor(fn: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return fn();
}

/** The diagnostic blocks, each from its opening line through the end line. */
function diagnosticBlocks(output: string): string[] {
  const blocks: string[] = [];
  let current: string[] | null = null;
  for (const line of output.split(/\r?\n/)) {
    if (line.startsWith("test-suite: no output for ")) {
      current = [line];
      continue;
    }
    if (!current) continue;
    current.push(line);
    if (line === "test-suite: end of diagnostic") {
      blocks.push(current.join("\n"));
      current = null;
    }
  }
  return blocks;
}

/** Rows of the process-group listing inside a diagnostic block (the ps header is skipped). */
function processGroupRows(block: string): string[] {
  const lines = block.split("\n");
  const start = lines.findIndex((line) => line.startsWith("test-suite: processes in the suite's process group:"));
  if (start === -1) return [];
  const rows: string[] = [];
  for (let i = start + 2; i < lines.length; i += 1) {
    if (lines[i] === "test-suite: end of diagnostic") break;
    if (/^\s*\d+\s+\d+\s+\d+\s/.test(lines[i])) rows.push(lines[i]);
  }
  return rows;
}

describe("test-suite.mjs silence watchdog (cli#1137)", () => {
  test("the silent suite is killed within the lowered limit and named with its last line and tree", () => {
    const unrelated = spawn("sleep", ["600.999"], { stdio: "ignore" });
    const started = performance.now();
    const run = runFixture("blocking", blockingFixture("600.137"), "cli1137-kill-", "3000", 120_000);
    const elapsed = performance.now() - started;
    try {
      expect(elapsed, run.output).toBeGreaterThanOrEqual(3000);
      expect(run.status, run.output).not.toBe(0);
      expect(elapsed).toBeLessThanOrEqual(3000 + 12_000);
      const blocks = diagnosticBlocks(run.output);
      expect(blocks, run.output).toHaveLength(1);
      const block = blocks[0];
      expect(block).toContain("no output for 3 s in fixture");
      const lastLine = block.split("\n").find((line) => line.startsWith("test-suite: last output line:"));
      expect(lastLine).toBe("test-suite: last output line: BLOCKING-FIXTURE-LAST-LINE");
      // The fixture's own console.log satisfies a bare-marker assertion; the block
      // must name the in-group sleep and must not list an unrelated process.
      expect(block).toContain("sleep 600.137");
      expect(block).not.toContain("600.999");
      const rows = processGroupRows(block);
      expect(rows.length, block).toBeGreaterThan(0);
      const inGroupSleep = rows.find((row) => row.includes("sleep 600.137"));
      expect(inGroupSleep, block).toBeDefined();
      const group = inGroupSleep ? Number(inGroupSleep.trim().split(/\s+/)[2]) : Number.NaN;
      expect(Number.isNaN(group)).toBe(false);
      for (const row of rows) {
        expect(Number(row.trim().split(/\s+/)[2]), row).toBe(group);
      }
      expect(run.output).not.toContain("BLOCKING-FIXTURE-UNREACHABLE");
    } finally {
      // The unrelated process must have outlived the fixture run for the exclusion to mean anything.
      expect(markerPids("600.999"), "the unrelated sleep was not visible during the fixture run").not.toEqual([]);
      for (const pid of markerPids("600.999")) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          /* already gone */
        }
      }
      unrelated.kill("SIGKILL");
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

describe("test-suite.mjs stderr keeps the watchdog quiet (cli#1137)", () => {
  test("a suite that writes only to stderr every second for 8 s is not killed under a 3 s limit", () => {
    const run = runFixture("stderr-chatty", STDERR_CHATTY_FIXTURE, "cli1137-stderr-", "3000", 120_000);
    try {
      expect(run.status, run.output).toBe(0);
      expect(run.output).toContain("CHATTY-ERR-7");
      expect(run.output).not.toContain("killed");
    } finally {
      rmSync(run.dir, { recursive: true, force: true });
    }
  }, 150_000);
});

describe("test-suite.mjs forwards cancel signals to the suite's process group (cli#1137)", () => {
  test("SIGINT stops the launcher and leaves no sleep process with its marker", async () => {
    await interruptCase("SIGINT", "600.137", 130);
  }, 60_000);

  test("SIGTERM stops the launcher and leaves no sleep process with its marker", async () => {
    await interruptCase("SIGTERM", "600.238", 143);
  }, 60_000);

  test("SIGHUP stops the launcher and leaves no sleep process with its marker", async () => {
    await interruptCase("SIGHUP", "600.339", 129);
  }, 60_000);
});

/** Start the launcher under node on a fixture that runs `sleep <marker>`. */
function startInterruptFixture(marker: string, prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const home = mkdtempSync(join(tmpdir(), `${prefix}home-`));
  const fixture = blockingFixture(marker).replace("BLOCKING-FIXTURE-LAST-LINE", "INTERRUPT-FIXTURE-STARTED");
  writeFileSync(join(dir, "interrupt.test.ts"), fixture);
  const child = spawn("node", [LAUNCHER, "fixture", "./interrupt.test.ts"], {
    cwd: dir,
    env: { ...process.env, HOME: home, TPS_TEST_REPORT_DIR: join(dir, "reports") },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout?.on("data", (chunk) => {
    output += chunk.toString("utf8");
  });
  child.stderr?.on("data", (chunk) => {
    output += chunk.toString("utf8");
  });
  return { child, dir, home, output: () => output };
}

/** Resolve when the child exits, or with `timedOut` when the deadline passes first. */
function waitForExit(child: ReturnType<typeof spawn>, timeoutMs: number): Promise<{ code: number | null; timedOut: boolean }> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: { code: number | null; timedOut: boolean }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => finish({ code: null, timedOut: true }), timeoutMs);
    child.on("close", (code) => finish({ code, timedOut: false }));
    child.on("error", () => finish({ code: null, timedOut: false }));
  });
}

async function interruptCase(sig: "SIGINT" | "SIGTERM" | "SIGHUP", marker: string, expectedCode: number) {
  const run = startInterruptFixture(marker, `cli1137-${sig.toLowerCase()}-`);
  try {
    expect(await waitFor(() => markerPids(marker).length > 0, 10_000), `sleep ${marker} never appeared: ${run.output()}`).toBe(true);
    const pid = run.child.pid;
    if (!pid) throw new Error("the launcher did not start");
    process.kill(pid, sig);
    const exited = await waitForExit(run.child, 10_000);
    expect(exited.timedOut, `the launcher did not exit after ${sig}: ${run.output()}`).toBe(false);
    const gone = await waitFor(() => markerPids(marker).length === 0, 5_000);
    expect(gone, `sleep ${marker} survived ${sig}: ${markerPids(marker).join(", ")}`).toBe(true);
    expect(exited.code, run.output()).toBe(expectedCode);
  } finally {
    for (const pid of markerPids(marker)) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        /* already gone */
      }
    }
    if (run.child.exitCode === null && run.child.signalCode === null) run.child.kill("SIGKILL");
    rmSync(run.home, { recursive: true, force: true });
    rmSync(run.dir, { recursive: true, force: true });
  }
}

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
