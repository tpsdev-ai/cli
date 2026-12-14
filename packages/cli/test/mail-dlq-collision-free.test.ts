/**
 * Rejection and permanent-nack moves into `dlq/` preserve entries present at
 * selection under the mailbox lock.
 * Each case uses real files in an isolated mail root.
 */
import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { hasCommittedMessageId, mailboxReplayStore } from "@tpsdev-ai/agent";
import { checkMessages, getInbox, nackMessage, promote, recoverPromoted, redriveRetryable, sendMessage, verifyMailAction } from "../src/utils/mail.js";
import { deliverPendingMail } from "../src/utils/mail-relay.js";
import { mailLockPath, processStartToken } from "../src/utils/mail-lock.js";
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
  const dlqBefore = readdirSync(box.dlq).sort();
  const realOpen = fs.openSync;
  const realWrite = fs.writeFileSync;
  const realRm = fs.rmSync;
  const realFsync = fs.fsyncSync;

  // A rejection that cannot create its reason file moves nothing: the source,
  // the occupant and its reason stay where they are.
  for (const code of ["EACCES", "EEXIST"] as const) {
    const openFault = spyOn(fs, "openSync").mockImplementation((((path, ...rest) => {
      if (String(path).endsWith(".reason")) throw Object.assign(new Error(`${code}: reason not created`), { code });
      return realOpen(path, ...rest);
    }) as typeof fs.openSync));
    const removals: string[] = [];
    const removalsSpy = spyOn(fs, "rmSync").mockImplementation(((...args: Parameters<typeof fs.rmSync>) => {
      if (String(args[0]).endsWith(".reason")) removals.push(String(args[0]));
      return realRm(...args);
    }) as typeof fs.rmSync);
    expect((await promote(TO, join(box.fresh, file))).ok).toBe(false);
    expect(removals).toEqual([]);
    removalsSpy.mockRestore();
    openFault.mockRestore();
    expect(existsSync(join(box.fresh, file))).toBe(true);
    expect(readdirSync(box.dlq).sort()).toEqual(dlqBefore);
  }

  let racedReason: string | undefined;
  const raceOpen = spyOn(fs, "openSync").mockImplementation((((path, ...rest) => {
    if (String(path).endsWith(".reason")) {
      racedReason = String(path);
      realWrite(path, "reason introduced before exclusive open");
    }
    return realOpen(path, ...rest);
  }) as typeof fs.openSync));
  try {
    expect((await promote(TO, join(box.fresh, file))).ok).toBe(false);
  } finally {
    raceOpen.mockRestore();
  }
  expect(racedReason).toBeDefined();
  expect(readFileSync(racedReason!, "utf-8")).toBe("reason introduced before exclusive open");
  expect(readFileSync(join(box.fresh, file), "utf-8")).toBe(strayNew);
  rmSync(racedReason!);
  expect(readdirSync(box.dlq).sort()).toEqual(dlqBefore);

  // A partial write removes only the file this call created.
  const trackFd = (paths: Map<number, string>) => spyOn(fs, "openSync").mockImplementation((((path, ...rest) => {
    const fd = realOpen(path, ...rest);
    paths.set(fd, String(path));
    return fd;
  }) as typeof fs.openSync));
  const failWrite = (paths: Map<number, string>) => spyOn(fs, "writeFileSync").mockImplementation(((...args: Parameters<typeof fs.writeFileSync>) => {
    if (typeof args[0] === "number" && paths.get(args[0])?.endsWith(".reason")) {
      realWrite(args[0], "class: inv");
      throw new Error("write interrupted");
    }
    return realWrite(...args);
  }) as typeof fs.writeFileSync);

  const partialPaths = new Map<number, string>();
  let openTracker = trackFd(partialPaths);
  let partialWrite = failWrite(partialPaths);
  expect((await promote(TO, join(box.fresh, file))).ok).toBe(false);
  partialWrite.mockRestore();
  openTracker.mockRestore();
  expect(readdirSync(box.dlq).sort()).toEqual(dlqBefore);
  expect(existsSync(join(box.fresh, file))).toBe(true);

  // When that removal also fails, the raised error names both failures.
  const logged: string[] = [];
  const consoleError = spyOn(console, "error").mockImplementation(((...args: unknown[]) => {
    logged.push(args.map((value) => String(value)).join(" "));
  }) as typeof console.error);
  const removalPaths = new Map<number, string>();
  const removalOpen = trackFd(removalPaths);
  const removalWrite = failWrite(removalPaths);
  const removeFault = spyOn(fs, "rmSync").mockImplementation(((...args: Parameters<typeof fs.rmSync>) => {
    if (String(args[0]).endsWith(".reason")) throw new Error("remove unavailable");
    return realRm(...args);
  }) as typeof fs.rmSync);
  expect((await promote(TO, join(box.fresh, file))).ok).toBe(false);
  removalWrite.mockRestore();
  removalOpen.mockRestore();
  removeFault.mockRestore();
  consoleError.mockRestore();
  expect(logged.join("\n")).toContain("write interrupted");
  expect(logged.join("\n")).toContain("remove unavailable");
  const leftover = readdirSync(box.dlq).filter((name) => name.endsWith(".reason") && !dlqBefore.includes(name));
  expect(leftover).toHaveLength(1);
  rmSync(join(box.dlq, leftover[0]!), { force: true });

  // A live foreign owner holds the mailbox lock: the invalid new/ record is
  // rejected on the spot and moves only after the lock is free and retried.
  const lockDir = mailLockPath(box.root);
  const ownerToken = processStartToken(process.ppid);
  if (!ownerToken) throw new Error("expected a process start token");
  mkdirSync(lockDir);
  writeFileSync(join(lockDir, "owner.json"), JSON.stringify({ pid: process.ppid, startToken: ownerToken }));
  expect((await promote(TO, join(box.fresh, file))).ok).toBe(false);
  expect(existsSync(join(box.fresh, file))).toBe(true);
  expect(readFileSync(join(box.dlq, file), "utf-8")).toBe(record);
  expect(readFileSync(join(box.dlq, `${file}.reason`), "utf-8")).toBe(reason);
  expect(records(box.dlq)).toEqual([file]);
  rmSync(lockDir, { recursive: true, force: true });

  const realLstat = fs.lstatSync;
  const realRename = fs.renameSync;
  const selectionOwners: unknown[] = [];
  const moveOwners: unknown[] = [];
  const owner = () => existsSync(join(lockDir, "owner.json"))
    ? JSON.parse(readFileSync(join(lockDir, "owner.json"), "utf-8")) : null;
  const selectionSpy = spyOn(fs, "lstatSync").mockImplementation(((...args: Parameters<typeof fs.lstatSync>) => {
    if (dirname(String(args[0])) === box.dlq) selectionOwners.push(owner());
    return realLstat(...args);
  }) as typeof fs.lstatSync);
  const moveSpy = spyOn(fs, "renameSync").mockImplementation(((...args: Parameters<typeof fs.renameSync>) => {
    if (String(args[0]) === join(box.fresh, file)) moveOwners.push(owner());
    return realRename(...args);
  }) as typeof fs.renameSync);
  try {
    expect((await promote(TO, join(box.fresh, file))).ok).toBe(false);
  } finally {
    selectionSpy.mockRestore();
    moveSpy.mockRestore();
  }
  expect(selectionOwners.length).toBeGreaterThan(0);
  expect(moveOwners).toHaveLength(1);
  for (const observed of [...selectionOwners, ...moveOwners]) {
    expect(observed).toEqual(expect.objectContaining({ pid: process.pid, startToken: processStartToken(process.pid) }));
  }
  expect((await recoverPromoted(TO, join(box.cur, file))).ok).toBe(false);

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

  // A requested sync that fails removes the reason file this call created and
  // leaves the source for the next retry.
  const syncRecord = signedRecord("sync fault", "sync-fault-t1");
  writeFileSync(join(box.fresh, "sync.json"), JSON.stringify(syncRecord.record, null, 2));
  writeFileSync(join(box.cur, "sync.json"), "{");
  mailboxReplayStore(box.root).beginPlacement(syncRecord.envelope.messageId, "sync.json", join(box.cur, "sync.json"));
  const beforeSync = readdirSync(box.dlq).sort();
  const syncPaths = new Map<number, string>();
  const syncOpen = trackFd(syncPaths);
  const syncFault = spyOn(fs, "fsyncSync").mockImplementation(((fd: number) => {
    if (syncPaths.get(fd)?.endsWith("sync.json.reason")) throw new Error("sync unavailable");
    return realFsync(fd);
  }) as typeof fs.fsyncSync);
  const syncFailed = await promote(TO, join(box.fresh, "sync.json"));
  syncFault.mockRestore();
  syncOpen.mockRestore();
  expect(syncFailed.ok).toBe(false);
  expect(existsSync(join(box.fresh, "sync.json"))).toBe(true);
  expect(readdirSync(box.dlq).sort()).toEqual(beforeSync);

  expect((await promote(TO, join(box.fresh, "sync.json"))).ok).toBe(false);
  expect(existsSync(join(box.fresh, "sync.json"))).toBe(false);
  expect(readFileSync(join(box.dlq, "sync.json.reason"), "utf-8")).toContain("class: unverified");
});

