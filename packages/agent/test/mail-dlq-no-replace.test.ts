/**
 * These cases configure the CLI and MailClient with one mailbox, and use local
 * files, a loopback Flair stub and the platform process-token reader; they need
 * no external service. When a collision on the record's name is handled
 * successfully, the incoming record is published under a distinct name and both
 * records survive.
 */
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as ed from "@noble/ed25519";
import * as fs from "node:fs";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { MailClient } from "../src/io/mail.js";
import { hasCommittedMessageId, mailboxReplayStore } from "../src/lib/mailbox-policy.js";
import { mailLockPath, processStartToken } from "../src/lib/mail-lock.js";
import type { FlairClient } from "../src/lib/signEnvelope.js";
import { checkMessages, getInbox, sendMessage } from "../../cli/src/utils/mail.js";
import { buildSignedEnvelope, startStubFlair, writeKeyFile, type StubFlair } from "../../cli/test/helpers/stub-flair.js";

const SENDER = "agent-a";
const TO = "agent-b";
const UNKNOWN = "agent-x";
const SENDER_SEED = Buffer.alloc(32, 0x11);
const TO_SEED = Buffer.alloc(32, 0x22);
const UNKNOWN_SEED = Buffer.alloc(32, 0x33);

let root: string;
let mailDir: string;
let stub: StubFlair;
let savedEnv: Record<string, string | undefined>;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "mail-dlq-no-replace-"));
  mailDir = join(root, "mail");
  const keys = join(root, "keys");
  stub = startStubFlair({ [SENDER]: SENDER_SEED, [TO]: TO_SEED });
  writeKeyFile(keys, TO, TO_SEED);
  savedEnv = {};
  for (const k of ["HOME", "TPS_MAIL_DIR", "TPS_AGENT_ID", "FLAIR_URL", "FLAIR_KEY_PATH"]) savedEnv[k] = process.env[k];
  process.env.HOME = root;
  process.env.TPS_MAIL_DIR = mailDir;
  process.env.TPS_AGENT_ID = TO;
  process.env.FLAIR_URL = stub.url;
  process.env.FLAIR_KEY_PATH = join(keys, `${TO}.key`);
});

afterEach(() => {
  stub.stop();
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(root, { recursive: true, force: true });
});

function verifier(): FlairClient {
  return {
    async getAgent(name: string) {
      if (name === SENDER) return { publicKey: Buffer.from(ed.getPublicKey(new Uint8Array(SENDER_SEED))) };
      if (name === TO) return { publicKey: Buffer.from(ed.getPublicKey(new Uint8Array(TO_SEED))) };
      return null;
    },
  };
}

function dlqJson(dir: string): string[] {
  return readdirSync(dir).filter((name) => name.endsWith(".json")).sort();
}

/** A retryable record the CLI keeps in dlq/ during a Flair outage. */
async function cliOutageRecord(body: string, messageId: string): Promise<string> {
  const envelope = buildSignedEnvelope(SENDER, TO, body, { [SENDER]: SENDER_SEED }, { messageId });
  const { filePath } = sendMessage(TO, JSON.stringify(envelope), SENDER);
  const file = basename(filePath);
  process.env.FLAIR_URL = "http://127.0.0.1:1";
  await checkMessages(TO);
  process.env.FLAIR_URL = stub.url;
  return file;
}

test("(a) deadLetter publishes beside a retryable CLI dlq entry and the CLI still re-drives it", async () => {
  const file = await cliOutageRecord("original during outage", "original-a");
  const box = getInbox(TO);
  const originalRecord = readFileSync(join(box.dlq, file), "utf-8");
  const originalReason = readFileSync(join(box.dlq, `${file}.reason`), "utf-8");
  expect(originalReason).toContain("class: verify-unavailable");

  writeFileSync(join(box.fresh, file), "{}");
  const client = new MailClient(mailDir, undefined, TO, verifier());
  expect(await client.deliverNext()).toEqual({ status: "idle" });

  const names = dlqJson(box.dlq);
  expect(names).toHaveLength(2);
  expect(names).toContain(file);
  const moved = names.find((name) => name !== file);
  expect(moved).toBeDefined();
  expect(moved!.startsWith("new-")).toBe(true);
  expect(readFileSync(join(box.dlq, file), "utf-8")).toBe(originalRecord);
  expect(readFileSync(join(box.dlq, `${file}.reason`), "utf-8")).toBe(originalReason);
  expect(readFileSync(join(box.dlq, moved!), "utf-8")).toBe("{}");
  expect(readFileSync(join(box.dlq, `${moved!}.reason`), "utf-8")).toContain("class: invalid");
  expect(existsSync(join(box.fresh, file))).toBe(false);

  const delivered = (await checkMessages(TO)).filter((message) => message.body === "original during outage");
  expect(delivered).toHaveLength(1);
  expect(hasCommittedMessageId(box.root, "original-a")).toBe(true);
}, 30_000);

