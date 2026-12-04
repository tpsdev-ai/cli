import { createPatchShared } from "./helpers/patch-shared.js";
const patchShared = createPatchShared();
/** cli#1092 slice 1 — the relay child's exit is re-checked under the record
 *  lock, and a symlinked record-lock root is refused. */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { pidState, processStartToken } from "@tpsdev-ai/agent";
import { relayChildExitState, relayChildProbeTestHooks, relayPidLockRoot } from "../src/utils/mail-relay.js";

const MAIL_MODULE = resolve(import.meta.dir, "../src/commands/mail.ts");
const RELAY_MODULE = resolve(import.meta.dir, "../src/utils/mail-relay.ts");
const LOCK_MODULE = resolve(import.meta.dir, "../src/utils/mail-lock.ts");
const TPS_BIN = resolve(import.meta.dir, "../bin/tps.ts");
const CASE_TIMEOUT_MS = 60_000;
const CLI_TIMEOUT_MS = 60_000;
/** Above every platform's pid range, so `kill(pid, 0)` is refused with ESRCH. */
const CHILD_PID = 4_194_304;
/** A child that ignores SIGTERM, so the start's exit wait cannot see it exit. */
const LIVE_CHILD_SCRIPT = "process.on('SIGTERM',()=>{});setInterval(()=>{},1e9)";
const CLAIM_NOT_RELEASED = "The claim was not released; inspect";

let home: string;
let relayPid: string;
let savedHome: string | undefined;
const children: Bun.Subprocess[] = [];

function runCli(args: string[], runtimeArgs: string[] = []): { status: number; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [...runtimeArgs, TPS_BIN, ...args], {
    env: { ...process.env, HOME: home },
    encoding: "utf8",
    timeout: CLI_TIMEOUT_MS,
    stdio: ["ignore", "pipe", "pipe"],
  });
  return { status: result.status ?? -1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function spawnSleep(seconds = "60"): Bun.Subprocess {
  const child = Bun.spawn(["sleep", seconds], { stdio: ["ignore", "ignore", "ignore"] });
  children.push(child);
  return child;
}

function record(pid: number, token: string | null): string {
  return `${JSON.stringify({ pid, startToken: token })}\n`;
}

/** Kill the pid in a plain-number file, if one was written. */
function killNumberedPid(path: string): void {
  try {
    const pid = Number(readFileSync(path, "utf8"));
    if (Number.isInteger(pid) && pid > 1) process.kill(pid, "SIGKILL");
  } catch {
    /* no pid file */
  }
}

/** Kill the pid a relay record names, if that process is the one recorded (its
 *  start token matches): a claim left by an exited start names a pid that may
 *  since have been reused. */
function killRecordedPid(path: string): void {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as { pid?: unknown; startToken?: unknown };
    if (
      typeof parsed.pid === "number" &&
      Number.isInteger(parsed.pid) &&
      parsed.pid > 1 &&
      typeof parsed.startToken === "string" &&
      processStartToken(parsed.pid) === parsed.startToken
    ) {
      process.kill(parsed.pid, "SIGKILL");
    }
  } catch {
    /* no record, or the pid is gone */
  }
}

/** Restore functions for the in-process probe-hook patches, oldest first. */
const probeHookRestores: Array<() => void> = [];

function resetProbeHooks(): void {
  while (probeHookRestores.length > 0) probeHookRestores.pop()!();
}

/** Preload lines that make the relay start spawn a live child which ignores
 *  SIGTERM, and write its pid to `pidFile`. */
function liveChildSpawnHook(pidFile: string): string {
  return `
    import { spawn } from "node:child_process";
    import { writeFileSync as writePidFile } from "node:fs";
    import { relayStartTestHooks } from ${JSON.stringify(MAIL_MODULE)};
    relayStartTestHooks.spawn = () => {
      const child = spawn(process.execPath, ["-e", ${JSON.stringify(LIVE_CHILD_SCRIPT)}], {
        detached: true,
        stdio: ["ignore", "ignore", "ignore"],
      });
      writePidFile(${JSON.stringify(pidFile)}, String(child.pid));
      return child;
    };
  `;
}

