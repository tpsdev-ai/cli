import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bridgePrincipalIds, configureBridgeIdentity } from "../src/lib/bridge-identity.js";

// Bridge principal files keep their own rule (cli#1166 review). The released v0.10.0 bridge accepts
// `--bridge-agent-id a--b` and writes `.bridge-principals/a--b.json`. If the reader refused that record, one such file
// would fail every principal lookup and block verified mail from every sender; if registration refused the id,
// restarting the bridge could no longer rewrite a damaged record. Tightening either waits on cli#1171.

function scratch(): string {
  return mkdtempSync(join(tmpdir(), "agent-id-bridge-"));
}

function withoutBridgeEnv(fn: () => void): void {
  const saved = process.env.TPS_BRIDGE_AGENT_ID;
  delete process.env.TPS_BRIDGE_AGENT_ID;
  try {
    fn();
  } finally {
    if (saved === undefined) delete process.env.TPS_BRIDGE_AGENT_ID;
    else process.env.TPS_BRIDGE_AGENT_ID = saved;
  }
}

test("a principal file the v0.10.0 bridge could write (a--b) is read with the others", () => {
  const root = scratch();
  try {
    withoutBridgeEnv(() => {
      const dir = join(root, ".bridge-principals");
      mkdirSync(dir);
      writeFileSync(join(dir, "a--b.json"), JSON.stringify({ id: "a--b" }));
      writeFileSync(join(dir, "a-b.json"), JSON.stringify({ id: "a-b" }));
      expect([...bridgePrincipalIds(root)].sort()).toEqual([
        "a--b",
        "a-b",
        "discord-bridge",
        "openclaw-bridge",
        "stdio-bridge",
      ]);
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("registering a--b again rewrites a damaged record, and the lookup reads it", () => {
  const root = scratch();
  try {
    withoutBridgeEnv(() => {
      const dir = join(root, ".bridge-principals");
      mkdirSync(dir);
      writeFileSync(join(dir, "a--b.json"), "{");
      expect(() => bridgePrincipalIds(root)).toThrow(/^Invalid bridge principal configuration in /);
      expect(configureBridgeIdentity(root, "stdio", "a--b")).toBe("a--b");
      expect(JSON.parse(readFileSync(join(dir, "a--b.json"), "utf8"))).toEqual({ id: "a--b" });
      expect(bridgePrincipalIds(root).has("a--b")).toBe(true);
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a principal file whose id breaks the bridge rule is refused, naming the file", () => {
  const root = scratch();
  try {
    withoutBridgeEnv(() => {
      const dir = join(root, ".bridge-principals");
      mkdirSync(dir);
      writeFileSync(join(dir, "bad.json"), JSON.stringify({ id: "a b" }));
      let message = "";
      try {
        bridgePrincipalIds(root);
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toBe(`Invalid bridge principal configuration in ${join(dir, "bad.json")}`);
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
