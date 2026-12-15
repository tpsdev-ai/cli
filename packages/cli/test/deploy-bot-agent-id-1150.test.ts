import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SCRIPTS = [
  ["root copy", join(import.meta.dir, "../../../scripts/deploy-bot.ts")],
  ["package copy", join(import.meta.dir, "../scripts/deploy-bot.ts")],
] as const;

for (const [label, script] of SCRIPTS) {
  test(`deploy-bot ${label} refuses an invalid agent id before creating mail paths`, () => {
    const home = mkdtempSync(join(tmpdir(), "deploy-bot-id-"));
    try {
      const result = spawnSync(process.execPath, [script], {
        env: { ...process.env, HOME: home, DEPLOY_BOT_AGENT: "a--b" },
        encoding: "utf8",
        timeout: 20000,
      });
      expect(result.status).toBe(1);
      const lines = result.stderr.trim().split("\n");
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("DEPLOY_BOT_AGENT");
      expect(existsSync(join(home, ".tps", "mail"))).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
}
