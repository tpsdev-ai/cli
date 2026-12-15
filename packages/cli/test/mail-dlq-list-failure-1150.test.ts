/**
 * cli#1150: a re-drive directory-read failure after the inbox is set up is
 * reported once and the check keeps going: new/ is still promoted, the cur/
 * lease sweep runs, and automatic GC is skipped for that check.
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
  // The mailbox root carries repeated CR and LF so the diagnostic's escaping is
  // exercised at its own call site.
  root = fs.mkdtempSync(join(tmpdir(), "dlq-list-\r\r\n\r\n"));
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

/** Replace readdirSync for one directory; every other path uses the real call. */
function stubReaddir(match: string, replacement: () => unknown): void {
  const readdir = fs.readdirSync;
  spyOn(fs, "readdirSync").mockImplementation(((...args: Parameters<typeof readdir>) => {
    if (String(args[0]) === match) return replacement();
    return (readdir as (...a: Parameters<typeof readdir>) => unknown)(...args);
  }) as typeof readdir);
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

test("checkMessages reports a re-drive listing failure, keeps the check going, and resumes GC on the next check", async () => {
  await seedFixture();
  const inbox = getInbox(OWNER);
  const ackedPath = curFileFor(inbox.cur, "acked-old");

  // Swap dlq/ for a regular file while the first fresh message is verified:
  // every mailbox directory already exists at this point, so the real inbox
  // setup ran before the listing failed.
  const verifier = verifierState.value;
  let swapped = false;
  verifier.mockImplementation((async () => {
    if (!swapped) {
      swapped = true;
      fs.rmSync(inbox.dlq, { recursive: true });
      fs.writeFileSync(inbox.dlq, "not a directory");
    }
    return { id: SENDER, name: SENDER, publicKey: pubkeyFromSeed(seed).toString("base64") };
  }) as never);

  // The diagnostic restores the directory, so the rest of the check sees a
  // normal dlq/.
  let restored = false;
  const stderr = spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    if (!restored && String(args[0]).startsWith("[mail] could not list dlq/ for re-drive:")) {
      restored = true;
      fs.rmSync(inbox.dlq, { force: true });
      fs.mkdirSync(inbox.dlq);
    }
  });

  const delivered = await checkMessages(OWNER);

  // Step 1 promoted the new/ message and returned it.
  expect(delivered.map((m) => m.body).sort()).toEqual(["fresh-one", "lease-expired"]);
  expect(fs.existsSync(curFileFor(inbox.cur, "fresh-one"))).toBe(true);
  expect(fs.readdirSync(inbox.fresh).filter((f) => f.endsWith(".json"))).toEqual([]);
  // Step 3 ran: the cur/ record past its lease is re-presented.
  expect(delivered.find((m) => m.body === "lease-expired")!.redelivered?.reason).toBe("lease-expired");
  // No automatic GC: the acknowledged record old enough for GC is still there.
  expect(fs.existsSync(ackedPath)).toBe(true);
  // Exactly one diagnostic line, naming the escaped dlq/ path, as one physical line.
  expect(stderr.mock.calls).toHaveLength(1);
  expect(stderr.mock.calls[0]).toHaveLength(1);
  const line = String(stderr.mock.calls[0]![0]);
  expect(line).toContain("[mail] could not list dlq/ for re-drive:");
  expect(line).toContain("ENOTDIR");
  expect(line).toContain(inbox.dlq.replace(/\r/g, "\\r").replace(/\n/g, "\\n"));
  expect(line.includes("\r")).toBe(false);
  expect(line.includes("\n")).toBe(false);

  // A later check on the SAME mailbox with a listable dlq/ resumes GC.
  await checkMessages(OWNER);
  expect(fs.existsSync(ackedPath)).toBe(false);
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

test("a throwing Dirent.isFile() after a successful dlq/ read rejects the check", async () => {
  const inbox = getInbox(OWNER);
  stubReaddir(inbox.dlq, () => [{ name: "entry.json", isFile() { throw new Error("post-read boom"); } }]);
  await expect(checkMessages(OWNER)).rejects.toThrow("post-read boom");
});

test("a new/ listing failure during fresh promotion rejects the check", async () => {
  const inbox = getInbox(OWNER);
  stubReaddir(inbox.fresh, () => { throw new Error("EACCES: not permitted, scandir new"); });
  await expect(checkMessages(OWNER)).rejects.toThrow("EACCES");
});

test("a cur/ listing failure during the lease sweep rejects the check", async () => {
  const inbox = getInbox(OWNER);
  spyOn(console, "warn").mockImplementation(() => {});
  stubReaddir(inbox.cur, () => { throw new Error("EACCES: not permitted, scandir cur"); });
  await expect(checkMessages(OWNER)).rejects.toThrow("EACCES");
});
