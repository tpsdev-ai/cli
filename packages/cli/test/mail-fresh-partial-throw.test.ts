import { createPatchShared } from "./helpers/patch-shared.js";
const patchShared = createPatchShared();
import { afterEach, beforeEach, expect, spyOn, test, mock } from "bun:test";
import * as fs from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { FlairClient } from "../src/utils/flair-client.js";
import { checkMessages, getInbox, promote, sendMessage, type PromoteRejectClass } from "../src/utils/mail.js";
import { buildSignedEnvelope, pubkeyFromSeed } from "./helpers/stub-flair.js";

const seed = Buffer.alloc(32, 3);
let root: string;
let oldMail: string | undefined;
const verifierState = { value: undefined as unknown as ReturnType<typeof spyOn> };
beforeEach(() => {
  root = fs.mkdtempSync(join(tmpdir(), "fresh-partial-"));
  oldMail = process.env.TPS_MAIL_DIR;
  process.env.TPS_MAIL_DIR = root;
  patchShared(verifierState, "value", spyOn(FlairClient.prototype, "getAgentForVerification").mockResolvedValue({ id: "agent-b", name: "agent-b", publicKey: pubkeyFromSeed(seed).toString("base64") }));
});
afterEach(() => {
  mock.restore();
});
afterEach(() => {
  if (oldMail === undefined) delete process.env.TPS_MAIL_DIR; else process.env.TPS_MAIL_DIR = oldMail;
  fs.rmSync(root, { recursive: true, force: true });
});

test("checkMessages returns the promotions before and after a throwing one and defers automatic GC", async () => {
  const inbox = getInbox("agent-a");
  const expired = new Date(Date.now() - 49 * 60 * 60 * 1000).toISOString();
  // A record in cur/ that automatic GC removes when it runs.
  const victim = sendMessage("agent-a", JSON.stringify(buildSignedEnvelope("agent-b", "agent-a", "gc-victim", { "agent-b": seed })), "agent-b").filePath;
  await checkMessages("agent-a");
  const victimPath = join(inbox.cur, victim.split("/").pop()!);
  const victimRecord = JSON.parse(fs.readFileSync(victimPath, "utf8"));
  fs.writeFileSync(victimPath, JSON.stringify({ ...victimRecord, timestamp: expired, receivedAt: expired, read: true, ackedAt: expired }));
  const victimSnapshot = fs.readFileSync(victimPath, "utf8");

  const bodyOf = new Map<string, string>();
  for (const body of ["first", "second", "third"]) {
    const src = sendMessage("agent-a", JSON.stringify(buildSignedEnvelope("agent-b", "agent-a", body, { "agent-b": seed })), "agent-b").filePath;
    bodyOf.set(src.split("/").pop()!, body);
  }
  // The record listed second becomes a relayed record whose relay-acceptance
  // stripe cannot be created (a file squats the lock root), so promote() throws
  // with one new/ record promoted before it and one after it.
  const order = fs.readdirSync(inbox.fresh, { withFileTypes: true }).filter((e) => e.isFile() && e.name.endsWith(".json")).map((e) => e.name);
  expect(order).toHaveLength(3);
  const middle = join(inbox.fresh, order[1]!);
  const record = JSON.parse(fs.readFileSync(middle, "utf8"));
  fs.writeFileSync(middle, JSON.stringify({ ...record, relayDelivery: { branchId: "branch-a", id: record.id } }));
  const middleSnapshot = fs.readFileSync(middle, "utf8");
  fs.writeFileSync(join(root, ".relay-accept-locks"), "not a directory");
  const stderr = spyOn(console, "error").mockImplementation(() => {});
  const bodiesInCur = () => fs.readdirSync(inbox.cur).filter((f) => f.endsWith(".json"))
    .map((f) => JSON.parse(fs.readFileSync(join(inbox.cur, f), "utf8")).body as string).sort();

  const handedOver = (await checkMessages("agent-a")).map((r) => r.body);
  const expectedFirstPass = [bodyOf.get(order[0]!)!, bodyOf.get(order[2]!)!].sort();
  expect([...handedOver].sort()).toEqual(expectedFirstPass);
  expect(bodiesInCur()).toEqual([...expectedFirstPass, "gc-victim"].sort());
  // The throwing record is not returned and stays in new/ for a later check.
  expect(fs.readFileSync(middle, "utf8")).toBe(middleSnapshot);
  // The failure is reported with the file, not swallowed.
  const diagnostic = stderr.mock.calls.filter(([line]) => String(line).includes(`[mail] promotion of ${order[1]} failed:`));
  expect(diagnostic).toHaveLength(1);
  expect(String(diagnostic[0]![0])).toContain("ENOTDIR");
  // The check that saw the throw ran no automatic GC.
  expect(fs.readFileSync(victimPath, "utf8")).toBe(victimSnapshot);

  // Fault clears; the next check promotes the retained record and runs GC.
  fs.rmSync(join(root, ".relay-accept-locks"));
  expect((await checkMessages("agent-a")).map((r) => r.body)).toEqual([bodyOf.get(order[1]!)!]);
  expect(fs.existsSync(middle)).toBe(false);
  expect(fs.existsSync(victimPath)).toBe(false);
});