/** Preload lines for a fake child whose exit fields stay null and whose pid
 *  does not exist, so only the OS probe (ESRCH) can report its exit. */
function goneChildSpawnHook(): string {
  return `
    import { relayStartTestHooks } from ${JSON.stringify(MAIL_MODULE)};
    const child = {
      pid: ${CHILD_PID},
      exitCode: null,
      signalCode: null,
      unref() {},
      on() { return child; },
      once() { return child; },
      off() { return child; },
      kill() { return true; },
    };
    relayStartTestHooks.spawn = () => child;
  `;
}

/**
 * The lock helper: takes the relay record lock, SIGKILLs the child, and waits
 * under the lock until the child's exit is CONFIRMED, writing one outcome:
 *   zombie   — `ps -o stat=` succeeded and read the state as Z;
 *   gone     — `kill(pid, 0)` was refused with ESRCH;
 * or a failure the test reports and fails on: `probe-failed: …` (kill refused
 * otherwise, or ps failed/printed no state while the pid still existed),
 * `timeout: …` (no confirmed exit within 10 s), `kill-failed: …`,
 * `lock-refused: …`. The outcome is written before the lock is released.
 */
const LOCK_HELPER = `
  import { spawnSync } from "node:child_process";
  import { writeFileSync } from "node:fs";
  import { acquireMailLockSync } from ${JSON.stringify(LOCK_MODULE)};

  const [root, childPidArg, markerPath, outcomePath] = process.argv.slice(2);
  const childPid = Number(childPidArg);
  const lock = acquireMailLockSync(root, { timeoutMs: 10000 });
  if (lock === null) {
    writeFileSync(outcomePath, "lock-refused: the helper could not acquire the relay record lock\\n");
    process.exit(2);
  }
  function esrch() {
    try {
      process.kill(childPid, 0);
      return null;
    } catch (error) {
      return error.code === "ESRCH" ? "gone" : "probe-failed: kill(pid, 0) refused with " + error.code;
    }
  }
  function observe() {
    const before = esrch();
    if (before !== null) return before;
    const probe = spawnSync("ps", ["-o", "stat=", "-p", String(childPid)], {
      encoding: "utf8",
      timeout: 2000,
      env: { ...process.env, LC_ALL: "C" },
    });
    const state = (probe.stdout ?? "").trim();
    if (probe.error || probe.status !== 0 || !/^[A-Za-z]\\S*$/.test(state)) {
      // The pid may have gone between the two probes; that is confirmed, a
      // failed read of a pid that still exists is not.
      const after = esrch();
      if (after !== null) return after;
      return "probe-failed: ps -o stat= -p " + childPid + " status=" + probe.status +
        " error=" + (probe.error ? probe.error.message : "none") + " stdout=" + JSON.stringify(probe.stdout ?? "");
    }
    return state.startsWith("Z") ? "zombie" : null;
  }
  let outcome = "";
  try {
    writeFileSync(markerPath, "locked\\n");
    try {
      process.kill(childPid, "SIGKILL");
    } catch (error) {
      outcome = "kill-failed: SIGKILL refused with " + error.code;
    }
    const deadline = Date.now() + 10000;
    while (outcome === "") {
      const seen = observe();
      if (seen !== null) outcome = seen;
      else if (Date.now() > deadline) outcome = "timeout: the child's exit was not confirmed within 10000 ms";
    }
  } catch (error) {
    outcome = "helper-error: " + String(error);
  } finally {
    writeFileSync(outcomePath, outcome + "\\n");
    lock.release();
  }
`;

/** Run `relay start` with a real child that a helper SIGKILLs while the helper
 *  holds the record lock: after the helper writes its lock marker and before the
 *  start acquires the lock. The child can die before or
 *  after the start begins waiting for the lock. */