test("T2: permanent nack skips an occupied record or reason name, including a dangling reason link", async () => {
  for (const orphan of ["reason file", "dangling reason link", "record only", "retryable pair"] as const) {
    process.env.TPS_MAIL_DIR = join(root, orphan);
    const box = getInbox(TO);
    const file = "record.json";
    const orphanText = "class: verify-unavailable\nPromote rejected at 2026-01-01T00:00:00.000Z\nReason: outage\n";
    const danglingTarget = join(box.dlq, "missing-reason-target");
    mkdirSync(box.dlq, { recursive: true });
    const occupant = JSON.stringify(signedRecord("original occupant", "occupied-nack").record, null, 2);
    if (orphan === "reason file" || orphan === "retryable pair") writeFileSync(join(box.dlq, `${file}.reason`), orphanText);
    if (orphan === "dangling reason link") fs.symlinkSync(danglingTarget, join(box.dlq, `${file}.reason`));
    if (orphan === "record only" || orphan === "retryable pair") writeFileSync(join(box.dlq, file), occupant);

    const nacked = signedRecord("nacked body", "signed-nack").record;
    mkdirSync(box.fresh, { recursive: true });
    writeFileSync(join(box.fresh, file), JSON.stringify(nacked, null, 2));

    expect((await verifyMailAction(TO, "id-signed-nack"))?.id).toBe("id-signed-nack");
    expect(nackMessage(TO, "id-signed-nack", "permanent failure", "permanent")).not.toBeNull();

    if (orphan === "reason file" || orphan === "retryable pair") expect(readFileSync(join(box.dlq, `${file}.reason`), "utf-8")).toBe(orphanText);
    if (orphan === "dangling reason link") expect(fs.readlinkSync(join(box.dlq, `${file}.reason`))).toBe(danglingTarget);
    if (orphan === "record only" || orphan === "retryable pair") expect(readFileSync(join(box.dlq, file), "utf-8")).toBe(occupant);
    expect(existsSync(join(box.fresh, file))).toBe(false);

    const moved = records(box.dlq).filter((name) => name !== file);
    expect(moved).toHaveLength(1);
    expect(moved[0]).not.toBe(file);
    const record = JSON.parse(readFileSync(join(box.dlq, moved[0]!), "utf-8"));
    expect(record.id).toBe("id-signed-nack");
    expect(record.nackType).toBe("permanent");
    expect(existsSync(join(box.dlq, `${moved[0]}.reason`))).toBe(false);

    expect((await checkMessages(TO)).map((msg) => msg.body)).not.toContain("nacked body");
  }
});