test("(b) quarantinePending publishes an incoming pending record beside a same-named record", async () => {
  const file = await cliOutageRecord("original during outage", "original-b");
  const box = getInbox(TO);
  const originalRecord = readFileSync(join(box.dlq, file), "utf-8");
  const originalReason = readFileSync(join(box.dlq, `${file}.reason`), "utf-8");

  writeFileSync(join(box.cur, file), "{}");
  mailboxReplayStore(box.root).beginPlacement("pending-b", file, join(box.cur, file));
  const client = new MailClient(mailDir, undefined, TO, verifier());
  expect(await client.deliverNext()).toMatchObject({ status: "deferred", reason: "pending-record-invalid" });

  const names = dlqJson(box.dlq);
  expect(names).toHaveLength(2);
  expect(names).toContain(file);
  const moved = names.find((name) => name !== file);
  expect(moved).toBeDefined();
  expect(moved!.startsWith("cur-")).toBe(true);
  expect(readFileSync(join(box.dlq, file), "utf-8")).toBe(originalRecord);
  expect(readFileSync(join(box.dlq, `${file}.reason`), "utf-8")).toBe(originalReason);
  expect(readFileSync(join(box.dlq, moved!), "utf-8")).toBe("{}");
  expect(readFileSync(join(box.dlq, `${moved!}.reason`), "utf-8")).toContain("pending-record-invalid");
  expect(existsSync(join(box.cur, file))).toBe(false);
  expect(mailboxReplayStore(box.root).placementState(file)).toBeNull();
  await checkMessages(TO);
  expect(hasCommittedMessageId(box.root, "original-b")).toBe(true);
}, 30_000);

test("(c) deadLetter moves nothing while a simulated foreign owner holds the mailbox lock", async () => {
  const box = getInbox(TO);
  const mailbox = realpathSync(join(mailDir, TO));
  const envelope = buildSignedEnvelope(UNKNOWN, TO, "blocked", { [UNKNOWN]: UNKNOWN_SEED }, { messageId: "blocked-c" });
  writeFileSync(join(box.fresh, "m1.json"), JSON.stringify({ from: UNKNOWN, body: JSON.stringify(envelope) }));

  const token = processStartToken(process.ppid);
  if (token === null) throw new Error("expected a process start token for the lock owner");
  const blocked: FlairClient = {
    async getAgent() {
      const lockDir = mailLockPath(mailbox);
      mkdirSync(lockDir, { recursive: true });
      writeFileSync(join(lockDir, "owner.json"), JSON.stringify({ pid: process.ppid, startToken: token }));
      return null;
    },
  };

  const client = new MailClient(mailDir, undefined, TO, blocked);
  expect(await client.deliverNext()).toEqual({ status: "idle" });
  expect(dlqJson(box.dlq)).toEqual([]);
  expect(existsSync(join(box.fresh, "m1.json"))).toBe(true);
}, 30_000);

/** Write a record from an unknown sender into `new/`; it fails verification. */
function plantUnknown(file: string, messageId: string): string {
  const box = getInbox(TO);
  const envelope = buildSignedEnvelope(UNKNOWN, TO, "reject", { [UNKNOWN]: UNKNOWN_SEED }, { messageId });
  const bytes = JSON.stringify({ from: UNKNOWN, body: JSON.stringify(envelope) });
  writeFileSync(join(box.fresh, file), bytes);
  return bytes;
}

test("(d) new/ aliased to dlq/ keeps the dlq entry and its reason", async () => {
  const box = getInbox(TO);
  rmSync(box.fresh, { recursive: true, force: true });
  symlinkSync(box.dlq, box.fresh, "dir");
  const bytes = plantUnknown("m1.json", "aliased-d");
  const reason = "class: unresolvable-principal\nkept reason\n";
  writeFileSync(join(box.dlq, "m1.json.reason"), reason);

  const client = new MailClient(mailDir, undefined, TO, verifier());
  await client.deliverNext();

  expect(readFileSync(join(box.dlq, "m1.json"), "utf-8")).toBe(bytes);
  expect(readFileSync(join(box.dlq, "m1.json.reason"), "utf-8")).toBe(reason);
  expect(dlqJson(box.dlq)).toEqual(["m1.json"]);
}, 30_000);

