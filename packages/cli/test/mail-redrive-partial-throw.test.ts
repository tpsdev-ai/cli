import { createPatchShared } from "./helpers/patch-shared.js";
const patchShared = createPatchShared();
import { afterEach, beforeEach, expect, spyOn, test, mock } from "bun:test";
import * as fs from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { FlairClient } from "../src/utils/flair-client.js";
import { getInbox, redriveRetryable, sendMessage } from "../src/utils/mail.js";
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

test("a promote() throw on one dlq entry leaves it in dlq/ while the entries before and after it reach cur/ and the caller (cli#1146)", async () => {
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
  fs.writeFileSync(middle, JSON.stringify({ ...record, relayDelivery: { branchId: "tps-anvil", id: record.id } }));
  fs.writeFileSync(join(root, ".relay-accept-locks"), "not a directory");
  const stderr = spyOn(console, "error").mockImplementation(() => {});
  const bodiesInCur = () => fs.readdirSync(inbox.cur).filter((f) => f.endsWith(".json"))
    .map((f) => JSON.parse(fs.readFileSync(join(inbox.cur, f), "utf8")).body as string).sort();

  const handedOver: string[] = [];
  try {
    for (const r of await redriveRetryable("kern", inbox.dlq)) handedOver.push(r.message.body);
  } catch { /* keeps the assertions below on the records: deploy-bot and the bridge catch a re-drive throw and log it */ }
  // Poll 1: the entries before and after the failing one are committed and handed over; the failing one waits in dlq/.
  const expectedFirstPoll = [bodyOf.get(order[0]!)!, bodyOf.get(order[2]!)!].sort();
  expect([...handedOver].sort()).toEqual(expectedFirstPoll);
  expect(bodiesInCur()).toEqual(expectedFirstPoll);
  expect(fs.existsSync(middle)).toBe(true);
  // The failure is reported with the file, not swallowed.
  expect(stderr.mock.calls.some(([line]) => String(line).includes(`[mail] re-drive of ${order[1]!} failed; left in dlq/ for a later pass:`)
    && String(line).includes("ENOTDIR"))).toBe(true);

  // Fault clears; the next poll re-drives dlq/ as every caller does.
  fs.rmSync(join(root, ".relay-accept-locks"));
  for (const r of await redriveRetryable("kern", inbox.dlq)) handedOver.push(r.message.body);

  expect(bodiesInCur()).toEqual(["first", "second", "third"]);
  // Every record committed to cur/ reached the caller exactly once across the two polls.
  expect([...handedOver].sort()).toEqual(["first", "second", "third"]);
});
