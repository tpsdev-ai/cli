/** cli#1092 slice 1 — the relay child's exit is re-checked under the record
 *  lock, and a symlinked record-lock root is refused. */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { pidState, processStartToken } from "@tpsdev-ai/agent";
import { relayPidLockRoot } from "../src/utils/mail-relay.js";

const MAIL_MODULE = resolve(import.meta.dir, "../src/commands/mail.ts");
const RELAY_MODULE = resolve(import.meta.dir, "../src/utils/mail-relay.ts");
const LOCK_MODULE = resolve(import.meta.dir, "../src/utils/mail-lock.ts");
const TPS_BIN = resolve(import.meta.dir, "../bin/tps.ts");
const CASE_TIMEOUT_MS = 60_000;
const CLI_TIMEOUT_MS = 60_000;
const CHILD_PID = 4_194_304;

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

/** Kill the pid a relay record names, if one exists. */
function killRecordedPid(path: string): void {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as { pid?: unknown };
    if (typeof parsed.pid === "number" && Number.isInteger(parsed.pid) && parsed.pid > 1) {
      process.kill(parsed.pid, "SIGKILL");
    }
  } catch {
    /* no record, or the pid is gone */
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
    "a real child killed while the start waits for the record lock is reported exited under the lock",
    () => {
      const marker = join(home, "helper-holds-lock");
      const pidFile = join(home, "child.pid");
      const helperFile = join(home, "lock-holder.ts");
      const preload = join(home, "starter-preload.ts");
      const lockRoot = join(home, ".tps", "relay.pid.lock");

      writeFileSync(helperFile, `
        import { spawnSync } from "node:child_process";
        import { writeFileSync } from "node:fs";
        import { acquireMailLockSync } from ${JSON.stringify(LOCK_MODULE)};

        const [root, childPidArg, markerPath] = process.argv.slice(2);
        const childPid = Number(childPidArg);
        const lock = acquireMailLockSync(root, { timeoutMs: 10000 });
        if (lock === null) {
          process.stderr.write("lock helper could not acquire the relay record lock\\n");
          process.exit(2);
        }
        writeFileSync(markerPath, "locked\\n");
        try { process.kill(childPid, "SIGKILL"); } catch { /* already gone */ }
        const deadline = Date.now() + 10000;
        for (;;) {
          const probe = spawnSync("ps", ["-o", "stat=", "-p", String(childPid)], {
            encoding: "utf8",
            env: { ...process.env, LC_ALL: "C" },
          });
          const state = (probe.stdout ?? "").trim();
          if (probe.status !== 0 || state === "" || state.startsWith("Z")) break;
          if (Date.now() > deadline) {
            process.stderr.write("lock helper: the child did not become a zombie\\n");
            break;
          }
        }
        lock.release();
      `);

      writeFileSync(preload, `
        import { spawn } from "node:child_process";
        import { existsSync, writeFileSync } from "node:fs";
        import { relayStartTestHooks } from ${JSON.stringify(MAIL_MODULE)};

        let child = null;
        relayStartTestHooks.spawn = () => {
          child = spawn(process.execPath, ["-e", "process.on('SIGTERM',()=>{});setInterval(()=>{},1e9)"], {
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

      expect(result.status).toBe(1);
      expect(result.stderr).toContain(`child (pid ${childPid}) exited;`);
      expect(result.stderr).toContain("exited during the handoff");
      expect(result.stderr).not.toContain(`names child pid ${childPid}`);
      expect(existsSync(relayPid)).toBe(false);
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
});