test("a promotion failure escapes every CR and LF in the file name and the error detail", async () => {
  const detailRoot = join(root, "detail\r1\nx\rd2\ny");
  fs.mkdirSync(detailRoot);
  process.env.TPS_MAIL_DIR = detailRoot;
  const inbox = getInbox("agent-a");
  const src = sendMessage("agent-a", JSON.stringify(buildSignedEnvelope("agent-b", "agent-a", "escaped", { "agent-b": seed })), "agent-b").filePath;
  const record = JSON.parse(fs.readFileSync(src, "utf8"));
  const target = join(inbox.fresh, "a\rb\nc\rd\ne.json");
  fs.renameSync(src, target);
  fs.writeFileSync(target, JSON.stringify({ ...record, relayDelivery: { branchId: "branch-a", id: record.id } }));
  fs.writeFileSync(join(detailRoot, ".relay-accept-locks"), "not a directory");
  const stderr = spyOn(console, "error").mockImplementation(() => {});

  expect(await checkMessages("agent-a")).toEqual([]);
  expect(stderr.mock.calls).toHaveLength(1);
  expect(stderr.mock.calls[0]).toHaveLength(1);
  expect(typeof stderr.mock.calls[0]![0]).toBe("string");
  const line = String(stderr.mock.calls[0]![0]);
  expect(line).toContain("[mail] promotion of a\\rb\\nc\\rd\\ne.json failed:");
  expect(line).toContain("detail\\r1\\nx\\rd2\\ny");
  expect(line.includes("\r")).toBe(false);
  expect(line.includes("\n")).toBe(false);
  expect(line.split("\\r").length - 1).toBe(4);
  expect(line.split("\\n").length - 1).toBe(4);
  expect(fs.existsSync(target)).toBe(true);
});

test("a promotion failure escapes every CR and LF in the error detail", async () => {
  const detailRoot = join(root, "d\r1\nx\rd2\ny");
  fs.mkdirSync(detailRoot);
  process.env.TPS_MAIL_DIR = detailRoot;
  const inbox = getInbox("agent-a");
  const src = sendMessage("agent-a", JSON.stringify(buildSignedEnvelope("agent-b", "agent-a", "detail", { "agent-b": seed })), "agent-b").filePath;
  const record = JSON.parse(fs.readFileSync(src, "utf8"));
  const target = join(inbox.fresh, "plain\r1\nx\rd2\ne.json");
  fs.renameSync(src, target);
  fs.writeFileSync(target, JSON.stringify({ ...record, relayDelivery: { branchId: "branch-a", id: record.id } }));
  fs.writeFileSync(join(detailRoot, ".relay-accept-locks"), "not a directory");
  const stderr = spyOn(console, "error").mockImplementation(() => {});

  expect(await checkMessages("agent-a")).toEqual([]);
  expect(stderr.mock.calls).toHaveLength(1);
  expect(stderr.mock.calls[0]).toHaveLength(1);
  expect(typeof stderr.mock.calls[0]![0]).toBe("string");
  const line = String(stderr.mock.calls[0]![0]);
  expect(line).toContain("[mail] promotion of plain\\r1\\nx\\rd2\\ne.json failed:");
  expect(line).toContain("d\\r1\\nx\\rd2\\ny");
  expect(line.includes("\r")).toBe(false);
  expect(line.includes("\n")).toBe(false);
  expect(line.split("\\r").length - 1).toBe(4);
  expect(line.split("\\n").length - 1).toBe(4);
  expect(fs.existsSync(target)).toBe(true);
});