function runRealChildKilledUnderLock(opts: { forcePsBranch: boolean }): {
  result: ReturnType<typeof runCli>;
  childPid: number;
  outcome: string;
  probeLog: string;
} {
  const marker = join(home, "helper-holds-lock");
  const outcomeFile = join(home, "helper-outcome");
  const pidFile = join(home, "child.pid");
  const helperFile = join(home, "lock-holder.ts");
  const preload = join(home, "starter-preload.ts");
  const lockRoot = join(home, ".tps", "relay.pid.lock");
  const probeLog = join(home, "probe-ownership.log");

  writeFileSync(helperFile, LOCK_HELPER);
  writeFileSync(preload, `
    import { spawn } from "node:child_process";
    import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
    import { join } from "node:path";
    import { relayStartTestHooks } from ${JSON.stringify(MAIL_MODULE)};
    import { relayChildProbeTestHooks } from ${JSON.stringify(RELAY_MODULE)};
    import { mailLockPath } from ${JSON.stringify(LOCK_MODULE)};

    ${opts.forcePsBranch ? `relayChildProbeTestHooks.branch = "ps";` : ""}
    const probeLog = ${JSON.stringify(probeLog)};
    const ownerPath = join(mailLockPath(${JSON.stringify(lockRoot)}), "owner.json");
    relayChildProbeTestHooks.beforeProbe = () => {
      let line;
      try {
        const raw = readFileSync(ownerPath, "utf-8");
        let owner;
        try {
          owner = JSON.parse(raw);
        } catch {
          line = "not-owned: unparsable " + JSON.stringify(raw);
        }
        if (line === undefined) {
          line = owner !== null && typeof owner === "object" && owner.pid === process.pid
            ? "owned"
            : "not-owned: " + raw.trim();
        }
      } catch (error) {
        line = "not-owned: " + (error && error.code ? error.code : String(error));
      }
      appendFileSync(probeLog, line + "\\n");
    };
    let child = null;
    relayStartTestHooks.spawn = () => {
      child = spawn(process.execPath, ["-e", ${JSON.stringify(LIVE_CHILD_SCRIPT)}], {
        detached: true,
        stdio: ["ignore", "ignore", "ignore"],
      });
      writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
      return child;
    };
    relayStartTestHooks.beforeHandoffClaim = () => {
      if (child === null || child.pid === undefined) {
        throw new Error("the relay start spawn hook did not run before the handoff");
      }
      spawn(process.execPath, [
        ${JSON.stringify(helperFile)},
        ${JSON.stringify(lockRoot)},
        String(child.pid),
        ${JSON.stringify(marker)},
        ${JSON.stringify(outcomeFile)},
      ], { stdio: ["ignore", "ignore", "inherit"] });
      const deadline = Date.now() + 10000;
      while (!existsSync(${JSON.stringify(marker)})) {
        if (Date.now() > deadline) {
          throw new Error("the lock helper did not take the relay record lock within 10000 ms");
        }
      }
    };
  `);

  const result = runCli(["mail", "relay", "start"], ["--preload", preload]);
  const childPid = Number(readFileSync(pidFile, "utf8"));
  const outcome = existsSync(outcomeFile) ? readFileSync(outcomeFile, "utf8").trim() : "no outcome written";
  return { result, childPid, outcome, probeLog };
}

/** Fail unless every probe the child exit check ran saw this start owning the
 *  record lock. */
function requireEveryProbeOwned(probeLog: string): void {
  const lines = readFileSync(probeLog, "utf8")
    .split("\n")
    .filter((line) => line.length > 0);
  if (lines.length === 0) throw new Error("the child exit probe recorded no ownership lines");
  if (lines.some((line) => line !== "owned")) {
    throw new Error(`the child exit probe ran without this start owning the record lock; probe lines: ${JSON.stringify(lines)}`);
  }
}