test("(e) a competing reason file wins the exclusive create and the record gets another name", async () => {
  const box = getInbox(TO);
  const bytes = plantUnknown("m1.json", "competing-e");
  const realOpen = fs.openSync;
  const realWrite = fs.writeFileSync;
  const competing = "competing reason bytes\n";
  let intercepted = false;
  const dlqPrefix = join(realpathSync(box.root), "dlq") + "/";
  const openSpy = spyOn(fs, "openSync").mockImplementation(((path: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => {
    if (!intercepted && String(path).endsWith(".reason") && String(path).startsWith(dlqPrefix)) {
      intercepted = true;
      realWrite(String(path), competing, { flag: "wx" });
    }
    return realOpen(path, flags, mode);
  }) as typeof fs.openSync);
  try {
    await new MailClient(mailDir, undefined, TO, verifier()).deliverNext();
  } finally { openSpy.mockRestore(); }

  expect(intercepted).toBe(true);
  expect(readFileSync(join(box.dlq, "m1.json.reason"), "utf-8")).toBe(competing);
  expect(existsSync(join(box.dlq, "m1.json"))).toBe(false);
  const names = dlqJson(box.dlq);
  expect(names).toHaveLength(1);
  expect(names[0].startsWith("new-")).toBe(true);
  expect(readFileSync(join(box.dlq, names[0]), "utf-8")).toBe(bytes);
  expect(readFileSync(join(box.dlq, `${names[0]}.reason`), "utf-8")).toContain("class: unresolvable-principal");
}, 30_000);

test("(f) a link collision keeps the occupant and the source, and withdraws the reason", async () => {
  const box = getInbox(TO);
  const bytes = plantUnknown("m1.json", "collision-f");
  const occupant = "occupant record\n";
  const realLink = fs.linkSync;
  const dlqPrefix = join(realpathSync(box.root), "dlq") + "/";
  let planted = false;
  const linkSpy = spyOn(fs, "linkSync").mockImplementation(((from: fs.PathLike, to: fs.PathLike) => {
    if (!planted && String(to).startsWith(dlqPrefix)) {
      planted = true;
      fs.writeFileSync(String(to), occupant);
    }
    return realLink(from, to);
  }) as typeof fs.linkSync);
  try {
    await new MailClient(mailDir, undefined, TO, verifier()).deliverNext();
  } finally { linkSpy.mockRestore(); }

  expect(planted).toBe(true);
  expect(readFileSync(join(box.dlq, "m1.json"), "utf-8")).toBe(occupant);
  expect(readFileSync(join(box.fresh, "m1.json"), "utf-8")).toBe(bytes);
  expect(existsSync(join(box.dlq, "m1.json.reason"))).toBe(false);
  expect(dlqJson(box.dlq)).toEqual(["m1.json"]);
}, 30_000);

test("(g) a failed source unlink withdraws the published entry; a retry publishes one", async () => {
  const box = getInbox(TO);
  const bytes = plantUnknown("m1.json", "unlink-g");
  const source = join(realpathSync(box.root), "new", "m1.json");
  const realUnlink = fs.unlinkSync;
  let failed = false;
  const unlinkSpy = spyOn(fs, "unlinkSync").mockImplementation(((path: fs.PathLike) => {
    if (!failed && String(path) === source) {
      failed = true;
      throw Object.assign(new Error("unlink failed"), { code: "EIO" });
    }
    return realUnlink(path);
  }) as typeof fs.unlinkSync);
  const client = new MailClient(mailDir, undefined, TO, verifier());
  try {
    await client.deliverNext();
  } finally { unlinkSpy.mockRestore(); }

  expect(failed).toBe(true);
  expect(readFileSync(source, "utf-8")).toBe(bytes);
  expect(dlqJson(box.dlq)).toEqual([]);

  await client.deliverNext();
  expect(dlqJson(box.dlq)).toEqual(["m1.json"]);
  expect(existsSync(source)).toBe(false);
}, 30_000);

test("(h) a record name too long for its reason name is published under a fresh name", async () => {
  const box = getInbox(TO);
  const file = `${"m".repeat(245)}.json`;
  const bytes = plantUnknown(file, "long-name-h");
  await new MailClient(mailDir, undefined, TO, verifier()).deliverNext();

  expect(existsSync(join(box.fresh, file))).toBe(false);
  const names = dlqJson(box.dlq);
  expect(names).toHaveLength(1);
  expect(names[0].startsWith("new-")).toBe(true);
  expect(readFileSync(join(box.dlq, names[0]), "utf-8")).toBe(bytes);
  expect(readFileSync(join(box.dlq, `${names[0]}.reason`), "utf-8")).toContain("class: unresolvable-principal");
}, 30_000);

test("(i) a 210-byte record name is kept", async () => {
  const box = getInbox(TO);
  const file = `${"k".repeat(205)}.json`;
  const bytes = plantUnknown(file, "kept-name-i");
  await new MailClient(mailDir, undefined, TO, verifier()).deliverNext();

  expect(existsSync(join(box.fresh, file))).toBe(false);
  expect(dlqJson(box.dlq)).toEqual([file]);
  expect(readFileSync(join(box.dlq, file), "utf-8")).toBe(bytes);
  expect(readFileSync(join(box.dlq, `${file}.reason`), "utf-8")).toContain("class: unresolvable-principal");
}, 30_000);

test("(j) a 211-byte multibyte record name is published under a fresh name", async () => {
  const box = getInbox(TO);
  const file = `界${"m".repeat(203)}.json`;
  expect(Buffer.byteLength(file)).toBe(211);
  const bytes = plantUnknown(file, "multibyte-j");
  await new MailClient(mailDir, undefined, TO, verifier()).deliverNext();

  expect(existsSync(join(box.fresh, file))).toBe(false);
  const names = dlqJson(box.dlq);
  expect(names).toHaveLength(1);
  expect(names[0].startsWith("new-")).toBe(true);
  expect(readFileSync(join(box.dlq, names[0]), "utf-8")).toBe(bytes);
  expect(readFileSync(join(box.dlq, `${names[0]}.reason`), "utf-8")).toContain("class: unresolvable-principal");
}, 30_000);

test("(k) a record-only occupant in dlq/ keeps the incoming record under a fresh name", async () => {
  const box = getInbox(TO);
  const file = "m1.json";
  const occupant = "occupant record\n";
  writeFileSync(join(box.dlq, file), occupant);
  const bytes = plantUnknown(file, "occupant-k");
  await new MailClient(mailDir, undefined, TO, verifier()).deliverNext();

  expect(readFileSync(join(box.dlq, file), "utf-8")).toBe(occupant);
  expect(existsSync(join(box.dlq, `${file}.reason`))).toBe(false);
  expect(existsSync(join(box.fresh, file))).toBe(false);
  const names = dlqJson(box.dlq).filter((name) => name !== file);
  expect(names).toHaveLength(1);
  expect(names[0].startsWith("new-")).toBe(true);
  expect(readFileSync(join(box.dlq, names[0]), "utf-8")).toBe(bytes);
  expect(readFileSync(join(box.dlq, `${names[0]}.reason`), "utf-8")).toContain("class: unresolvable-principal");
}, 30_000);

test("(l) a reason-only occupant in dlq/ keeps the incoming record under a fresh name", async () => {
  const box = getInbox(TO);
  const file = "m1.json";
  const occupantReason = "class: invalid\noccupant reason\n";
  writeFileSync(join(box.dlq, `${file}.reason`), occupantReason);
  const bytes = plantUnknown(file, "occupant-l");
  await new MailClient(mailDir, undefined, TO, verifier()).deliverNext();

  expect(readFileSync(join(box.dlq, `${file}.reason`), "utf-8")).toBe(occupantReason);
  expect(existsSync(join(box.dlq, file))).toBe(false);
  expect(existsSync(join(box.fresh, file))).toBe(false);
  const names = dlqJson(box.dlq);
  expect(names).toHaveLength(1);
  expect(names[0].startsWith("new-")).toBe(true);
  expect(readFileSync(join(box.dlq, names[0]), "utf-8")).toBe(bytes);
  expect(readFileSync(join(box.dlq, `${names[0]}.reason`), "utf-8")).toContain("class: unresolvable-principal");
}, 30_000);

test("(m) a pending link collision defers with a storage error under the mailbox lock", async () => {
  const box = getInbox(TO);
  const file = "m1.json";
  writeFileSync(join(box.cur, file), "{}");
  mailboxReplayStore(box.root).beginPlacement("pending-m", file, join(box.cur, file));
  const occupant = "occupant record\n";
  const ownerPath = join(mailLockPath(realpathSync(box.root)), "owner.json");
  const realLink = fs.linkSync;
  const dlqPrefix = join(realpathSync(box.root), "dlq") + "/";
  let planted = false;
  let lockPid: unknown;
  const linkSpy = spyOn(fs, "linkSync").mockImplementation(((from: fs.PathLike, to: fs.PathLike) => {
    if (!planted && String(to).startsWith(dlqPrefix)) {
      planted = true;
      lockPid = JSON.parse(readFileSync(ownerPath, "utf-8")).pid;
      fs.writeFileSync(String(to), occupant);
    }
    return realLink(from, to);
  }) as typeof fs.linkSync);
  let result: Awaited<ReturnType<MailClient["deliverNext"]>>;
  try {
    result = await new MailClient(mailDir, undefined, TO, verifier()).deliverNext();
  } finally { linkSpy.mockRestore(); }

  expect(planted).toBe(true);
  expect(lockPid).toBe(process.pid);
  expect(result).toEqual({ status: "deferred", reason: "storage-error", detail: expect.any(String), file });
  expect(readFileSync(join(box.dlq, file), "utf-8")).toBe(occupant);
  expect(readFileSync(join(box.cur, file), "utf-8")).toBe("{}");
  expect(mailboxReplayStore(box.root).placementState(file)).not.toBeNull();
  expect(existsSync(join(box.dlq, `${file}.reason`))).toBe(false);
}, 30_000);