test("T3: placement mismatch beside an occupied pair requests a reason sync and moves under the selected name", async () => {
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

test("T4: an outage after a failed placement rollback", async () => {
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

  const intentPath = join(box.root, intents(box.root)[0]!);
  const intentBefore = readFileSync(intentPath, "utf-8");
  const realReadFile = fs.readFileSync;
  const intentFault = spyOn(fs, "readFileSync").mockImplementation(((...args: Parameters<typeof fs.readFileSync>) => {
    if (String(args[0]) === intentPath) throw new Error("intent read unavailable");
    return realReadFile(...args);
  }) as typeof fs.readFileSync);
  process.env.FLAIR_URL = "http://127.0.0.1:1";
  try {
    expect(await checkMessages(TO)).toEqual([]);
  } finally {
    intentFault.mockRestore();
  }
  process.env.FLAIR_URL = stub.url;
  expect(existsSync(source)).toBe(true);
  expect(readFileSync(source, "utf-8")).toBe(JSON.stringify(incoming.record, null, 2));
  expect(readFileSync(join(box.dlq, file), "utf-8")).toBe("occupied");
  expect(intents(box.root)).toHaveLength(1);
  expect(readFileSync(intentPath, "utf-8")).toBe(intentBefore);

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
  const reasonPath = join(box.dlq, `${file}.reason`);
  writeFileSync(reasonPath, "class: storage-unavailable\nPromote rejected at 2026-01-01T00:00:00.000Z\nReason: outage\n");
  const equivalent = `${dirname(box.dlq)}/./dlq/${file}`;
  process.env.FLAIR_URL = "http://127.0.0.1:1";
  const result = await promote(TO, equivalent);
  process.env.FLAIR_URL = stub.url;
  expect(result.ok).toBe(false);
  expect(records(box.dlq)).toEqual([file]);
  expect(readFileSync(join(box.dlq, file), "utf-8")).toBe(record);
  expect(readFileSync(reasonPath, "utf-8")).toContain("class: verify-unavailable");
  expect(readFileSync(reasonPath, "utf-8")).not.toContain("class: storage-unavailable");

  // A placement mismatch for the same dlq/ record updates its reason in place
  // under the same name.
  const envelope = JSON.parse(JSON.parse(record).body);
  const curPath = join(box.cur, file);
  writeFileSync(curPath, "{");
  mailboxReplayStore(box.root).beginPlacement(envelope.messageId, file, curPath);
  writeFileSync(reasonPath, "class: invalid\nPromote rejected at 2026-01-01T00:00:00.000Z\nReason: stale\n");
  const inPlace = await promote(TO, equivalent);
  expect(inPlace.ok).toBe(false);
  if (inPlace.ok) throw new Error("expected refusal");
  expect(inPlace.reason).toContain("placement-copy-mismatch");
  expect(records(box.dlq)).toEqual([file]);
  expect(readFileSync(reasonPath, "utf-8")).toContain("class: unverified");
  expect(readFileSync(reasonPath, "utf-8")).toContain("Reason: placement-copy-mismatch");
});

test("R1: a colliding 209-byte delivered record moves under a bounded name with its content intact", async () => {
  const box = getInbox(TO);
  const outbox = join(process.env.TPS_MAIL_DIR!, FROM, "outbox");
  mkdirSync(outbox, { recursive: true });
  const signed = signedRecord("long name body", "long-name-r1");
  const sentAt = "2026-01-01T00:00:00.000Z";
  const sourceName = `${"m".repeat(171)}.json`;
  const original = JSON.stringify({ ...signed.record, sentAt }, null, 2);
  writeFileSync(join(outbox, sourceName), original);

  expect(deliverPendingMail(process.env.TPS_MAIL_DIR!)).toBe(1);
  const delivered = `${sentAt.replace(/[:.]/g, "-")}-${FROM}-${sourceName}`;
  expect(Buffer.byteLength(delivered)).toBe(209);
  const source = join(box.fresh, delivered);
  expect(existsSync(source)).toBe(true);
  mkdirSync(box.dlq, { recursive: true });
  writeFileSync(join(box.dlq, delivered), JSON.stringify(signedRecord("occupant", "occupant-r1").record, null, 2));

  expect((await verifyMailAction(TO, "id-long-name-r1"))?.id).toBe("id-long-name-r1");
  expect(nackMessage(TO, "id-long-name-r1", "permanent failure", "permanent")).not.toBeNull();

  expect(existsSync(source)).toBe(false);
  const moved = records(box.dlq).filter((name) => name !== delivered);
  expect(moved).toHaveLength(1);
  expect(JSON.parse(readFileSync(join(box.dlq, moved[0]!), "utf-8"))).toEqual({
    ...JSON.parse(original),
    nackedAt: expect.any(String),
    nackReason: "permanent failure",
    nackType: "permanent",
  });
  expect(readFileSync(join(box.dlq, delivered), "utf-8")).toContain("occupant");
});

test("R2: a failed record rename removes this call's reason, and a retry leaves one pair", async () => {
  const box = getInbox(TO);
  const file = "rename-fault.json";
  const source = join(box.fresh, file);
  mkdirSync(box.fresh, { recursive: true });
  const original = JSON.stringify({ id: "rename-fault", from: FROM, to: TO, body: "not a signed envelope", timestamp: new Date().toISOString(), read: false }, null, 2);
  writeFileSync(source, original);

  const realRename = fs.renameSync;
  const fault = spyOn(fs, "renameSync").mockImplementation(((...args: Parameters<typeof fs.renameSync>) => {
    if (String(args[0]) === source) throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
    return realRename(...args);
  }) as typeof fs.renameSync);
  let failed: Awaited<ReturnType<typeof promote>>;
  try { failed = await promote(TO, source); } finally { fault.mockRestore(); }

  expect(failed.ok).toBe(false);
  expect(existsSync(source)).toBe(true);
  expect(readFileSync(source, "utf-8")).toBe(original);
  expect(records(box.dlq)).toEqual([]);
  expect(readdirSync(box.dlq).filter((name) => name.endsWith(".reason"))).toEqual([]);

  const retried = await promote(TO, source);
  expect(retried.ok).toBe(false);
  expect(records(box.dlq)).toEqual([file]);
  expect(readdirSync(box.dlq).filter((name) => name.endsWith(".reason"))).toEqual([`${file}.reason`]);
});

test("a new/ promotion preserves another record's retry reason", async () => {
  const { box, file, reason } = await quarantine("quarantined original", "reason-owner-new-promotion");
  const sibling = signedRecord("same-named new record", "same-named-new-promotion");
  writeFileSync(join(box.fresh, file), JSON.stringify(sibling.record, null, 2));

  const promoted = await promote(TO, join(box.fresh, file));

  expect(promoted.ok).toBe(true);
  expect(readFileSync(join(box.dlq, `${file}.reason`), "utf-8")).toBe(reason);
  expect(readFileSync(join(box.dlq, file), "utf-8")).toContain("quarantined original");
});

test("R2: a 210-byte multibyte basename keeps its name and a 211-byte one is stored short, and both redrive", async () => {
  const box = getInbox(TO);
  const name210 = `é${"a".repeat(203)}.json`;
  const name211 = `é${"a".repeat(204)}.json`;
  expect(Buffer.byteLength(name210)).toBe(210);
  expect(Buffer.byteLength(name211)).toBe(211);
  const record210 = signedRecord("multibyte two-ten", "multibyte-210-r2");
  const record211 = signedRecord("multibyte two-eleven", "multibyte-211-r2");
  mkdirSync(box.fresh, { recursive: true });
  writeFileSync(join(box.fresh, name210), JSON.stringify(record210.record, null, 2));
  writeFileSync(join(box.fresh, name211), JSON.stringify(record211.record, null, 2));

  process.env.FLAIR_URL = "http://127.0.0.1:1";
  await checkMessages(TO);
  process.env.FLAIR_URL = stub.url;

  expect(records(box.dlq)).toContain(name210);
  const short = records(box.dlq).filter((name) => name !== name210);
  expect(short).toHaveLength(1);
  expect(short[0]!).toMatch(/^new-[0-9a-f-]{36}\.json$/);
  expect(readFileSync(join(box.dlq, `${name210}.reason`), "utf-8")).toContain("class: verify-unavailable");
  expect(readFileSync(join(box.dlq, `${short[0]!}.reason`), "utf-8")).toContain("class: verify-unavailable");

  const redriven = await redriveRetryable(TO, box.dlq);

  expect(redriven.map((result) => result.message.id).sort()).toEqual(["id-multibyte-210-r2", "id-multibyte-211-r2"]);
  expect(records(box.dlq)).toEqual([]);
  expect(existsSync(join(box.cur, name210))).toBe(true);
  expect(existsSync(join(box.cur, short[0]!))).toBe(true);
});