/** Fail with the helper's own words unless it confirmed an accepted exit. */
function requireHelperOutcome(outcome: string, accepted: string[]): void {
  if (!accepted.includes(outcome)) {
    throw new Error(`lock helper did not confirm the child's exit (accepted: ${accepted.join(", ")}): ${outcome}`);
  }
}

/** Run `relay start` with a live child and a probe forced to fail; the claim
 *  must stay with the child and the start must not report an exit. */
function expectLiveChildKeptOnProbeFailure(force: string, expectCall: (childPid: number) => string): void {
  const pidFile = join(home, "child.pid");
  const calls = join(home, "probe-calls");
  const preload = join(home, "probe-failure-preload.ts");
  writeFileSync(preload, `
    import { appendFileSync } from "node:fs";
    import { relayChildProbeTestHooks } from ${JSON.stringify(RELAY_MODULE)};
    ${liveChildSpawnHook(pidFile)}
    const calls = ${JSON.stringify(calls)};
    ${force}
  `);

  const result = runCli(["mail", "relay", "start"], ["--preload", preload]);
  const childPid = Number(readFileSync(pidFile, "utf8"));

  // The forced failure was the probe the locked handoff consulted.
  expect(readFileSync(calls, "utf8")).toContain(expectCall(childPid));
  expect(pidState(childPid)).toBe("alive");
  expect(result.status).toBe(1);
  expect(result.stderr).toContain(`child (pid ${childPid}) exit not confirmed;`);
  expect(result.stderr).toContain(`The claim at ${relayPid} names child pid ${childPid}.`);
  expect(result.stderr).not.toContain(`child (pid ${childPid}) exited;`);
  expect(result.stderr).not.toContain("exited during the handoff");
  const kept = JSON.parse(readFileSync(relayPid, "utf8")) as { pid?: unknown; relayClaim?: unknown };
  expect(kept.pid).toBe(childPid);
  expect(kept.relayClaim).toBe(true);
}

/** Run `relay start` with a child whose exit only the OS probe confirms and a
 *  handoff that cannot release the claim; the start must say the child exited
 *  and that the claim was not released, and leave the claim as it was. */
function expectExitedChildClaimNotReleased(failRelease: string): void {
  const claimCopy = join(home, "claim-before-handoff");
  const preload = join(home, "release-failure-preload.ts");
  writeFileSync(preload, `
    import { readFileSync, writeFileSync } from "node:fs";
    ${goneChildSpawnHook()}
    const saveClaim = () => writeFileSync(${JSON.stringify(claimCopy)}, readFileSync(${JSON.stringify(relayPid)}));
    ${failRelease}
  `);

  const result = runCli(["mail", "relay", "start"], ["--preload", preload]);

  try {
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`child (pid ${CHILD_PID}) exited;`);
    expect(result.stderr).toContain(
      `${CLAIM_NOT_RELEASED} ${relayPid} and remove it if no relay start or daemon is running.`,
    );
    expect(result.stderr).not.toContain("was released");
    expect(result.stderr).not.toContain(`names child pid ${CHILD_PID}`);
    // The starter's claim is left exactly as it was before the handoff.
    expect(readFileSync(relayPid)).toEqual(readFileSync(claimCopy));
  } finally {
    // The claim names the exited start; never let cleanup signal a reused pid.
    rmSync(relayPid, { force: true });
  }
}

beforeEach(() => {
  savedHome = process.env.HOME;
  home = mkdtempSync(join(tmpdir(), "tps-relay-handoff-1092-"));
  process.env.HOME = home;
  mkdirSync(join(home, ".tps", "mail"), { recursive: true });
  relayPid = join(home, ".tps", "relay.pid");
});

afterEach(() => {
  resetProbeHooks();
  killNumberedPid(join(home, "child.pid"));
  killRecordedPid(relayPid);
  for (const child of children.splice(0)) {
    try {
      child.kill("SIGKILL");
    } catch {
      /* already gone */
    }
  }
  if (savedHome === undefined) delete process.env.HOME;
  else process.env.HOME = savedHome;
  rmSync(home, { recursive: true, force: true });
});

