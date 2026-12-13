/**
 * The initial collision fixtures check while Flair is unavailable, then re-drive
 * the original message after preserving its record and reason bytes.
 */
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { checkMessages, getInbox, nackMessage, promote, sendMessage } from "../src/utils/mail.js";
import { buildSignedEnvelope, startStubFlair, writeKeyFile, type StubFlair } from "./helpers/stub-flair.js";

const FLINT_SEED = Buffer.alloc(32, 0x01);
const KERN_SEED = Buffer.alloc(32, 0x02);
const SEEDS = { flint: FLINT_SEED, kern: KERN_SEED };

afterEach(() => {
  mock.restore();
});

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
    mock.restore();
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
    const reason = readFileSync(join(inbox.dlq, `${file}.reason`), "utf-8");
    expect(reason).toContain("class: verify-unavailable");
    expect(reason).toContain("Reason: verification unavailable:");
    expect(existsSync(join(inbox.fresh, file!))).toBe(false);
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
    const reason = readFileSync(join(inbox.dlq, `${quarantined[0]}.reason`), "utf-8");
    expect(reason).toContain("class: unverified");
    expect(reason).toContain("Reason: record has no envelopeId (did not come through promotion)");
    expect(existsSync(join(inbox.cur, file))).toBe(false);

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
    expect(existsSync(join(inbox.cur, file))).toBe(false);

    process.env.FLAIR_URL = stub.url;
    const later = await checkMessages("kern");
    expect(later.map((m) => m.body)).toContain("original during outage");
  });

  test("a rejected same-named new/ record does not destroy the retryable dlq/ original", async () => {
    const { inbox, file, original, sidecar } = await retryableOriginal();

    writeFileSync(join(inbox.fresh, file), JSON.stringify({ ...strayCur, body: "not a signed envelope" }, null, 2));
    const rejected = await promote("kern", join(inbox.fresh, file));
    expect(rejected.ok).toBe(false);
    if (rejected.ok) throw new Error("expected rejection");

    assertOriginalIntact(inbox, file, original, sidecar);
    const quarantined = json(inbox.dlq).filter((f) => f !== file);
    expect(quarantined.length).toBe(1);
    expect(readFileSync(join(inbox.dlq, quarantined[0]!), "utf-8")).toContain("not a signed envelope");
    const reason = readFileSync(join(inbox.dlq, `${quarantined[0]}.reason`), "utf-8");
    expect(reason).toContain(`class: ${rejected.class}`);
    expect(reason).toContain(`Reason: ${rejected.reason}`);
    expect(existsSync(join(inbox.fresh, file))).toBe(false);

    process.env.FLAIR_URL = stub.url;
    const later = await checkMessages("kern");
    expect(later.map((m) => m.body)).toContain("original during outage");
  });

  function strayNew(body: string): { inbox: ReturnType<typeof getInbox>; path: string } {
    const inbox = getInbox("kern");
    mkdirSync(inbox.fresh, { recursive: true });
    const path = join(inbox.fresh, "record.json");
    writeFileSync(path, JSON.stringify({ id: `stray-${body}`, from: "flint", to: "kern", body, timestamp: new Date().toISOString(), read: false }, null, 2));
    return { inbox, path };
  }

  /** Record attempted dlq targets to check selection against existing entries. */
  function linkTargets(): string[] {
    const targets: string[] = [];
    const realLink = fs.linkSync;
    spyOn(fs, "linkSync").mockImplementation((src, dest) => {
      targets.push(String(dest));
      return realLink(src, dest);
    });
    return targets;
  }

  test("record-only occupancy in dlq/ moves the incoming record to a new name", async () => {
    const { inbox, path } = strayNew("record-only stray");
    const plain = join(inbox.dlq, "record.json");
    mkdirSync(inbox.dlq, { recursive: true });
    const existing = JSON.stringify({ id: "existing", from: "flint", to: "kern", body: "existing dlq record", timestamp: new Date().toISOString() });
    writeFileSync(plain, existing);
    const targets = linkTargets();

    expect((await promote("kern", path)).ok).toBe(false);

    expect(targets).not.toContain(plain);
    expect(readFileSync(plain, "utf-8")).toBe(existing);
    expect(readdirSync(inbox.fresh)).not.toContain("record.json");
    const moved = json(inbox.dlq).filter((f) => f !== "record.json");
    expect(moved).toHaveLength(1);
    expect(readFileSync(join(inbox.dlq, moved[0]!), "utf-8")).toContain("record-only stray");
    const reason = readFileSync(join(inbox.dlq, `${moved[0]}.reason`), "utf-8");
    expect(reason).toContain("class: invalid");
    expect(reason).toContain("Reason: body is not JSON (signed envelope required)");
  });

  test("sidecar-only occupancy in dlq/ moves the incoming record to a new name", async () => {
    const { inbox, path } = strayNew("sidecar-only stray");
    const plainSidecar = join(inbox.dlq, "record.json.reason");
    mkdirSync(inbox.dlq, { recursive: true });
    const existingSidecar = "class: verify-unavailable\nPromote rejected at 2026-01-01T00:00:00.000Z\nReason: outage\n";
    writeFileSync(plainSidecar, existingSidecar);
    const targets = linkTargets();

    expect((await promote("kern", path)).ok).toBe(false);

    expect(targets).not.toContain(join(inbox.dlq, "record.json"));
    expect(readFileSync(plainSidecar, "utf-8")).toBe(existingSidecar);
    expect(readdirSync(inbox.fresh)).not.toContain("record.json");
    const moved = json(inbox.dlq).filter((f) => f !== "record.json");
    expect(moved).toHaveLength(1);
    expect(readFileSync(join(inbox.dlq, moved[0]!), "utf-8")).toContain("sidecar-only stray");
    const reason = readFileSync(join(inbox.dlq, `${moved[0]}.reason`), "utf-8");
    expect(reason).toContain("class: invalid");
    expect(reason).toContain("Reason: body is not JSON (signed envelope required)");
  });

  test("a dangling symlink at the plain dlq name is treated as occupied", async () => {
    const { inbox, path } = strayNew("dangling stray");
    mkdirSync(inbox.dlq, { recursive: true });
    const plain = join(inbox.dlq, "record.json");
    const target = join(inbox.dlq, "missing-target.json");
    fs.symlinkSync(target, plain);
    const targets = linkTargets();

    expect((await promote("kern", path)).ok).toBe(false);

    expect(targets).not.toContain(plain);
    expect(fs.readlinkSync(plain)).toBe(target);
    expect(readdirSync(inbox.fresh)).not.toContain("record.json");
    const moved = json(inbox.dlq).filter((f) => f !== "record.json");
    expect(moved).toHaveLength(1);
    expect(readFileSync(join(inbox.dlq, moved[0]!), "utf-8")).toContain("dangling stray");
    const reason = readFileSync(join(inbox.dlq, `${moved[0]}.reason`), "utf-8");
    expect(reason).toContain("class: invalid");
    expect(reason).toContain("Reason: body is not JSON (signed envelope required)");
  });

  test("a terminal re-rejection replaces a retryable sidecar under the same name", async () => {
    const inbox = getInbox("kern");
    mkdirSync(inbox.dlq, { recursive: true });
    const name = "record.json";
    const record = JSON.stringify({ id: "terminal-stray", from: "flint", to: "kern", body: "not a signed envelope", timestamp: new Date().toISOString(), read: false });
    writeFileSync(join(inbox.dlq, name), record);
    writeFileSync(join(inbox.dlq, `${name}.reason`), "class: verify-unavailable\nPromote rejected at 2026-01-01T00:00:00.000Z\nReason: outage\n");
    process.env.FLAIR_URL = stub.url;

    await checkMessages("kern");

    expect(readFileSync(join(inbox.dlq, name), "utf-8")).toBe(record);
    const reason = readFileSync(join(inbox.dlq, `${name}.reason`), "utf-8");
    expect(reason).toContain("class: invalid");
    expect(reason).toContain("Reason: body is not JSON (signed envelope required)");
  });

  test("a second signed retryable record quarantined under a new name re-drives later", async () => {
    const { inbox, file } = await retryableOriginal();
    const secondEnvelope = buildSignedEnvelope("flint", "kern", "second during outage", { flint: FLINT_SEED });
    const second = { id: "second-id", from: "flint", to: "kern", body: JSON.stringify(secondEnvelope), timestamp: secondEnvelope.timestamp, read: false };
    writeFileSync(join(inbox.fresh, file), JSON.stringify(second, null, 2));

    expect((await checkMessages("kern")).length).toBe(0);
    const entries = json(inbox.dlq);
    expect(entries).toHaveLength(2);
    const renamed = entries.find((n) => n !== file)!;
    const reason = readFileSync(join(inbox.dlq, `${renamed}.reason`), "utf-8");
    expect(reason).toContain("class: verify-unavailable");
    expect(reason).toContain("Reason: verification unavailable:");
    expect(readdirSync(inbox.fresh)).not.toContain(file);

    process.env.FLAIR_URL = stub.url;
    const later = await checkMessages("kern");
    expect(later.map((m) => m.body)).toEqual(expect.arrayContaining(["original during outage", "second during outage"]));
  });

  test("a taken record name selects a different dlq target", async () => {
    const { inbox, path } = strayNew("not a signed envelope");
    mkdirSync(inbox.cur, { recursive: true });
    writeFileSync(join(inbox.cur, "record.json"), JSON.stringify({ id: "record-b", from: "flint", to: "kern", body: "competing nack", timestamp: new Date().toISOString(), read: false }, null, 2));

    const realLink = fs.linkSync;
    let injected = false;
    let inInjection = false;
    spyOn(fs, "linkSync").mockImplementation((src, dest) => {
      if (!inInjection && !injected && String(src).endsWith(join("new", "record.json")) && String(dest).endsWith(join("dlq", "record.json"))) {
        injected = true;
        inInjection = true;
        try {
          expect(nackMessage("kern", "record-b", "permanent failure", "permanent")).not.toBeNull();
        } finally {
          inInjection = false;
        }
      }
      return realLink(src, dest);
    });

    expect((await promote("kern", path)).ok).toBe(false);

    expect(readFileSync(join(inbox.dlq, "record.json"), "utf-8")).toContain("competing nack");
    expect(readdirSync(inbox.fresh)).not.toContain("record.json");
    expect(readdirSync(inbox.cur)).not.toContain("record.json");
    const moved = json(inbox.dlq).filter((f) => f !== "record.json");
    expect(moved).toHaveLength(1);
    expect(readFileSync(join(inbox.dlq, moved[0]!), "utf-8")).toContain("not a signed envelope");
    const reason = readFileSync(join(inbox.dlq, `${moved[0]}.reason`), "utf-8");
    expect(reason).toContain("class: invalid");
    expect(reason).toContain("Reason: body is not JSON (signed envelope required)");
  });
});
