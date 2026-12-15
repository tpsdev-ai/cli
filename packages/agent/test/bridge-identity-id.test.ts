import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bridgePrincipalIds, configureBridgeIdentity } from "../src/lib/bridge-identity.js";

function scratch(): string {
  return mkdtempSync(join(tmpdir(), "agent-id-bridge-"));
}

for (const id of ["-a", "a-", "a--b"]) {
  test(`configureBridgeIdentity refuses ${JSON.stringify(id)}`, () => {
    const root = scratch();
    try {
      expect(() => configureBridgeIdentity(root, "openclaw", id)).toThrow(/^Invalid bridge principal id$/);
      expect(readdirSync(root)).not.toContain(".bridge-principals");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test("bridgePrincipalIds refuses a principal file whose id has a double hyphen", () => {
  const root = scratch();
  try {
    const dir = join(root, ".bridge-principals");
    mkdirSync(dir);
    writeFileSync(join(dir, "bad.json"), JSON.stringify({ id: "a--b" }));
    let message = "";
    try {
      bridgePrincipalIds(root);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toBe(`Invalid bridge principal configuration in ${join(dir, "bad.json")}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a hyphen-joined id is accepted and read back", () => {
  const root = scratch();
  try {
    expect(configureBridgeIdentity(root, "openclaw", "a-b")).toBe("a-b");
    expect(bridgePrincipalIds(root).has("a-b")).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
