import { createPatchShared } from "./helpers/patch-shared.js";
const patchShared = createPatchShared();
import { afterEach, beforeEach, expect, spyOn, test, mock } from "bun:test";
import * as fs from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { FlairClient } from "../src/utils/flair-client.js";
import { checkMessages, getInbox, sendMessage } from "../src/utils/mail.js";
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

test("a promotion failure names a file with a line break on one escaped line", async () => {
  const inbox = getInbox("agent-a");
  const src = sendMessage("agent-a", JSON.stringify(buildSignedEnvelope("agent-b", "agent-a", "escaped", { "agent-b": seed })), "agent-b").filePath;
  const record = JSON.parse(fs.readFileSync(src, "utf8"));
  const target = join(inbox.fresh, "line\nbreak.json");
  fs.renameSync(src, target);
  fs.writeFileSync(target, JSON.stringify({ ...record, relayDelivery: { branchId: "branch-a", id: record.id } }));
  fs.writeFileSync(join(root, ".relay-accept-locks"), "not a directory");
  const stderr = spyOn(console, "error").mockImplementation(() => {});

  expect(await checkMessages("agent-a")).toEqual([]);
  expect(stderr.mock.calls).toHaveLength(1);
  const line = String(stderr.mock.calls[0]![0]);
  expect(line).toContain("[mail] promotion of line\\nbreak.json failed:");
  expect(line.includes("\n")).toBe(false);
  expect(line.includes("\r")).toBe(false);
  expect(fs.existsSync(target)).toBe(true);
});