test("a dead-letter failure escapes every CR and LF in the file name and the error detail", async () => {
  const detailRoot = join(root, "dead\r1\nx");
  fs.mkdirSync(detailRoot);
  process.env.TPS_MAIL_DIR = detailRoot;
  const inbox = getInbox("agent-a");
  const target = join(inbox.fresh, "plain\r1\nx\rd.json");
  fs.writeFileSync(target, "not json");
  // A file where dlq/ belongs makes the dead-letter move throw.
  fs.rmdirSync(inbox.dlq);
  fs.writeFileSync(inbox.dlq, "not a directory");
  const stderr = spyOn(console, "error").mockImplementation(() => {});

  expect(await promote("agent-a", target)).toEqual({ ok: false, class: "invalid", reason: expect.any(String) });
  expect(stderr.mock.calls).toHaveLength(1);
  expect(stderr.mock.calls[0]).toHaveLength(1);
  expect(typeof stderr.mock.calls[0]![0]).toBe("string");
  const line = String(stderr.mock.calls[0]![0]);
  expect(line).toContain("[mail] failed to dead-letter plain\\r1\\nx\\rd.json:");
  expect(line).toContain("dead\\r1\\nx");
  expect(line.includes("\r")).toBe(false);
  expect(line.includes("\n")).toBe(false);
});

test("one check reports each of two throwing fresh records and delivers both after recovery", async () => {
  const inbox = getInbox("agent-a");
  const bodyOf = new Map<string, string>();
  for (const body of ["first", "second", "third", "fourth", "fifth"]) {
    const src = sendMessage("agent-a", JSON.stringify(buildSignedEnvelope("agent-b", "agent-a", body, { "agent-b": seed })), "agent-b").filePath;
    bodyOf.set(src.split("/").pop()!, body);
  }
  const order = fs.readdirSync(inbox.fresh, { withFileTypes: true }).filter((e) => e.isFile() && e.name.endsWith(".json")).map((e) => e.name);
  expect(order).toHaveLength(5);
  const throwing = [order[1]!, order[3]!];
  const snapshots = new Map<string, string>();
  for (const name of throwing) {
    const path = join(inbox.fresh, name);
    const record = JSON.parse(fs.readFileSync(path, "utf8"));
    fs.writeFileSync(path, JSON.stringify({ ...record, relayDelivery: { branchId: "branch-a", id: record.id } }));
    snapshots.set(path, fs.readFileSync(path, "utf8"));
  }
  fs.writeFileSync(join(root, ".relay-accept-locks"), "not a directory");
  const stderr = spyOn(console, "error").mockImplementation(() => {});

  const delivered = (await checkMessages("agent-a")).map((r) => r.body).sort();
  expect(delivered).toEqual([bodyOf.get(order[0]!)!, bodyOf.get(order[2]!)!, bodyOf.get(order[4]!)!].sort());
  expect(stderr.mock.calls).toHaveLength(2);
  for (const name of throwing) {
    const path = join(inbox.fresh, name);
    const named = stderr.mock.calls.filter(([line]) => String(line).includes(`[mail] promotion of ${name} failed:`));
    expect(named).toHaveLength(1);
    expect(String(named[0]![0])).toContain("ENOTDIR");
    expect(fs.readFileSync(path, "utf8")).toBe(snapshots.get(path)!);
  }

  // Fault clears; the next check delivers both retained records.
  fs.rmSync(join(root, ".relay-accept-locks"));
  expect((await checkMessages("agent-a")).map((r) => r.body).sort()).toEqual([bodyOf.get(throwing[0]!)!, bodyOf.get(throwing[1]!)!].sort());
});

