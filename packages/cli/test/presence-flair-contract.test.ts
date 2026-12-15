import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runOfficeStatus } from "../src/commands/office-status.js";
import { readPresence } from "../src/utils/presence-read.js";
import { flairTarget } from "./helpers/scratch-flair.js";
import { createPatchShared } from "./helpers/patch-shared.js";
import { pubkeyFromSeed, requestSigner } from "./helpers/stub-flair.js";

const patchShared = createPatchShared();

test.skipIf(process.env.TPS_TEST_REAL_FLAIR !== "1")("real Flair serves a capped task to a signed reader", async () => {
  const { baseUrl: flairUrl, opsUrl, admin } = flairTarget();
  const id = `presence-contract-${randomUUID()}`;
  const seed = Buffer.alloc(32, 0x6b);
  // The production scheme: real Flair 0.58.0 matches `TPS-Ed25519` case-sensitively.
  const sign = requestSigner(id, seed);
  const operation = (body: unknown) => fetch(opsUrl, {
    method: "POST",
    headers: { Authorization: `Basic ${Buffer.from(admin).toString("base64")}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const task = "x".repeat(199) + " ";
  try {
    const inserted = await operation({
      operation: "insert", database: "flair", table: "Agent",
      records: [{ id, name: id, publicKey: pubkeyFromSeed(seed).toString("base64"), createdAt: new Date().toISOString() }],
    });
    expect(inserted.ok).toBe(true);
    const now = Date.now();
    const stored = await operation({
      operation: "insert", database: "flair", table: "Presence",
      records: [{ agentId: id, lastHeartbeatAt: now, activity: "coding", activityUpdatedAt: now, currentTask: `  ${task}tail  ` }],
    });
    expect(stored.ok).toBe(true);
    const read = await readPresence({ flairUrl, sign });
    expect(read.status).toBe("ok");
    if (read.status === "ok") expect(read.agents.find((agent) => agent.id === id)?.currentTask).toBe(task);
  } finally {
    for (const table of ["Presence", "Agent"]) {
      const deleted = await operation({ operation: "delete", database: "flair", table, hash_values: [id] });
      expect(deleted.ok).toBe(true);
    }
  }
}, 30_000);

test.skipIf(process.env.TPS_TEST_REAL_FLAIR !== "1")("real Flair rejects an invalid Bearer token on GET /Presence", async () => {
  const response = await fetch(`${flairTarget().baseUrl}/Presence`, {
    headers: { Authorization: "Bearer not-a-credential" },
  });
  expect(response.status).toBe(401);
  expect(await response.json()).toEqual({ error: "invalid token" });
});

test.skipIf(process.env.TPS_TEST_REAL_FLAIR !== "1")("real Flair serves an office-board Agent record in text and JSON output", async () => {
  const { baseUrl: flairUrl, opsUrl, admin } = flairTarget();
  const id = `office-board-${randomUUID()}`;
  const freshId = `office-fresh-${randomUUID()}`;
  const staleId = `office-stale-${randomUUID()}`;
  const seed = Buffer.alloc(32, 0x6d);
  const freshSeed = Buffer.alloc(32, 0x6e);
  const staleSeed = Buffer.alloc(32, 0x6f);
  const root = mkdtempSync(join(tmpdir(), "office-board-real-flair-"));
  const keyPath = join(root, `${id}.key`);
  const operation = (body: unknown) => fetch(opsUrl, {
    method: "POST",
    headers: { Authorization: `Basic ${Buffer.from(admin).toString("base64")}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const lines: string[] = [];
  const restoreLog = patchShared(console, "log", (...args: unknown[]) => { lines.push(args.join(" ")); });
  const restoreExit = patchShared(process, "exit", ((code?: number) => { throw new Error(`exit:${code ?? 0}`); }) as typeof process.exit);
  const task = "needs approval";
  try {
    const inserted = await operation({
      operation: "insert", database: "flair", table: "Agent",
      records: [[id, seed], [freshId, freshSeed], [staleId, staleSeed]].map(([agentId, agentSeed]) => ({
        id: agentId, name: agentId, publicKey: pubkeyFromSeed(agentSeed as Buffer).toString("base64"), createdAt: new Date().toISOString(),
      })),
    });
    expect(inserted.ok).toBe(true);
    writeFileSync(keyPath, seed);

    // The pinned scratch Flair refuses a `waiting` heartbeat POST but serves a
    // stored string activity on GET, so both rows are seeded by operator insert.
    const now = Date.now();
    const stored = await operation({
      operation: "insert", database: "flair", table: "Presence",
      records: [
        { agentId: freshId, lastHeartbeatAt: now, activity: "waiting", activityUpdatedAt: now, currentTask: task },
        { agentId: staleId, lastHeartbeatAt: now, activity: "waiting", activityUpdatedAt: now - 20 * 60_000 },
      ],
    });
    expect(stored.ok).toBe(true);

    // The signed read serves both stored rows with Flair's derived freshness.
    const read = await readPresence({ flairUrl, sign: requestSigner(id, seed) });
    expect(read.status).toBe("ok");
    if (read.status === "ok") {
      const fresh = read.agents.find((agent) => agent.id === freshId);
      expect(fresh?.activity).toBe("waiting");
      expect(fresh?.activityFresh).toBe(true);
      expect(fresh?.currentTask).toBe(task);
      const stale = read.agents.find((agent) => agent.id === staleId);
      expect(stale?.activity).toBe("idle");
      expect(stale?.lastActivity).toBe("waiting");
      expect(stale?.activityFresh).toBe(false);
      expect(stale?.currentTask).toBeNull();
    }

    await runOfficeStatus({ flairUrl, agentId: id, keyPath, noColor: true });
    const board = lines.join("\n");
    expect(board).toContain(id);
    const ids = [id, freshId, staleId];
    const rows = board
      .split("\n")
      .filter((line) => /^(?:WAITING|[●◐○·?]) /.test(line))
      .filter((line) => ids.some((agentId) => line.includes(agentId)));
    expect(rows).toHaveLength(ids.length);
    const freshRow = rows.find((line) => line.includes(freshId)) ?? "";
    expect(rows[0]).toBe(freshRow);
    expect(freshRow.startsWith("WAITING ")).toBe(true);
    expect(freshRow).toContain(task);
    const staleRow = rows.find((line) => line.includes(staleId)) ?? "";
    expect(staleRow).toContain("was: waiting");
    expect(staleRow).not.toContain("WAITING");

    lines.length = 0;
    await runOfficeStatus({ flairUrl, agentId: id, keyPath, noColor: true, json: true });
    const json = JSON.parse(lines.join("\n"));
    expect(json.agents.map((agent: { id: string }) => agent.id)).toContain(id);
    const jsonAgents = json.agents.filter((agent: { id: string }) => ids.includes(agent.id));
    expect(jsonAgents).toHaveLength(ids.length);
    expect(jsonAgents[0]).toMatchObject({ id: freshId, waiting: true, doing: task });
    expect(jsonAgents.find((agent: { id: string }) => agent.id === staleId)).toMatchObject({ waiting: false, doing: "was: waiting" });
    expect(jsonAgents.find((agent: { id: string }) => agent.id === id)).toMatchObject({ waiting: false });
  } finally {
    restoreLog();
    restoreExit();
    await operation({ operation: "delete", database: "flair", table: "Presence", hash_values: [freshId, staleId] });
    await operation({ operation: "delete", database: "flair", table: "Agent", hash_values: [id, freshId, staleId] });
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);
