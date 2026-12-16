/**
 * cli#1171: the agent's promotion paths remove the three local-state fields a
 * sender's wrapper can carry, and copy the envelope string unchanged. Records
 * placed that way are collected after the hard cutoff; a CLI-stamped control is
 * kept. Real local outbox relay, both real MailClient APIs, standalone
 * gcMessages.
 */
import { afterEach, beforeEach, describe, expect, mock, setSystemTime, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import * as ed from "@noble/ed25519";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MailClient } from "@tpsdev-ai/agent";
import { checkMessages, gcMessages, getInbox } from "../src/utils/mail.js";
import { deliverPendingMail } from "../src/utils/mail-relay.js";
import { buildSignedEnvelope, installStubFlairFetch, writeKeyFile, type StubFlair } from "./helpers/stub-flair.js";

const OWNER = "agent-a";
const SENDER = "agent-b";
const OWNER_SEED = Buffer.alloc(32, 0x11);
const SENDER_SEED = Buffer.alloc(32, 0x22);
const HOUR_MS = 60 * 60 * 1000;

afterEach(() => { mock.restore(); });

describe("agent promotion clears incoming local state (cli#1171)", () => {
  let root: string;
  let mailDir: string;
  let stub: StubFlair;
  let savedEnv: Record<string, string | undefined>;
  let clock: number;
  let verifyMode: "ok" | "fail";

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "mail-gc-1171-c1-"));
    mailDir = join(root, "mail");
    const keys = join(root, "keys");
    writeKeyFile(keys, OWNER, OWNER_SEED);
    savedEnv = {};
    for (const name of ["HOME", "TPS_MAIL_DIR", "TPS_AGENT_ID", "FLAIR_URL", "FLAIR_KEY_PATH"]) {
      savedEnv[name] = process.env[name];
    }
    process.env.HOME = root;
    process.env.TPS_MAIL_DIR = mailDir;
    process.env.TPS_AGENT_ID = OWNER;
    process.env.FLAIR_URL = "http://flair.test";
    process.env.FLAIR_KEY_PATH = join(keys, `${OWNER}.key`);
    verifyMode = "ok";
    // The CLI's verification reads go over fetch; the agent's use the client below.
    stub = installStubFlairFetch({ [OWNER]: OWNER_SEED, [SENDER]: SENDER_SEED }, async (_req, url) => {
      if (!url.pathname.startsWith("/Agent/")) return undefined;
      if (verifyMode === "ok") return undefined;
      throw new Error("verification transport failed");
    });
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
    rmSync(root, { recursive: true, force: true });
  });

  function advance(hours: number): void {
    clock += hours * HOUR_MS;
    setSystemTime(new Date(clock));
  }

  /** A sender's outbox record, moved into the recipient's new/ by the real relay. */
  function plantOutbox(name: string, extra: Record<string, unknown> = {}, pretty = false): { messageId: string; envelope: string } {
    const env = buildSignedEnvelope(SENDER, OWNER, `body of ${name}`, { [SENDER]: SENDER_SEED }, { messageId: `msg-${name}` });
    const envelope = pretty ? JSON.stringify(env, null, 2) : JSON.stringify(env);
    const outbox = join(mailDir, SENDER, "outbox");
    mkdirSync(outbox, { recursive: true });
    writeFileSync(join(outbox, `${name}.json`), JSON.stringify({
      from: SENDER,
      to: OWNER,
      body: envelope,
      sentAt: new Date(clock).toISOString(),
      timestamp: new Date(clock).toISOString(),
      ...extra,
    }), "utf-8");
    return { messageId: env.messageId, envelope };
  }

  function mailClient(): MailClient {
    const keys: Record<string, Buffer> = { [OWNER]: OWNER_SEED, [SENDER]: SENDER_SEED };
    return new MailClient(mailDir, undefined, OWNER, {
      async getAgent(name: string) {
        const seed = keys[name];
        return seed === undefined ? null : { publicKey: Buffer.from(ed.getPublicKey(seed)) };
      },
    });
  }

  function curPathOf(messageId: string): string {
    const inbox = getInbox(OWNER);
    for (const file of readdirSync(inbox.cur)) {
      if (!file.endsWith(".json")) continue;
      const path = join(inbox.cur, file);
      const record = JSON.parse(readFileSync(path, "utf-8"));
      // A CLI-promoted record keeps the envelope in its own field; an
      // agent-promoted one keeps the wrapper and its body is the envelope.
      const id = record.envelope?.messageId ?? JSON.parse(record.body).messageId;
      if (id === messageId) return path;
    }
    throw new Error(`no cur/ record for ${messageId}`);
  }

  test("C1: records the agent placed are collected after the hard cutoff; a CLI-stamped control is kept", async () => {
    // The CLI control comes first: promote it, then fail one recovery so the
    // CLI stamps the record the standalone GC must keep.
    const control = plantOutbox("control");
    expect(deliverPendingMail(mailDir)).toBe(1);
    expect((await checkMessages(OWNER)).map((m) => m.body)).toEqual(["body of control"]);
    // The promotion poll leased the record; wait out the lease so the next
    // poll re-verifies it and the CLI writes its stamp.
    advance(1);
    verifyMode = "fail";
    expect(await checkMessages(OWNER)).toEqual([]);
    verifyMode = "ok";
    const controlPath = curPathOf(control.messageId);
    expect(JSON.parse(readFileSync(controlPath, "utf-8")).reverifyUnavailableAt).toEqual(expect.any(String));

    // Each agent wrapper carries all three local-state fields. The receipt date
    // is already past the hard cutoff on its own; the checkout is in the future,
    // so a record whose checkout survived would still look checked out to GC.
    const localState = {
      receivedAt: new Date(clock - 50 * HOUR_MS).toISOString(),
      checkedOutAt: new Date(clock + 50 * HOUR_MS).toISOString(),
      checkedOutBy: SENDER,
      reverifyUnavailableAt: new Date(clock).toISOString(),
    };

    // Batch path: checkNewMail().
    const batch = plantOutbox("batch", localState, true);
    expect(deliverPendingMail(mailDir)).toBe(1);
    const received = await mailClient().checkNewMail();
    expect(received.map((m) => m.verifiedEnvelope?.messageId)).toEqual([batch.messageId]);

    // Delivery path: deliverNext() + completeDelivery().
    const delivery = plantOutbox("delivery", localState, true);
    expect(deliverPendingMail(mailDir)).toBe(1);
    const client = mailClient();
    const next = await client.deliverNext();
    expect(next.status).toBe("delivered");
    if (next.status !== "delivered") throw new Error("not delivered");
    expect(next.delivery.message.verifiedEnvelope!.messageId).toBe(delivery.messageId);
    expect(await client.completeDelivery(next.delivery)).toEqual({ status: "completed" });

    const batchPath = curPathOf(batch.messageId);
    const deliveryPath = curPathOf(delivery.messageId);
    for (const [path, envelope] of [[batchPath, batch.envelope], [deliveryPath, delivery.envelope]] as const) {
      const record = JSON.parse(readFileSync(path, "utf-8"));
      expect(record.reverifyUnavailableAt).toBeUndefined();
      expect(record.checkedOutAt).toBeUndefined();
      expect(record.checkedOutBy).toBeUndefined();
      // The envelope string is copied unchanged, whitespace included.
      expect(record.body).toBe(envelope);
      expect(existsSync(path)).toBe(true);
    }
    expect(readdirSync(getInbox(OWNER).dlq)).toEqual([]);

    advance(49);
    expect(gcMessages(OWNER)).toBe(2);
    expect(existsSync(batchPath)).toBe(false);
    expect(existsSync(deliveryPath)).toBe(false);
    expect(existsSync(controlPath)).toBe(true);
  });

  /** The wrapper a sender's outbox carries: all three local-state fields, a past receipt and a future checkout. */
  function senderLocalState(): Record<string, unknown> {
    return {
      receivedAt: new Date(clock - 50 * HOUR_MS).toISOString(),
      checkedOutAt: new Date(clock + 50 * HOUR_MS).toISOString(),
      checkedOutBy: SENDER,
      reverifyUnavailableAt: new Date(clock).toISOString(),
    };
  }

  /** One counted EIO on lstat of `srcPath`, thrown only from the sanitizer's own call. */
  function failSanitizerLstatOnce(srcPath: string): () => number {
    const original = lstatSync;
    let faults = 0;
    spyOn(fs, "lstatSync").mockImplementation(((target: Parameters<typeof lstatSync>[0], options?: unknown) => {
      const fromSanitizer = (new Error().stack ?? "").includes("clearIncomingLocalState");
      if (fromSanitizer && String(target) === srcPath && faults === 0) {
        faults += 1;
        throw Object.assign(new Error("EIO: i/o error, lstat"), { code: "EIO", path: srcPath });
      }
      return original(target, options as never);
    }) as typeof lstatSync);
    return () => faults;
  }

  test("B1a: checkNewMail leaves a record whose sanitizer lstat failed in new/, then presents it cleared", async () => {
    const seeded = plantOutbox("b1a", senderLocalState(), true);
    expect(deliverPendingMail(mailDir)).toBe(1);
    const inbox = getInbox(OWNER);
    const [file] = readdirSync(inbox.fresh);
    if (file === undefined) throw new Error("no record in new/");
    const srcPath = join(inbox.fresh, file);
    const intact = readFileSync(srcPath, "utf-8");
    const faults = failSanitizerLstatOnce(srcPath);

    expect(await mailClient().checkNewMail()).toEqual([]);
    expect(faults()).toBe(1);
    expect(readdirSync(inbox.fresh)).toEqual([file]);
    expect(readFileSync(srcPath, "utf-8")).toBe(intact);
    expect(readdirSync(inbox.cur)).toEqual([]);
    expect(readdirSync(inbox.dlq)).toEqual([]);

    const presented = await mailClient().checkNewMail();
    expect(presented.map((m) => m.verifiedEnvelope?.messageId)).toEqual([seeded.messageId]);
    const placed = JSON.parse(readFileSync(curPathOf(seeded.messageId), "utf-8"));
    expect(placed.reverifyUnavailableAt).toBeUndefined();
    expect(placed.checkedOutAt).toBeUndefined();
    expect(placed.checkedOutBy).toBeUndefined();
    expect(placed.body).toBe(seeded.envelope);
  });

  test("B1b: deliverNext leaves a record whose sanitizer lstat failed in new/, then delivers it cleared", async () => {
    const seeded = plantOutbox("b1b", senderLocalState(), true);
    expect(deliverPendingMail(mailDir)).toBe(1);
    const inbox = getInbox(OWNER);
    const [file] = readdirSync(inbox.fresh);
    if (file === undefined) throw new Error("no record in new/");
    const srcPath = join(inbox.fresh, file);
    const intact = readFileSync(srcPath, "utf-8");
    const faults = failSanitizerLstatOnce(srcPath);

    const client = mailClient();
    expect(await client.deliverNext()).not.toMatchObject({ status: "delivered" });
    expect(faults()).toBe(1);
    expect(readdirSync(inbox.fresh)).toEqual([file]);
    expect(readFileSync(srcPath, "utf-8")).toBe(intact);
    expect(readdirSync(inbox.cur)).toEqual([]);
    expect(readdirSync(inbox.dlq)).toEqual([]);

    const next = await client.deliverNext();
    expect(next.status).toBe("delivered");
    if (next.status !== "delivered") throw new Error("not delivered");
    expect(next.delivery.message.verifiedEnvelope?.messageId).toBe(seeded.messageId);
    expect(await client.completeDelivery(next.delivery)).toEqual({ status: "completed" });
    const placed = JSON.parse(readFileSync(curPathOf(seeded.messageId), "utf-8"));
    expect(placed.reverifyUnavailableAt).toBeUndefined();
    expect(placed.checkedOutAt).toBeUndefined();
    expect(placed.checkedOutBy).toBeUndefined();
    expect(placed.body).toBe(seeded.envelope);
  });

  /** A symlink in new/ whose target is a valid wrapper carrying a local-state field. */
  function plantSymlink(): { inbox: ReturnType<typeof getInbox>; link: string; target: string; wrapperText: string } {
    const env = buildSignedEnvelope(SENDER, OWNER, "body of symlinked", { [SENDER]: SENDER_SEED }, { messageId: "msg-symlinked" });
    const wrapperText = JSON.stringify({
      from: SENDER,
      to: OWNER,
      body: JSON.stringify(env),
      sentAt: new Date(clock).toISOString(),
      timestamp: new Date(clock).toISOString(),
      reverifyUnavailableAt: new Date(clock).toISOString(),
    });
    const target = join(root, "symlink-target.json");
    writeFileSync(target, wrapperText, "utf-8");
    const inbox = getInbox(OWNER);
    const link = join(inbox.fresh, "symlinked.json");
    symlinkSync(target, link);
    return { inbox, link, target, wrapperText };
  }

  function expectRefused(planted: ReturnType<typeof plantSymlink>): void {
    expect(readdirSync(planted.inbox.cur)).toEqual([]);
    expect(readdirSync(planted.inbox.dlq)).toEqual([]);
    expect(readFileSync(planted.target, "utf-8")).toBe(planted.wrapperText);
    expect(existsSync(planted.link)).toBe(true);
    expect(lstatSync(planted.link).isSymbolicLink()).toBe(true);
  }

  test("C2a: checkNewMail refuses a symlinked new/ record and leaves it in place", async () => {
    const planted = plantSymlink();
    expect(await mailClient().checkNewMail()).toEqual([]);
    expectRefused(planted);
  });

  test("C2b: deliverNext refuses a symlinked new/ record and leaves it in place", async () => {
    const planted = plantSymlink();
    expect(await mailClient().deliverNext()).not.toMatchObject({ status: "delivered" });
    expectRefused(planted);
  });
});
