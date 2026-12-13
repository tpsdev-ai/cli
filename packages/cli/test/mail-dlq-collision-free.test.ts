/**
 * Lease recovery, a permanent nack and a rejected new/ record must not land on
 * a same-named RETRYABLE dlq/ source or its sidecar.
 *
 * Sequence on the real path (stub Flair, temp mail root, no internal mocking):
 *   1. A signed message arrives while Flair is down -> dlq/F, class verify-unavailable.
 *   2. A record with the SAME filename sits in cur/ or new/ (never verified).
 *   3. The unverified record is quarantined; the retryable original survives.
 * Expected: the original message and sidecar stay byte-identical and are
 * delivered on a later check.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { checkMessages, getInbox, nackMessage, promote, sendMessage } from "../src/utils/mail.js";
import { buildSignedEnvelope, startStubFlair, writeKeyFile, type StubFlair } from "./helpers/stub-flair.js";

const FLINT_SEED = Buffer.alloc(32, 0x01);
const KERN_SEED = Buffer.alloc(32, 0x02);
const SEEDS = { flint: FLINT_SEED, kern: KERN_SEED };

describe("dlq quarantine vs same-named retryable source", () => {
  let tempRoot: string;
  let stub: StubFlair;
  let savedEnv: Record<string, string | undefined>;

  beforeEach(() => {
    tempRoot = mkdtempSync(join(tmpdir(), "tps-f5-collision-"));
    const keysDir = join(tempRoot, "keys");
    stub = startStubFlair(SEEDS);
    writeKeyFile(keysDir, "kern", KERN_SEED);
    savedEnv = {};
    for (const k of ["HOME", "TPS_MAIL_DIR", "TPS_AGENT_ID", "FLAIR_URL", "FLAIR_KEY_PATH"]) savedEnv[k] = process.env[k];
    process.env.HOME = tempRoot;
    process.env.TPS_MAIL_DIR = join(tempRoot, "mail");
    process.env.FLAIR_URL = stub.url;
    process.env.FLAIR_KEY_PATH = join(keysDir, "kern.key");
  });

  afterEach(() => {
    stub.stop();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(tempRoot, { recursive: true, force: true });
  });

  const json = (dir: string) => (existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".json")) : []);

  /** Quarantine one signed message as retryable and return the dlq entry's state. */
  async function retryableOriginal() {
    const env = buildSignedEnvelope("flint", "kern", "original during outage", { flint: FLINT_SEED });
    sendMessage("kern", JSON.stringify(env), "flint");
    const inbox = getInbox("kern");
    const [file] = json(inbox.fresh);
    expect(file).toBeDefined();

    process.env.FLAIR_URL = "http://127.0.0.1:1";
    expect((await checkMessages("kern")).length).toBe(0);
    expect(json(inbox.dlq)).toEqual([file!]);
    expect(readFileSync(join(inbox.dlq, `${file}.reason`), "utf-8")).toContain("class: verify-unavailable");
    return {
      inbox,
      file: file!,
      original: readFileSync(join(inbox.dlq, file!), "utf-8"),
      sidecar: readFileSync(join(inbox.dlq, `${file}.reason`), "utf-8"),
    };
  }

  function assertOriginalIntact(inbox: ReturnType<typeof getInbox>, file: string, original: string, sidecar: string) {
    expect(existsSync(join(inbox.dlq, file))).toBe(true);
    expect(readFileSync(join(inbox.dlq, file), "utf-8")).toBe(original);
    expect(readFileSync(join(inbox.dlq, `${file}.reason`), "utf-8")).toBe(sidecar);
  }

  const strayCur = { id: "stray", from: "flint", to: "kern", body: "stray same-named record", timestamp: new Date().toISOString(), read: false };

  test("an unverified same-named cur/ record does not destroy the retryable dlq/ original", async () => {
    const { inbox, file, original, sidecar } = await retryableOriginal();

    mkdirSync(inbox.cur, { recursive: true });
    writeFileSync(join(inbox.cur, file), JSON.stringify(strayCur, null, 2));

    process.env.FLAIR_URL = stub.url;
    await checkMessages("kern");

    assertOriginalIntact(inbox, file, original, sidecar);
    const quarantined = json(inbox.dlq).filter((f) => f !== file);
    expect(quarantined.length).toBe(1);
    expect(readFileSync(join(inbox.dlq, quarantined[0]!), "utf-8")).toContain("stray same-named record");

    const later = await checkMessages("kern");
    expect(later.map((m) => m.body)).toContain("original during outage");
  });

  test("a permanent nackMessage does not destroy the retryable dlq/ original", async () => {
    const { inbox, file, original, sidecar } = await retryableOriginal();

    mkdirSync(inbox.cur, { recursive: true });
    writeFileSync(join(inbox.cur, file), JSON.stringify(strayCur, null, 2));

    expect(nackMessage("kern", "stray", "permanent failure", "permanent")).not.toBeNull();

    assertOriginalIntact(inbox, file, original, sidecar);
    const quarantined = json(inbox.dlq).filter((f) => f !== file);
    expect(quarantined.length).toBe(1);
    expect(readFileSync(join(inbox.dlq, quarantined[0]!), "utf-8")).toContain("stray same-named record");

    process.env.FLAIR_URL = stub.url;
    const later = await checkMessages("kern");
    expect(later.map((m) => m.body)).toContain("original during outage");
  });

  test("a rejected same-named new/ record does not destroy the retryable dlq/ original", async () => {
    const { inbox, file, original, sidecar } = await retryableOriginal();

    writeFileSync(join(inbox.fresh, file), JSON.stringify({ ...strayCur, body: "not a signed envelope" }, null, 2));
    const rejected = await promote("kern", join(inbox.fresh, file));
    expect(rejected.ok).toBe(false);

    assertOriginalIntact(inbox, file, original, sidecar);
    const quarantined = json(inbox.dlq).filter((f) => f !== file);
    expect(quarantined.length).toBe(1);
    expect(readFileSync(join(inbox.dlq, quarantined[0]!), "utf-8")).toContain("not a signed envelope");

    process.env.FLAIR_URL = stub.url;
    const later = await checkMessages("kern");
    expect(later.map((m) => m.body)).toContain("original during outage");
  });
});
