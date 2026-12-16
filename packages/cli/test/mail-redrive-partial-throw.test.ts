import { createPatchShared } from "./helpers/patch-shared.js";
const patchShared = createPatchShared();
import { afterEach, beforeEach, expect, spyOn, test, mock } from "bun:test";
import * as fs from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { FlairClient } from "../src/utils/flair-client.js";
import { checkMessages, getInbox, redriveRetryable, sendMessage } from "../src/utils/mail.js";
import { buildSignedEnvelope, pubkeyFromSeed } from "./helpers/stub-flair.js";

const seed = Buffer.alloc(32, 1);
let root: string;
let oldMail: string | undefined;
const verifierState = { value: undefined as unknown as ReturnType<typeof spyOn> };
beforeEach(() => {
  root = fs.mkdtempSync(join(tmpdir(), "redrive-partial-"));
  oldMail = process.env.TPS_MAIL_DIR;
  process.env.TPS_MAIL_DIR = root;
  patchShared(verifierState, "value", spyOn(FlairClient.prototype, "getAgentForVerification").mockResolvedValue({ id: "flint", name: "flint", publicKey: pubkeyFromSeed(seed).toString("base64") }));
});
afterEach(() => {
  mock.restore();
});
afterEach(() => {
  if (oldMail === undefined) delete process.env.TPS_MAIL_DIR; else process.env.TPS_MAIL_DIR = oldMail;
  fs.rmSync(root, { recursive: true, force: true });
});

test("checkMessages delivers siblings around an expired relay-lock failure and defers automatic GC (cli#1146)", async () => {
  const inbox = getInbox("kern");
  fs.mkdirSync(inbox.dlq, { recursive: true });
  const bodyOf = new Map<string, string>();
  for (const body of ["first", "second", "third"]) {
    const src = sendMessage("kern", JSON.stringify(buildSignedEnvelope("flint", "kern", body, { flint: seed })), "flint").filePath;
    const name = src.split("/").pop()!;
    const dst = join(inbox.dlq, name);
    fs.renameSync(src, dst);
    fs.writeFileSync(`${dst}.reason`, "class: verify-unavailable\n"); // retryable, e.g. after a Flair outage
    bodyOf.set(name, body);
  }
  // Mark the middle of the three seeded retryable entries as relayed.
  // A file at the relay lock root makes tryAcquireRelayMoveLock throw.
  const order = fs.readdirSync(inbox.dlq, { withFileTypes: true }).filter((e) => e.isFile() && e.name.endsWith(".json")).map((e) => e.name);
  expect(order).toHaveLength(3);
  const middle = join(inbox.dlq, order[1]!);
  const record = JSON.parse(fs.readFileSync(middle, "utf8"));
  const expired = new Date(Date.now() - 49 * 60 * 60 * 1000).toISOString();
  fs.writeFileSync(middle, JSON.stringify({ ...record, timestamp: expired, receivedAt: expired, relayDelivery: { branchId: "branch-a", id: record.id } }));
  const retainedSource = fs.readFileSync(middle, "utf8");
  const retainedReason = fs.readFileSync(`${middle}.reason`, "utf8");
  const unrelated = join(inbox.dlq, "unrelated-expired.json");
  fs.writeFileSync(unrelated, JSON.stringify({ ...record, id: "unrelated-expired", timestamp: expired, receivedAt: expired }));
  fs.writeFileSync(`${unrelated}.reason`, "class: invalid\n");
  fs.writeFileSync(join(root, ".relay-accept-locks"), "not a directory");
  const stderr = spyOn(console, "error").mockImplementation(() => {});
  const bodiesInCur = () => fs.readdirSync(inbox.cur).filter((f) => f.endsWith(".json"))
    .map((f) => JSON.parse(fs.readFileSync(join(inbox.cur, f), "utf8")).body as string).sort();

  const handedOver: string[] = [];
  try {
    for (const r of await checkMessages("kern")) handedOver.push(r.body);
  } catch { /* keep assertions on caller delivery when a check throws */ }
  // Poll 1: the entries before and after the failing one are committed and handed over.
  const expectedFirstPoll = [bodyOf.get(order[0]!)!, bodyOf.get(order[2]!)!].sort();
  expect([...handedOver].sort()).toEqual(expectedFirstPoll);
  expect(bodiesInCur()).toEqual(expectedFirstPoll);
  expect(fs.readFileSync(middle, "utf8")).toBe(retainedSource);
  expect(fs.readFileSync(`${middle}.reason`, "utf8")).toBe(retainedReason);
  expect(fs.readFileSync(unrelated, "utf8")).toContain("unrelated-expired");
  expect(fs.readFileSync(`${unrelated}.reason`, "utf8")).toBe("class: invalid\n");
  // The failure is reported with the file, not swallowed.
  const diagnostic = stderr.mock.calls.filter(([line]) => String(line).includes(`[mail] re-drive of ${order[1]!} failed:`));
  expect(diagnostic).toHaveLength(1);
  expect(String(diagnostic[0]![0])).toContain("ENOTDIR");

  // Fault clears; the next check re-drives the retained source.
  fs.rmSync(join(root, ".relay-accept-locks"));
  for (const r of await checkMessages("kern")) handedOver.push(r.body);

  expect(fs.existsSync(unrelated)).toBe(false);
  // cli#1171: the re-driven copy is checked out and not yet acked, so this
  // poll's cleanup keeps it; the terminal record above was still collected.
  expect(bodiesInCur()).toEqual(["first", "second", "third"]);
  expect(fs.existsSync(middle)).toBe(false);
  expect(fs.existsSync(`${middle}.reason`)).toBe(false);
  // The seeded retryable records reached the caller once across the checks.
  expect([...handedOver].sort()).toEqual(["first", "second", "third"]);
});

