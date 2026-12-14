/**
 * MailClient publishes rejected records into the same `dlq/` the CLI uses.
 * A record already there, or a same-named one with its reason, is never
 * replaced: the incoming record is published under another name and both
 * survive. Each case uses real files in one isolated mail root, with the real
 * CLI mail code and the real MailClient.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import * as ed from "@noble/ed25519";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { MailClient } from "../src/io/mail.js";
import { mailboxReplayStore } from "../src/lib/mailbox-policy.js";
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
}, 30_000);

test("(b) quarantinePending publishes beside a same-named pending record", async () => {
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
}, 30_000);

test("(c) deadLetter moves nothing while another process holds the mailbox lock", async () => {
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
