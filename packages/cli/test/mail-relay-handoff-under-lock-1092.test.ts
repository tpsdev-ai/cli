/** cli#1092 slice 1 — the relay child's exit is re-checked under the record
 *  lock, and a symlinked record-lock root is refused. */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { pidState, processStartToken } from "@tpsdev-ai/agent";
import { relayPidLockRoot } from "../src/utils/mail-relay.js";

const MAIL_MODULE = resolve(import.meta.dir, "../src/commands/mail.ts");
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

beforeEach(() => {
  savedHome = process.env.HOME;
  home = mkdtempSync(join(tmpdir(), "tps-relay-handoff-1092-"));
  process.env.HOME = home;
  mkdirSync(join(home, ".tps", "mail"), { recursive: true });
  relayPid = join(home, ".tps", "relay.pid");
});

afterEach(() => {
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
