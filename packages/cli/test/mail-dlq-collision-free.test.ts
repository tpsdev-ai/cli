/**
 * An incoming move into dlq/ never replaces an existing record or its reason.
 * Four fixtures, each with real files in an isolated mail root.
 */
import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { hasCommittedMessageId, mailboxReplayStore } from "@tpsdev-ai/agent";
import { checkMessages, getInbox, nackMessage, promote, recoverPromoted, sendMessage } from "../src/utils/mail.js";
import { buildSignedEnvelope, startStubFlair, writeKeyFile, type StubFlair } from "./helpers/stub-flair.js";

const SENDER_SEED = Buffer.alloc(32, 0x11);
const RECIPIENT_SEED = Buffer.alloc(32, 0x22);
const SEEDS = { "agent-a": SENDER_SEED, "agent-b": RECIPIENT_SEED };
const FROM = "agent-a";
const TO = "agent-b";

let root: string;
let stub: StubFlair;
let savedEnv: Record<string, string | undefined>;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "dlq-collision-"));
  const keys = join(root, "keys");
  stub = startStubFlair(SEEDS);
  writeKeyFile(keys, TO, RECIPIENT_SEED);
  savedEnv = {};
  for (const k of ["HOME", "TPS_MAIL_DIR", "TPS_AGENT_ID", "FLAIR_URL", "FLAIR_KEY_PATH"]) savedEnv[k] = process.env[k];
  process.env.HOME = root;
  process.env.TPS_MAIL_DIR = join(root, "mail");
  process.env.TPS_AGENT_ID = TO;
  process.env.FLAIR_URL = stub.url;
  process.env.FLAIR_KEY_PATH = join(keys, `${TO}.key`);
});

afterEach(() => { mock.restore(); });

afterEach(() => {
  stub.stop();
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(root, { recursive: true, force: true });
});

function records(dir: string): string[] {
  return existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith(".json")) : [];
}

function intents(mailboxRoot: string): string[] {
  return readdirSync(mailboxRoot).filter((name) => name.startsWith(".placement-") && name.endsWith(".json"));
}

function signedRecord(body: string, messageId: string) {
  const envelope = buildSignedEnvelope(FROM, TO, body, { [FROM]: SENDER_SEED }, { messageId });
  return {
    envelope,
    record: { id: `id-${messageId}`, from: FROM, to: TO, body: JSON.stringify(envelope), timestamp: envelope.timestamp, read: false },
  };
}

/** Quarantine one signed message while Flair is unavailable; return its dlq name and bytes. */
async function quarantine(body: string, messageId: string) {
  const { filePath } = sendMessage(TO, JSON.stringify(buildSignedEnvelope(FROM, TO, body, { [FROM]: SENDER_SEED }, { messageId })), FROM);
  const file = basename(filePath);
  process.env.FLAIR_URL = "http://127.0.0.1:1";
  await checkMessages(TO);
  process.env.FLAIR_URL = stub.url;
  const box = getInbox(TO);
  const record = readFileSync(join(box.dlq, file), "utf-8");
  const reason = readFileSync(join(box.dlq, `${file}.reason`), "utf-8");
  expect(record).toContain(body);
  expect(reason).toContain("class: verify-unavailable");
  return { box, file, record, reason };
}

test("T1: same-named new/ and cur/ strays leave a retryable pair intact and each carries its own reason", async () => {
  const { box, file, record, reason } = await quarantine("original during outage", "original-t1");
  const strayNew = JSON.stringify({ id: "stray-new", from: FROM, to: TO, body: "not a signed envelope", timestamp: new Date().toISOString(), read: false }, null, 2);
  const strayCur = JSON.stringify({ id: "stray-cur", from: FROM, to: TO, body: "stray cur record", timestamp: new Date().toISOString(), read: false }, null, 2);
  writeFileSync(join(box.fresh, file), strayNew);
  writeFileSync(join(box.cur, file), strayCur);

  expect((await recoverPromoted(TO, join(box.cur, file))).ok).toBe(false);
  expect((await promote(TO, join(box.fresh, file))).ok).toBe(false);

  expect(readFileSync(join(box.dlq, file), "utf-8")).toBe(record);
  expect(readFileSync(join(box.dlq, `${file}.reason`), "utf-8")).toBe(reason);

  const moved = records(box.dlq).filter((name) => name !== file);
  expect(moved).toHaveLength(2);
  const text = (name: string) => readFileSync(join(box.dlq, name), "utf-8");
  const newName = moved.find((name) => text(name).includes("not a signed envelope"));
  const curName = moved.find((name) => text(name).includes("stray cur record"));
  expect(newName).toBeDefined();
  expect(curName).toBeDefined();
  expect(newName).not.toBe(curName);
  expect(readFileSync(join(box.dlq, `${newName}.reason`), "utf-8")).toContain("class: invalid");
  expect(readFileSync(join(box.dlq, `${newName}.reason`), "utf-8")).toContain("Reason: body is not JSON (signed envelope required)");
  expect(readFileSync(join(box.dlq, `${curName}.reason`), "utf-8")).toContain("class: unverified");
  expect(readFileSync(join(box.dlq, `${curName}.reason`), "utf-8")).toContain("Reason: record has no envelopeId (did not come through promotion)");
  expect(existsSync(join(box.fresh, file))).toBe(false);
  expect(existsSync(join(box.cur, file))).toBe(false);

  const first = (await checkMessages(TO)).filter((msg) => msg.body === "original during outage").length;
  const second = (await checkMessages(TO)).filter((msg) => msg.body === "original during outage").length;
  expect(first + second).toBe(1);
});

