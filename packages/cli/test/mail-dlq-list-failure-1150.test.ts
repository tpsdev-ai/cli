/**
 * cli#1150: when `mail check` cannot list dlq/, it reports that once and keeps
 * going: new/ is still promoted, the cur/ lease sweep runs, and automatic GC
 * waits for a later check.
 */
import { createPatchShared } from "./helpers/patch-shared.js";
const patchShared = createPatchShared();
import { afterEach, beforeEach, expect, spyOn, test, mock } from "bun:test";
import * as fs from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { FlairClient } from "../src/utils/flair-client.js";
import { checkMessages, getInbox, LEASE_TIMEOUT_MS, sendMessage } from "../src/utils/mail.js";
import { buildSignedEnvelope, pubkeyFromSeed } from "./helpers/stub-flair.js";

const seed = Buffer.alloc(32, 1);
const OWNER = "agent-a";
const SENDER = "agent-b";
const OLD_AGE_MS = 49 * 60 * 60 * 1000;

let root: string;
let oldMail: string | undefined;
const verifierState = { value: undefined as unknown as ReturnType<typeof spyOn> };

beforeEach(() => {
  root = fs.mkdtempSync(join(tmpdir(), "dlq-list-"));
  oldMail = process.env.TPS_MAIL_DIR;
  process.env.TPS_MAIL_DIR = root;
  patchShared(verifierState, "value", spyOn(FlairClient.prototype, "getAgentForVerification").mockResolvedValue({ id: SENDER, name: SENDER, publicKey: pubkeyFromSeed(seed).toString("base64") }));
});
afterEach(() => {
  mock.restore();
});
afterEach(() => {
  if (oldMail === undefined) delete process.env.TPS_MAIL_DIR; else process.env.TPS_MAIL_DIR = oldMail;
  fs.rmSync(root, { recursive: true, force: true });
});

function send(body: string): void {
  sendMessage(OWNER, JSON.stringify(buildSignedEnvelope(SENDER, OWNER, body, { [SENDER]: seed })), SENDER);
}

function curFileFor(curDir: string, body: string): string {
  const file = fs.readdirSync(curDir).find((name) => {
    if (!name.endsWith(".json")) return false;
    try { return JSON.parse(fs.readFileSync(join(curDir, name), "utf8")).body === body; } catch { return false; }
  });
  if (!file) throw new Error("no cur/ record for the seeded body");
  return join(curDir, file);
}

function ageAckedForGc(curDir: string, body: string): void {
  const path = curFileFor(curDir, body);
  const record = JSON.parse(fs.readFileSync(path, "utf8"));
  const old = new Date(Date.now() - OLD_AGE_MS).toISOString();
  delete record.checkedOutAt;
  delete record.checkedOutBy;
  fs.writeFileSync(path, JSON.stringify({ ...record, read: true, ackedAt: old, timestamp: old, receivedAt: old }));
}

function ageLease(curDir: string, body: string): void {
  const path = curFileFor(curDir, body);
  const record = JSON.parse(fs.readFileSync(path, "utf8"));
  fs.writeFileSync(path, JSON.stringify({ ...record, checkedOutAt: new Date(Date.now() - LEASE_TIMEOUT_MS - 60_000).toISOString() }));
}

/** Both records are promoted by one check, then aged: one for GC, one past its lease. */
async function seedFixture(): Promise<void> {
  send("acked-old");
  send("lease-expired");
  const delivered = await checkMessages(OWNER);
  expect(delivered.map((m) => m.body).sort()).toEqual(["acked-old", "lease-expired"]);
  const inbox = getInbox(OWNER);
  ageAckedForGc(inbox.cur, "acked-old");
  ageLease(inbox.cur, "lease-expired");
  send("fresh-one");
}

test("checkMessages reports an unlistable dlq/ and still promotes new/, sweeps cur/, and skips GC", async () => {
  await seedFixture();
  const inbox = getInbox(OWNER);
  const ackedPath = curFileFor(inbox.cur, "acked-old");
  // A regular file where the dlq/ directory belongs: readdirSync throws ENOTDIR,
  // which fails for every uid (unlike a mode change). getInbox() re-creates the
  // mailbox directories on each check, so tolerate its mkdir of that one path;
  // the listing itself is the real filesystem call.
  fs.rmSync(inbox.dlq, { recursive: true });
  fs.writeFileSync(inbox.dlq, "not a directory");
  const mkdir = fs.mkdirSync;
  spyOn(fs, "mkdirSync").mockImplementation((...args: Parameters<typeof mkdir>) => {
    if (String(args[0]) === inbox.dlq) return undefined as unknown as ReturnType<typeof mkdir>;
    return mkdir(...args);
  });
  const stderr = spyOn(console, "error").mockImplementation(() => {});

  const delivered = await checkMessages(OWNER);

  // Step 1 promoted the new/ message and returned it.
  expect(delivered.map((m) => m.body).sort()).toEqual(["fresh-one", "lease-expired"]);
  expect(fs.existsSync(curFileFor(inbox.cur, "fresh-one"))).toBe(true);
  expect(fs.readdirSync(inbox.fresh).filter((f) => f.endsWith(".json"))).toEqual([]);
  // Step 3 ran: the cur/ record past its lease is re-presented.
  expect(delivered.find((m) => m.body === "lease-expired")!.redelivered?.reason).toBe("lease-expired");
  // No automatic GC: the acknowledged record old enough for GC is still there.
  expect(fs.existsSync(ackedPath)).toBe(true);
  // Exactly one diagnostic line, naming dlq/, as one physical line.
  expect(stderr.mock.calls).toHaveLength(1);
  expect(stderr.mock.calls[0]).toHaveLength(1);
  const line = String(stderr.mock.calls[0]![0]);
  expect(line).toContain("[mail] could not list dlq/ for re-drive:");
  expect(line).toContain("ENOTDIR");
  expect(line.includes("\r")).toBe(false);
  expect(line.includes("\n")).toBe(false);
});

test("the same check with a listable dlq/ runs automatic GC", async () => {
  await seedFixture();
  const inbox = getInbox(OWNER);
  const ackedPath = curFileFor(inbox.cur, "acked-old");
  const stderr = spyOn(console, "error").mockImplementation(() => {});

  const delivered = await checkMessages(OWNER);

  expect(delivered.map((m) => m.body).sort()).toEqual(["fresh-one", "lease-expired"]);
  expect(fs.existsSync(ackedPath)).toBe(false);
  expect(stderr.mock.calls).toHaveLength(0);
});
