import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SCRIPTS = [
  ["root copy", join(import.meta.dir, "../../../scripts/deploy-bot.ts")],
  ["package copy", join(import.meta.dir, "../scripts/deploy-bot.ts")],
] as const;

for (const [label, script] of SCRIPTS) {
  test(`deploy-bot ${label} keeps a rejected env id on one stderr line`, () => {
    const home = mkdtempSync(join(tmpdir(), "deploy-bot-id-"));
    try {
      const result = spawnSync(process.execPath, [script], {
        env: { ...process.env, HOME: home, DEPLOY_BOT_AGENT: "a\nb\rc" },
        encoding: "utf8",
        timeout: 20000,
      });
      expect(result.status).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toBe("Invalid agent id from DEPLOY_BOT_AGENT: a\\nb\\rc\n");
      expect(existsSync(join(home, ".tps", "mail"))).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test(`deploy-bot ${label} names the identity file of a rejected id`, () => {
    const home = mkdtempSync(join(tmpdir(), "deploy-bot-id-"));
    try {
      const identityFile = join(home, ".tps", "identity", "agent.json");
      mkdirSync(join(home, ".tps", "identity"), { recursive: true });
      writeFileSync(identityFile, JSON.stringify({ id: "a--b" }));
      const env = { ...process.env, HOME: home, DEPLOY_BOT_HOST_AGENT: "host-a" };
      delete env.DEPLOY_BOT_AGENT;
      const result = spawnSync(process.execPath, [script], {
        env,
        encoding: "utf8",
        timeout: 20000,
      });
      expect(result.status).toBe(1);
      expect(result.stderr).toBe(`Invalid agent id from ${identityFile}: a--b\n`);
      expect(existsSync(join(home, ".tps", "mail"))).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
}