test("checkMessages reports both throwing retryable records and delivers them after recovery", async () => {
  const inbox = getInbox("kern");
  const sources: string[] = [];
  const expired = new Date(Date.now() - 49 * 60 * 60 * 1000).toISOString();
  for (const body of ["failure-a", "failure-b", "success"]) {
    const src = sendMessage("kern", JSON.stringify(buildSignedEnvelope("flint", "kern", body, { flint: seed })), "flint").filePath;
    const dst = join(inbox.dlq, src.split("/").pop()!);
    fs.renameSync(src, dst);
    const record = JSON.parse(fs.readFileSync(dst, "utf8"));
    if (body !== "success") {
      fs.writeFileSync(dst, JSON.stringify({ ...record, timestamp: expired, receivedAt: expired, relayDelivery: { branchId: "branch-a", id: record.id } }));
      sources.push(dst);
    }
    fs.writeFileSync(`${dst}.reason`, "class: verify-unavailable\n");
  }
  const snapshots = sources.map((path) => fs.readFileSync(path, "utf8"));
  fs.writeFileSync(join(root, ".relay-accept-locks"), "not a directory");
  const stderr = spyOn(console, "error").mockImplementation(() => {});

  expect((await checkMessages("kern")).map((r) => r.body)).toEqual(["success"]);
  expect(stderr.mock.calls).toHaveLength(2);
  for (const [index, path] of sources.entries()) {
    expect(fs.readFileSync(path, "utf8")).toBe(snapshots[index]!);
    expect(fs.readFileSync(`${path}.reason`, "utf8")).toBe("class: verify-unavailable\n");
    const named = stderr.mock.calls.filter(([line]) => String(line).includes(`[mail] re-drive of ${path.split("/").pop()!} failed:`));
    expect(named).toHaveLength(1);
    expect(String(named[0]![0])).toContain("ENOTDIR");
  }

  const sibling = join(inbox.cur, fs.readdirSync(inbox.cur).find((f) => f.endsWith(".json"))!);
  const siblingRecord = JSON.parse(fs.readFileSync(sibling, "utf8"));
  fs.writeFileSync(sibling, JSON.stringify({ ...siblingRecord, timestamp: expired, receivedAt: expired, read: true, ackedAt: expired }));
  const siblingSnapshot = fs.readFileSync(sibling, "utf8");

  // Stage an expired, signed record in new/ during this poll's first failure
  // diagnostic: it is present when automatic GC would run and must survive.
  let delayed = "";
  let delayedSnapshot = "";
  stderr.mockImplementationOnce(() => {
    delayed = sendMessage("kern", JSON.stringify(buildSignedEnvelope("flint", "kern", "delayed", { flint: seed })), "flint").filePath;
    const record = JSON.parse(fs.readFileSync(delayed, "utf8"));
    fs.writeFileSync(delayed, JSON.stringify({ ...record, timestamp: expired, receivedAt: expired }));
    delayedSnapshot = fs.readFileSync(delayed, "utf8");
  });
  expect(await checkMessages("kern")).toEqual([]);
  expect(delayed).toContain(`${inbox.fresh}`);
  expect(fs.readFileSync(delayed, "utf8")).toBe(delayedSnapshot);
  for (const [index, path] of sources.entries()) {
    expect(fs.readFileSync(path, "utf8")).toBe(snapshots[index]!);
    expect(fs.readFileSync(`${path}.reason`, "utf8")).toBe("class: verify-unavailable\n");
  }
  expect(fs.readFileSync(sibling, "utf8")).toBe(siblingSnapshot);

  fs.rmSync(join(root, ".relay-accept-locks"));
  expect((await checkMessages("kern")).map((r) => r.body).sort()).toEqual(["delayed", "failure-a", "failure-b"]);
  expect(fs.existsSync(sibling)).toBe(false);
  expect(await checkMessages("kern")).toEqual([]);
  for (const path of sources) {
    expect(fs.existsSync(path)).toBe(false);
    expect(fs.existsSync(`${path}.reason`)).toBe(false);
  }
});

