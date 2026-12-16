/**
 * cli#1171: cleanup keeps undelivered mail waiting on signature verification
 * (a `verify-unavailable` quarantine) past 48 hours. Other refusal classes keep
 * their cleanup rules.
 *
 * The parent's clock is injected and nothing sleeps deliberately (children use
 * their own clock and a loopback endpoint).
 */
import { afterEach, beforeEach, describe, expect, mock, setSystemTime, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { ackMessage, checkMessages, gcMessages, getInbox, LEASE_TIMEOUT_MS, mailRecordFileTestHooks, nackMessage, sendMessage } from "../src/utils/mail.js";
import { buildSignedEnvelope, installStubFlairFetch, writeKeyFile, type StubFlair } from "./helpers/stub-flair.js";
import { createPatchShared } from "./helpers/patch-shared.js";

const TPS_BIN = resolve(import.meta.dir, "../bin/tps.ts");
const OWNER = "agent-a";
const SENDER = "agent-b";
const OWNER_SEED = Buffer.alloc(32, 0x11);
const SENDER_SEED = Buffer.alloc(32, 0x22);
const SEEDS = { [OWNER]: OWNER_SEED, [SENDER]: SENDER_SEED };
const HOUR_MS = 60 * 60 * 1000;
const patchShared = createPatchShared();

afterEach(() => { mock.restore(); });

describe("mail cleanup keeps undelivered quarantine (cli#1171)", () => {
  let tempRoot: string;
  let stub: StubFlair;
  let savedEnv: Record<string, string | undefined>;
  let clock: number;
  let verifyMode: "ok" | "fail";
  let agentRequests: number;
  let hold: { after: number; used: boolean; notify: () => void; wait: Promise<void>; release: () => void } | null;
  let onVerifyRequest: ((n: number) => void) | null;

  beforeEach(() => {
    tempRoot = mkdtempSync(join(tmpdir(), "mail-gc-1171-"));
    const keys = join(tempRoot, "keys");
    writeKeyFile(keys, OWNER, OWNER_SEED);
    savedEnv = {};
    for (const name of ["HOME", "TPS_MAIL_DIR", "TPS_AGENT_ID", "FLAIR_URL", "FLAIR_KEY_PATH"]) {
      savedEnv[name] = process.env[name];
    }
    process.env.HOME = tempRoot;
    process.env.TPS_MAIL_DIR = join(tempRoot, "mail");
    process.env.TPS_AGENT_ID = OWNER;
    process.env.FLAIR_URL = "http://flair.test";
    process.env.FLAIR_KEY_PATH = join(keys, `${OWNER}.key`);
    verifyMode = "ok";
    agentRequests = 0;
    hold = null;
    onVerifyRequest = null;
    stub = installStubFlairFetch(SEEDS, verificationRoute);
    clock = Date.now();
    setSystemTime(new Date(clock));
  });

  afterEach(() => {
    stub.stop();
    setSystemTime();
    for (const [name, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(tempRoot, { recursive: true, force: true });
  });

  /**
   * Answers the verification reads. In `fail` mode the request fails as a
   * transport fault; a held request notifies and then fails on release.
   */
  async function verificationRoute(_req: Request, url: URL): Promise<Response | undefined> {
    if (!url.pathname.startsWith("/Agent/")) return undefined;
    agentRequests += 1;
    onVerifyRequest?.(agentRequests);
    if (verifyMode === "ok") return undefined;
    if (hold && !hold.used && agentRequests >= hold.after) {
      hold.used = true;
      hold.notify();
      await hold.wait;
    }
    throw new Error("verification transport failed");
  }

  /** Hold the next failing verification request until `release()`. */
  function holdNextFailure(after = 1): { started: Promise<void>; release: () => void } {
    let notify!: () => void;
    let release!: () => void;
    const started = new Promise<void>((r) => { notify = r; });
    const wait = new Promise<void>((r) => { release = r; });
    hold = { after, used: false, notify, wait, release };
    return { started, release: () => release() };
  }

  function advance(hours: number): void {
    clock += hours * HOUR_MS;
    setSystemTime(new Date(clock));
  }

  function signedBody(body: string): string {
    return JSON.stringify(buildSignedEnvelope(SENDER, OWNER, body, { [SENDER]: SENDER_SEED }));
  }

  function recordFiles(dir: string): string[] {
    return readdirSync(dir).filter((f) => f.endsWith(".json"));
  }

  function readRecord(path: string): Record<string, unknown> {
    return JSON.parse(readFileSync(path, "utf-8")) as Record<string, unknown>;
  }

  function ageRecord(path: string, extra: Record<string, unknown> = {}): void {
    const record = readRecord(path);
    // Age receivedAt; the timestamp binding applies to promoted records, so
    // leave it.
    record.receivedAt = new Date(clock - 49 * HOUR_MS).toISOString();
    Object.assign(record, extra);
    writeFileSync(path, JSON.stringify(record, null, 2), "utf-8");
  }

  function expiredCheckout(): string {
    return new Date(clock - LEASE_TIMEOUT_MS - 60_000).toISOString();
  }

  test("T1: a record whose recovery could not take the mailbox lock survives the poll", async () => {
    const sentFirst = sendMessage(OWNER, signedBody("protected first"), SENDER);
    const sentSecond = sendMessage(OWNER, signedBody("protected second"), SENDER);
    const sentSibling = sendMessage(OWNER, signedBody("terminal sibling"), SENDER);
    expect((await checkMessages(OWNER)).length).toBe(3);
    const inbox = getInbox(OWNER);
    const files = recordFiles(inbox.cur);
    expect(files.length).toBe(3);
    const fileOf = (id: string): string => {
      const file = files.find((f) => readRecord(join(inbox.cur, f)).id === id);
      expect(file).toBeDefined();
      return file!;
    };
    const sFile = fileOf(sentSibling.id);
    const sibling = readRecord(join(inbox.cur, sFile));
    writeFileSync(join(inbox.cur, sFile), JSON.stringify({ ...sibling,
      receivedAt: new Date(clock - 49 * HOUR_MS).toISOString(),
      read: true,
      ackedAt: new Date(clock - 49 * HOUR_MS).toISOString(),
      checkedOutAt: undefined,
      checkedOutBy: undefined,
    }, null, 2), "utf-8");
    // Two separate verification requests, one per protected record: the first
    // succeeds under contention, the second fails after the claim is released.
    const protectedFiles = files.filter((f) => f !== sFile);
    expect(protectedFiles.length).toBe(2);
    for (const f of protectedFiles) ageRecord(join(inbox.cur, f), { checkedOutAt: expiredCheckout() });
    const protectedIds = [sentFirst.id, sentSecond.id].sort();
    expect(protectedFiles.map((f) => String(readRecord(join(inbox.cur, f)).id)).sort()).toEqual(protectedIds);

    verifyMode = "fail";
    agentRequests = 0;
    const claim = join(inbox.root, ".mail-lock.claim");
    mkdirSync(claim);
    let released = false;
    let seen = 0;
    onVerifyRequest = () => {
      seen += 1;
      if (seen === 1) {
        verifyMode = "ok";
        return;
      }
      verifyMode = "fail";
      if (seen === 2) {
        rmSync(claim, { recursive: true, force: true });
        released = true;
      }
    };
    let failed: Awaited<ReturnType<typeof checkMessages>> = [];
    try {
      failed = await checkMessages(OWNER);
    } finally {
      onVerifyRequest = null;
      if (existsSync(claim)) rmSync(claim, { recursive: true, force: true });
    }
    expect(released).toBe(true);
    expect(failed).toEqual([]);
    // The expired terminal sibling is collected in the same poll.
    expect(existsSync(join(inbox.cur, sFile))).toBe(false);
    for (const f of protectedFiles) expect(existsSync(join(inbox.cur, f))).toBe(true);

    // Exactly one of them carries the stamp: the record whose verification
    // threw. The other met contention after verifying.
    const stamped = protectedFiles.filter((f) => readRecord(join(inbox.cur, f)).reverifyUnavailableAt !== undefined);
    expect(stamped.length).toBe(1);
    const victimFile = protectedFiles.find((f) => !stamped.includes(f))!;
    const victimId = String(readRecord(join(inbox.cur, victimFile)).id);

    verifyMode = "ok";
    const recovered = await checkMessages(OWNER);
    expect(recovered.map((m) => m.id).sort()).toEqual(protectedIds);
    const acked = new Map<string, string>();
    for (const m of recovered) {
      const ack = ackMessage(OWNER, String(m.id));
      expect(ack?.ackedAt).toEqual(expect.any(String));
      acked.set(String(m.id), String(ack!.ackedAt));
    }
    const victimPath = join(inbox.cur, victimFile);
    const persisted = readRecord(victimPath);
    expect(persisted.read).toBe(true);
    expect(persisted.ackedAt).toBe(acked.get(victimId));
    expect(persisted.checkedOutAt).toBeUndefined();
    expect(persisted.checkedOutBy).toBeUndefined();
    // An acked record is not delivered again after its lease expires.
    ageRecord(victimPath, { checkedOutAt: expiredCheckout() });
    expect(await checkMessages(OWNER)).toEqual([]);
  });

  test("T1: a record whose stamp write failed survives the poll", async () => {
    const sent = sendMessage(OWNER, signedBody("protected record"), SENDER);
    const sentSibling = sendMessage(OWNER, signedBody("terminal sibling"), SENDER);
    expect((await checkMessages(OWNER)).length).toBe(2);
    const inbox = getInbox(OWNER);
    const files = recordFiles(inbox.cur);
    expect(files.length).toBe(2);
    const fileOf = (id: string): string => {
      const file = files.find((f) => readRecord(join(inbox.cur, f)).id === id);
      expect(file).toBeDefined();
      return file!;
    };
    const pFile = fileOf(sent.id);
    const sFile = fileOf(sentSibling.id);
    const sibling = readRecord(join(inbox.cur, sFile));
    writeFileSync(join(inbox.cur, sFile), JSON.stringify({ ...sibling,
      receivedAt: new Date(clock - 49 * HOUR_MS).toISOString(),
      read: true,
      ackedAt: new Date(clock - 49 * HOUR_MS).toISOString(),
      checkedOutAt: undefined,
      checkedOutBy: undefined,
    }, null, 2), "utf-8");
    ageRecord(join(inbox.cur, pFile), { checkedOutAt: expiredCheckout() });
    const pId = String(readRecord(join(inbox.cur, pFile)).id);

    verifyMode = "fail";
    let stampFaults = 0;
    const restoreRename = patchShared(mailRecordFileTestHooks, "beforeRename", () => {
      stampFaults += 1;
      throw Object.assign(new Error("EIO: i/o error, rename"), { code: "EIO" });
    });
    let failed: Awaited<ReturnType<typeof checkMessages>> = [];
    try { failed = await checkMessages(OWNER); } finally { restoreRename(); }
    expect(stampFaults).toBe(1);
    expect(failed).toEqual([]);
    expect(readRecord(join(inbox.cur, pFile)).reverifyUnavailableAt).toBeUndefined();
    expect(existsSync(join(inbox.cur, sFile))).toBe(false);
    expect(existsSync(join(inbox.cur, pFile))).toBe(true);

    verifyMode = "ok";
    const recovered = await checkMessages(OWNER);
    expect(recovered.map((m) => m.id)).toEqual([pId]);
    expect(ackMessage(OWNER, pId)?.ackedAt).toEqual(expect.any(String));
  });

  test("T2: overlapping polls do not stamp a record a newer poll presented", async () => {
    const sentA = sendMessage(OWNER, signedBody("presented first"), SENDER);
    const sentB = sendMessage(OWNER, signedBody("presented second"), SENDER);
    expect((await checkMessages(OWNER)).length).toBe(2);
    const inbox = getInbox(OWNER);
    const files = recordFiles(inbox.cur);
    expect(files.length).toBe(2);
    // One record keeps a previous checkout (redelivery branch); the other has
    // none (first-presentation branch).
    ageRecord(join(inbox.cur, files[0]!), { checkedOutAt: expiredCheckout() });
    ageRecord(join(inbox.cur, files[1]!), { checkedOutAt: undefined, checkedOutBy: undefined });

    // Both records wait on verification after one outage poll, which presents nothing.
    verifyMode = "fail";
    expect(await checkMessages(OWNER)).toEqual([]);
    for (const f of files) expect(readRecord(join(inbox.cur, f)).reverifyUnavailableAt).toEqual(expect.any(String));

    verifyMode = "fail";
    const gate = holdNextFailure(1);
    const pollA = checkMessages(OWNER);
    await gate.started;
    verifyMode = "ok";
    const presented = await checkMessages(OWNER);
    expect(presented.map((m) => m.id).sort()).toEqual([sentA.id, sentB.id].sort());
    for (const m of presented) expect(m.reverifyUnavailableAt).toBeUndefined();
    // The persisted record carries no stamp right after presentation.
    for (const f of files) expect(readRecord(join(inbox.cur, f)).reverifyUnavailableAt).toBeUndefined();

    // The older request fails after the newer poll presented both records.
    gate.release();
    expect(await pollA).toEqual([]);
    for (const f of files) expect(readRecord(join(inbox.cur, f)).reverifyUnavailableAt).toBeUndefined();

    // The refreshed checkout is not a stamp: past the lease it is ordinary GC.
    for (const f of files) ageRecord(join(inbox.cur, f), { checkedOutAt: expiredCheckout() });
    expect(gcMessages(OWNER)).toBe(2);
  });

  test("T5b: the checkout time is sampled after verification, later than the poll's start", async () => {
    const sentA = sendMessage(OWNER, signedBody("presented first"), SENDER);
    const sentB = sendMessage(OWNER, signedBody("presented second"), SENDER);
    expect((await checkMessages(OWNER)).length).toBe(2);
    const inbox = getInbox(OWNER);
    const files = recordFiles(inbox.cur);
    expect(files.length).toBe(2);
    const fileOf = (id: string): string => files.find((f) => readRecord(join(inbox.cur, f)).id === id)!;
    // One record keeps a previous checkout (redelivery branch); the other has none.
    ageRecord(join(inbox.cur, fileOf(sentA.id)), { checkedOutAt: expiredCheckout() });
    ageRecord(join(inbox.cur, fileOf(sentB.id)), { checkedOutAt: undefined, checkedOutBy: undefined });

    const advanced = clock + 2 * HOUR_MS;
    verifyMode = "ok";
    agentRequests = 0;
    onVerifyRequest = (n) => {
      if (n !== 1) return;
      clock = advanced;
      setSystemTime(new Date(clock));
    };
    let presented: Awaited<ReturnType<typeof checkMessages>> = [];
    try { presented = await checkMessages(OWNER); } finally { onVerifyRequest = null; }
    expect(presented.length).toBe(2);
    for (const m of presented) expect(m.checkedOutAt).toBe(new Date(advanced).toISOString());
    for (const f of files) {
      const persisted = readRecord(join(inbox.cur, f));
      expect(persisted.checkedOutAt).toBe(new Date(advanced).toISOString());
      expect(existsSync(join(inbox.cur, f))).toBe(true);
    }
  });

  function writeDlqRecord(name: string, extra: Record<string, unknown> = {}): string {
    const inbox = getInbox(OWNER);
    const path = join(inbox.dlq, `${name}.json`);
    writeFileSync(path, JSON.stringify({
      id: `msg-${name}`,
      from: SENDER,
      to: OWNER,
      body: "quarantined",
      timestamp: new Date(clock - 49 * HOUR_MS).toISOString(),
      receivedAt: new Date(clock - 49 * HOUR_MS).toISOString(),
      read: false,
      ...extra,
    }, null, 2), "utf-8");
    return path;
  }

  test("T3: sidecar evidence decides collection by how it was read", () => {
    const inbox = getInbox(OWNER);
    const rows: Array<{ name: string; setup: (path: string) => void; collected: boolean }> = [
      { name: "absent", setup: () => {}, collected: true },
      { name: "dangling", setup: (p) => symlinkSync(join(inbox.dlq, "gone-target"), `${p}.reason`), collected: false },
      { name: "directory", setup: (p) => mkdirSync(`${p}.reason`), collected: false },
      { name: "loop", setup: (p) => symlinkSync(`${p}.reason`, `${p}.reason`), collected: false },
      {
        name: "readable-unreadable",
        setup: (p) => writeFileSync(`${p}.reason`, "class: unreadable\nReason: unknown verdict\n", "utf-8"),
        collected: true,
      },
    ];
    for (const row of rows) {
      const path = writeDlqRecord(row.name);
      row.setup(path);
      const removed = gcMessages(OWNER);
      expect({ row: row.name, removed }).toEqual({ row: row.name, removed: row.collected ? 1 : 0 });
      rmSync(`${path}.reason`, { recursive: true, force: true });
      rmSync(path, { force: true });
    }

    // An absence check that fails for an indeterminate reason is not absence.
    const path = writeDlqRecord("lstat-eacces");
    const reason = `${path}.reason`;
    const realLstat = fs.lstatSync;
    const spy = spyOn(fs, "lstatSync").mockImplementation(((target: any, ...rest: any[]) => {
      if (target === reason) throw Object.assign(new Error("EACCES: permission denied, lstat"), { code: "EACCES" });
      return realLstat(target, ...rest);
    }) as typeof realLstat);
    try {
      expect(gcMessages(OWNER)).toBe(0);
      expect(existsSync(path)).toBe(true);
    } finally { spy.mockRestore(); }
    rmSync(path, { force: true });

    // A present regular sidecar whose read fails for a reason other than
    // absence keeps the record too.
    const blocked = writeDlqRecord("read-eacces");
    const blockedSidecar = `${blocked}.reason`;
    writeFileSync(blockedSidecar, "class: invalid\nReason: verdict\n", "utf-8");
    let readFaults = 0;
    const realRead = fs.readFileSync;
    const readSpy = spyOn(fs, "readFileSync").mockImplementation(((target: any, ...rest: any[]) => {
      if (target === blockedSidecar) {
        readFaults += 1;
        throw Object.assign(new Error("EACCES: permission denied, open"), { code: "EACCES" });
      }
      return realRead(target, ...rest);
    }) as typeof realRead);
    try {
      expect(gcMessages(OWNER)).toBe(0);
      expect(readFaults).toBe(1);
      expect(existsSync(blocked)).toBe(true);
    } finally { readSpy.mockRestore(); }
    rmSync(blockedSidecar, { force: true });
    rmSync(blocked, { force: true });
  });

  test("T5: every other refusal class and absent evidence keeps its cleanup rules", () => {
    for (const cls of ["invalid", "unresolvable-principal", "wrong-recipient", "replay", "storage-unavailable", "unverified", "busy", "inbox-full"]) {
      const path = writeDlqRecord(`class-${cls}`);
      writeFileSync(`${path}.reason`, `class: ${cls}\nReason: verdict\n`, "utf-8");
      expect({ cls, removed: gcMessages(OWNER) }).toEqual({ cls, removed: 1 });
    }
    const absent = writeDlqRecord("no-sidecar");
    expect(gcMessages(OWNER)).toBe(1);
    expect(existsSync(absent)).toBe(false);

    // The same matrix under the earlier read-and-acked cutoff: both dates are
    // 25 h old, so collection uses the later of receipt and acknowledgment.
    const early = {
      timestamp: new Date(clock - 25 * HOUR_MS).toISOString(),
      receivedAt: new Date(clock - 25 * HOUR_MS).toISOString(),
      read: true,
      ackedAt: new Date(clock - 25 * HOUR_MS).toISOString(),
    };
    for (const cls of ["invalid", "unresolvable-principal", "wrong-recipient", "replay", "storage-unavailable", "unverified", "busy", "inbox-full"]) {
      const path = writeDlqRecord(`early-${cls}`, early);
      writeFileSync(`${path}.reason`, `class: ${cls}\nReason: verdict\n`, "utf-8");
      expect({ cls, removed: gcMessages(OWNER) }).toEqual({ cls, removed: 1 });
      expect(existsSync(path)).toBe(false);
    }
    const absentEarly = writeDlqRecord("no-sidecar-early", early);
    expect(gcMessages(OWNER)).toBe(1);
    expect(existsSync(absentEarly)).toBe(false);
  });

  test("T5: a live checkout protects a cur/ record; past its lease it is ordinary GC", async () => {
    sendMessage(OWNER, signedBody("checked out"), SENDER);
    expect((await checkMessages(OWNER)).length).toBe(1);
    const inbox = getInbox(OWNER);
    const [file] = recordFiles(inbox.cur);
    const path = join(inbox.cur, file!);

    ageRecord(path, { checkedOutAt: new Date(clock).toISOString() });
    expect(gcMessages(OWNER)).toBe(0);
    expect(existsSync(path)).toBe(true);

    ageRecord(path, { checkedOutAt: expiredCheckout() });
    expect(gcMessages(OWNER)).toBe(1);
    expect(existsSync(path)).toBe(false);
  });

  test("T5: a poll collects an unrelated expired refusal while the quarantine waits", async () => {
    sendMessage(OWNER, signedBody("kept for verification"), SENDER);
    verifyMode = "fail";
    await checkMessages(OWNER);
    const inbox = getInbox(OWNER);
    const [queue] = recordFiles(inbox.dlq);
    expect(queue).toBeDefined();
    const terminal = writeDlqRecord("terminal-refusal");
    writeFileSync(`${terminal}.reason`, "class: invalid\nPromote rejected\nReason: forged signature\n", "utf-8");

    advance(49);
    verifyMode = "fail";
    await checkMessages(OWNER);
    expect(existsSync(join(inbox.dlq, queue!))).toBe(true);
    expect(existsSync(terminal)).toBe(false);
  });

  async function runMailCheck(preload: string): Promise<{ status: number; stderr: string }> {
    const proc = Bun.spawn(["bun", `--preload=${preload}`, TPS_BIN, "mail", "check", "--agent", OWNER], {
      cwd: tempRoot,
      env: {
        ...process.env,
        HOME: tempRoot,
        TPS_MAIL_DIR: join(tempRoot, "mail"),
        TPS_AGENT_ID: OWNER,
        FLAIR_URL: "http://127.0.0.1:1",
        FLAIR_KEY_PATH: join(tempRoot, "keys", `${OWNER}.key`),
      },
      stdout: "pipe",
      stderr: "pipe",
      signal: AbortSignal.timeout(30_000),
    });
    const [stderr, status] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
    return { status, stderr };
  }

  /** A dlq/ verify-unavailable quarantine, then age it past the hard cutoff. */
  async function quarantinedRecord(): Promise<{ payload: string; sidecar: string }> {
    sendMessage(OWNER, signedBody("quarantine evidence"), SENDER);
    verifyMode = "fail";
    await checkMessages(OWNER);
    const inbox = getInbox(OWNER);
    const [file] = recordFiles(inbox.dlq);
    expect(file).toBeDefined();
    const payload = join(inbox.dlq, file!);
    ageRecord(payload);
    return { payload, sidecar: `${payload}.reason` };
  }

  test("T4: a transient payload read error keeps the quarantine and its reason", async () => {
    const { payload, sidecar } = await quarantinedRecord();
    const evidence = readFileSync(sidecar, "utf-8");
    expect(evidence).toContain("class: verify-unavailable");
    const unrelated = writeDlqRecord("terminal-refusal");
    writeFileSync(`${unrelated}.reason`, "class: invalid\nPromote rejected\nReason: forged signature\n", "utf-8");

    let reads = 0;
    let faulted = false;
    const realRead = fs.readFileSync;
    const spy = spyOn(fs, "readFileSync").mockImplementation(((target: any, ...rest: any[]) => {
      if (target === payload) {
        reads += 1;
        if (reads === 1) {
          faulted = true;
          throw Object.assign(new Error("EIO: i/o error, read"), { code: "EIO" });
        }
      }
      return realRead(target, ...rest);
    }) as typeof realRead);
    let polled: Awaited<ReturnType<typeof checkMessages>> = [];
    try {
      verifyMode = "fail";
      polled = await checkMessages(OWNER);
    } finally { spy.mockRestore(); }
    expect(faulted).toBe(true);
    expect(polled).toEqual([]);
    expect(existsSync(payload)).toBe(true);
    expect(readFileSync(sidecar, "utf-8")).toBe(evidence);

    // The same poll's cleanup collects the unrelated expired refusal.
    expect(existsSync(unrelated)).toBe(false);
    rmSync(`${unrelated}.reason`, { force: true });
  });

  test("T4: a failed reason rewrite keeps the previous evidence", async () => {
    const { payload, sidecar } = await quarantinedRecord();
    writeFileSync(sidecar, "class: verify-unavailable\nReason: first outage\n", "utf-8");
    const evidence = readFileSync(sidecar);

    const marker = join(tempRoot, "rename-fired");
    const preload = join(tempRoot, "rename-fault.ts");
    writeFileSync(preload, [
      'import { mock } from "bun:test";',
      'import * as fs from "node:fs";',
      'import { resolve } from "node:path";',
      `const target = resolve(${JSON.stringify(sidecar)});`,
      `const marker = ${JSON.stringify(marker)};`,
      "const renameSync = fs.renameSync;",
      'mock.module("node:fs", () => ({',
      "  ...fs,",
      "  renameSync: (from: any, to: any) => {",
      '    if (resolve(String(to)) === target) { fs.writeFileSync(marker, ""); throw Object.assign(new Error("EIO: i/o error, rename"), { code: "EIO" }); }',
      "    return (renameSync as any)(from, to);",
      "  },",
      "}));",
    ].join("\n"));

    const run = await runMailCheck(preload);
    expect(run.status).toBe(0);
    expect(existsSync(marker)).toBe(true);
    expect(existsSync(payload)).toBe(true);
    // The complete previous evidence, byte for byte.
    expect(readFileSync(sidecar).equals(evidence)).toBe(true);
  });

  test("T6: the CLI promotion clears an incoming recovery stamp and cleanup runs on schedule", async () => {
    const sent = sendMessage(OWNER, signedBody("incoming stamp"), SENDER);
    const fresh = getInbox(OWNER).fresh;
    const [freshFile] = recordFiles(fresh);
    expect(freshFile).toBeDefined();
    const arriving = readRecord(join(fresh, freshFile!));
    arriving.reverifyUnavailableAt = "sender-value";
    writeFileSync(join(fresh, freshFile!), JSON.stringify(arriving, null, 2), "utf-8");

    const delivered = await checkMessages(OWNER);
    expect(delivered.map((m) => m.id)).toEqual([sent.id]);
    expect(delivered[0]!.reverifyUnavailableAt).toBeUndefined();
    const inbox = getInbox(OWNER);
    const [curFile] = recordFiles(inbox.cur);
    expect(readRecord(join(inbox.cur, curFile!)).reverifyUnavailableAt).toBeUndefined();

    ageRecord(join(inbox.cur, curFile!), { checkedOutAt: expiredCheckout() });
    expect(gcMessages(OWNER)).toBe(1);
  });

  test("T6: incoming acknowledgment metadata does not bypass quarantine retention", async () => {
    for (const hours of [25, 30, 36, 48, 49]) {
      const { payload } = await quarantinedRecord();
      const record = readRecord(payload);
      const aged = new Date(clock - hours * HOUR_MS).toISOString();
      writeFileSync(payload, JSON.stringify({ ...record, read: true, ackedAt: aged, receivedAt: aged }, null, 2), "utf-8");
      expect({ hours, removed: gcMessages(OWNER) }).toEqual({ hours, removed: 0 });
      expect(existsSync(payload)).toBe(true);

      verifyMode = "ok";
      const delivered = await checkMessages(OWNER);
      expect(delivered.map((m) => m.id)).toEqual([String(record.id)]);
      expect(existsSync(payload)).toBe(false);
      rmSync(`${payload}.reason`, { force: true });
    }

    const { payload } = await quarantinedRecord();
    const record = readRecord(payload);
    const aged = new Date(clock - 25 * HOUR_MS).toISOString();
    writeFileSync(payload, JSON.stringify({ ...record, read: true, ackedAt: aged, receivedAt: aged }, null, 2), "utf-8");
    rmSync(`${payload}.reason`, { force: true });
    symlinkSync(join(getInbox(OWNER).dlq, "gone-target"), `${payload}.reason`);
    expect(gcMessages(OWNER)).toBe(0);
    expect(existsSync(payload)).toBe(true);
  });

  test("P3: a record waiting on re-verification is kept, and an ack or a non-permanent nack releases it", async () => {
    const sentWait = sendMessage(OWNER, signedBody("waiting for verification"), SENDER);
    const sentAck = sendMessage(OWNER, signedBody("acked while waiting"), SENDER);
    const sentNack = sendMessage(OWNER, signedBody("nacked while waiting"), SENDER);
    expect((await checkMessages(OWNER)).length).toBe(3);
    const inbox = getInbox(OWNER);
    const files = recordFiles(inbox.cur);
    expect(files.length).toBe(3);
    const pathOf = (id: string): string => {
      const file = files.find((f) => readRecord(join(inbox.cur, f)).id === id);
      expect(file).toBeDefined();
      return join(inbox.cur, file!);
    };
    const waitPath = pathOf(sentWait.id);
    const ackPath = pathOf(sentAck.id);
    const nackPath = pathOf(sentNack.id);
    for (const path of [waitPath, ackPath, nackPath]) ageRecord(path, { checkedOutAt: expiredCheckout() });

    // The poll fails verification: nothing is presented, and the stamp persists.
    verifyMode = "fail";
    expect(await checkMessages(OWNER)).toEqual([]);
    for (const path of [waitPath, ackPath, nackPath]) {
      expect(readRecord(path).reverifyUnavailableAt).toEqual(expect.any(String));
    }
    // Standalone cleanup before successful recovery keeps them.
    expect(gcMessages(OWNER)).toBe(0);
    for (const path of [waitPath, ackPath, nackPath]) expect(existsSync(path)).toBe(true);

    // An ack and a non-permanent nack end the wait; the untouched one stays.
    expect(ackMessage(OWNER, sentAck.id)?.ackedAt).toEqual(expect.any(String));
    expect(nackMessage(OWNER, sentNack.id, "sender busy", "transient")?.nackedAt).toEqual(expect.any(String));
    expect(gcMessages(OWNER)).toBe(2);
    expect(existsSync(ackPath)).toBe(false);
    expect(existsSync(nackPath)).toBe(false);
    expect(existsSync(waitPath)).toBe(true);

    // Verification recovers: the record is presented and the stamp cleared.
    verifyMode = "ok";
    const recovered = await checkMessages(OWNER);
    expect(recovered.map((m) => m.id)).toEqual([sentWait.id]);
    expect(readRecord(waitPath).reverifyUnavailableAt).toBeUndefined();
  });

  test("R2: a checkout write that throws keeps the record and collects an expired sibling", async () => {
    const sent = sendMessage(OWNER, signedBody("rename fault victim"), SENDER);
    const sentSibling = sendMessage(OWNER, signedBody("terminal sibling"), SENDER);
    expect((await checkMessages(OWNER)).length).toBe(2);
    const inbox = getInbox(OWNER);
    const files = recordFiles(inbox.cur);
    expect(files.length).toBe(2);
    const fileOf = (id: string): string => {
      const file = files.find((f) => readRecord(join(inbox.cur, f)).id === id);
      expect(file).toBeDefined();
      return file!;
    };
    const victimPath = join(inbox.cur, fileOf(sent.id));
    const siblingPath = join(inbox.cur, fileOf(sentSibling.id));
    ageRecord(victimPath, { checkedOutAt: expiredCheckout() });
    ageRecord(siblingPath, { read: true, ackedAt: new Date(clock - 49 * HOUR_MS).toISOString(), checkedOutAt: undefined, checkedOutBy: undefined });
    const victimBefore = readFileSync(victimPath, "utf-8");

    let fired = 0;
    const restoreRename = patchShared(mailRecordFileTestHooks, "beforeRename", () => {
      fired += 1;
      throw Object.assign(new Error("EIO: i/o error, rename"), { code: "EIO" });
    });
    let polled: Awaited<ReturnType<typeof checkMessages>> = [];
    try { polled = await checkMessages(OWNER); } finally { restoreRename(); }
    expect(fired).toBe(1);
    expect(polled).toEqual([]);
    expect(existsSync(victimPath)).toBe(true);
    expect(readFileSync(victimPath, "utf-8")).toBe(victimBefore);
    expect(existsSync(siblingPath)).toBe(false);

    const recovered = await checkMessages(OWNER);
    expect(recovered.map((m) => m.id)).toEqual([sent.id]);
  });

  test("R2: a checkout update that finds the record changed keeps it and collects an expired sibling", async () => {
    const sent = sendMessage(OWNER, signedBody("changed-record victim"), SENDER);
    const sentSibling = sendMessage(OWNER, signedBody("terminal sibling"), SENDER);
    expect((await checkMessages(OWNER)).length).toBe(2);
    const inbox = getInbox(OWNER);
    const files = recordFiles(inbox.cur);
    expect(files.length).toBe(2);
    const fileOf = (id: string): string => {
      const file = files.find((f) => readRecord(join(inbox.cur, f)).id === id);
      expect(file).toBeDefined();
      return file!;
    };
    const victimPath = join(inbox.cur, fileOf(sent.id));
    const siblingPath = join(inbox.cur, fileOf(sentSibling.id));
    ageRecord(victimPath, { checkedOutAt: expiredCheckout() });
    ageRecord(siblingPath, { read: true, ackedAt: new Date(clock - 49 * HOUR_MS).toISOString(), checkedOutAt: undefined, checkedOutBy: undefined });

    let fired = 0;
    const restoreOpen = patchShared(mailRecordFileTestHooks, "beforeOpen", (path: string) => {
      if (path !== victimPath) return;
      fired += 1;
      const record = readRecord(path);
      writeFileSync(path, JSON.stringify({ ...record, checkedOutBy: "another-consumer" }), "utf-8");
    });
    let polled: Awaited<ReturnType<typeof checkMessages>> = [];
    try { polled = await checkMessages(OWNER); } finally { restoreOpen(); }
    expect(fired).toBe(1);
    expect(polled).toEqual([]);
    expect(existsSync(victimPath)).toBe(true);
    expect(existsSync(siblingPath)).toBe(false);

    const recovered = await checkMessages(OWNER);
    expect(recovered.map((m) => m.id)).toEqual([sent.id]);
  });
});
