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

  test(`deploy-bot ${label} escapes every control character of a rejected env id`, () => {
    const home = mkdtempSync(join(tmpdir(), "deploy-bot-id-"));
    try {
      const result = spawnSync(process.execPath, [script], {
        env: { ...process.env, HOME: home, DEPLOY_BOT_AGENT: "a\u001b[1A\u001b[2K\u0007\u0085\u007f b" },
        encoding: "utf8",
        timeout: 20000,
      });
      expect(result.status).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toBe(
        "Invalid agent id from DEPLOY_BOT_AGENT: a\\u{1b}[1A\\u{1b}[2K\\u{7}\\u{85}\\u{7f}\\u{2028}b\n",
      );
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

  test(`deploy-bot ${label} keeps a rejected identity-file id on one stderr line, path included`, () => {
    // CR and LF in the HOME directory name put them in the identity file path.
    const home = mkdtempSync(join(tmpdir(), "deploy-bot-id-\r\n-"));
    try {
      const identityFile = join(home, ".tps", "identity", "agent.json");
      mkdirSync(join(home, ".tps", "identity"), { recursive: true });
      writeFileSync(identityFile, JSON.stringify({ id: "a\nb\rc" }));
      const env = { ...process.env, HOME: home, DEPLOY_BOT_HOST_AGENT: "host-a" };
      delete env.DEPLOY_BOT_AGENT;
      const result = spawnSync(process.execPath, [script], {
        env,
        encoding: "utf8",
        timeout: 20000,
      });
      const escapedFile = identityFile.replace(/\r/g, "\\r").replace(/\n/g, "\\n");
      expect(escapedFile).not.toBe(identityFile);
      expect(result.status).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toBe(`Invalid agent id from ${escapedFile}: a\\nb\\rc\n`);
      expect(existsSync(join(home, ".tps", "mail"))).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test(`deploy-bot ${label} escapes the complete control set in a rejected identity-file id and its path`, () => {
    // Every C0 and C1 control character, DEL, U+2028 and U+2029, listed here rather than derived from the
    // script's ranges. A directory name cannot hold NUL, so the path carries the same set without it.
    const controls = [
      ...Array.from({ length: 0x20 }, (_, i) => i),
      ...Array.from({ length: 0x21 }, (_, i) => 0x7f + i),
      0x2028,
      0x2029,
    ];
    const pathControls = controls.filter((code) => code !== 0);
    const text = (codes: number[]) => codes.map((code) => String.fromCodePoint(code)).join("");
    const escapeOne = (code: number) =>
      code === 0x0d ? "\\r" : code === 0x0a ? "\\n" : `\\u{${code.toString(16)}}`;
    const home = mkdtempSync(join(tmpdir(), `deploy-bot-id-${text(pathControls)}-`));
    try {
      const identityFile = join(home, ".tps", "identity", "agent.json");
      mkdirSync(join(home, ".tps", "identity"), { recursive: true });
      writeFileSync(identityFile, JSON.stringify({ id: `a${text(controls)}b` }));
      const env = { ...process.env, HOME: home, DEPLOY_BOT_HOST_AGENT: "host-a" };
      delete env.DEPLOY_BOT_AGENT;
      const result = spawnSync(process.execPath, [script], {
        env,
        encoding: "utf8",
        timeout: 20000,
      });
      const escapedFile = Array.from(identityFile, (ch) => {
        const code = ch.codePointAt(0) ?? 0;
        return pathControls.includes(code) ? escapeOne(code) : ch;
      }).join("");
      expect(escapedFile).not.toBe(identityFile);
      expect(result.status).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toBe(`Invalid agent id from ${escapedFile}: a${controls.map(escapeOne).join("")}b\n`);
      expect(existsSync(join(home, ".tps", "mail"))).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test(`deploy-bot ${label} accepts a valid id from the identity file`, () => {
    const home = mkdtempSync(join(tmpdir(), "deploy-bot-id-"));
    try {
      mkdirSync(join(home, ".tps", "identity"), { recursive: true });
      writeFileSync(join(home, ".tps", "identity", "agent.json"), JSON.stringify({ id: "a-b" }));
      const env = { ...process.env, HOME: home, DEPLOY_BOT_HOST_AGENT: "host-a" };
      delete env.DEPLOY_BOT_AGENT;
      // Importing runs the id check; the polling loop starts only when the script is the entry point.
      const result = spawnSync(
        process.execPath,
        ["-e", `await import(${JSON.stringify(script)}); console.log("deploy-bot-imported");`],
        { env, encoding: "utf8", timeout: 20000 },
      );
      expect(result.status).toBe(0);
      expect(result.stdout).toBe("deploy-bot-imported\n");
      expect(result.stderr).toBe("");
      expect(existsSync(join(home, ".tps", "mail"))).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test(`deploy-bot ${label} rejects an invalid identity-file id when imported`, () => {
    const home = mkdtempSync(join(tmpdir(), "deploy-bot-id-"));
    try {
      const identityFile = join(home, ".tps", "identity", "agent.json");
      mkdirSync(join(home, ".tps", "identity"), { recursive: true });
      writeFileSync(identityFile, JSON.stringify({ id: "a--b" }));
      const env = { ...process.env, HOME: home, DEPLOY_BOT_HOST_AGENT: "host-a" };
      delete env.DEPLOY_BOT_AGENT;
      // Importing runs the id check, so an invalid id stops the import before the marker prints.
      const result = spawnSync(
        process.execPath,
        ["-e", `await import(${JSON.stringify(script)}); console.log("deploy-bot-imported");`],
        { env, encoding: "utf8", timeout: 20000 },
      );
      expect(result.status).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toBe(`Invalid agent id from ${identityFile}: a--b\n`);
      expect(existsSync(join(home, ".tps", "mail"))).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
}