test("T2: permanent nack beside an orphan retryable reason, including a dangling reason link, moves the record under another name", async () => {
  for (const orphan of ["reason file", "dangling reason link"] as const) {
    process.env.TPS_MAIL_DIR = join(root, orphan === "reason file" ? "mail-file" : "mail-link");
    const box = getInbox(TO);
    const file = "record.json";
    const orphanText = "class: verify-unavailable\nPromote rejected at 2026-01-01T00:00:00.000Z\nReason: outage\n";
    const danglingTarget = join(box.dlq, "missing-reason-target");
    mkdirSync(box.dlq, { recursive: true });
    if (orphan === "reason file") writeFileSync(join(box.dlq, `${file}.reason`), orphanText);
    else fs.symlinkSync(danglingTarget, join(box.dlq, `${file}.reason`));

    const nacked = { id: "nack-me", from: FROM, to: TO, body: "nacked body", timestamp: new Date().toISOString(), read: false };
    mkdirSync(box.cur, { recursive: true });
    writeFileSync(join(box.cur, file), JSON.stringify(nacked, null, 2));

    expect(nackMessage(TO, "nack-me", "permanent failure", "permanent")).not.toBeNull();

    if (orphan === "reason file") expect(readFileSync(join(box.dlq, `${file}.reason`), "utf-8")).toBe(orphanText);
    else expect(fs.readlinkSync(join(box.dlq, `${file}.reason`))).toBe(danglingTarget);
    expect(existsSync(join(box.cur, file))).toBe(false);

    const moved = records(box.dlq).filter((name) => name !== file);
    expect(moved).toHaveLength(1);
    expect(moved[0]).not.toBe(file);
    const record = JSON.parse(readFileSync(join(box.dlq, moved[0]!), "utf-8"));
    expect(record.id).toBe("nack-me");
    expect(record.nackType).toBe("permanent");
    expect(existsSync(join(box.dlq, `${moved[0]}.reason`))).toBe(false);

    expect((await checkMessages(TO)).map((msg) => msg.body)).not.toContain("nacked body");
  }
});

test("T3: placement mismatch beside an occupied pair syncs the incoming reason under the selected name before the move", async () => {
  const { box, file, record, reason } = await quarantine("original retryable", "original-t3");
  const incoming = signedRecord("incoming mismatch", "pending-mismatch-t3");
  writeFileSync(join(box.fresh, file), JSON.stringify(incoming.record, null, 2));
  writeFileSync(join(box.cur, file), "{");
  mailboxReplayStore(box.root).beginPlacement(incoming.envelope.messageId, file, join(box.cur, file));

  const fdPath = new Map<number, string>();
  const synced = new Set<string>();
  const moves: Array<{ dest: string; reason: string | null; synced: boolean }> = [];
  const realOpen = fs.openSync;
  const realClose = fs.closeSync;
  const realFsync = fs.fsyncSync;
  const realRename = fs.renameSync;
  const spies = [
    spyOn(fs, "openSync").mockImplementation(((...args: Parameters<typeof fs.openSync>) => {
      const fd = realOpen(...args);
      fdPath.set(fd, String(args[0]));
      return fd;
    }) as typeof fs.openSync),
    spyOn(fs, "closeSync").mockImplementation((fd: number) => {
      fdPath.delete(fd);
      return realClose(fd);
    }),
    spyOn(fs, "fsyncSync").mockImplementation((fd: number) => {
      const path = fdPath.get(fd);
      if (path?.endsWith(".reason")) synced.add(path);
      return realFsync(fd);
    }),
    spyOn(fs, "renameSync").mockImplementation(((...args: Parameters<typeof fs.renameSync>) => {
      if (String(args[0]) === join(box.fresh, file)) {
        const sidecar = `${String(args[1])}.reason`;
        moves.push({ dest: String(args[1]), reason: existsSync(sidecar) ? readFileSync(sidecar, "utf-8") : null, synced: synced.has(sidecar) });
      }
      return realRename(...args);
    }) as typeof fs.renameSync),
  ];

  let result: Awaited<ReturnType<typeof promote>>;
  try {
    result = await promote(TO, join(box.fresh, file));
  } finally {
    for (const spy of spies.splice(0)) spy.mockRestore();
  }

  expect(result.ok).toBe(false);
  if (result.ok) throw new Error("expected refusal");
  expect(result.class).toBe("unverified");
  expect(result.reason).toContain("placement-copy-mismatch");

  expect(readFileSync(join(box.dlq, file), "utf-8")).toBe(record);
  expect(readFileSync(join(box.dlq, `${file}.reason`), "utf-8")).toBe(reason);
  expect(existsSync(join(box.cur, file))).toBe(false);
  const moved = records(box.dlq).filter((name) => name !== file);
  expect(moved).toHaveLength(1);
  expect(moves).toHaveLength(1);
  expect(moves[0]!.dest).toBe(join(box.dlq, moved[0]!));
  expect(moves[0]!.dest).not.toBe(join(box.dlq, file));
  expect(moves[0]!.reason).toContain("class: unverified");
  expect(moves[0]!.reason).toContain("Reason: placement-copy-mismatch");
  expect(moves[0]!.synced).toBe(true);
  expect(readFileSync(join(box.dlq, `${moved[0]}.reason`), "utf-8")).toContain("Reason: placement-copy-mismatch");
  expect(intents(box.root)).toEqual([]);

  const first = (await checkMessages(TO)).filter((msg) => msg.body === "original retryable").length;
  const second = (await checkMessages(TO)).filter((msg) => msg.body === "original retryable").length;
  expect(first + second).toBe(1);
});

