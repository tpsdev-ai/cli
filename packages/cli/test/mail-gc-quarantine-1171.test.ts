/**
 * cli#1171: automatic cleanup must not delete undelivered mail that is waiting
 * for signature verification (a `verify-unavailable` quarantine), nor an
 * unacked cur/ record whose checkout is still open or whose re-verification is
 * still unavailable. Terminal records keep their current cleanup.
 *
 * The clock is injected (setSystemTime), the files are real, and nothing waits.
 */
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ackMessage, checkMessages, gcMessages, getInbox, LEASE_TIMEOUT_MS, sendMessage } from "../src/utils/mail.js";
import { buildSignedEnvelope, installStubFlairFetch, writeKeyFile, type StubFlair } from "./helpers/stub-flair.js";

const OWNER = "agent-a";
const SENDER = "agent-b";
const OWNER_SEED = Buffer.alloc(32, 0x11);
const SENDER_SEED = Buffer.alloc(32, 0x22);
const SEEDS = { [OWNER]: OWNER_SEED, [SENDER]: SENDER_SEED };
const HOUR_MS = 60 * 60 * 1000;

describe("mail cleanup keeps undelivered quarantine (cli#1171)", () => {
  let tempRoot: string;
  let stub: StubFlair | null = null;
  let savedEnv: Record<string, string | undefined>;
  let clock: number;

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
    stub = installStubFlairFetch(SEEDS);
    clock = Date.now();
    setSystemTime(new Date(clock));
  });

  afterEach(() => {
    restoreVerification();
    setSystemTime();
    for (const [name, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(tempRoot, { recursive: true, force: true });
  });

  /** Verification answers. */
  function startVerification(): void {
    stub = installStubFlairFetch(SEEDS);
  }

  /** Verification is unavailable (the fetch the client would use is restored). */
  function breakVerification(): void {
    restoreVerification();
  }

  function restoreVerification(): void {
    stub?.stop();
    stub = null;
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

  function ageRecord(path: string, extra: Record<string, unknown> = {}): void {
    const record = JSON.parse(readFileSync(path, "utf-8"));
    // Age receivedAt; timestamp is bound to the signed envelope, so leave it.
    record.receivedAt = new Date(clock - 49 * HOUR_MS).toISOString();
    Object.assign(record, extra);
    writeFileSync(path, JSON.stringify(record, null, 2), "utf-8");
  }

  test("T1: a verify-unavailable quarantine survives the hard cutoff and is delivered once after verification recovers", async () => {
    const sent = sendMessage(OWNER, signedBody("deliver me later"), SENDER);
    breakVerification();
    expect(await checkMessages(OWNER)).toEqual([]);

    const inbox = getInbox(OWNER);
    const [queueFile] = recordFiles(inbox.dlq);
    expect(queueFile).toBeDefined();
    expect(readFileSync(join(inbox.dlq, `${queueFile!}.reason`), "utf-8")).toContain("class: verify-unavailable");

    advance(49);
    expect(await checkMessages(OWNER)).toEqual([]);
    expect(await checkMessages(OWNER)).toEqual([]);
    expect(existsSync(join(inbox.dlq, queueFile!))).toBe(true);

    startVerification();
    const delivered = await checkMessages(OWNER);
    expect(delivered.map((m) => m.id)).toEqual([sent.id]);
    expect(ackMessage(OWNER, sent.id)?.ackedAt).toEqual(expect.any(String));
    expect(await checkMessages(OWNER)).toEqual([]);
    expect(recordFiles(inbox.dlq)).toEqual([]);
  });

  test("T2: an expired terminal refusal is still collected in the same poll as the quarantine survivor", async () => {
    sendMessage(OWNER, signedBody("kept for verification"), SENDER);
    breakVerification();
    expect(await checkMessages(OWNER)).toEqual([]);

    const inbox = getInbox(OWNER);
    const [queueFile] = recordFiles(inbox.dlq);
    expect(queueFile).toBeDefined();
    const terminalFile = "2026-01-01-msg-terminal.json";
    writeFileSync(join(inbox.dlq, terminalFile), JSON.stringify({
      id: "msg-terminal",
      from: SENDER,
      to: OWNER,
      body: "refused for good",
      timestamp: new Date(clock - 49 * HOUR_MS).toISOString(),
      receivedAt: new Date(clock - 49 * HOUR_MS).toISOString(),
      read: false,
    }, null, 2), "utf-8");
    writeFileSync(join(inbox.dlq, `${terminalFile}.reason`), "class: invalid\nPromote rejected\nReason: forged signature\n", "utf-8");

    advance(49);
    expect(gcMessages(OWNER)).toBe(1);
    expect(existsSync(join(inbox.dlq, queueFile!))).toBe(true);
    expect(existsSync(join(inbox.dlq, terminalFile))).toBe(false);
  });

  test("T3: an expired unacked cur/ record with an open checkout survives; once the checkout ends it is collected", async () => {
    const sent = sendMessage(OWNER, signedBody("checked out"), SENDER);
    expect((await checkMessages(OWNER)).map((m) => m.id)).toEqual([sent.id]);

    const inbox = getInbox(OWNER);
    const [curFile] = recordFiles(inbox.cur);
    expect(curFile).toBeDefined();
    const path = join(inbox.cur, curFile!);
    ageRecord(path, { checkedOutAt: new Date(clock).toISOString(), checkedOutBy: OWNER });

    expect(gcMessages(OWNER)).toBe(0);
    expect(existsSync(path)).toBe(true);

    ageRecord(path, {
      checkedOutAt: new Date(clock - LEASE_TIMEOUT_MS - 60_000).toISOString(),
      checkedOutBy: OWNER,
    });
    expect(gcMessages(OWNER)).toBe(1);
    expect(existsSync(path)).toBe(false);
  });

  test("T4: an expired unacked cur/ record waiting on unavailable re-verification survives, and is delivered once after recovery", async () => {
    const sent = sendMessage(OWNER, signedBody("re-verify me"), SENDER);
    expect((await checkMessages(OWNER)).map((m) => m.id)).toEqual([sent.id]);

    const inbox = getInbox(OWNER);
    const [curFile] = recordFiles(inbox.cur);
    expect(curFile).toBeDefined();
    const path = join(inbox.cur, curFile!);
    ageRecord(path, {
      checkedOutAt: new Date(clock - LEASE_TIMEOUT_MS - 60_000).toISOString(),
      checkedOutBy: OWNER,
    });

    breakVerification();
    expect(await checkMessages(OWNER)).toEqual([]);
    expect(existsSync(path)).toBe(true);
    expect(JSON.parse(readFileSync(path, "utf-8")).reverifyUnavailableAt).toEqual(expect.any(String));

    expect(await checkMessages(OWNER)).toEqual([]);
    expect(existsSync(path)).toBe(true);

    startVerification();
    const delivered = await checkMessages(OWNER);
    expect(delivered.map((m) => m.id)).toEqual([sent.id]);
    expect(ackMessage(OWNER, sent.id)?.ackedAt).toEqual(expect.any(String));
    expect(await checkMessages(OWNER)).toEqual([]);
  });

  test("T5: a dlq record whose .reason sidecar cannot be read is not treated as terminal", () => {
    const inbox = getInbox(OWNER);
    const file = "2026-01-01-msg-sidecar.json";
    writeFileSync(join(inbox.dlq, file), JSON.stringify({
      id: "msg-sidecar",
      from: SENDER,
      to: OWNER,
      body: "class unknown",
      timestamp: new Date(clock - 49 * HOUR_MS).toISOString(),
      receivedAt: new Date(clock - 49 * HOUR_MS).toISOString(),
      read: false,
    }, null, 2), "utf-8");
    // A directory in the sidecar's place: reading it fails for every uid.
    mkdirSync(join(inbox.dlq, `${file}.reason`));

    expect(gcMessages(OWNER)).toBe(0);
    expect(existsSync(join(inbox.dlq, file))).toBe(true);
  });
});