test("a check that returns nothing with only throwing sources runs no automatic GC", async () => {
  const inbox = getInbox("agent-a");
  const expired = new Date(Date.now() - 49 * 60 * 60 * 1000).toISOString();
  const sources: string[] = [];
  for (const body of ["retained-a", "retained-b"]) {
    const src = sendMessage("agent-a", JSON.stringify(buildSignedEnvelope("agent-b", "agent-a", body, { "agent-b": seed })), "agent-b").filePath;
    const path = join(inbox.fresh, src.split("/").pop()!);
    const record = JSON.parse(fs.readFileSync(path, "utf8"));
    fs.writeFileSync(path, JSON.stringify({ ...record, timestamp: expired, receivedAt: expired, relayDelivery: { branchId: "branch-a", id: record.id } }));
    sources.push(path);
  }
  const snapshots = sources.map((path) => fs.readFileSync(path, "utf8"));
  fs.writeFileSync(join(root, ".relay-accept-locks"), "not a directory");
  const stderr = spyOn(console, "error").mockImplementation(() => {});

  // Poll 1: both promotions throw and the check returns no message. GC would
  // remove the old sources, so they must survive.
  expect(await checkMessages("agent-a")).toEqual([]);
  for (const [index, path] of sources.entries()) expect(fs.readFileSync(path, "utf8")).toBe(snapshots[index]!);
  for (const path of sources) {
    const name = path.split("/").pop()!;
    expect(stderr.mock.calls.filter(([line]) => String(line).includes(`[mail] promotion of ${name} failed:`))).toHaveLength(1);
  }
  stderr.mockClear();

  // Poll 2: a retryable dlq/ re-drive throws too, so both throw flags are set.
  fs.mkdirSync(inbox.dlq, { recursive: true });
  const dlqSource = sendMessage("agent-a", JSON.stringify(buildSignedEnvelope("agent-b", "agent-a", "retained-c", { "agent-b": seed })), "agent-b").filePath;
  const dlqPath = join(inbox.dlq, dlqSource.split("/").pop()!);
  fs.renameSync(dlqSource, dlqPath);
  const dlqRecord = JSON.parse(fs.readFileSync(dlqPath, "utf8"));
  fs.writeFileSync(dlqPath, JSON.stringify({ ...dlqRecord, timestamp: expired, receivedAt: expired, relayDelivery: { branchId: "branch-a", id: dlqRecord.id } }));
  fs.writeFileSync(`${dlqPath}.reason`, "class: verify-unavailable\n");
  const dlqSnapshot = fs.readFileSync(dlqPath, "utf8");
  const reasonSnapshot = fs.readFileSync(`${dlqPath}.reason`, "utf8");

  expect(await checkMessages("agent-a")).toEqual([]);
  for (const [index, path] of sources.entries()) expect(fs.readFileSync(path, "utf8")).toBe(snapshots[index]!);
  for (const path of sources) {
    const name = path.split("/").pop()!;
    expect(stderr.mock.calls.filter(([line]) => String(line).includes(`[mail] promotion of ${name} failed:`))).toHaveLength(1);
  }
  expect(stderr.mock.calls.filter(([line]) => String(line).includes(`[mail] re-drive of ${dlqPath.split("/").pop()!} failed:`))).toHaveLength(1);
  expect(fs.readFileSync(dlqPath, "utf8")).toBe(dlqSnapshot);
  expect(fs.readFileSync(`${dlqPath}.reason`, "utf8")).toBe(reasonSnapshot);

  // Recovery: every retained record is delivered and the sources are gone.
  fs.rmSync(join(root, ".relay-accept-locks"));
  expect((await checkMessages("agent-a")).map((r) => r.body).sort()).toEqual(["retained-a", "retained-b", "retained-c"]);
  for (const path of sources) expect(fs.existsSync(path)).toBe(false);
  expect(fs.existsSync(dlqPath)).toBe(false);
  expect(fs.existsSync(`${dlqPath}.reason`)).toBe(false);
});

// Whether the dlq/ re-drive pass retries a record whose sidecar names each
// class, written out per class rather than derived from RETRYABLE_REJECT_CLASSES.
const retriedByRedrive: Record<PromoteRejectClass, boolean> = {
  "verify-unavailable": true,
  "storage-unavailable": true,
  busy: true,
  "inbox-full": true,
  invalid: false,
  "unresolvable-principal": false,
  "wrong-recipient": false,
  replay: false,
  unverified: false,
};
for (const [cls, retried] of Object.entries(retriedByRedrive) as [PromoteRejectClass, boolean][]) {
  test(`mail check re-drives a dlq/ record whose sidecar class is ${cls}: ${retried}`, async () => {
    const { dlq, cur } = getInbox("agent-a");
    fs.mkdirSync(dlq, { recursive: true });
    const path = join(dlq, "probe.json");
    const env = buildSignedEnvelope("agent-b", "agent-a", "ok", { "agent-b": seed });
    const raw = JSON.stringify({ id: env.messageId, from: env.from, to: env.to, body: JSON.stringify(env), timestamp: env.timestamp, read: false });
    const side = `class: ${cls}\nReason: fixture\n`;
    fs.writeFileSync(path, raw);
    fs.writeFileSync(`${path}.reason`, side);
    expect((await checkMessages("agent-a")).map((m) => m.body)).toEqual(retried ? ["ok"] : []);
    expect(verifierState.value.mock.calls).toHaveLength(retried ? 1 : 0);
    expect(fs.existsSync(join(cur, "probe.json"))).toBe(retried);
    if (retried) {
      expect(fs.existsSync(path)).toBe(false);
      expect(fs.existsSync(`${path}.reason`)).toBe(false);
    } else {
      expect(fs.readFileSync(path, "utf8")).toBe(raw);
      expect(fs.readFileSync(`${path}.reason`, "utf8")).toBe(side);
    }
  });
}
