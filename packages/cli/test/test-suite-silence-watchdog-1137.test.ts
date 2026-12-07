/** cli#1137: a suite that stops printing is killed, named, and leaves no process in the suite's process group. */
import { describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { REPO, SILENCE_LIMIT_MS, runSuite, silenceLimitMs } from "../../../scripts/test-suite.mjs";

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

/**
 * A fixture that spawns a same-group descendant which ignores INT/TERM/HUP and
 * keeps running, then waits. With `leaderIgnoresTerm` the leader also ignores
 * SIGTERM (so the forwarded SIGTERM cannot end it); otherwise the leader exits
 * promptly on the forwarded signal.
 */
function cancellationFixture(marker: string, leaderIgnoresTerm: boolean): string {
  return [
    'import { test } from "bun:test";',
    'import { spawn } from "node:child_process";',
    ...(leaderIgnoresTerm ? ['process.on("SIGTERM", () => {});'] : []),
    'test("leader", async () => {',
    `  spawn("sh", ["-c", 'trap "" INT TERM HUP; exec sleep ${marker}'], { stdio: "ignore" });`,
    "  await new Promise((resolve) => setTimeout(resolve, 600_000));",
    "}, 600_000);",
    "",
  ].join("\n");
}

/** A fast passing test file, for the in-process `runSuite` cases. */
const PASSING_FIXTURE = ['import { test } from "bun:test";', 'test("passes", () => { console.log("PASS"); });', ""].join("\n");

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
function runFixture(
  name: string,
  fixture: string,
  prefix: string,
  silenceMs: string,
  timeout: number,
  extraEnv: Record<string, string> = {},
): Run {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const home = mkdtempSync(join(tmpdir(), `${prefix}home-`));
  writeFileSync(join(dir, `${name}.test.ts`), fixture);
  const res = spawnSync("node", [LAUNCHER, "fixture", `./${name}.test.ts`], {
    cwd: dir,
    env: {
      ...process.env,
      ...extraEnv,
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

/**
 * PIDs of processes whose argv is exactly `sleep <marker>`. A failed inspection
 * throws: unknown process state must never read as "nothing survived".
 */
function markerPids(
  marker: string,
  env: Record<string, string | undefined> = process.env,
  ps = "ps",
): number[] {
  const res = spawnSync(ps, ["-eo", "pid=,args="], { encoding: "utf8", env });
  expect(res.status, res.stderr ?? "").toBe(0);
  const pids: number[] = [];
  for (const line of (res.stdout ?? "").split("\n")) {
    const [pid, ...args] = line.trim().split(/\s+/);
    if (args.join(" ") === `sleep ${marker}`) pids.push(Number(pid));
  }
  return pids;
}

/** The process group of `pid`, or null when it cannot be read. */
function processGroupOf(pid: number): number | null {
  const res = spawnSync("ps", ["-o", "pgid=", "-p", String(pid)], { encoding: "utf8" });
  if (res.status !== 0) return null;
  const value = Number((res.stdout ?? "").trim());
  return Number.isInteger(value) && value > 0 ? value : null;
}

/** Kill every process with the marker, and its group when it is not this process's group. */
function killMarkerAndGroup(marker: string, ps = "ps"): void {
  let pids: number[] = [];
  try {
    pids = markerPids(marker, process.env, ps);
  } catch {
    pids = [];
  }
  const ownGroup = processGroupOf(process.pid);
  for (const pid of pids) {
    const group = processGroupOf(pid);
    if (group !== null && group !== ownGroup) {
      try {
        process.kill(-group, "SIGKILL");
      } catch {
        /* already gone */
      }
    }
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* already gone */
    }
  }
}

/** Kill a launcher that has not exited yet. */
function killLauncher(child: ReturnType<typeof spawn>): void {
  if (child.exitCode === null && child.signalCode === null) {
    try {
      child.kill("SIGKILL");
    } catch {
      /* already gone */
    }
  }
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

/** A directory holding a fake `ps` with the given shell body. */
function fakePsDir(body: string, prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const file = join(dir, "ps");
  writeFileSync(file, `#!/bin/sh\n${body}\n`);
  chmodSync(file, 0o755);
  return dir;
}

describe("test-suite.mjs silence watchdog (cli#1137)", () => {
  test("the silent suite is killed within the lowered limit and named with its last line and process-group listing", () => {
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
      // The printed N is the measured silence, so allow CI jitter above 3 s while
      // still rejecting a default-limit 180.
      expect(block).toMatch(/no output for [3-9] s in fixture/);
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
      // This finally cleans up before its expect, so a failed process listing
      // cannot skip it.
      let unrelatedVisible: boolean | null = null;
      try {
        unrelatedVisible = markerPids("600.999").length > 0;
      } catch {
        unrelatedVisible = null;
      }
      if (unrelated.pid) {
        try {
          process.kill(unrelated.pid, "SIGKILL");
        } catch {
          /* already gone */
        }
      }
      unrelated.kill("SIGKILL");
      rmSync(run.dir, { recursive: true, force: true });
      expect(unrelatedVisible, "the unrelated sleep was not visible during the fixture run").toBe(true);
    }
  }, 150_000);

  test("after the kill, no sleep process from that test survives", () => {
    const marker = "600.573";
    const run = runFixture("blocking", blockingFixture(marker), "cli1137-survivors-", "3000", 120_000);
    try {
      expect(run.status, run.output).not.toBe(0);
      const survivors = markerPids(marker);
      expect(survivors, `sleep ${marker} left behind: ${survivors.join(", ")}`).toEqual([]);
    } finally {
      // Kill this test's marker processes, then remove its directory; if the listing fails, there is nothing to kill by pid.
      killMarkerAndGroup(marker);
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

describe("test-suite.mjs kills the group before ending a cancel (cli#1137)", () => {
  test("a leader that exits on SIGTERM does not leave a signal-ignoring same-group descendant", async () => {
    const marker = "600.451";
    const run = startFixture("cancel-descendant", cancellationFixture(marker, false), "cli1137-cancel-");
    try {
      expect(await waitFor(() => markerPids(marker).length > 0, 10_000), `sleep ${marker} never appeared: ${run.output()}`).toBe(true);
      const pid = run.child.pid;
      if (!pid) throw new Error("the launcher did not start");
      process.kill(pid, "SIGTERM");
      const exited = await waitForExit(run.child, 10_000);
      expect(exited.timedOut, `the launcher did not exit after SIGTERM: ${run.output()}`).toBe(false);
      const gone = await waitFor(() => markerPids(marker).length === 0, 5_000);
      expect(gone, `sleep ${marker} survived the cancel: ${markerPids(marker).join(", ")}`).toBe(true);
      expect(exited.code, run.output()).toBe(143);
    } finally {
      killMarkerAndGroup(marker);
      killLauncher(run.child);
      rmSync(run.home, { recursive: true, force: true });
      rmSync(run.dir, { recursive: true, force: true });
    }
  }, 30_000);
});

describe("test-suite.mjs escalates when the leader ignores the cancel (cli#1137)", () => {
  test("a leader that ignores SIGTERM is killed by the 5 s escalation", async () => {
    const marker = "600.452";
    const run = startFixture("cancel-escalation", cancellationFixture(marker, true), "cli1137-escalation-");
    try {
      expect(await waitFor(() => markerPids(marker).length > 0, 10_000), `sleep ${marker} never appeared: ${run.output()}`).toBe(true);
      const pid = run.child.pid;
      if (!pid) throw new Error("the launcher did not start");
      const signalledAt = performance.now();
      process.kill(pid, "SIGTERM");
      const exited = await waitForExit(run.child, 15_000);
      const sinceSignal = performance.now() - signalledAt;
      expect(exited.timedOut, `the launcher did not exit after SIGTERM: ${run.output()}`).toBe(false);
      expect(sinceSignal, `the launcher exited before the 5 s escalation: ${run.output()}`).toBeGreaterThanOrEqual(5_000);
      expect(sinceSignal, `the launcher overran the escalation margin: ${run.output()}`).toBeLessThanOrEqual(15_000);
      expect(exited.code, run.output()).toBe(143);
      const gone = await waitFor(() => markerPids(marker).length === 0, 5_000);
      expect(gone, `sleep ${marker} survived the escalation: ${markerPids(marker).join(", ")}`).toBe(true);
    } finally {
      killMarkerAndGroup(marker);
      killLauncher(run.child);
      rmSync(run.home, { recursive: true, force: true });
      rmSync(run.dir, { recursive: true, force: true });
    }
  }, 40_000);
});

describe("test-suite.mjs exits when a cancel cannot settle (cli#1137)", () => {
  test("the launcher exits by the ~7 s process.exit backstop while a descendant that escaped the group holds the output pipe open", async () => {
    const marker = "600.453";
    const fixture = [
      'import { test } from "bun:test";',
      'import { spawn } from "node:child_process";',
      'test("leader", async () => {',
      `  spawn("sh", ["-c", "exec sleep ${marker}"], { detached: true, stdio: ["ignore", "inherit", "inherit"] });`,
      "  await new Promise((resolve) => setTimeout(resolve, 600_000));",
      "}, 600_000);",
      "",
    ].join("\n");
    const run = startFixture("cancel-backstop", fixture, "cli1137-backstop-");
    try {
      expect(await waitFor(() => markerPids(marker).length > 0, 10_000), `sleep ${marker} never appeared: ${run.output()}`).toBe(true);
      const pid = run.child.pid;
      if (!pid) throw new Error("the launcher did not start");
      const signalledAt = performance.now();
      process.kill(pid, "SIGTERM");
      const exited = await waitForExit(run.child, 15_000);
      const sinceSignal = performance.now() - signalledAt;
      expect(exited.timedOut, `the launcher did not exit after SIGTERM: ${run.output()}`).toBe(false);
      expect(exited.code, run.output()).toBe(143);
      expect(sinceSignal, `the launcher exited before the 5 s + 2 s backstop: ${run.output()}`).toBeGreaterThanOrEqual(7_000);
      expect(sinceSignal, `the launcher overran the backstop margin: ${run.output()}`).toBeLessThanOrEqual(12_000);
    } finally {
      killMarkerAndGroup(marker);
      killLauncher(run.child);
      rmSync(run.home, { recursive: true, force: true });
      rmSync(run.dir, { recursive: true, force: true });
    }
    expect(await waitFor(() => markerPids(marker).length === 0, 5_000), `sleep ${marker} outlived the test`).toBe(true);
  }, 40_000);

  test("a cancel signal with no spawned child exits at once with the signal's code", () => {
    const dir = mkdtempSync(join(tmpdir(), "cli1137-nochild-"));
    try {
      const script = join(dir, "no-child.mjs");
      const home = join(dir, "home");
      mkdirSync(home, { recursive: true });
      writeFileSync(
        script,
        [
          `import { runSuite } from ${JSON.stringify(pathToFileURL(LAUNCHER).href)};`,
          'const before = new Set(process.listeners("SIGTERM"));',
          "runSuite({",
          '  suite: "nochild",',
          '  args: ["./x.test.ts"],',
          `  cwd: ${JSON.stringify(join(dir, "missing-directory"))},`,
          `  env: { ...process.env, HOME: ${JSON.stringify(home)} },`,
          `  reportDir: ${JSON.stringify(join(dir, "reports"))},`,
          `  tempBase: ${JSON.stringify(dir)},`,
          "}).catch(() => process.exit(1));",
          // The handler runSuite just registered is the one listener not present before.
          'const handler = process.listeners("SIGTERM").find((fn) => !before.has(fn));',
          "if (!handler) process.exit(3);",
          // Synchronously, before the nextTick spawn error: exit 143 here, or 1 from the catch.
          "handler();",
          "",
        ].join("\n"),
      );
      const res = spawnSync("node", [script], { encoding: "utf8", timeout: 30_000, env: { ...process.env, HOME: home } });
      expect(res.status, `${res.stdout ?? ""}${res.stderr ?? ""}`).toBe(143);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 40_000);
});

describe("test-suite.mjs exits when a watchdog kill cannot close the output (cli#1137)", () => {
  test("the launcher exits 1 about 2 s after the watchdog kills the group while a descendant that escaped the group holds the output pipe open", async () => {
    const marker = "600.454";
    const fixture = [
      'import { test } from "bun:test";',
      'import { spawn } from "node:child_process";',
      'test("leader", async () => {',
      `  spawn("sh", ["-c", "exec sleep ${marker}"], { detached: true, stdio: ["ignore", "inherit", "inherit"] });`,
      "  await new Promise((resolve) => setTimeout(resolve, 600_000));",
      "}, 600_000);",
      "",
    ].join("\n");
    const run = startFixture("watchdog-backstop", fixture, "cli1137-watchdog-backstop-", { TPS_TEST_SILENCE_MS: "3000" });
    try {
      expect(await waitFor(() => markerPids(marker).length > 0, 10_000), `sleep ${marker} never appeared: ${run.output()}`).toBe(true);
      const exited = await waitForExit(run.child, 15_000);
      const elapsed = performance.now() - run.startedAt;
      // 3 s silence limit, one 250 ms watchdog tick, then the 2 s backstop.
      expect(exited.timedOut, `the launcher did not exit after the watchdog kill: ${run.output()}`).toBe(false);
      expect(exited.code, run.output()).toBe(1);
      expect(elapsed, `the launcher exited before the 3 s limit + 2 s backstop: ${run.output()}`).toBeGreaterThanOrEqual(4_800);
      expect(elapsed, `the launcher overran the 3 s limit + 2 s backstop bound: ${run.output()}`).toBeLessThanOrEqual(9_000);
      expect(diagnosticBlocks(run.output()).length, `the watchdog diagnostic is missing: ${run.output()}`).toBeGreaterThanOrEqual(1);
    } finally {
      killMarkerAndGroup(marker);
      killLauncher(run.child);
      rmSync(run.home, { recursive: true, force: true });
      rmSync(run.dir, { recursive: true, force: true });
    }
    expect(await waitFor(() => markerPids(marker).length === 0, 5_000), `sleep ${marker} outlived the test`).toBe(true);
  }, 40_000);
});

describe("test-suite.mjs removes its signal handlers (cli#1137)", () => {
  const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

  test("a passing in-process suite leaves the listener counts where they started", async () => {
    const before = SIGNALS.map((sig) => process.listenerCount(sig));
    const code = await runSuiteInProcess(PASSING_FIXTURE);
    const after = SIGNALS.map((sig) => process.listenerCount(sig));
    expect(code).toBe(0);
    expect(after).toEqual(before);
  }, 30_000);

  test("a spawn failure leaves the listener counts where they started", async () => {
    const before = SIGNALS.map((sig) => process.listenerCount(sig));
    const root = mkdtempSync(join(tmpdir(), "cli1137-spawnfail-"));
    const tempBase = join(root, "tmp");
    mkdirSync(tempBase, { recursive: true });
    try {
      await expect(runSuiteInProcess(PASSING_FIXTURE, { missingCwd: true, tempBase })).rejects.toThrow();
      expect(readdirSync(tempBase), "a failed spawn left its throwaway root behind").toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
    const after = SIGNALS.map((sig) => process.listenerCount(sig));
    expect(after).toEqual(before);
  }, 30_000);
});

describe("test-suite.mjs names an unavailable process listing (cli#1137)", () => {
  test("a ps that fails prints `(process list unavailable)` and the suite exits non-zero", () => {
    const bin = fakePsDir("exit 1", "cli1137-fakeps-fail-");
    try {
      const run = runFixture("blocking", blockingFixture("600.571"), "cli1137-psfail-", "3000", 120_000, {
        PATH: `${bin}:${process.env.PATH ?? ""}`,
      });
      try {
        expect(run.status, run.output).not.toBe(0);
        const blocks = diagnosticBlocks(run.output);
        expect(blocks, run.output).toHaveLength(1);
        expect(blocks[0]).toContain("(process list unavailable)");
        const survivors = markerPids("600.571", process.env, "/bin/ps");
        expect(survivors, `sleep 600.571 survived: ${survivors.join(", ")}`).toEqual([]);
      } finally {
        killMarkerAndGroup("600.571", "/bin/ps");
        rmSync(run.dir, { recursive: true, force: true });
      }
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  }, 150_000);

  test("a ps that hangs is bounded by the 5 s timeout", () => {
    const bin = fakePsDir("exec sleep 20", "cli1137-fakeps-slow-");
    try {
      const started = performance.now();
      const run = runFixture("blocking", blockingFixture("600.572"), "cli1137-psslow-", "3000", 120_000, {
        PATH: `${bin}:${process.env.PATH ?? ""}`,
      });
      const elapsed = performance.now() - started;
      try {
        expect(run.status, run.output).not.toBe(0);
        const blocks = diagnosticBlocks(run.output);
        expect(blocks, run.output).toHaveLength(1);
        expect(blocks[0]).toContain("(process list unavailable)");
        // 3 s of silence + the 5 s ps timeout, with generous margin.
        expect(elapsed, run.output).toBeLessThanOrEqual(18_000);
        const survivors = markerPids("600.572", process.env, "/bin/ps");
        expect(survivors, `sleep 600.572 survived: ${survivors.join(", ")}`).toEqual([]);
      } finally {
        killMarkerAndGroup("600.572", "/bin/ps");
        rmSync(run.dir, { recursive: true, force: true });
      }
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  }, 150_000);
});

describe("test-suite.mjs survivor checks reject an unknown listing (cli#1137)", () => {
  test("a failed ps after startup makes the survivor check throw rather than pass", async () => {
    const marker = "600.581";
    const bin = fakePsDir("exit 1", "cli1137-fakeps-after-");
    const child = spawn("sleep", [marker], { stdio: "ignore" });
    try {
      expect(await waitFor(() => markerPids(marker).length > 0, 5_000), `sleep ${marker} never appeared`).toBe(true);
      expect(() => markerPids(marker, { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` })).toThrow();
    } finally {
      // The child pid is known without a listing.
      if (child.pid) {
        try {
          process.kill(child.pid, "SIGKILL");
        } catch {
          /* already gone */
        }
      }
      child.kill("SIGKILL");
      rmSync(bin, { recursive: true, force: true });
    }
  }, 20_000);
});

/** Start the launcher under node on a fixture. */
function startFixture(name: string, fixture: string, prefix: string, extraEnv: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const home = mkdtempSync(join(tmpdir(), `${prefix}home-`));
  writeFileSync(join(dir, `${name}.test.ts`), fixture);
  const child = spawn("node", [LAUNCHER, "fixture", `./${name}.test.ts`], {
    cwd: dir,
    env: { ...process.env, ...extraEnv, HOME: home, TPS_TEST_REPORT_DIR: join(dir, "reports") },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const startedAt = performance.now();
  let output = "";
  child.stdout?.on("data", (chunk) => {
    output += chunk.toString("utf8");
  });
  child.stderr?.on("data", (chunk) => {
    output += chunk.toString("utf8");
  });
  return { child, dir, home, startedAt, output: () => output };
}

/**
 * A fixture whose leader spawns a same-group `node` descendant. The descendant
 * registers SIGINT/SIGTERM/SIGHUP handlers, signals that they are ready, and
 * only then spawns `sleep <marker>`. The leader records the signal it received
 * in `signal-received`, waits for the descendant to close, then exits.
 */
function interruptFixture(marker: string): string {
  return [
    'import { test } from "bun:test";',
    'import { spawn } from "node:child_process";',
    'import { existsSync, writeFileSync } from "node:fs";',
    'const CODES = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 };',
    "let descendant = null;",
    "writeFileSync(",
    '  "descendant.cjs",',
    "  [",
    '    \'const { spawn } = require("node:child_process");\',',
    '    \'const { writeFileSync } = require("node:fs");\',',
    '    "const marker = process.argv[2];",',
    '    \'for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) {\',',
    '    \'  process.on(sig, () => {\',',
    '    \'    writeFileSync("descendant-signal-received", sig);\',',
    '    \'    process.exit(0);\',',
    '    \'  });\',',
    '    "}",',
    '    \'writeFileSync("descendant-ready", "");\',',
    '    \'spawn("sleep", [marker], { stdio: "ignore" });\',',
    '    "setInterval(() => {}, 1000);",',
    '    "",',
    '  ].join("\\n"),',
    ");",
    "for (const [sig, code] of Object.entries(CODES)) {",
    "  process.on(sig, () => {",
    '    writeFileSync("signal-received", sig);',
    "    if (descendant && descendant.exitCode === null) {",
    "      descendant.on(\"close\", () => process.exit(code));",
    "    } else {",
    "      process.exit(code);",
    "    }",
    "  });",
    "}",
    'test("interrupt", async () => {',
    `  descendant = spawn("node", ["descendant.cjs", "${marker}"], { stdio: "ignore" });`,
    "  for (let i = 0; i < 500 && !existsSync(\"descendant-ready\"); i += 1) {",
    "    await new Promise((resolve) => setTimeout(resolve, 20));",
    "  }",
    '  if (!existsSync("descendant-ready")) throw new Error("descendant never registered its handlers");',
    "  await new Promise(() => {});",
    "}, 600_000);",
    "",
  ].join("\n");
}

/** Resolve when the child exits, or with `timedOut` when the deadline passes first. */
function waitForExit(
  child: ReturnType<typeof spawn>,
  timeoutMs: number,
): Promise<{ code: number | null; timedOut: boolean }> {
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
  const run = startFixture("interrupt", interruptFixture(marker), `cli1137-${sig.toLowerCase()}-`);
  try {
    expect(
      await waitFor(() => existsSync(join(run.dir, "descendant-ready")) && markerPids(marker).length > 0, 10_000),
      `the descendant never registered or sleep ${marker} never appeared: ${run.output()}`,
    ).toBe(true);
    const pid = run.child.pid;
    if (!pid) throw new Error("the launcher did not start");
    const sentAt = performance.now();
    process.kill(pid, sig);
    const exited = await waitForExit(run.child, 10_000);
    const sinceSignal = performance.now() - sentAt;
    expect(exited.timedOut, `the launcher did not exit after ${sig}: ${run.output()}`).toBe(false);
    let descendantReceived = "(none)";
    try {
      descendantReceived = readFileSync(join(run.dir, "descendant-signal-received"), "utf8").trim();
    } catch {
      /* the descendant exited before it could record the signal */
    }
    expect(descendantReceived, run.output()).toBe(sig);
    expect(sinceSignal, `the launcher did not exit before the 5 s escalation: ${run.output()}`).toBeLessThan(4_000);
    const gone = await waitFor(() => markerPids(marker).length === 0, 5_000);
    expect(gone, `sleep ${marker} survived ${sig}: ${markerPids(marker).join(", ")}`).toBe(true);
    let received = "(none)";
    try {
      received = readFileSync(join(run.dir, "signal-received"), "utf8").trim();
    } catch {
      /* the fixture exited before it could record the signal */
    }
    expect(received, run.output()).toBe(sig);
    expect(exited.code, run.output()).toBe(expectedCode);
  } finally {
    // A failed listing must not skip cleanup.
    let pids: number[] = [];
    try {
      pids = markerPids(marker);
    } catch {
      pids = [];
    }
    const ownGroup = processGroupOf(process.pid);
    for (const pid of pids) {
      const group = processGroupOf(pid);
      if (group !== null && group !== ownGroup) {
        try {
          process.kill(-group, "SIGKILL");
        } catch {
          /* already gone */
        }
      }
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        /* already gone */
      }
    }
    killLauncher(run.child);
    rmSync(run.home, { recursive: true, force: true });
    rmSync(run.dir, { recursive: true, force: true });
  }
}

/** Run a fast suite through `runSuite` in this process, with its own throwaway root. */
async function runSuiteInProcess(
  fixture: string,
  options: { missingCwd?: boolean; tempBase?: string } = {},
): Promise<number> {
  const dir = mkdtempSync(join(tmpdir(), "cli1137-inproc-"));
  const home = mkdtempSync(join(tmpdir(), "cli1137-inproc-home-"));
  writeFileSync(join(dir, "pass.test.ts"), fixture);
  const cwd = options.missingCwd ? join(dir, "missing-directory") : dir;
  try {
    return await runSuite({
      suite: "inproc",
      args: ["./pass.test.ts"],
      cwd,
      env: { ...process.env, HOME: home },
      reportDir: join(dir, "reports"),
      tempBase: options.tempBase ?? dir,
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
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
    expect(silenceLimitMs({ TPS_TEST_SILENCE_MS: "0.5" })).toBe(SILENCE_LIMIT_MS);
    expect(silenceLimitMs({ TPS_TEST_SILENCE_MS: "0.999" })).toBe(SILENCE_LIMIT_MS);
    expect(silenceLimitMs({ TPS_TEST_SILENCE_MS: "-1" })).toBe(SILENCE_LIMIT_MS);
    expect(silenceLimitMs({ TPS_TEST_SILENCE_MS: "not-a-number" })).toBe(SILENCE_LIMIT_MS);
  });
});
