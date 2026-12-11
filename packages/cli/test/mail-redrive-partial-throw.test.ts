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

test("a promote() throw on a later dlq entry does not strand an earlier entry already committed to cur/ (cli#1146)", async () => {
  const inbox = getInbox("kern");
  fs.mkdirSync(inbox.dlq, { recursive: true });
  for (const body of ["first", "second"]) {
    const src = sendMessage("kern", JSON.stringify(buildSignedEnvelope("flint", "kern", body, { flint: seed })), "flint").filePath;
    const dst = join(inbox.dlq, src.split("/").pop()!);
    fs.renameSync(src, dst);
    fs.writeFileSync(`${dst}.reason`, "class: verify-unavailable\n"); // retryable, e.g. after a Flair outage
  }
  // Whichever entry redriveRetryable lists SECOND becomes a relayed record whose
  // relay-acceptance stripe cannot be created (a file squats the lock root), so
  // promote() throws from tryAcquireRelayMoveLock AFTER the first entry committed.
  const order = fs.readdirSync(inbox.dlq, { withFileTypes: true }).filter((e) => e.isFile() && e.name.endsWith(".json")).map((e) => e.name);
  expect(order).toHaveLength(2);
  const second = join(inbox.dlq, order[1]!);
  const record = JSON.parse(fs.readFileSync(second, "utf8"));
  fs.writeFileSync(second, JSON.stringify({ ...record, relayDelivery: { branchId: "tps-anvil", id: record.id } }));
  fs.writeFileSync(join(root, ".relay-accept-locks"), "not a directory");
  const stderr = spyOn(console, "error").mockImplementation(() => {});

  const handedOver: string[] = [];
  try {
    for (const r of await redriveRetryable("kern", inbox.dlq)) handedOver.push(r.message.body);
  } catch { /* the caller (deploy-bot, bridge redrive, mail check) logs and moves on */ }
  expect(fs.existsSync(second)).toBe(true); // the failed entry waits in dlq/ for the next poll

  // Fault clears; the next poll re-drives dlq/ as every caller does.
  fs.rmSync(join(root, ".relay-accept-locks"));
  for (const r of await redriveRetryable("kern", inbox.dlq)) handedOver.push(r.message.body);

  const inCur = fs.readdirSync(inbox.cur).filter((f) => f.endsWith(".json"))
    .map((f) => JSON.parse(fs.readFileSync(join(inbox.cur, f), "utf8")).body as string);
  expect(inCur.sort()).toEqual(["first", "second"]);
  // Every record committed to cur/ reached the caller exactly once across the two polls.
  expect(handedOver.sort()).toEqual(inCur.sort());
  // The failure is reported, not swallowed.
  expect(stderr.mock.calls.some(([line]) => String(line).includes(order[1]!) && String(line).includes("ENOTDIR"))).toBe(true);
});