test("a re-drive failure escapes every CR and LF in the file name and the error detail", async () => {
  verifierState.value.mockResolvedValue({ id: "agent-b", name: "agent-b", publicKey: pubkeyFromSeed(seed).toString("base64") });
  const detailRoot = join(root, "detail\r1\nx\rd2\ny");
  fs.mkdirSync(detailRoot);
  process.env.TPS_MAIL_DIR = detailRoot;
  const inbox = getInbox("agent-a");
  const src = sendMessage("agent-a", JSON.stringify(buildSignedEnvelope("agent-b", "agent-a", "escaped-retry", { "agent-b": seed })), "agent-b").filePath;
  fs.mkdirSync(inbox.dlq, { recursive: true });
  const target = join(inbox.dlq, "a\rb\nc\rd\ne.json");
  fs.renameSync(src, target);
  const record = JSON.parse(fs.readFileSync(target, "utf8"));
  fs.writeFileSync(target, JSON.stringify({ ...record, relayDelivery: { branchId: "branch-a", id: record.id } }));
  fs.writeFileSync(`${target}.reason`, "class: verify-unavailable\n");
  fs.writeFileSync(join(detailRoot, ".relay-accept-locks"), "not a directory");
  const stderr = spyOn(console, "error").mockImplementation(() => {});

  expect(await checkMessages("agent-a")).toEqual([]);
  expect(stderr.mock.calls).toHaveLength(1);
  expect(stderr.mock.calls[0]).toHaveLength(1);
  expect(typeof stderr.mock.calls[0]![0]).toBe("string");
  const line = String(stderr.mock.calls[0]![0]);
  expect(line).toContain("[mail] re-drive of a\\rb\\nc\\rd\\ne.json failed:");
  expect(line).toContain("detail\\r1\\nx\\rd2\\ny");
  expect(line.includes("\n")).toBe(false);
  expect(line.includes("\r")).toBe(false);
  expect(line.split("\\r").length - 1).toBe(4);
  expect(line.split("\\n").length - 1).toBe(4);
  expect(fs.existsSync(target)).toBe(true);
  expect(fs.existsSync(`${target}.reason`)).toBe(true);
});

test("a re-drive failure escapes every CR and LF in the error detail", async () => {
  verifierState.value.mockResolvedValue({ id: "agent-b", name: "agent-b", publicKey: pubkeyFromSeed(seed).toString("base64") });
  const detailRoot = join(root, "d\r1\nx\rd2\ny");
  fs.mkdirSync(detailRoot);
  process.env.TPS_MAIL_DIR = detailRoot;
  const inbox = getInbox("agent-a");
  const src = sendMessage("agent-a", JSON.stringify(buildSignedEnvelope("agent-b", "agent-a", "detail-retry", { "agent-b": seed })), "agent-b").filePath;
  fs.mkdirSync(inbox.dlq, { recursive: true });
  const target = join(inbox.dlq, "plain\r1\nx\rd2\ne.json");
  fs.renameSync(src, target);
  const record = JSON.parse(fs.readFileSync(target, "utf8"));
  fs.writeFileSync(target, JSON.stringify({ ...record, relayDelivery: { branchId: "branch-a", id: record.id } }));
  fs.writeFileSync(`${target}.reason`, "class: verify-unavailable\n");
  fs.writeFileSync(join(detailRoot, ".relay-accept-locks"), "not a directory");
  const stderr = spyOn(console, "error").mockImplementation(() => {});

  expect(await checkMessages("agent-a")).toEqual([]);
  expect(stderr.mock.calls).toHaveLength(1);
  expect(stderr.mock.calls[0]).toHaveLength(1);
  expect(typeof stderr.mock.calls[0]![0]).toBe("string");
  const line = String(stderr.mock.calls[0]![0]);
  expect(line).toContain("[mail] re-drive of plain\\r1\\nx\\rd2\\ne.json failed:");
  expect(line).toContain("d\\r1\\nx\\rd2\\ny");
  expect(line.includes("\n")).toBe(false);
  expect(line.includes("\r")).toBe(false);
  expect(line.split("\\r").length - 1).toBe(4);
  expect(line.split("\\n").length - 1).toBe(4);
  expect(fs.existsSync(target)).toBe(true);
});