test("T4: a failed placement rollback repeated through an outage keeps the basename and delivers once after the ledger commits", async () => {
  const box = getInbox(TO);
  const file = "record.json";
  const incoming = signedRecord("hello", "pending-t4");
  const source = join(box.fresh, file);
  const cur = join(box.cur, file);
  mkdirSync(box.fresh, { recursive: true });
  mkdirSync(box.dlq, { recursive: true });
  writeFileSync(source, JSON.stringify(incoming.record, null, 2));
  writeFileSync(join(box.dlq, file), "occupied");

  const realAppend = fs.appendFileSync;
  const realRm = fs.rmSync;
  const faults = [
    spyOn(fs, "appendFileSync").mockImplementation(((...args: Parameters<typeof fs.appendFileSync>) => {
      if (String(args[0]) === join(box.root, "consumed.jsonl")) throw new Error("ledger unavailable");
      return realAppend(...args);
    }) as typeof fs.appendFileSync),
    spyOn(fs, "rmSync").mockImplementation(((...args: Parameters<typeof fs.rmSync>) => {
      if (String(args[0]) === cur) throw new Error("cur removal unavailable");
      return realRm(...args);
    }) as typeof fs.rmSync),
  ];

  const failed = await promote(TO, source);
  for (const fault of faults.splice(0)) fault.mockRestore();

  expect(failed.ok).toBe(false);
  if (failed.ok) throw new Error("expected refusal");
  expect(failed.class).toBe("storage-unavailable");
  expect(readFileSync(source, "utf-8")).toBe(JSON.stringify(incoming.record, null, 2));
  expect(existsSync(cur)).toBe(true);
  expect(readFileSync(join(box.dlq, file), "utf-8")).toBe("occupied");
  expect(intents(box.root)).toHaveLength(1);

  process.env.FLAIR_URL = "http://127.0.0.1:1";
  expect(await checkMessages(TO)).toEqual([]);
  process.env.FLAIR_URL = stub.url;
  expect(existsSync(source)).toBe(true);
  expect(readFileSync(source, "utf-8")).toBe(JSON.stringify(incoming.record, null, 2));
  expect(readFileSync(join(box.dlq, file), "utf-8")).toBe("occupied");
  expect(intents(box.root)).toHaveLength(1);

  expect(await checkMessages(TO)).toEqual([]);
  expect(existsSync(source)).toBe(false);
  expect(intents(box.root)).toEqual([]);
  expect(hasCommittedMessageId(box.root, incoming.envelope.messageId)).toBe(true);
  expect(existsSync(cur)).toBe(true);

  const copy = JSON.parse(readFileSync(cur, "utf-8"));
  copy.checkedOutAt = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  writeFileSync(cur, JSON.stringify(copy));
  const first = (await checkMessages(TO)).filter((msg) => msg.body === "hello").length;
  const second = (await checkMessages(TO)).filter((msg) => msg.body === "hello").length;
  expect(first).toBe(1);
  expect(second).toBe(0);
  expect(readFileSync(join(box.dlq, file), "utf-8")).toBe("occupied");
});

test("a retryable re-rejection of a dlq/ record named through an equivalent path keeps its name and its single record", async () => {
  const { box, file, record } = await quarantine("equivalent spelling", "msg-equiv-1");
  const equivalent = `${dirname(box.dlq)}/./dlq/${file}`;
  process.env.FLAIR_URL = "http://127.0.0.1:1";
  const result = await promote(TO, equivalent);
  process.env.FLAIR_URL = stub.url;
  expect(result.ok).toBe(false);
  expect(records(box.dlq)).toEqual([file]);
  expect(readFileSync(join(box.dlq, file), "utf-8")).toBe(record);
  expect(readFileSync(join(box.dlq, `${file}.reason`), "utf-8")).toContain("class: verify-unavailable");
});