describe("relay handoff under the record lock (cli#1092)", () => {
  test(
    "a child that exits after the pre-lock sample is not recorded, and start reports it exited",
    () => {
      const preload = join(home, "starter-preload.ts");
      writeFileSync(preload, `
        import { relayStartTestHooks } from ${JSON.stringify(MAIL_MODULE)};
        const child = {
          pid: ${CHILD_PID},
          exitCode: null,
          signalCode: null,
          unref() {},
          on() { return child; },
          once() { return child; },
          off() { return child; },
          kill() { return true; },
        };
        relayStartTestHooks.spawn = () => child;
        // The pre-lock sample reads the exit fields first; flip them at the
        // point between that sample and the locked write.
        relayStartTestHooks.beforeHandoffClaim = () => { child.exitCode = 0; };
      `);

      const result = runCli(["mail", "relay", "start"], ["--preload", preload]);

      expect(result.status).toBe(1);
      expect(result.stderr).toContain(`child (pid ${CHILD_PID}) exited;`);
      expect(result.stderr).toContain("exited during the handoff");
      expect(result.stderr).not.toContain(`names child pid ${CHILD_PID}`);
      // The starter's claim is released, so the record never names the dead pid.
      expect(existsSync(relayPid)).toBe(false);
    },
    CASE_TIMEOUT_MS,
  );

  test(
    "a real child killed while a helper holds the record lock is reported exited under the lock",
    () => {
      const { result, childPid, outcome, probeLog } = runRealChildKilledUnderLock({ forcePsBranch: false });

      requireEveryProbeOwned(probeLog);
      requireHelperOutcome(outcome, ["zombie", "gone"]);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(`child (pid ${childPid}) exited;`);
      expect(result.stderr).toContain("exited during the handoff");
      expect(result.stderr).not.toContain(`names child pid ${childPid}`);
      expect(existsSync(relayPid)).toBe(false);
    },
    CASE_TIMEOUT_MS,
  );

  test(
    "the ps probe reads a real zombie child as exited on any platform",
    () => {
      const { result, childPid, outcome, probeLog } = runRealChildKilledUnderLock({ forcePsBranch: true });

      requireEveryProbeOwned(probeLog);
      // The start's pre-claim wait and its lock wait are synchronous, so it cannot
      // reap its child before it holds the lock: the helper must see the zombie,
      // and the real ps binary then reads that state.
      requireHelperOutcome(outcome, ["zombie"]);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(`child (pid ${childPid}) exited;`);
      expect(result.stderr).toContain("exited during the handoff");
      expect(result.stderr).not.toContain(`names child pid ${childPid}`);
      expect(existsSync(relayPid)).toBe(false);
    },
    CASE_TIMEOUT_MS,
  );

  test(
    "a live child's claim is kept when the /proc state read fails",
    () => {
      expectLiveChildKeptOnProbeFailure(
        `
          relayChildProbeTestHooks.branch = "proc";
          relayChildProbeTestHooks.readProcStat = (path) => {
            appendFileSync(calls, path + "\\n");
            throw Object.assign(new Error("ENOENT: forced /proc read failure"), { code: "ENOENT" });
          };
        `,
        (childPid) => `/proc/${childPid}/stat`,
      );
    },
    CASE_TIMEOUT_MS,
  );

  test(
    "a live child's claim is kept when ps fails with no output",
    () => {
      expectLiveChildKeptOnProbeFailure(
        `
          relayChildProbeTestHooks.branch = "ps";
          relayChildProbeTestHooks.runPs = (args) => {
            appendFileSync(calls, args.join(" ") + "\\n");
            return { status: 1, stdout: "" };
          };
        `,
        (childPid) => `-o stat= -p ${childPid}`,
      );
    },
    CASE_TIMEOUT_MS,
  );

  test(
    "an exited child whose handoff lock is refused leaves the claim and says it was not released",
    () => {
      const target = join(home, "planted-lock-target");
      mkdirSync(target);
      const lockRoot = relayPidLockRoot();
      expectExitedChildClaimNotReleased(`
        import { rmSync, symlinkSync } from "node:fs";
        relayStartTestHooks.beforeHandoffClaim = () => {
          saveClaim();
          rmSync(${JSON.stringify(lockRoot)}, { recursive: true, force: true });
          symlinkSync(${JSON.stringify(target)}, ${JSON.stringify(lockRoot)});
        };
      `);
      expect(readdirSync(target)).toEqual([]);
    },
    CASE_TIMEOUT_MS,
  );

  test(
    "an exited child whose claim cannot be removed leaves the claim and says it was not released",
    () => {
      expectExitedChildClaimNotReleased(`
        import { setRelayPidRemoval } from ${JSON.stringify(MAIL_MODULE)};
        relayStartTestHooks.beforeHandoffClaim = saveClaim;
        setRelayPidRemoval(() => {
          throw Object.assign(new Error("EACCES: permission denied, unlink"), { code: "EACCES" });
        });
      `);
    },
    CASE_TIMEOUT_MS,
  );

  test(
    "a replaced record does not hide the child's exit",
    () => {
      const replacement = `${JSON.stringify({ pid: CHILD_PID, startToken: null, writer: "another" })}\n`;
      const preload = join(home, "b2-preload.ts");
      writeFileSync(preload, `
        import { writeFileSync } from "node:fs";
        import { relayStartTestHooks } from ${JSON.stringify(MAIL_MODULE)};
        const child = {
          pid: ${CHILD_PID},
          exitCode: null,
          signalCode: null,
          unref() {},
          on() { return child; },
          once() { return child; },
          off() { return child; },
          kill() { return true; },
        };
        relayStartTestHooks.spawn = () => child;
        relayStartTestHooks.beforeHandoffClaim = () => {
          writeFileSync(${JSON.stringify(relayPid)}, ${JSON.stringify(replacement)});
          child.exitCode = 0;
        };
      `);

      const result = runCli(["mail", "relay", "start"], ["--preload", preload]);

      expect(result.status).toBe(1);
      expect(result.stderr).toContain(`child (pid ${CHILD_PID}) exited;`);
      expect(result.stderr).toContain(`The pid record at ${relayPid} changed`);
      expect(readFileSync(relayPid, "utf8")).toBe(replacement);
    },
    CASE_TIMEOUT_MS,
  );

  test(
    "an absent lock root is not followed when a symlink is planted at its path",
    () => {
      const target = join(home, "absent-root-target");
      mkdirSync(target);
      const lockRoot = relayPidLockRoot();
      const preload = join(home, "b4-preload.ts");
      writeFileSync(preload, `
        import { symlinkSync } from "node:fs";
        import { relayLockRootTestHooks } from ${JSON.stringify(RELAY_MODULE)};
        relayLockRootTestHooks.beforeCreate = (root) => {
          symlinkSync(${JSON.stringify(target)}, root);
        };
      `);

      const result = runCli(["mail", "relay", "start"], ["--preload", preload]);

      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain(`lock root ${lockRoot} is a symbolic link`);
      expect(result.stderr).toContain("Remove the symlink");
      expect(readdirSync(target)).toEqual([]);
    },
    CASE_TIMEOUT_MS,
  );

  test(
    "a symlinked lock root is refused by start and stop, and the link target stays empty",
    () => {
      const target = join(home, "lock-target");
      mkdirSync(target);
      const lockRoot = relayPidLockRoot();
      symlinkSync(target, lockRoot);

      const started = runCli(["mail", "relay", "start"]);
      expect(started.status).not.toBe(0);
      expect(started.stderr).toContain(`lock root ${lockRoot} is a symbolic link`);
      expect(started.stderr).toContain("Remove the symlink");

      const child = spawnSleep();
      writeFileSync(relayPid, record(child.pid, processStartToken(child.pid)));
      const stopped = runCli(["mail", "relay", "stop"]);
      expect(stopped.status).not.toBe(0);
      expect(stopped.stderr).toContain(`lock root ${lockRoot} is a symbolic link`);
      expect(stopped.stderr).toContain("Remove the symlink");
      expect(pidState(child.pid)).toBe("alive");

      expect(readdirSync(target)).toEqual([]);
    },
    CASE_TIMEOUT_MS,
  );

  test(
    "a non-directory lock root is refused by start",
    () => {
      const lockRoot = relayPidLockRoot();
      writeFileSync(lockRoot, "");

      const started = runCli(["mail", "relay", "start"]);

      expect(started.status).not.toBe(0);
      expect(started.stderr).toContain(`lock root ${lockRoot} is not a directory`);
      expect(started.stderr).toContain(`Remove ${lockRoot}`);
    },
    CASE_TIMEOUT_MS,
  );

  test(
    "a non-directory lock root is refused by stop without signalling or changing the record",
    () => {
      const child = spawnSleep();
      const original = record(child.pid, processStartToken(child.pid));
      writeFileSync(relayPid, original);
      const lockRoot = relayPidLockRoot();
      writeFileSync(lockRoot, "");

      const stopped = runCli(["mail", "relay", "stop"]);

      expect(stopped.status).not.toBe(0);
      expect(stopped.stderr).toContain(`lock root ${lockRoot} is not a directory`);
      expect(stopped.stderr).toContain(`Remove ${lockRoot}`);
      expect(readFileSync(relayPid, "utf8")).toBe(original);
      expect(relayChildExitState(child.pid, child.exitCode, child.signalCode)).toBe("alive");
    },
    CASE_TIMEOUT_MS,
  );
});