test("redriveRetryable rejects an invalid agent id before touching dlq records", async () => {
  const inbox = getInbox("kern");
  const snapshots = new Map<string, string>();
  for (const cls of ["verify-unavailable", "storage-unavailable", "invalid"]) {
    const src = sendMessage("kern", JSON.stringify(buildSignedEnvelope("flint", "kern", cls, { flint: seed })), "flint").filePath;
    const dst = join(inbox.dlq, src.split("/").pop()!);
    fs.renameSync(src, dst);
    fs.writeFileSync(`${dst}.reason`, `class: ${cls}\n`);
    snapshots.set(dst, fs.readFileSync(dst, "utf8"));
    snapshots.set(`${dst}.reason`, fs.readFileSync(`${dst}.reason`, "utf8"));
  }

  const listings = spyOn(fs, "readdirSync");
  try {
    await expect(redriveRetryable("a--b", inbox.dlq))
      .rejects.toThrow("Invalid agent id: a--b");
    expect(listings.mock.calls.some(([path]) => path === inbox.dlq))
      .toBe(false);
  } finally {
    listings.mockRestore();
  }
  expect(fs.readdirSync(inbox.dlq).sort()).toEqual([...snapshots.keys()].map((path) => path.split("/").pop()!).sort());
  for (const [path, contents] of snapshots) expect(fs.readFileSync(path, "utf8")).toBe(contents);
  expect(fs.readdirSync(inbox.cur)).toEqual([]);
});

test("redriveRetryable delivers siblings around a relay-lock failure (cli#1146)", async () => {
  const inbox = getInbox("kern");
  fs.mkdirSync(inbox.dlq, { recursive: true });
  const bodyOf = new Map<string, string>();
  for (const body of ["first", "second", "third"]) {
    const src = sendMessage("kern", JSON.stringify(buildSignedEnvelope("flint", "kern", body, { flint: seed })), "flint").filePath;
    const name = src.split("/").pop()!;
    const dst = join(inbox.dlq, name);
    fs.renameSync(src, dst);
    fs.writeFileSync(`${dst}.reason`, "class: verify-unavailable\n"); // retryable, e.g. after a Flair outage
    bodyOf.set(name, body);
  }
  // Whichever entry redriveRetryable lists SECOND becomes a relayed record whose
  // relay-acceptance stripe cannot be created (a file squats the lock root), so
  // promote() throws from tryAcquireRelayMoveLock with one entry committed before it and one after it.
  const order = fs.readdirSync(inbox.dlq, { withFileTypes: true }).filter((e) => e.isFile() && e.name.endsWith(".json")).map((e) => e.name);
  expect(order).toHaveLength(3);
  const middle = join(inbox.dlq, order[1]!);
  const record = JSON.parse(fs.readFileSync(middle, "utf8"));
  fs.writeFileSync(middle, JSON.stringify({ ...record, relayDelivery: { branchId: "branch-a", id: record.id } }));
  fs.writeFileSync(join(root, ".relay-accept-locks"), "not a directory");
  const stderr = spyOn(console, "error").mockImplementation(() => {});
  const bodiesInCur = () => fs.readdirSync(inbox.cur).filter((f) => f.endsWith(".json"))
    .map((f) => JSON.parse(fs.readFileSync(join(inbox.cur, f), "utf8")).body as string).sort();

  const handedOver: string[] = [];
  try {
    for (const r of await redriveRetryable("kern", inbox.dlq)) handedOver.push(r.message.body);
  } catch { /* keeps the assertions below on the records: deploy-bot and the bridge catch a re-drive throw and log it */ }
  // Poll 1: the entries before and after the failing one are committed and handed over.
  const expectedFirstPoll = [bodyOf.get(order[0]!)!, bodyOf.get(order[2]!)!].sort();
  expect([...handedOver].sort()).toEqual(expectedFirstPoll);
  expect(bodiesInCur()).toEqual(expectedFirstPoll);
  expect(fs.existsSync(middle)).toBe(true);
  // The failure is reported with the file, not swallowed.
  const diagnostic = stderr.mock.calls.filter(([line]) => String(line).includes(`[mail] re-drive of ${order[1]!} failed:`));
  expect(diagnostic).toHaveLength(1);
  expect(String(diagnostic[0]![0])).toContain("ENOTDIR");

  // Fault clears; the next pass re-drives dlq/.
  fs.rmSync(join(root, ".relay-accept-locks"));
  for (const r of await redriveRetryable("kern", inbox.dlq)) handedOver.push(r.message.body);

  expect(bodiesInCur()).toEqual(["first", "second", "third"]);
  // The seeded retryable records reached the caller once across the passes.
  expect([...handedOver].sort()).toEqual(["first", "second", "third"]);
});
