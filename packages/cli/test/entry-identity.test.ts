import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { spawn } from "node:child_process";

const bin = resolve(import.meta.dir, "../dist/bin/tps.js");

const CLI_TIMEOUT_MS = 10_000;
/** How long past the child's exit to keep draining output before settling anyway. */
const EXIT_DRAIN_MS = 500;

interface RunResult {
  status: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

/**
 * Run a command and settle on the CHILD's `exit` event, never on its output
 * pipes closing. A process the child leaves behind (detached, but still
 * holding the inherited stdout/stderr descriptors) keeps `close` from ever
 * firing, which stalls a synchronous spawn past its own timeout. `exit` fires
 * when the direct child ends; output is drained for a bounded window after
 * that, then the call returns.
 *
 * The timeout sends SIGKILL, so a child that ignores SIGTERM cannot hold the
 * call either.
 */
function run(command: string, args: string[], env: NodeJS.ProcessEnv): Promise<RunResult> {
  return new Promise((resolveRun, reject) => {
    const child = spawn(command, args, { env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let settled = false;
    let sawExit = false;
    let exitStatus: number | null = null;
    let exitSignal: NodeJS.Signals | null = null;
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    let drainTimer: ReturnType<typeof setTimeout> | undefined;

    const settle = (result: RunResult) => {
      if (settled) return;
      settled = true;
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (drainTimer) clearTimeout(drainTimer);
      child.stdout.destroy();
      child.stderr.destroy();
      resolveRun(result);
    };

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.on("data", (chunk: string) => { stderr += chunk; });

    timeoutTimer = setTimeout(() => {
      if (settled) return;
      child.kill("SIGKILL");
      settled = true;
      reject(new Error(`command did not exit within ${CLI_TIMEOUT_MS}ms: ${command} ${args.join(" ")}`));
    }, CLI_TIMEOUT_MS);

    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      if (timeoutTimer) clearTimeout(timeoutTimer);
      reject(error);
    });

    // `close` follows the pipes; use it only inside the bounded drain window.
    child.on("close", () => {
      if (sawExit) settle({ status: exitStatus, signal: exitSignal, stdout, stderr });
    });

    child.on("exit", (status, signal) => {
      if (settled) return;
      sawExit = true;
      exitStatus = status;
      exitSignal = signal;
      drainTimer = setTimeout(() => settle({ status, signal, stdout, stderr }), EXIT_DRAIN_MS);
    });
  });
}

describe("CLI identity boundary", () => {
  for (const [route, label] of [[['tui'], 'TUI agent id'], [['ui'], 'TUI agent id'], [['office', 'health', '--once'], 'office health viewer id']] as const) {
    test(`${route.join(" ")} refuses with no id`, async () => {
      const home = mkdtempSync(join(tmpdir(), "entry-identity-"));
      try {
        const env = { ...process.env, HOME: home };
        delete env.TPS_AGENT_ID;
        const result = await run(process.execPath.endsWith("bun") ? "bun" : "node", [bin, ...route], env);
        expect(result.status).toBe(1);
        expect(result.stderr).toContain(`no ${label}`);
      } finally { rmSync(home, { recursive: true, force: true }); }
    });
  }
  for (const route of [['tui'], ['office', 'health', '--once']]) {
    for (const flags of [[], ['--agent', 'explicit-agent'], ['--id', 'explicit-id']]) {
      test(`${route.join(" ")} resolves ${flags.join(" ") || "TPS_AGENT_ID"}`, async () => {
        const home = mkdtempSync(join(tmpdir(), "entry-configured-"));
        try {
          const loader = join(home, "loader.mjs");
          const register = join(home, "register.mjs");
          const handler = join(home, "handler.mjs");
          writeFileSync(register, 'import { register } from "node:module"; register(new URL("./loader.mjs", import.meta.url));');
          writeFileSync(loader, `export async function resolve(specifier, context, next) {
            if (context.parentURL?.endsWith("/dist/bin/tps.js") && ["../src/commands/tui.js", "../src/commands/office-health.js", "ink"].includes(specifier))
              return { url: new URL("./handler.mjs", import.meta.url).href, shortCircuit: true };
            return next(specifier, context);
          }`);
          writeFileSync(handler, 'export function TuiApp() {}\nexport function render(element) { console.log(element.props.agentId); }\nexport async function runOfficeHealth(args) { console.log(args.viewerId); }');
          const result = await run("node", ["--import", register, bin, ...route, ...flags], { ...process.env, HOME: home, TPS_AGENT_ID: "configured-agent" });
          expect(result.status).toBe(0);
          expect(result.stdout.trim()).toBe(flags[1] ?? "configured-agent");
        } finally { rmSync(home, { recursive: true, force: true }); }
      });
    }
  }
});