/** `kill(1, 0)` is refused with EPERM for an unprivileged caller; elsewhere
 *  (root, or a container whose pid 1 is ours) the EPERM case cannot be made. */
function killOneRefusedWithEperm(): boolean {
  try {
    process.kill(1, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

describe("the relay child exit probe is three-state (cli#1092)", () => {
  test("a pid refused with ESRCH is exited even when every state read fails", () => {
    for (const branch of ["proc", "ps"] as const) {
      resetProbeHooks();
      probeHookRestores.push(patchShared(relayChildProbeTestHooks, "branch", branch));
      probeHookRestores.push(patchShared(relayChildProbeTestHooks, "readProcStat", () => {
        throw Object.assign(new Error("EACCES: forced"), { code: "EACCES" });
      }));
      probeHookRestores.push(patchShared(relayChildProbeTestHooks, "runPs", () => ({ status: 1, stdout: "" })));
      expect([branch, relayChildExitState(CHILD_PID, null, null)]).toEqual([branch, "exited"]);
    }
  });

  test("a live pid is unknown on every failed read, and exited only on a read of Z", () => {
    const pid = spawnSleep().pid;
    const procCases: Array<[string, (() => string), string]> = [
      ["ENOENT", () => { throw Object.assign(new Error("ENOENT: forced"), { code: "ENOENT" }); }, "unknown"],
      ["EACCES", () => { throw Object.assign(new Error("EACCES: forced"), { code: "EACCES" }); }, "unknown"],
      ["empty", () => "", "unknown"],
      ["no comm close", () => `${pid} (sleep Z 1 1`, "unknown"],
      ["no state", () => `${pid} (sleep) `, "unknown"],
      ["numeric state", () => `${pid} (sleep) 1 1 1`, "unknown"],
      ["zombie, comm with a paren", () => `${pid} (a) b) Z 1 1`, "exited"],
      ["sleeping", () => `${pid} (sleep) S 1 1`, "alive"],
    ];
    for (const [name, read, want] of procCases) {
      resetProbeHooks();
      probeHookRestores.push(patchShared(relayChildProbeTestHooks, "branch", "proc"));
      probeHookRestores.push(patchShared(relayChildProbeTestHooks, "readProcStat", read));
      expect([`proc ${name}`, relayChildExitState(pid, null, null)]).toEqual([`proc ${name}`, want]);
    }
    const psCases: Array<[string, () => { status: number | null; stdout: string | null; error?: Error }, string]> = [
      ["non-zero, no output", () => ({ status: 1, stdout: "" }), "unknown"],
      ["non-zero with a state", () => ({ status: 1, stdout: "Z\n" }), "unknown"],
      ["zero, no output", () => ({ status: 0, stdout: "" }), "unknown"],
      ["zero, blank output", () => ({ status: 0, stdout: " \n" }), "unknown"],
      ["timed out", () => ({ status: null, stdout: "", error: Object.assign(new Error("spawnSync ps ETIMEDOUT"), { code: "ETIMEDOUT" }) }), "unknown"],
      ["missing binary", () => ({ status: null, stdout: null, error: Object.assign(new Error("spawnSync ps ENOENT"), { code: "ENOENT" }) }), "unknown"],
      ["runner threw", () => { throw new Error("forced"); }, "unknown"],
      ["two lines", () => ({ status: 0, stdout: "Ss\nZ\n" }), "unknown"],
      ["numeric", () => ({ status: 0, stdout: "1234\n" }), "unknown"],
      ["zombie", () => ({ status: 0, stdout: "Z\n" }), "exited"],
      ["zombie with flags", () => ({ status: 0, stdout: "Z+\n" }), "exited"],
      ["sleeping", () => ({ status: 0, stdout: "Ss\n" }), "alive"],
    ];
    for (const [name, run, want] of psCases) {
      resetProbeHooks();
      probeHookRestores.push(patchShared(relayChildProbeTestHooks, "branch", "ps"));
      probeHookRestores.push(patchShared(relayChildProbeTestHooks, "runPs", run));
      expect([`ps ${name}`, relayChildExitState(pid, null, null)]).toEqual([`ps ${name}`, want]);
    }
    // The real reads see the live child as alive.
    resetProbeHooks();
    probeHookRestores.push(patchShared(relayChildProbeTestHooks, "branch", "ps"));
    expect(["real ps", relayChildExitState(pid, null, null)]).toEqual(["real ps", "alive"]);
    if (existsSync(`/proc/${pid}/stat`)) {
      probeHookRestores.push(patchShared(relayChildProbeTestHooks, "branch", "proc"));
      expect(["real /proc", relayChildExitState(pid, null, null)]).toEqual(["real /proc", "alive"]);
    }
  });

  test("an exit field is exited even when the state read shows the pid running", () => {
    const pid = spawnSleep().pid;
    probeHookRestores.push(patchShared(relayChildProbeTestHooks, "branch", "ps"));
    probeHookRestores.push(patchShared(relayChildProbeTestHooks, "runPs", () => ({ status: 0, stdout: "Ss\n" })));
    expect(relayChildExitState(pid, null, null)).toBe("alive");
    expect(relayChildExitState(pid, 0, null)).toBe("exited");
    expect(relayChildExitState(pid, null, "SIGKILL")).toBe("exited");
  });

  test.skipIf(!killOneRefusedWithEperm())("a pid refused with EPERM is unknown, whatever its state reads say", () => {
    for (const branch of ["proc", "ps"] as const) {
      resetProbeHooks();
      probeHookRestores.push(patchShared(relayChildProbeTestHooks, "branch", branch));
      probeHookRestores.push(patchShared(relayChildProbeTestHooks, "readProcStat", () => "1 (init) Z 0 1"));
      probeHookRestores.push(patchShared(relayChildProbeTestHooks, "runPs", () => ({ status: 0, stdout: "Z\n" })));
      expect([branch, relayChildExitState(1, null, null)]).toEqual([branch, "unknown"]);
    }
  });
});
