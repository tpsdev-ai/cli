/**
 * cli#1171: automatic cleanup keeps undelivered mail that is waiting for
 * signature verification (a `verify-unavailable` quarantine) past 48 hours.
 * Other refusal classes keep their cleanup rules.
 *
 * The clock is injected (setSystemTime), the files are real, and nothing waits.
 */
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { ackMessage, checkMessages, gcMessages, getInbox, LEASE_TIMEOUT_MS, mailRecordFileTestHooks, sendMessage } from "../src/utils/mail.js";
import { acquireMailLockSync } from "../src/utils/mail-lock.js";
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

describe("mail cleanup keeps undelivered quarantine (cli#1171)", () => {
  let tempRoot: string;
  let stub: StubFlair;
  let savedEnv: Record<string, string | undefined>;
  let clock: number;
  let verifyMode: "ok" | "fail";
  let agentRequests: number;
  let hold: { after: number; used: boolean; notify: () => void; wait: Promise<void>; release: () => void } | null;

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
    if (verifyMode === "ok") return undefined;
    agentRequests += 1;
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
    // Age receivedAt; timestamp is bound to the signed envelope, so leave it.
    record.receivedAt = new Date(clock - 49 * HOUR_MS).toISOString();
    Object.assign(record, extra);
    writeFileSync(path, JSON.stringify(record, null, 2), "utf-8");
  }

  function expiredCheckout(): string {
    return new Date(clock - LEASE_TIMEOUT_MS - 60_000).toISOString();
  }

  function advancePastLease(): void {
    clock += LEASE_TIMEOUT_MS + 60_000;
    setSystemTime(new Date(clock));
  }

  /** Two promoted cur/ records whose leases have expired. */
  async function twoExpiredRecords(): Promise<{ inbox: ReturnType<typeof getInbox>; files: string[] }> {
    sendMessage(OWNER, signedBody("first record"), SENDER);
    sendMessage(OWNER, signedBody("second record"), SENDER);
    expect((await checkMessages(OWNER)).length).toBe(2);
    const inbox = getInbox(OWNER);
    const files = recordFiles(inbox.cur);
    expect(files.length).toBe(2);
    for (const f of files) ageRecord(join(inbox.cur, f), { checkedOutAt: expiredCheckout() });
    return { inbox, files };
  }

  test("T1: a record whose stamp could not be taken while the mailbox lock was busy survives the poll", async () => {
    const { inbox, files } = await twoExpiredRecords();
    verifyMode = "fail";
    agentRequests = 0;
    const gate = holdNextFailure(2);
    const held = acquireMailLockSync(inbox.root, { timeoutMs: 0 });
    expect(held).not.toBeNull();
    const poll = checkMessages(OWNER);
    // The second verification is in flight; the first record's stamp already hit
    // the held lock. Release before the second record's stamp can run.
    await gate.started;
    held!.release();
    gate.release();
    await poll;

    const survivors = recordFiles(inbox.cur);
    expect(survivors.sort()).toEqual([...files].sort());
    const stamped = survivors.filter((f) => readRecord(join(inbox.cur, f)).reverifyUnavailableAt !== undefined);
    expect(stamped.length).toBe(1);

    verifyMode = "ok";
    const later = await checkMessages(OWNER);
    expect(later.length).toBe(2);
    const victimFile = survivors.find((f) => readRecord(join(inbox.cur, f)).reverifyUnavailableAt === undefined)!;
    const victimId = String(readRecord(join(inbox.cur, victimFile)).id);
    expect(ackMessage(OWNER, victimId)?.ackedAt).toEqual(expect.any(String));
    const acked = readRecord(join(inbox.cur, victimFile));
    expect(acked.read).toBe(true);
    expect(acked.ackedAt).toEqual(expect.any(String));
    expect(acked.checkedOutAt).toBeUndefined();
    advancePastLease();
    expect((await checkMessages(OWNER)).map((m) => m.id)).not.toContain(victimId);
  });

  test("T1: a record whose stamp write failed survives the poll", async () => {
    const { inbox, files } = await twoExpiredRecords();
    verifyMode = "fail";
    const restoreRename = patchShared(mailRecordFileTestHooks, "beforeRename", () => {
      throw Object.assign(new Error("EIO: i/o error, rename"), { code: "EIO" });
    });
    try { await checkMessages(OWNER); } finally { restoreRename(); }

    expect(recordFiles(inbox.cur).sort()).toEqual([...files].sort());
    for (const f of files) expect(readRecord(join(inbox.cur, f)).reverifyUnavailableAt).toBeUndefined();

    verifyMode = "ok";
    expect((await checkMessages(OWNER)).length).toBe(2);
    const victimFile = files[0]!;
    const victimId = String(readRecord(join(inbox.cur, victimFile)).id);
    expect(ackMessage(OWNER, victimId)?.ackedAt).toEqual(expect.any(String));
    const acked = readRecord(join(inbox.cur, victimFile));
    expect(acked.read).toBe(true);
    expect(acked.ackedAt).toEqual(expect.any(String));
    expect(acked.checkedOutAt).toBeUndefined();
    advancePastLease();
    expect((await checkMessages(OWNER)).map((m) => m.id)).not.toContain(victimId);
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

    // Both records wait on verification after one outage poll.
    verifyMode = "fail";
    await checkMessages(OWNER);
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
    await pollA;
    for (const f of files) expect(readRecord(join(inbox.cur, f)).reverifyUnavailableAt).toBeUndefined();

    // The refreshed checkout is not a stamp: past the lease it is ordinary GC.
    for (const f of files) ageRecord(join(inbox.cur, f), { checkedOutAt: expiredCheckout() });
    expect(gcMessages(OWNER)).toBe(2);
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

    const preload = join(tempRoot, "read-fault.ts");
    writeFileSync(preload, [
      'import { mock } from "bun:test";',
      'import * as fs from "node:fs";',
      'import { resolve } from "node:path";',
      `const target = resolve(${JSON.stringify(payload)});`,
      "const readFileSync = fs.readFileSync;",
      'mock.module("node:fs", () => ({',
      "  ...fs,",
      "  readFileSync: (path: any, ...rest: any[]) => {",
      '    if (resolve(String(path)) === target) throw Object.assign(new Error("EIO: i/o error, read"), { code: "EIO" });',
      "    return (readFileSync as any)(path, ...rest);",
      "  },",
      "}));",
    ].join("\n"));

    const run = await runMailCheck(preload);
    expect(run.status).toBe(0);
    expect(existsSync(payload)).toBe(true);
    expect(readFileSync(sidecar, "utf-8")).toBe(evidence);
  });

  test("T4: a failed reason rewrite keeps the previous evidence", async () => {
    const { payload, sidecar } = await quarantinedRecord();
    writeFileSync(sidecar, "class: verify-unavailable\nReason: first outage\n", "utf-8");

    const preload = join(tempRoot, "rename-fault.ts");
    writeFileSync(preload, [
      'import { mock } from "bun:test";',
      'import * as fs from "node:fs";',
      'import { resolve } from "node:path";',
      `const target = resolve(${JSON.stringify(sidecar)});`,
      "const renameSync = fs.renameSync;",
      'mock.module("node:fs", () => ({',
      "  ...fs,",
      "  renameSync: (from: any, to: any) => {",
      '    if (resolve(String(to)) === target) throw Object.assign(new Error("EIO: i/o error, rename"), { code: "EIO" });',
      "    return (renameSync as any)(from, to);",
      "  },",
      "}));",
    ].join("\n"));

    const run = await runMailCheck(preload);
    expect(run.status).toBe(0);
    expect(existsSync(payload)).toBe(true);
    expect(readFileSync(sidecar, "utf-8")).toContain("first outage");
  });

  test("T6: an incoming recovery stamp is cleared at promotion and cleanup runs on schedule", async () => {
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

  test("T6: an incoming wrapper's read/ackedAt does not exempt a quarantine", () => {
    const path = writeDlqRecord("wrapper-acked", { read: true, ackedAt: new Date(clock - 47 * HOUR_MS).toISOString() });
    writeFileSync(`${path}.reason`, "class: verify-unavailable\nReason: outage\n", "utf-8");
    expect(gcMessages(OWNER)).toBe(0);
    expect(existsSync(path)).toBe(true);
  });
});
