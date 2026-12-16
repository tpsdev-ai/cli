import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { isDeepStrictEqual } from "node:util";
import { MailDeliverBodySchema } from "./wire-mail.js";
import { closeSync, constants, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync, type BigIntStats, type Dirent } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import {
  decideEnvelopeForMailbox as decideEnvelope,
  type Envelope, PublicKeyFormatError, verifiedMailTier, bridgePrincipalIds,
  mailboxReplayStore, hasCommittedMessageId, type PlacementPhase, type ReplayStore,
  parseSignedEnvelope, isMailboxMessageFile,
  peekConsumedForMailboxRoot,
  placeCurRecord, fileIdentity, matchesFileIdentity, pendingPlacementEntries, relayAcceptanceLockRoot, tryAcquireRelayMoveLock, mailboxLockRoot,
  isValidAgentId,
} from "@tpsdev-ai/agent";
import { logEvent } from "./archive.js";
import { acquireMailLock, acquireMailLockSync, mailLockPath, type MailLock } from "./mail-lock.js";
import { createMailVerifyClient, type MailVerifyConfig } from "./mail-verify.js";

// cli#429: the ONE id shape rule, re-exported so the openclaw-tps-mail plugin
// (which imports this module) applies the same rule the CLI does.
export { ENVELOPE_ID_SHAPE, ENVELOPE_ID_SHAPE_TEXT, isValidEnvelopeId } from "./envelope-id.js";

export interface MailMessage {
  id: string;
  from: string;
  to: string;
  body: string;
  timestamp: string;
  receivedAt?: string;
  read: boolean;
  ackedAt?: string;
  bridgeSentAt?: string;
  nackedAt?: string;
  nackReason?: string;
  nackType?: "transient" | "agent" | "permanent";
  checkedOutAt?: string;
  checkedOutBy?: string;
  deliveryAttempts?: number;
  /** Number of lease-expired re-presentations, persisted so the count survives checks. */
  redeliveryAttempts?: number;
  /**
   * Set by checkMessages() when it re-presents an unacked cur/ record whose
   * checkout (checkedOutAt) is older than LEASE_TIMEOUT_MS.
   */
  redelivered?: { reason: "lease-expired"; previousCheckout: string; attempt: number };
  /**
   * cli#1171: set by checkMessages() when its lease sweep could not COMPLETE
   * recovery of an unacked cur/ record: verification was unavailable, or the
   * recovery evidence was missing. The record waits for a later recovery, so a
   * stamped record is not hard-expired; a sweep that recovers and presents it
   * clears the stamp.
   */
  reverifyUnavailableAt?: string;
  retryAfter?: string;
  prNumber?: number;
  headers?: Record<string, string>;
  /** Set by listMessages(): which maildir the record came from. */
  location?: "new" | "cur" | "dlq";
  /** The verified envelope's messageId, persisted so replay is detectable. */
  envelopeId?: string;
  relayDelivery?: { branchId: string; id: string };
  relayPayload?: { from: string; to: string; body: string; timestamp: string };
  relayWireTo?: string;
  /**
   * The full SIGNED envelope, persisted at promotion so a later cur/ re-read
   * (crash recovery / lease sweep) can re-verify it. Binds "verified at
   * promote" to "presented at dispatch": a local tamper of the record between
   * the two either breaks this envelope's signature or fails the field match.
   */
  envelope?: Envelope;
  trustTier?: "user" | "internal" | "external";
  /**
   * cli#429: the signed `messageId` this message replies to, stamped from the
   * VERIFIED envelope at promotion (it is also bound to the envelope by
   * ENVELOPE_BINDINGS.replyToId, so it cannot diverge from what was signed).
   * Absent for a message that is not a reply, and REMOVED from every
   * unverified presentation (see withholdUnverified).
   */
  replyToId?: string;
  /** Set by listMessages() for dlq records: the sidecar reason class. */
  rejectClass?: string;
  rejectReason?: string;
}

export const MAX_BODY_BYTES = 64 * 1024;
export const MAX_INBOX_MESSAGES = 100;
export const LEASE_TIMEOUT_MS = 30 * 60 * 1000;

const VALID_ID = /^[a-zA-Z0-9._-]+$/;
export function validateMessageId(id: string): void {
  if (!VALID_ID.test(id)) throw new Error(`Invalid message ID: ${id}`);
}

/**
 * The store key for one relayed delivery: the sha-256 of the AUTHENTICATED
 * branch id and the wire delivery id (cli#513). Callers pass the branch the
 * relay channel authenticated and the id the branch sent; the key never comes
 * from a field of the delivered record.
 */
export function relayDeliveryKey(branchId: string, deliveryId: string): string {
  return createHash("sha256").update(branchId).update("\0").update(deliveryId).digest("hex");
}

/**
 * The file name of a relayed inbox record, keyed by (branch, delivery id), so a
 * resend can be matched to the record by its name rather than by the record's
 * relay fields. The record must still parse as a mail record: a keyed record
 * that does not is refused (`RelayedRecordInvalidError`), never replaced.
 */
export function relayRecordFileName(branchId: string, deliveryId: string): string {
  return `${relayDeliveryKey(branchId, deliveryId)}.json`;
}

/**
 * cli#513: the record under a delivery's keyed name does not parse as a mail
 * record, so the resend cannot be compared with it. Acceptance refuses the
 * delivery: no ACK, and no replacement record is published.
 */
export class RelayedRecordInvalidError extends Error {
  constructor(source: string, delivery: { branchId: string; id: string }) {
    super(`relayed record ${source} for branch ${delivery.branchId} message ${delivery.id} does not parse as a mail record; delivery refused without ACK. Repair or move the record aside so a retry can be accepted`);
    this.name = "RelayedRecordInvalidError";
  }
}

export function assertValidAgentId(agent: string): void {
  if (!isValidAgentId(agent)) {
    throw new Error(`Invalid agent id: ${agent}`);
  }
}

export function assertValidBody(body: string): void {
  if (body.includes("\u0000")) {
    throw new Error("Message body contains invalid null byte.");
  }
  const bytes = Buffer.byteLength(body, "utf8");
  if (bytes > MAX_BODY_BYTES) {
    throw new Error(`Message body exceeds maximum size (64KB). Got ${Math.ceil(bytes / 1024)}KB.`);
  }
}

/** The mail directory path, without creating it. */
function mailDirPath(): string {
  return process.env.TPS_MAIL_DIR || join(process.env.HOME || homedir(), ".tps", "mail");
}

export function getMailDir(): string {
  const dir = mailDirPath();
  mkdirMailDirectory(dir);
  return dir;
}

/**
 * Returns true if an inbox directory already exists for `agent` — without
 * creating one. Use this when you need to choose a routing target between
 * candidate recipients (e.g. branch service deciding whether to deliver to
 * body.to or fall back to its own identity).
 */
export function inboxExists(agent: string): boolean {
  try {
    assertValidAgentId(agent);
  } catch {
    return false;
  }
  const branchMailRoot = join(process.env.HOME || homedir(), ".tps", "branch-office", agent, "mail");
  if (existsSync(branchMailRoot)) return true;
  return existsSync(join(getMailDir(), agent));
}

/** The mailbox root `getInbox` uses, resolved without creating anything. */
function mailboxRoot(agent: string): string {
  assertValidAgentId(agent);

  // Branch-office compatibility: if this agent has a local branch-office mail root,
  // prefer that over ~/.tps/mail/<agent>. This keeps `tps mail check <agent>` aligned
  // with branch delivery paths used by relay/deliverToSandbox.
  const branchMailRoot = join(process.env.HOME || homedir(), ".tps", "branch-office", agent, "mail");
  return existsSync(branchMailRoot) ? branchMailRoot : join(mailDirPath(), agent);
}

/** The selected relay mailbox, or `.undeliverable` for an invalid recipient. */
export function relayAcceptRoot(agent: string): string {
  try {
    return mailboxRoot(agent);
  } catch (error) {
    if (!(error instanceof Error && error.message.startsWith("Invalid agent id"))) throw error;
    return join(mailDirPath(), ".undeliverable");
  }
}

export function relayAcceptLockRoot(agent: string): string {
  // cli#616: the lock root is derived under the mail store's resolved real
  // path.
  try {
    assertValidAgentId(agent);
    return mailboxLockRoot(mailDirPath(), agent);
  } catch (error) {
    if (!(error instanceof Error && error.message.startsWith("Invalid agent id"))) throw error;
    return mailboxLockRoot(mailDirPath(), ".undeliverable");
  }
}

export function getInbox(agent: string): { root: string; tmp: string; fresh: string; cur: string; dlq: string } {
  return inboxAtRoot(mailboxRoot(agent));
}

function inboxAtRoot(root: string): ReturnType<typeof getInbox> {
  const tmp = join(root, "tmp");
  const fresh = join(root, "new");
  const cur = join(root, "cur");
  const dlq = join(root, "dlq");
  mkdirMailDirectory(tmp);
  mkdirMailDirectory(fresh);
  mkdirMailDirectory(cur);
  mkdirMailDirectory(dlq);
  return { root, tmp, fresh, cur, dlq };
}

function readMessagesFromDir(dir: string, read: boolean, location: "new" | "cur" | "dlq"): MailMessage[] {
  if (!existsSync(dir)) return [];
  const messages: MailMessage[] = [];
  for (const f of readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isFile() && (location === "new" ? isMailboxMessageFile(e.name) : e.name.endsWith(".json")))
    .map((e) => e.name)) {
    try {
      const raw = readFileSync(join(dir, f), "utf-8");
      const msg = JSON.parse(raw) as MailMessage;
      msg.read = read;
      msg.location = location;
      if (location === "dlq") {
        const side = readReasonSidecar(dir, f);
        if (side) {
          msg.rejectClass = side.cls;
          msg.rejectReason = side.reason;
        }
      }
      messages.push(msg);
    } catch (err: any) {
      console.error(`[mail] skipping corrupt message ${f}: ${err.message}`);
    }
  }
  return messages.sort((a, b) => ((a.receivedAt ?? a.timestamp) < (b.receivedAt ?? b.timestamp) ? 1 : -1));
}

// Files only — a directory named `*.json` (e.g. a fault injection or a
// stray artifact) must never be handed to a reader and throw EISDIR.
function messageFilesFrom(entries: Dirent[], fresh = false): string[] {
  return entries
    .filter((e) => e.isFile() && (fresh ? isMailboxMessageFile(e.name) : e.name.endsWith(".json")))
    .map((e) => e.name);
}

function listMessageFiles(dir: string, fresh = false): string[] {
  if (!existsSync(dir)) return [];
  return messageFilesFrom(readdirSync(dir, { withFileTypes: true }), fresh);
}

function isConfirmedAbsent(path: string): boolean {
  try { lstatSync(path); } catch (err: any) { return err?.code === "ENOENT"; }
  return false;
}

/** True unless the record at `path` is confirmed absent or its envelope names another messageId. */
function holdsMessageSource(path: string, messageId: string): boolean {
  let record: MailMessage;
  try { record = readMessageFile(path); } catch (err) {
    return (err as NodeJS.ErrnoException | undefined)?.code !== "ENOENT" || !isConfirmedAbsent(path);
  }
  const parsed = typeof record?.body === "string" ? parseSignedEnvelope(record.body) : undefined;
  return !parsed?.ok || parsed.envelope.messageId === messageId;
}

function readMessageFile(path: string): MailMessage {
  try {
    return JSON.parse(readFileSync(path, "utf-8")) as MailMessage;
  } catch (err: any) {
    throw Object.assign(new Error(`corrupt message file ${path}: ${err.message}`), { code: err?.code });
  }
}

export type UpdateExistingResult<T> =
  | { status: "updated"; record: T }
  | { status: "gone" | "changed" | "busy" }
  /** `withholdPlacement` refused the mutation under the lock; `reason` explains why, including unavailable history. */
  | { status: "withheld"; reason: string };

/**
 * cli#617 slice (b): why a CLI consumer must not present or act on `cur/<file>`
 * because of its placement intent, or null when nothing is in the way.
 * Withheld: an intent whose phase resolves to anything but `placing`
 * (`in_progress`, a MailClient delivery in flight; `failed`; `unknown`), and a
 * `placing` intent that does not name this record's own envelope ID (another
 * consumer's interrupted commit, such as a MailClient commit stopped before its
 * hand-over). A placement history that cannot be read withholds too. The
 * answer holds only while the caller keeps the mailbox lock.
 */
function placementRefusal(replay: ReplayStore, file: string, envelopeId: unknown): string | null {
  try {
    const phase = replay.placementPhase(file);
    if (phase === null) return null;
    if (phase !== "placing") return `placement intent for ${file} is ${phase}`;
    if (typeof envelopeId === "string" && replay.hasPendingPlacement(envelopeId, file)) return null;
    return `placement intent for ${file} is another consumer's placing commit`;
  } catch (err) {
    return `placement history unavailable for ${file}: ${err instanceof Error ? err.message : String(err)}`;
  }
}

/**
 * cli#617 slice (b): placementRefusal for a cur/ record, decided under its
 * mailbox lock. For a consumer outside this module that checks a record before
 * acting on it (the OpenClaw plugin's internalInbound). A busy or unavailable
 * lock is a refusal.
 */
export function curPlacementRefusal(curPath: string, envelopeId: unknown): string | null {
  const mailbox = dirname(dirname(curPath));
  let lock: MailLock | null;
  try {
    lock = acquireMailLockSync(mailbox);
  } catch (err) {
    return `mailbox lock unavailable: ${err instanceof Error ? err.message : String(err)}`;
  }
  if (!lock) return "mailbox lock busy";
  try {
    return placementRefusal(mailboxReplayStore(mailbox), basename(curPath), envelopeId);
  } finally {
    lock.release();
  }
}

/**
 * Whether two paths resolve to the same filesystem object (same device and
 * inode); `updateExistingRecord` passes directories. Different spellings of one
 * directory (a symlink, or another letter case on a case-insensitive volume)
 * match when they resolve to the same directory; identities are compared exactly, as bigint.
 */
export function sameDirectory(a: string, b: string, stat: (path: string) => BigIntStats = (path) => statSync(path, { bigint: true })): boolean {
  const left = stat(a);
  const right = stat(b);
  return left.dev === right.dev && left.ino === right.ino;
}

/**
 * An update locks the mailbox root its caller names, so the record must really
 * live in that mailbox. A `cur/` (or `new/`, `dlq/`) directory symlinked to
 * another mailbox would otherwise let a lock holder write a mailbox it does
 * not lock, and two lock holders could update one physical record.
 */
export class MailRecordLockRootError extends Error {
  constructor(
    readonly recordPath: string,
    readonly recordDir: string,
    readonly lockRoot: string,
  ) {
    super(`refusing to update mail record ${recordPath}: its directory resolves to ${recordDir}, whose parent is not the locked mailbox root ${lockRoot}; update the record through the mailbox that physically contains it`);
    this.name = "MailRecordLockRootError";
  }
}

/**
 * `updateExistingRecord` requires the record itself to be a regular file, not
 * a symlink or another kind of entry, so the guard covers the record file as
 * well as its directory.
 */
export class MailRecordFileTypeError extends Error {
  constructor(readonly recordPath: string) {
    super(`refusing to update mail record ${recordPath}: it is not a regular file`);
    this.name = "MailRecordFileTypeError";
  }
}

/**
 * An update locks the mailbox root the caller names, so the record must sit
 * directly in that root's `new/`, `cur/` or `dlq/` directory. Deriving the lock
 * root from the path would update a record directly in a mailbox root under
 * the parent's lock.
 */
export class MailRecordLayoutError extends Error {
  constructor(
    readonly recordPath: string,
    readonly recordDir: string,
    readonly lockRoot: string,
  ) {
    super(`refusing to update mail record ${recordPath}: ${recordDir} is not a new/, cur/ or dlq/ directory directly under the locked mailbox root ${lockRoot}`);
    this.name = "MailRecordLayoutError";
  }
}

/** The directories that hold records `updateExistingRecord` may replace. */
const RECORD_DIR_NAMES = ["new", "cur", "dlq"] as const;

/**
 * Whether `recordDir` is the same directory (device and inode) as EXACTLY ONE
 * of `root`'s `new/`, `cur/` and `dlq/` directories. Identity keeps an alias
 * spelled through a symlink or a different letter case valid. A directory
 * that matches more than one of the reserved names is refused: the ack's
 * keep-or-delete choice depends on which reserved name the record sits
 * under, so an ambiguous layout must not be updated.
 */
function isMaildirRecordDirectory(recordDir: string, root: string): boolean {
  let matches = 0;
  for (const name of RECORD_DIR_NAMES) {
    let candidate: string;
    try {
      candidate = realpathSync(join(root, name));
    } catch {
      continue;
    }
    if (sameDirectory(recordDir, candidate)) matches++;
  }
  return matches === 1;
}

/** The exact name updateExistingRecord writes beside a record it replaces. */
const ACK_SCRATCH_RE = /^\.ack-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/;

const SWEEP_INTERVAL = 10 * 60 * 1000;
/**
 * Require at least a minute of age as an additional cleanup precaution.
 * Age alone does not establish that a writer has stopped.
 */
const ACK_SCRATCH_MIN_AGE_MS = 60 * 1000;
const lastAckScratchSweep = new Map<string, number>();
export const mailAckScratchTestHooks: { now?: () => number; stat?: (path: string) => BigIntStats } = {};
/** Test-only pause points around the record open and the final pre-rename check. */
export const mailRecordFileTestHooks: { beforeOpen?: (path: string) => void; beforeRename?: (path: string) => void } = {};

/**
 * An ack writes `.ack-<uuid>.tmp` beside the record while holding the mailbox
 * lock, and attempts to remove it before releasing that lock; a failed removal
 * is reported and leaves the scratch behind. The sweep considers names
 * of that exact shape and removes regular files at least ACK_SCRATCH_MIN_AGE_MS old.
 *
 * Before listing, check by directory identity (device and inode) that the
 * directory is not the locked root itself and that its parent directory is
 * the locked root: a cur/ symlink can share another mailbox's scratch
 * without sharing its lock.
 * A directory replaced or retargeted during the sweep is not detected.
 *
 * After a successful listing, wait ten minutes before sweeping the directory
 * again, so a bulk drain avoids repeated listings. Collecting eligible scratch
 * on a later pass is enough. A refusal or a failed listing records no sweep
 * time, so the next ack retries it.
 */
function removeLeftoverAckScratch(root: string, dir: string): void {
  dir = resolve(dir);
  const now = (mailAckScratchTestHooks.now ?? Date.now)();
  // The key is the lexical path on purpose: two spellings of one directory get
  // separate windows, so an alias can cost an extra listing; each listing
  // re-checks its root.
  const lastSweep = lastAckScratchSweep.get(dir);
  if (lastSweep !== undefined && now - lastSweep < SWEEP_INTERVAL) return;
  let guardedRoot: string;
  let listedDir: string;
  try {
    guardedRoot = realpathSync(root);
    listedDir = realpathSync(dir);
  } catch (err: any) {
    console.warn(`[mail] could not resolve ack scratch directory ${dir}: ${err?.code ?? err?.message ?? String(err)}`);
    return;
  }
  let inLockedMailbox: boolean;
  try {
    const compare = (a: string, b: string) =>
      sameDirectory(a, b, mailAckScratchTestHooks.stat ?? ((path) => statSync(path, { bigint: true })));
    inLockedMailbox = !compare(listedDir, guardedRoot) && compare(dirname(listedDir), guardedRoot);
  } catch (err: any) {
    console.warn(`[mail] could not compare ack scratch directory ${dir}: ${err?.code ?? err?.message ?? String(err)}`);
    return;
  }
  if (!inLockedMailbox) {
    console.warn(`[mail] left ack scratch in ${dir}: not a directory in the mailbox this lock guards`);
    return;
  }
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (err: any) {
    console.warn(`[mail] could not list ack scratch directory ${dir}: ${err?.code ?? err?.message ?? String(err)}`);
    return;
  }
  lastAckScratchSweep.set(dir, now);
  for (const name of names) {
    if (!ACK_SCRATCH_RE.test(name)) continue;
    const scratchPath = join(dir, name);
    let mtimeMs: number;
    try {
      const entry = lstatSync(scratchPath);
      if (!entry.isFile()) {
        console.warn(`[mail] left non-regular ack scratch ${scratchPath}`);
        continue;
      }
      mtimeMs = entry.mtimeMs;
    } catch (err: any) {
      if (err?.code === "ENOENT") continue;
      console.warn(`[mail] could not inspect leftover ack scratch ${scratchPath}: ${err?.code ?? err?.message ?? String(err)}`);
      continue;
    }
    if (now - mtimeMs < ACK_SCRATCH_MIN_AGE_MS) {
      console.warn(`[mail] left recent ack scratch ${scratchPath}`);
      continue;
    }
    try {
      rmSync(scratchPath, { force: true });
      console.warn(`[mail] removed leftover ack scratch ${scratchPath}`);
    } catch (err: any) {
      console.warn(`[mail] could not remove leftover ack scratch ${scratchPath}: ${err?.code ?? err?.message ?? String(err)}`);
    }
  }
}

/**
 * Replace an existing record under the mailbox lock.
 *
 * `options.mailboxRoot` is the mailbox that must contain the record: the
 * update locks that root and requires the record's directory to be its
 * `new/`, `cur/` or `dlq/` directory, matched by device and inode. The lock
 * root is never derived from `path`.
 */
export function updateExistingRecord<T extends object>(
  path: string,
  mutate: (record: T) => T | null,
  options: {
    /** The mailbox root that must contain the record. */
    mailboxRoot: string;
    snapshot?: T;
    afterWrite?: (record: T) => void;
    nonBlocking?: boolean;
    reserveRelayMove?: boolean;
    /**
     * cli#617 slice (b): for a cur/ record, check its placement intent under
     * the same lock as the mutation (placementRefusal, keyed by the record's
     * `envelopeId`) and refuse with `withheld` instead of mutating.
     */
    withholdPlacement?: boolean;
    /**
     * Delete the record instead of rewriting it: `mutate` still runs and its
     * result is returned as `updated`; nothing is written first. A delete that
     * finds the record gone returns `gone`; any other failed delete throws.
     */
    remove?: boolean;
    /**
     * cli#1098: delete the record unless its PHYSICAL directory (resolved under
     * the lock, as the identity check below does) is `<root>/<name>`; keep and
     * rewrite it there. Chosen by identity, not by the path's spelling, so an
     * aliased path to `cur/` keeps the record. An explicit `remove` takes
     * precedence over this option; the mail-redelivery test "an explicit remove
     * takes precedence over removeUnlessIn for a cur/ record" pins it.
     */
    removeUnlessIn?: string;
    /**
     * cli#1104: with a removal, also unlink a `dlq/` record's `<record>.reason`
     * sidecar, when it has one. A missing sidecar is not an error; any other
     * failure to unlink it is reported on stderr and does not fail the removal.
     */
    removeReasonSidecar?: boolean;
  },
): UpdateExistingResult<T> {
  path = resolve(path);
  if (typeof options?.mailboxRoot !== "string" || options.mailboxRoot === "") {
    throw new Error(`updateExistingRecord requires the expected mailbox root for ${path}`);
  }
  const root = resolve(options.mailboxRoot);
  let lock: MailLock | null;
  try {
    lock = acquireMailLockSync(root, options.nonBlocking ? { timeoutMs: 0 } : {});
  } catch (err: any) {
    throw Object.assign(err, { path: err?.path ?? mailLockPath(root) });
  }
  if (!lock) {
    if (options.nonBlocking) return { status: "busy" };
    throw Object.assign(new Error(`mail lock contention timeout for ${path}`), { path: mailLockPath(root) });
  }
  const recordDir = dirname(path);
  const scratchPath = join(recordDir, `.ack-${randomUUID()}.tmp`);
  let fd: number | undefined;
  let replaced = false;
  let relayLock: MailLock | null = null;
  try {
    // The lock is keyed on the lexical path, so check that the record's
    // directory is physically the one under that root before writing scratch
    // or mutating. Compare identity, not spelling: node's realpathSync keeps
    // the given letter case, so on a case-insensitive volume two spellings of
    // one directory resolve to different strings (bun canonicalizes the case).
    let realRoot: string;
    let realRecordDir: string;
    try {
      realRoot = realpathSync(root);
      realRecordDir = realpathSync(recordDir);
    } catch (err: any) {
      if (err?.code === "ENOENT") return { status: "gone" };
      throw Object.assign(new Error(`cannot verify the mailbox root for ${path}: ${err?.message ?? String(err)}`), { path: recordDir });
    }
    if (sameDirectory(realRecordDir, realRoot)) {
      throw new MailRecordLayoutError(path, realRecordDir, realRoot);
    }
    if (!sameDirectory(dirname(realRecordDir), realRoot)) {
      throw new MailRecordLockRootError(path, realRecordDir, realRoot);
    }
    if (!isMaildirRecordDirectory(realRecordDir, realRoot)) {
      throw new MailRecordLayoutError(path, realRecordDir, realRoot);
    }
    removeLeftoverAckScratch(root, recordDir);
    if (!lstatSync(path).isFile()) throw new MailRecordFileTypeError(path);
    mailRecordFileTestHooks.beforeOpen?.(path);
    // Open without following a symlink: its target is not read. After a
    // successful open, read the original file through its descriptor.
    // Path checks treat a missing entry as gone and refuse an existing
    // nonregular entry with MailRecordFileTypeError.
    let recordFd: number;
    try {
      recordFd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    } catch (err: any) {
      if (err?.code === "ENOENT") return { status: "gone" };
      if (err?.code === "ELOOP" || err?.code === "EMLINK") throw new MailRecordFileTypeError(path);
      throw err;
    }
    let fresh: T;
    try {
      if (!fstatSync(recordFd).isFile()) throw new MailRecordFileTypeError(path);
      fresh = JSON.parse(readFileSync(recordFd, "utf-8")) as T;
    } finally {
      closeSync(recordFd);
    }
    if (options.reserveRelayMove) {
      relayLock = tryAcquireRelayMoveLock(fresh);
      if (!relayLock) {
        if (options.nonBlocking) return { status: "busy" };
        throw new Error(`mail lock contention timeout for ${path}`);
      }
    }
    if (options.snapshot && JSON.stringify(fresh) !== JSON.stringify(options.snapshot)) return { status: "changed" };
    const physicallyIn = (name: string): boolean => sameDirectory(realRecordDir, join(realRoot, name));
    const remove = options.remove ?? (options.removeUnlessIn !== undefined && !physicallyIn(options.removeUnlessIn));
    if (options.withholdPlacement && physicallyIn("cur")) {
      const reason = placementRefusal(mailboxReplayStore(root), basename(path), (fresh as { envelopeId?: unknown }).envelopeId);
      if (reason !== null) return { status: "withheld", reason };
    }
    const updated = mutate(fresh);
    if (updated === null) return { status: "changed" };
    if (!lstatSync(path).isFile()) throw new MailRecordFileTypeError(path);
    if (remove) {
      // Before the record's unlink, so an error rethrown here leaves the record.
      let inDlq = false;
      if (options.removeReasonSidecar) {
        try {
          inDlq = physicallyIn("dlq");
        } catch (err: any) {
          if (err?.code !== "ENOENT" || err?.path !== join(realRoot, "dlq")) throw err;
        }
      }
      try {
        unlinkSync(path);
      } catch (err: any) {
        if (err?.code === "ENOENT") return { status: "gone" };
        throw Object.assign(new Error(`cannot remove ${path}: ${err?.message ?? String(err)}`), { code: err?.code, path });
      }
      if (inDlq) {
        const sidecar = `${path}.reason`;
        try {
          unlinkSync(sidecar);
        } catch (err: any) {
          if (err?.code !== "ENOENT") {
            console.error(`[mail] could not remove ${sidecar}: ${err?.message ?? String(err)}`);
          }
        }
      }
      return { status: "updated", record: updated };
    }
    fd = openSync(scratchPath, "wx", 0o600);
    writeFileSync(fd, JSON.stringify(updated, null, 2), "utf-8");
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    mailRecordFileTestHooks.beforeRename?.(path);
    if (!lstatSync(path).isFile()) throw new MailRecordFileTypeError(path);
    renameSync(scratchPath, path);
    replaced = true;
    options.afterWrite?.(updated);
    return { status: "updated", record: updated };
  } catch (err: any) {
    if (!replaced && err?.code === "ENOENT" && err?.path === path) return { status: "gone" };
    throw err;
  } finally {
    if (fd !== undefined) { try { closeSync(fd); } catch {} }
    try {
      rmSync(scratchPath, { force: true });
    } catch (err: any) {
      console.warn(`[mail] could not remove ack scratch ${scratchPath}: ${err?.code ?? err?.message ?? String(err)}`);
    }
    relayLock?.release();
    lock.release();
  }
}

function isLeaseExpired(msg: MailMessage, now = Date.now()): boolean {
  if (!msg.checkedOutAt) return true;
  return (now - Date.parse(msg.checkedOutAt)) > LEASE_TIMEOUT_MS;
}

function parseDurationMs(raw?: string, fallbackMs = 24 * 60 * 60 * 1000): number {
  if (!raw) return fallbackMs;
  const m = raw.match(/^(\d+)(ms|s|m|h|d)$/);
  if (!m) return fallbackMs;
  const n = Number(m[1]);
  const unit = m[2];
  return n * (unit === "ms" ? 1 : unit === "s" ? 1000 : unit === "m" ? 60_000 : unit === "h" ? 3_600_000 : 86_400_000);
}

function messagePathById(agent: string, id: string, mailRoot?: string): string | null {
  validateMessageId(id);
  const resolvedInbox = mailRoot === undefined ? getInbox(agent) : {
    fresh: join(mailRoot, agent, "new"), cur: join(mailRoot, agent, "cur"), dlq: join(mailRoot, agent, "dlq"),
  };
  let prefixMatch: string | null = null;
  for (const dir of [resolvedInbox.fresh, resolvedInbox.cur, resolvedInbox.dlq]) {
    for (const file of listMessageFiles(dir, dir === resolvedInbox.fresh)) {
      const full = join(dir, file);
      const msg = readMessageFile(full);
      if (msg.id === id) return full;
      if (prefixMatch === null && msg.id.startsWith(id)) prefixMatch = full;
    }
  }
  return prefixMatch;
}

/**
 * Count of UNPROCESSED inbox messages — files in new/.
 *
 * The MAX_INBOX_MESSAGES cap is back-pressure for "agent isn't processing,"
 * not "agent ran for too long." Previously this counted new+cur, which meant
 * a busy agent's processed-but-not-archived mail would silently bounce
 * incoming dispatches. Anvil hit this 2026-05-19 with 100 cur/ entries dating
 * back to May 4 — fresh dispatches NACK'd with "Inbox full" while his
 * processed mail sat there. Pair with archiveOldCur() for cur hygiene.
 */
export function countInboxMessages(agent: string): number {
  const inbox = getInbox(agent);
  return readdirSync(inbox.fresh).filter(isMailboxMessageFile).length;
}

/**
 * The "Inbox full" rejection, phrased so the SENDER can act on it.
 *
 * The cap is back-pressure aimed at the recipient, but the recipient is the
 * one party the throw never reaches — a sender sees the error, the blocked
 * agent sees nothing. A bare "Inbox full" therefore stranded the useful
 * detail on the wrong side of the wire: which agent, how deep, and what
 * clears it. Flint's inbox sat at the cap silently bouncing agent mail
 * because every diagnostic said "full" and none said "run mail check".
 *
 * Naming the remedy matters more than naming the number: `mail check` is the
 * only path that drains new/ (and runs archiveOldCur); `mail log` and reading
 * the maildir directly do neither, which is exactly how an inbox reaches the
 * cap without anyone noticing.
 */
export function inboxFullMessage(recipient: string, count: number): string {
  return (
    `Inbox full: ${recipient} has ${count} unprocessed messages (cap ${MAX_INBOX_MESSAGES}). ` +
    `Message NOT delivered. ${recipient} must run \`tps mail check ${recipient}\` to drain new/ — ` +
    `note that \`mail log\` and reading the maildir directly do not consume.`
  );
}

/** Final obligation states (cli#1006): once one of these is on the record the
 *  reply is no longer owed, so cur/ may age out. */
const TERMINAL_OBLIGATION_STATES = new Set(["acked", "unconfirmed", "failed"]);

/** Every obligation state the store recognizes; anything else is not a record
 *  this archiver may act on. */
const KNOWN_OBLIGATION_STATES = new Set([
  "pending",
  "yielded",
  "delivering",
  "posted",
  "acked",
  "unconfirmed",
  "failed",
]);

/** Paths already warned about in this process: at most one warning per path per
 *  process, whatever the reason — a later reason for the same path is
 *  suppressed. */
const warnedObligationArchiveReads = new Set<string>();

function warnObligationArchiveRead(path: string, code: string | undefined): void {
  if (warnedObligationArchiveReads.has(path)) return;
  warnedObligationArchiveReads.add(path);
  console.warn(`[mail] keeping cur/ record: obligation ${path} is unreadable (${code ?? "invalid"}); not archiving`);
}

/** At most one warning per path across read and mismatch reasons: a record that
 *  exists but does not describe THIS cur/ file, or whose state is not
 *  recognized. */
function warnObligationArchiveMismatch(path: string, reason: string): void {
  if (warnedObligationArchiveReads.has(path)) return;
  warnedObligationArchiveReads.add(path);
  console.warn(`[mail] keeping cur/ record: obligation ${path} ${reason}; not archiving`);
}

/** True when the obligation for `messageId` is still live (or cannot be read,
 *  or does not belong to this cur/ file). Fail-closed: an unreadable or
 *  malformed record keeps the cur/ file, because archiving on a read error
 *  could hide an open obligation (cli#1006). */
function obligationHoldsCur(inboxRoot: string, messageId: string): boolean {
  const path = join(inboxRoot, ".obligations", `${messageId}.json`);
  let raw: string;
  try {
    raw = readFileSync(path, "utf-8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      // A child's ENOENT can hide an inaccessible store (e.g. a dangling
      // symlink). Check the store itself before treating the child as absent.
      try {
        const store = lstatSync(join(inboxRoot, ".obligations"));
        if (!store.isDirectory()) {
          warnObligationArchiveRead(path, "INVALID_STORE");
          return true;
        }
      } catch (inner) {
        if ((inner as NodeJS.ErrnoException).code === "ENOENT") return false;
        warnObligationArchiveRead(path, (inner as NodeJS.ErrnoException).code);
        return true;
      }
      try {
        lstatSync(path);
      } catch (inner) {
        if ((inner as NodeJS.ErrnoException).code === "ENOENT") return false;
        warnObligationArchiveRead(path, (inner as NodeJS.ErrnoException).code);
        return true;
      }
      warnObligationArchiveRead(path, code);
      return true;
    }
    warnObligationArchiveRead(path, code);
    return true;
  }
  try {
    const record = JSON.parse(raw) as { state?: unknown; inboundId?: unknown };
    if (!record || typeof record.state !== "string") {
      warnObligationArchiveRead(path, "INVALID_RECORD");
      return true;
    }
    // cli#1006 r2: the record must be FOR THIS cur/ file. A record that names
    // another inbound (or none) says nothing about this one; keeping the file
    // is the fail-closed answer.
    if (typeof record.inboundId !== "string" || record.inboundId.length === 0) {
      warnObligationArchiveMismatch(path, "carries no inboundId");
      return true;
    }
    if (record.inboundId !== messageId) {
      warnObligationArchiveMismatch(path, `names inbound ${record.inboundId}, not this cur/ record`);
      return true;
    }
    // An unrecognized state is not a terminal one: keep the file and say so.
    if (!KNOWN_OBLIGATION_STATES.has(record.state)) {
      warnObligationArchiveMismatch(path, `has an unrecognized state ${record.state}`);
      return true;
    }
    return !TERMINAL_OBLIGATION_STATES.has(record.state);
  } catch {
    warnObligationArchiveRead(path, "INVALID_JSON");
    return true;
  }
}

/**
 * Archive cur/ messages older than maxAgeDays to archive/YYYY-MM/.
 *
 * Returns the count moved. Best effort PER FILE: a corrupt or unreadable file
 * is skipped without blocking the others. Inbox setup, lock acquisition, the
 * directory listing and the pending-file check can throw — only the per-file
 * stat/read, archive-directory creation and rename handling is non-fatal.
 * Called opportunistically from mail check / mail watch so the cap doesn't
 * drift back into the combined-count failure mode if a future change
 * re-introduces it.
 *
 * The 30-day default is conservative: agents that ack mail are essentially
 * done with it, and the audit log + git history are the durable record. cur/
 * just holds the "processed but not yet GC'd" tail.
 */
export function archiveOldCur(agent: string, maxAgeDays = 30): number {
  const inbox = getInbox(agent);
  if (!existsSync(inbox.cur)) return 0;
  const lock = acquireMailLockSync(inbox.root, { timeoutMs: 0 });
  if (!lock) return 0;
  try {
    const cutoffMs = Date.now() - maxAgeDays * 24 * 60 * 60 * 1000;
    const archiveRoot = join(inbox.root, "archive");
    let moved = 0;
    for (const file of readdirSync(inbox.cur).filter((f) => f.endsWith(".json"))) {
      if (mailboxReplayStore(inbox.root).hasPendingFile(file)) continue;
      const src = join(inbox.cur, file);
      try {
        const st = statSync(src);
        // Use mtime as the archive boundary — covers both naturally-old files
        // and ones manually touched. Most cur/ entries are written-once when
        // ack'd, so mtime ≈ when the agent processed them.
        if (st.mtimeMs > cutoffMs) continue;
        // cli#1006: keep the record while its reply obligation is open. Reading
        // the identity first also means an unreadable cur/ record is kept (its
        // obligation cannot be checked), never archived on a read error.
        let messageId: unknown;
        try {
          messageId = (JSON.parse(readFileSync(src, "utf-8")) as { id?: unknown }).id;
        } catch {
          continue;
        }
        if (typeof messageId !== "string" || messageId.length === 0) continue;
        if (obligationHoldsCur(inbox.root, messageId)) continue;
        const ts = new Date(st.mtimeMs);
        const monthDir = join(archiveRoot, `${ts.getUTCFullYear()}-${String(ts.getUTCMonth() + 1).padStart(2, "0")}`);
        mkdirSync(monthDir, { recursive: true });
        renameSync(src, join(monthDir, file));
        moved++;
      } catch {
        // Skip on stat/rename failure — non-fatal; next call retries.
      }
    }
    return moved;
  } finally { lock.release(); }
}

export class MailSyncError extends Error {
  constructor(cause: unknown) {
    super("mail fsync failed", { cause });
  }
}

export class MailSendInputError extends Error {}
export class MailInboxFullError extends Error {}

export function syncMailFile(path: string): void {
  try {
    const fd = openSync(path, "r");
    try { fsyncSync(fd); } finally { closeSync(fd); }
  } catch (cause) { throw new MailSyncError(cause); }
}

export function syncMailDirectory(path: string): void {
  syncMailFile(path);
}

/** Remove a file, confirm it is gone, and sync its directory; throws if removal cannot be confirmed. */
export function removeMailFileConfirmed(path: string): void {
  try { unlinkSync(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  try { lstatSync(path); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") { syncMailDirectory(dirname(path)); return; }
    throw error;
  }
  throw new Error("file still present after removal");
}

export class DeadLetterCleanupError extends Error {}

const pendingDirectorySyncs = new Set<string>();

export function mkdirMailDirectory(path: string): void {
  const target = resolve(path);
  const created = mkdirSync(target, { recursive: true });
  if (created) {
    const stop = dirname(resolve(created));
    for (let dir = dirname(target); ; dir = dirname(dir)) {
      pendingDirectorySyncs.add(dir);
      if (dir === stop) break;
    }
  }
  for (const dir of pendingDirectorySyncs) {
    if (target !== dir && !target.startsWith(dir.endsWith(sep) ? dir : dir + sep)) continue;
    syncMailDirectory(dir);
    pendingDirectorySyncs.delete(dir);
  }
}

function publishRelayedRecord(tmp: string, target: string): void {
  syncMailFile(tmp);
  renameSync(tmp, target);
  syncMailDirectory(dirname(target));
  if (dirname(tmp) !== dirname(target)) syncMailDirectory(dirname(tmp));
}

const RelayPayloadSchema = z.object({ from: MailDeliverBodySchema.shape.from, to: MailDeliverBodySchema.shape.to, body: z.string(), timestamp: MailDeliverBodySchema.shape.timestamp });
const MailRecordSchema = RelayPayloadSchema.extend({
  id: z.string().min(1).regex(VALID_ID),
  read: z.boolean(),
  receivedAt: z.string().optional(),
  ackedAt: z.string().optional(),
  bridgeSentAt: z.string().optional(),
  nackedAt: z.string().optional(),
  nackReason: z.string().optional(),
  nackType: z.enum(["transient", "agent", "permanent"]).optional(),
  checkedOutAt: z.string().optional(),
  checkedOutBy: z.string().optional(),
  deliveryAttempts: z.number().int().nonnegative().optional(),
  redeliveryAttempts: z.number().int().nonnegative().optional(),
  redelivered: z.object({ reason: z.literal("lease-expired"), previousCheckout: z.string(), attempt: z.number().int().positive() }).optional(),
  reverifyUnavailableAt: z.string().optional(),
  retryAfter: z.string().optional(),
  prNumber: z.number().int().positive().optional(),
  headers: z.record(z.string(), z.string()).optional(),
  location: z.enum(["new", "cur", "dlq"]).optional(),
  envelopeId: z.string().optional(),
  envelope: z.custom<Envelope>((value) => parseSignedEnvelope(JSON.stringify(value)).ok).optional(),
  trustTier: z.enum(["user", "internal", "external"]).optional(),
  replyToId: z.string().optional(),
  rejectClass: z.string().optional(),
  rejectReason: z.string().optional(),
  relayDelivery: z.object({ branchId: z.string().regex(/^[a-zA-Z0-9_-]+$/), id: MailDeliverBodySchema.shape.id }).optional(),
  relayPayload: RelayPayloadSchema.optional(),
  relayWireTo: MailDeliverBodySchema.shape.to.optional(),
}).passthrough();

/**
 * Records without a `relayDelivery` property stay in place (cli#560).
 * Malformed records with it are quarantined only in the recipient's mailbox,
 * even when its value is invalid (e.g. null). A malformed record under the
 * delivery's keyed name is refused instead (cli#513).
 */
function carriesRelayDelivery(parsed: unknown, raw: string): boolean {
  if (parsed !== null && typeof parsed === "object") return (parsed as Record<string, unknown>).relayDelivery !== undefined;
  return /"relayDelivery"\s*:/.test(raw);
}

export function relayScanRoots(recipientRoot: string): string[] {
  const roots = new Set([recipientRoot]);
  for (const parent of [mailDirPath(), join(process.env.HOME || homedir(), ".tps", "branch-office")]) {
    if (!existsSync(parent)) continue;
    for (const entry of readdirSync(parent, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (parent === mailDirPath() && entry.name === ".undeliverable") roots.add(join(parent, entry.name));
      else if (/^[a-zA-Z0-9_-]+$/.test(entry.name)) {
        const candidate = parent === mailDirPath() ? join(parent, entry.name) : join(parent, entry.name, "mail");
        if (existsSync(candidate)) roots.add(candidate);
      }
    }
  }
  return [...roots].sort();
}

export function relayConflictRoots(roots: readonly string[], delivery: { branchId: string; id: string }): string[] {
  return roots.filter((root) => {
    for (const dir of ["new", "dlq", "cur", "tmp"]) {
      for (const file of listMessageFiles(join(root, dir), dir === "new")) {
        let raw: string;
        try { raw = readFileSync(join(root, dir, file), "utf-8"); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
          const source = join(root, dir, file);
          const reason = error instanceof Error ? error.message : String(error);
          const message = `relayed record read failed: ${source}: ${reason}`;
          console.error(`[mail] ${message}`);
          throw new Error(message, { cause: error });
        }
        let record: MailMessage;
        try { record = JSON.parse(raw) as MailMessage; } catch { continue; }
        if (record?.relayDelivery?.branchId === delivery.branchId && record.relayDelivery.id === delivery.id) return true;
      }
    }
    return false;
  });
}

export function findRelayedRecord(agent: string, delivery: { branchId: string; id: string }, payload: z.infer<typeof RelayPayloadSchema>, wireRecipient = payload.to, options: { heldRoot?: string; heldAcceptanceRoot?: string; heldRoots?: ReadonlySet<string>; scanRoots?: readonly string[]; acquireLock?: (root: string) => MailLock } = {}): string | undefined {
  const root = options.heldRoot ?? relayAcceptRoot(agent);
  const recipientRoot = root;
  const heldRoot = options.heldRoot;
  const reserved = options.heldAcceptanceRoot === relayAcceptanceLockRoot(delivery.branchId, delivery.id);
  for (const root of options.scanRoots ?? options.heldRoots ?? relayScanRoots(recipientRoot)) {
    mkdirMailDirectory(root);
    // A caller that already holds this mailbox's lock passes it here so the scan
    // does not re-acquire it — a nested acquisition is a hard error.
    const held = root === options.heldRoot || root === options.heldAcceptanceRoot || options.heldRoots?.has(root) === true;
    const readOnly = heldRoot !== undefined && root < heldRoot;
    const lock = held || reserved ? null : readOnly ? acquireMailLockSync(root, { timeoutMs: 0 }) : options.acquireLock ? options.acquireLock(root) : acquireMailLockSync(root);
    if (!held && !reserved && !lock) throw new Error(`mailbox busy for relayed message ${delivery.id}`);
    const owned = !readOnly && (held || lock !== null);
    try {
      for (const dir of ["new", "dlq", "cur"]) {
        const path = join(root, dir);
        // cli#513: a relayed record is named by its (branch, id) key. The directory
        // is still listed; when the listing holds the keyed name, only that record
        // is read in this directory. Otherwise every listed record is read, as
        // before, which covers records written before the key existed.
        const keyedFile = relayRecordFileName(delivery.branchId, delivery.id);
        const listed = listMessageFiles(path, dir === "new");
        const files = listed.includes(keyedFile) ? [keyedFile] : listed;
        for (const file of files) {
          const keyed = file === keyedFile;
          const source = join(path, file);
          let raw: string;
          try {
            raw = readFileSync(source, "utf-8");
          } catch (error) {
            if (reserved && (error as NodeJS.ErrnoException).code === "ENOENT" && isConfirmedAbsent(source)) continue;
            const reason = error instanceof Error ? error.message : String(error);
            const message = `relayed record read failed: ${source}: ${reason}`;
            console.error(`[mail] ${message}`);
            throw new Error(message, { cause: error });
          }
          let record: MailMessage | undefined;
          let parsed: unknown;
          let parseError: unknown;
          try {
            parsed = JSON.parse(raw);
            MailRecordSchema.parse(parsed);
            record = parsed as MailMessage;
          } catch (error) {
            parseError = error;
          }
          if (!record) {
            // cli#513: the keyed record of this delivery is never quarantined and
            // replaced: the resend cannot be compared with it, so it is refused.
            if (keyed) {
              const reason = parseError instanceof Error ? parseError.message : String(parseError);
              console.error(`[mail] unreadable record ${source}: ${reason}`);
              throw new RelayedRecordInvalidError(source, delivery);
            }
            // cli#560: records without a relayDelivery property stay in place.
            // Malformed records with it are quarantined only in the recipient's
            // own mailbox, even when its value is invalid (e.g. null).
            if (root !== recipientRoot || !carriesRelayDelivery(parsed, raw)) continue;
            const reason = parseError instanceof Error ? parseError.message : String(parseError);
            console.error(`[mail] unreadable record ${source}: ${reason}`);
            const quarantine = join(root, "quarantine");
            mkdirMailDirectory(quarantine);
            const target = join(quarantine, `${dir}-${randomUUID()}-${file}`);
            writeFileSync(`${target}.reason`, `class: invalid\nSource: ${source}\nReason: ${reason}\n`, { flag: "wx" });
            syncMailFile(`${target}.reason`);
            syncMailFile(source);
            renameSync(source, target);
            syncMailDirectory(quarantine);
            syncMailDirectory(path);
            continue;
          }
          if (keyed || (record.relayDelivery?.branchId === delivery.branchId && record.relayDelivery.id === delivery.id)) {
            const stored = record.envelope ? record.relayPayload ?? record : record;
            const originalEnvelope = record.envelope && record.relayPayload ? parseSignedEnvelope(record.relayPayload.body) : undefined;
            const projectionChanged = record.envelope && record.relayPayload && (
              record.from !== record.envelope.from || record.to !== record.envelope.to ||
              record.body !== record.envelope.body || record.timestamp !== record.envelope.timestamp ||
              !originalEnvelope?.ok || !isDeepStrictEqual(originalEnvelope.envelope, record.envelope)
            );
            if (projectionChanged || (record.relayWireTo ?? stored.to) !== wireRecipient || stored.from !== payload.from || stored.to !== payload.to || stored.body !== payload.body || stored.timestamp !== payload.timestamp) {
              throw new Error(`relayed delivery conflict for branch ${delivery.branchId} message ${delivery.id}`);
            }
            const target = source;
            if (owned) {
              record.receivedAt = new Date().toISOString();
              const tmpDir = join(root, "tmp");
              mkdirMailDirectory(tmpDir);
              const tmp = join(tmpDir, `${randomUUID()}.json`);
              writeFileSync(tmp, JSON.stringify(record, null, 2), { encoding: "utf-8", flag: "wx" });
              publishRelayedRecord(tmp, target);
              const reasonPath = `${target}.reason`;
              if (dir === "dlq" && !(record.nackType === "permanent" && isConfirmedAbsent(reasonPath))) syncMailFile(reasonPath);
              syncMailDirectory(path);
            }
            return target;
          }
        }
      }
    } finally { lock?.release(); }
  }
  return undefined;
}

export function sendMessage(to: string, body: string, from?: string, relayDelivery?: { branchId: string; id: string }, senderTimestamp?: string, wireRecipient = to, inboxRoot?: string): MailMessage & { filePath: string } {
  const sender = from || "unknown";
  try {
    assertValidAgentId(to);
    assertValidAgentId(sender);
    assertValidBody(body);
  } catch (error) {
    throw new MailSendInputError(error instanceof Error ? error.message : String(error));
  }

  // Guard: when running in test mode or when the caller has explicitly
  // opted in, refuse to write to the default ~/.tps/mail/ directory
  // unless TPS_MAIL_DIR is set. This prevents tests from accidentally
  // spraying messages into the real production maildir (e.g. when
  // imported directly without beforeEach setting TPS_MAIL_DIR to a temp dir).
  if ((process.env.NODE_ENV === "test" || process.env.TPS_MAIL_REQUIRE_EXPLICIT_DIR) && !process.env.TPS_MAIL_DIR) {
    throw new Error(
      "TPS_MAIL_DIR must be set explicitly in test mode. " +
      "Refusing to write to the default production maildir.",
    );
  }

  const inbox = inboxRoot === undefined ? getInbox(to) : inboxAtRoot(inboxRoot);
  const quotaCount = readdirSync(inbox.fresh).filter(isMailboxMessageFile).length;
  if (quotaCount >= MAX_INBOX_MESSAGES) {
    throw new MailInboxFullError(inboxFullMessage(to, quotaCount));
  }

  const timestamp = new Date().toISOString();
  const id = randomUUID();
  const message: MailMessage = {
    id,
    from: sender,
    to,
    body,
    timestamp: senderTimestamp ?? timestamp,
    read: false,
    headers: { "X-TPS-Trust": "user", "X-TPS-Sender": sender },
    ...(relayDelivery ? { relayDelivery, relayWireTo: wireRecipient, relayPayload: { from: sender, to, body, timestamp: senderTimestamp ?? timestamp }, receivedAt: timestamp } : {}),
  };

  const safeTs = timestamp.replace(/[:.]/g, "-");
  // cli#513: a relayed record is named by its (branch, id) key; an ordinary send
  // keeps the timestamp+uuid name.
  const filename = relayDelivery ? relayRecordFileName(relayDelivery.branchId, relayDelivery.id) : `${safeTs}-${id}.json`;
  const tmpPath = join(inbox.tmp, filename);
  const newPath = join(inbox.fresh, filename);
  writeFileSync(tmpPath, JSON.stringify(message, null, 2), { encoding: "utf-8", flag: "wx" });
  if (relayDelivery) publishRelayedRecord(tmpPath, newPath);
  else renameSync(tmpPath, newPath);

  logEvent({ event: "sent", from: sender, to, messageId: id }, body);

  return { ...message, filePath: newPath };
}

// ─── Promotion: the ONE enforcement point (new/ → cur/) ──────────────────────
//
// `new/` is never mail; only `cur/` is presentable. Verification is NOT
// optional: there is no FlairClient parameter anywhere on this path — optional
// verification is exactly how it rotted (the shipped verifier was dead because
// the only live caller passed two arguments and the client was the third).
//
// Reject classes: RETRYABLE_REJECT_CLASSES holds the classes the dlq/ re-drive
// pass retries (see its doc comment); that pass skips every other class.
// Rejections moved to dlq/ use a `<file>.reason` sidecar —
// ONE convention (the CLI used to write `.reject`, which the daily surfacing
// never saw).
//
// `unresolvable-principal` is the topology verdict, distinct from forgery: an
// agent-kind chain entry or `envelope.from` that this mailbox's LOCAL Flair does
// not hold. It is TERMINAL and — enforced, not merely intended — it carries the
// SAME severity as `invalid`: it is not in RETRYABLE_REJECT_CLASSES and it
// surfaces on the same dlq path, so an alert wired to `class == "invalid"` cannot
// be silently bypassed by it (see the no-downgrade drill). Keep the two names
// distinct and keep this one terminal: a retryable that cannot heal locally is
// fail-stuck, and any expected-but-not-yet-synced class (Option 1) is a SEPARATE,
// retryable name — never this one (cli#383).

export type PromoteRejectClass =
  | "invalid"
  | "unresolvable-principal"
  | "wrong-recipient"
  | "replay"
  | "verify-unavailable"
  | "storage-unavailable"
  | "unverified"
  | "busy"
  | "inbox-full";

/**
 * Reject classes the dlq/ re-drive pass retries:
 * - `verify-unavailable`: verification could not complete, for example during
 *   an outage or while a key is pending.
 * - `storage-unavailable`: promotion encountered a storage, replay-history or
 *   placement-recovery failure.
 * - `busy`: the attempt could not proceed, for example because of mailbox lock
 *   failure, mailbox or relay lock contention, or a changed record.
 * - `inbox-full`: the recipient's inbox is at capacity.
 * These classes make a `dlq/` record eligible for automatic re-drive when its
 * reason sidecar is readable. The re-drive pass skips other classes.
 */
// Exported so the no-downgrade drill can assert membership DIRECTLY: the pin is
// that `unresolvable-principal` is absent here (i.e. it can never be re-driven),
// exactly as `invalid` is. Adding it to this set is the downgrade the drill exists
// to fail on.
export const RETRYABLE_REJECT_CLASSES: ReadonlySet<PromoteRejectClass> = new Set([
  "verify-unavailable",
  "storage-unavailable",
  "busy",
  "inbox-full",
]);

export interface PromoteOk {
  ok: true;
  message: MailMessage;
  path: string;
}
export interface PromoteReject {
  ok: false;
  class: PromoteRejectClass;
  reason: string;
}
export type PromoteResult = PromoteOk | PromoteReject;

const REASON_CLASS_RE = /^class:\s*(\S+)/m;

/**
 * Write the dlq sidecar. First line is `class: <class>` so a retry pass can
 * find entries whose class is in RETRYABLE_REJECT_CLASSES without re-verifying.
 */
function reasonSidecarText(cls: PromoteRejectClass, reason: string): string {
  return `class: ${cls}\nPromote rejected at ${new Date().toISOString()}\nReason: ${reason}\n`;
}

function writeReasonSidecar(dlqDir: string, filename: string, cls: PromoteRejectClass, reason: string): void {
  // Publish a replacement atomically: a failed write keeps the previous
  // evidence and never leaves an empty sidecar behind (cli#1171).
  const target = join(dlqDir, `${filename}.reason`);
  const scratch = join(dlqDir, `.reason-${randomUUID()}.tmp`);
  try {
    writeFileSync(scratch, reasonSidecarText(cls, reason), "utf-8");
    renameSync(scratch, target);
  } catch (err) {
    try { rmSync(scratch, { force: true }); } catch { /* best effort */ }
    throw err;
  }
}

/** True when anything, including a dangling symlink, occupies `path`. */
function lstatTaken(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw err;
  }
}

/** Choose a name observed free of a record and its `.reason` sidecar. */
function collisionFreeDlqName(dlqDir: string, sourceDir: string, filename: string): string {
  const taken = (name: string) => lstatTaken(join(dlqDir, name)) || lstatTaken(join(dlqDir, `${name}.reason`));
  // A retained name leaves room for `.reason` and the 45-byte promotion scratch suffix.
  if (Buffer.byteLength(filename) <= 210 && !taken(filename)) return filename;
  let name: string;
  do {
    name = `${sourceDir}-${randomUUID()}.json`;
  } while (taken(name));
  return name;
}

/** True while this record has a live placement intent, or its history cannot be read. */
function placementPending(root: string, filename: string): boolean {
  try { return mailboxReplayStore(root).hasPendingFile(filename); }
  catch { return true; }
}

/**
 * Move a record into dlq/ under a name with no record or `.reason` file. The
 * reason, when supplied, is written under the selected name first through a
 * file this call creates exclusively. A failed write or sync removes that file
 * best-effort. After a failed rename, cleanup of the reason this call created
 * is best-effort.
 * Entries present at selection under the mailbox lock are preserved.
 */
function moveIntoDlq(
  sourcePath: string,
  dlqDir: string,
  cls?: PromoteRejectClass,
  reason?: string,
  options: { syncReason?: boolean; keepSourceOnCollision?: boolean } = {},
): string | null {
  const sourceDir = basename(dirname(sourcePath));
  const filename = basename(sourcePath);
  const name = collisionFreeDlqName(dlqDir, sourceDir, filename);
  if (options.keepSourceOnCollision && name !== filename) return null;
  if (cls !== undefined) {
    const sidecar = join(dlqDir, `${name}.reason`);
    let fd: number;
    try {
      fd = openSync(sidecar, "wx");
    } catch (err) {
      // The exclusive open created nothing: EEXIST, EACCES and every other
      // failure here leave every existing file untouched.
      throw err;
    }
    try {
      writeFileSync(fd, reasonSidecarText(cls, reason ?? ""), "utf-8");
      if (options.syncReason) fsyncSync(fd);
      closeSync(fd);
    } catch (err) {
      try { closeSync(fd); } catch { /* already closed or unusable */ }
      try {
        rmSync(sidecar, { force: true });
      } catch (removeError) {
        const writeMessage = err instanceof Error ? err.message : String(err);
        const removeMessage = removeError instanceof Error ? removeError.message : String(removeError);
        throw new Error(`reason sidecar creation failed: ${writeMessage}; removing ${sidecar} also failed: ${removeMessage}`);
      }
      throw err;
    }
  }
  try {
    renameSync(sourcePath, join(dlqDir, name));
  } catch (err) {
    const destination = join(dlqDir, name);
    if (cls !== undefined && isConfirmedAbsent(destination)) {
      try {
        rmSync(`${destination}.reason`, { force: true });
      } catch (removeError) {
        const renameMessage = err instanceof Error ? err.message : String(err);
        const removeMessage = removeError instanceof Error ? removeError.message : String(removeError);
        throw new Error(`record rename failed: ${renameMessage}; removing ${destination}.reason also failed: ${removeMessage}`);
      }
    }
    throw err;
  }
  return name;
}

/** Read the class + reason from a dlq sidecar, if present. */
function readReasonSidecar(dlqDir: string, filename: string): { cls: PromoteRejectClass; reason: string } | null {
  try {
    const raw = readFileSync(join(dlqDir, `${filename}.reason`), "utf-8");
    const m = raw.match(REASON_CLASS_RE);
    const cls = (m ? m[1] : "invalid") as PromoteRejectClass;
    return { cls, reason: raw.trim() };
  } catch {
    return null;
  }
}

/**
 * cli#1171: the refusal class a dlq/ record carries, as collection sees it.
 * `absent` means a confirmed missing sidecar; `unknown` means the sidecar may
 * exist but could not be read for a reason other than absence (a dangling
 * symlink, a directory in its place, a read refusal). Collection must not treat
 * unknown evidence as terminal. A readable sidecar always yields `known`, even
 * when its text says `unreadable`.
 */
type SidecarEvidence = { kind: "absent" } | { kind: "known"; cls: string } | { kind: "unknown" };
function quarantineClassAt(dlqDir: string, filename: string): SidecarEvidence {
  const sidecar = join(dlqDir, `${filename}.reason`);
  try {
    const raw = readFileSync(sidecar, "utf-8");
    return { kind: "known", cls: raw.match(REASON_CLASS_RE)?.[1] ?? "invalid" };
  } catch {
    return isConfirmedAbsent(sidecar) ? { kind: "absent" } : { kind: "unknown" };
  }
}

export function deadLetterUndelivered(
  agent: string,
  record: { id: string; from: string; to: string; body: string; timestamp: string },
  cls: PromoteRejectClass,
  reason: string,
  relayDelivery?: { branchId: string; id: string },
  inboxRoot?: string,
): string {
  validateMessageId(record.id);
  let inbox: { tmp: string; dlq: string };
  if (inboxRoot !== undefined) inbox = inboxAtRoot(inboxRoot);
  else try {
    assertValidAgentId(agent);
    inbox = getInbox(agent);
  } catch (error) {
    if (!(error instanceof Error && error.message.startsWith("Invalid agent id"))) throw error;
    inbox = { tmp: join(getMailDir(), ".undeliverable", "tmp"), dlq: join(getMailDir(), ".undeliverable", "dlq") };
    mkdirMailDirectory(inbox.tmp);
    mkdirMailDirectory(inbox.dlq);
  }
  const safeTs = record.timestamp.replace(/[^0-9A-Za-z_-]/g, "-");
  // cli#513: a relayed dead-letter is named by its (branch, id) key, like its inbox record.
  const filename = relayDelivery ? relayRecordFileName(relayDelivery.branchId, relayDelivery.id) : `${safeTs}-${record.id}-${randomUUID()}.json`;
  const tmpPath = join(inbox.tmp, filename);
  writeFileSync(tmpPath, JSON.stringify({ ...record, read: false, ...(relayDelivery ? { relayDelivery, relayPayload: { from: record.from, to: record.to, body: record.body, timestamp: record.timestamp }, receivedAt: new Date().toISOString() } : {}) }, null, 2), "utf-8");
  const sidecar = join(inbox.dlq, `${filename}.reason`);
  try {
    writeReasonSidecar(inbox.dlq, filename, cls, reason);
    if (relayDelivery) {
      syncMailFile(sidecar);
      publishRelayedRecord(tmpPath, join(inbox.dlq, filename));
    } else renameSync(tmpPath, join(inbox.dlq, filename));
  } catch (error) {
    if (relayDelivery && !existsSync(join(inbox.dlq, filename))) {
      try { removeMailFileConfirmed(sidecar); }
      catch { throw new DeadLetterCleanupError("dead-letter sidecar removal could not be confirmed"); }
    }
    throw error;
  }
  return join(inbox.dlq, filename);
}

/** Reject a record into dlq/. */
function rejectToDlq(
  dirs: { root: string; fresh: string; tmp: string; cur: string; dlq: string },
  filename: string,
  sourcePath: string,
  cls: PromoteRejectClass,
  reason: string,
  heldRelayStripe = false,
  mailboxLockHeld = false,
): void {
  let mailboxLock: MailLock | null = null;
  let relayLock: MailLock | null = null;
  try {
    if (!heldRelayStripe && !mailboxLockHeld) {
      // Selection and the move run under the mailbox lock, as promotion's do.
      mailboxLock = acquireMailLockSync(dirs.root, { timeoutMs: 0 });
      if (!mailboxLock) return;
    }
    if (!heldRelayStripe) {
      let record: unknown;
      try { record = readMessageFile(sourcePath); } catch {}
      relayLock = tryAcquireRelayMoveLock(record);
      if (!relayLock) return;
    }
    mkdirSync(dirs.dlq, { recursive: true });
    if (!existsSync(sourcePath)) return;
    if (sameDirectory(dirname(sourcePath), dirs.dlq)) {
      writeReasonSidecar(dirs.dlq, filename, cls, reason);
      return;
    }
    moveIntoDlq(sourcePath, dirs.dlq, cls, reason, {
      keepSourceOnCollision: RETRYABLE_REJECT_CLASSES.has(cls) && placementPending(dirs.root, filename),
    });
  } catch (err: any) {
    console.error(escapeDiagnosticLine(`[mail] failed to dead-letter ${filename}: ${err?.message ?? err}`));
  } finally { relayLock?.release(); mailboxLock?.release(); }
}

export function mailRootForRecordPath(filePath: string): string {
  return dirname(dirsForRecordPath(filePath).root);
}

/** The new/tmp/cur/dlq siblings of a record at <root>/<dir>/<file>. */
function dirsForRecordPath(filePath: string): { root: string; fresh: string; tmp: string; cur: string; dlq: string } {
  const root = dirname(dirname(filePath));
  return {
    root,
    fresh: join(root, "new"),
    tmp: join(root, "tmp"),
    cur: join(root, "cur"),
    dlq: join(root, "dlq"),
  };
}

/** Replay lookup for a reader that does not hold the mailbox lock (mail watch); see peekConsumedForMailboxRoot. */
export function isConsumedForMailbox(agent: string, messageId: string): boolean {
  return peekConsumedForMailboxRoot(mailboxRoot(agent), messageId);
}

type EnvelopeBinding =
  | { kind: "bind"; recordField: keyof MailMessage }
  | { kind: "exclude"; reason: string };

/**
 * How each `Envelope` field binds to the outer mail record — the ONE list, so a
 * field cannot be left unbound by oversight. `satisfies Record<keyof Envelope,
 * EnvelopeBinding>` makes adding a field to `Envelope` a BUILD failure until
 * someone decides what it binds to (the CLI tsconfig typechecks src/, not tests,
 * so this lives in production code on purpose).
 *
 * It is a MAPPING, not same-name equality: `messageId` binds to the record's
 * `envelopeId`.
 */
export const ENVELOPE_BINDINGS = {
  v: { kind: "exclude", reason: "version is validated (verifyEnvelope requires v === 1)" },
  from: { kind: "bind", recordField: "from" },
  to: { kind: "bind", recordField: "to" },
  subject: { kind: "exclude", reason: "not carried on the outer record" },
  body: { kind: "bind", recordField: "body" },
  trust: { kind: "exclude", reason: "authority is signed inside the envelope, not copied to the record" },
  messageId: { kind: "bind", recordField: "envelopeId" },
  timestamp: { kind: "bind", recordField: "timestamp" },
  replyToId: { kind: "bind", recordField: "replyToId" },
  delegationChain: { kind: "exclude", reason: "signed as part of the envelope and verified" },
  signature: { kind: "exclude", reason: "verified by decideEnvelopeForMailbox" },
} satisfies Record<keyof Envelope, EnvelopeBinding>;

/**
 * Check the record↔envelope binding using the table above. Returns the first
 * mismatch (or ok). Both recovery paths call this, so the bound set is defined
 * once.
 */
function recordMatchesEnvelope(
  record: MailMessage,
  envelope: Envelope,
): { ok: true } | { ok: false; reason: string } {
  for (const key of Object.keys(ENVELOPE_BINDINGS) as Array<keyof typeof ENVELOPE_BINDINGS>) {
    const rule = ENVELOPE_BINDINGS[key];
    if (rule.kind !== "bind") continue;
    const envValue = envelope[key];
    const recValue = record[rule.recordField];
    if (envValue !== recValue) {
      return {
        ok: false,
        reason: `binding mismatch on envelope.${String(key)} (record.${String(rule.recordField)})`,
      };
    }
  }
  return { ok: true };
}

/**
 * The fields an UNVERIFIED record may still show (cli#429): the wrapper's
 * identity claims (id, from, to, timestamp — shown as claims, never as mail),
 * where the record sits and why (location, dlq reject class and reason, which
 * this CLI writes), and the local lifecycle fields `mail list --status`
 * classifies by. An ALLOWLIST, not a blocklist: everything else on the record
 * is dropped, so a thread claim needs no name here to be withheld.
 */
const UNVERIFIED_PRESENTABLE_FIELDS = [
  "id",
  "from",
  "to",
  "timestamp",
  "receivedAt",
  "read",
  "location",
  "rejectClass",
  "rejectReason",
  "ackedAt",
  "nackedAt",
  "nackType",
  "checkedOutAt",
  "checkedOutBy",
  "deliveryAttempts",
  "retryAfter",
] as const satisfies ReadonlyArray<keyof MailMessage>;

/**
 * The ONE redaction for an UNVERIFIED record (cli#429): a new/ record, a dlq/
 * record, or a cur/ record that cannot prove (and re-verify) its promotion.
 * Its body is withheld, and so is every field outside
 * UNVERIFIED_PRESENTABLE_FIELDS — among them the THREAD fields (`replyToId`,
 * the `envelopeId` a reply would thread on, the stored `envelope`), its
 * `headers` (every header on an unverified record is an unverified claim, and
 * `X-TPS-InReplyTo`, `X-TPS-Obligation` and `X-TPS-Nack` are thread claims),
 * and any other field the file carries (a bridge record's `obligationId` /
 * `replyId`, for one). Every presentation of an unverified record
 * (listMessages, `mail list` text and JSON, `mail read` text and JSON) goes
 * through this, so a forged thread claim is never shown. Returns a copy; the
 * input is not modified.
 */
export function withholdUnverified(m: MailMessage): MailMessage {
  const out: Record<string, unknown> = {};
  for (const field of UNVERIFIED_PRESENTABLE_FIELDS) {
    if (m[field] !== undefined) out[field] = m[field];
  }
  return { ...(out as Omit<MailMessage, "body">), body: "" } as MailMessage;
}

type EnvelopePolicyResult =
  | { ok: true; envelope: Envelope }
  | { ok: false; class: PromoteRejectClass; reason: string };

/** Non-bridge claims must use these values; bridge claims always map to external. */
const VALID_SIGNED_TRUST: ReadonlySet<string> = new Set(["user", "internal", "external"]);

function trustCeilingReject(
  envelope: Envelope,
  mailRoot: string,
  verify: MailVerifyConfig,
): { ok: false; class: PromoteRejectClass; reason: string } | null {
  const trust = (envelope as { trust?: unknown }).trust;
  if (bridgePrincipalIds(mailRoot, verify.bridgeAgentId).has(envelope.from)) return null;
  if (trust !== undefined && !VALID_SIGNED_TRUST.has(trust as string)) {
    const shown =
      typeof trust === "string"
        ? trust.length === 0
          ? "an empty string"
          : `a ${trust.length}-char string outside the rule`
        : trust === null
          ? "null"
          : typeof trust;
    return {
      ok: false,
      class: "invalid",
      reason: `invalid trust value (must be "user", "internal" or "external"; got ${shown})`,
    };
  }
  return null;
}

/**
 * The ONE mailbox decision (@tpsdev-ai/agent decideEnvelopeForMailbox), through
 * an ALWAYS-constructed Flair client.
 */
async function decideEnvelopeForMailbox(
  agent: string,
  envelope: Envelope,
  wrapperFrom: string,
  mailRoot: string,
  verify: MailVerifyConfig = {},
): Promise<EnvelopePolicyResult> {
  const decision = await decideEnvelope(agent, envelope, wrapperFrom, await createMailVerifyClient(agent, verify))
    .catch((err: unknown) => {
      if (err instanceof PublicKeyFormatError) {
        return { ok: false as const, class: "invalid" as const, reason: `signature verification failed: ${err.message}` };
      }
      throw err;
    });
  if (!decision.ok) return decision;
  return trustCeilingReject(decision.envelope, mailRoot, verify) ?? decision;
}

export type VerifyRecordResult =
  | { ok: true; message: MailMessage }
  | { ok: false; class: PromoteRejectClass; reason: string };

/**
 * Verify ONE record IN PLACE: the checks `promote()` applies to a `new/`
 * record — the inner signed envelope, plus the shared `decideEnvelopeForMailbox`
 * bindings (the wrapper SENDER against the signed sender, and the signed
 * recipient against the mailbox; not every wrapper field is compared). It moves,
 * leases and writes NOTHING.
 *
 * Returns the verified message, or the refusal class and reason. Throws on a
 * verification ERROR — Flair unreachable, or a malformed envelope structure —
 * which callers withhold and retry, not a verdict.
 */
export async function verifyRecordForMailbox(
  agent: string,
  record: MailMessage,
  mailRoot: string,
  verify: MailVerifyConfig = {},
): Promise<VerifyRecordResult> {
  const parsed = parseSignedEnvelope(record.body);
  if (!parsed.ok) return parsed;
  const envelope = parsed.envelope;
  const decision = await decideEnvelopeForMailbox(agent, envelope, record.from, mailRoot, verify);
  if (!decision.ok) return { ok: false, class: decision.class, reason: decision.reason };
  return {
    ok: true,
    message: {
      ...record,
      from: envelope.from,
      to: envelope.to,
      body: envelope.body,
      timestamp: envelope.timestamp,
      read: false,
      envelopeId: envelope.messageId,
      envelope,
      trustTier: verifiedMailTier(envelope, mailRoot, verify.bridgeAgentId),
      replyToId: envelope.replyToId,
    },
  };
}

/**
 * THE enforcer. Move one record to cur/ ONLY if its envelope verifies AND is
 * addressed to this mailbox AND has not already been consumed. Otherwise
 * dead-letter it to dlq/ with a `.reason` sidecar.
 *
 * Accepts a source path in new/, tmp/ or dlq/ (so a quarantined
 * verify-unavailable entry can be re-driven through the same function).
 */
export async function promote(agent: string, filePath: string, verify: MailVerifyConfig = {}): Promise<PromoteResult> {
  assertValidAgentId(agent);
  const dirs = dirsForRecordPath(filePath);
  const mailRoot = mailRootForRecordPath(filePath);
  const filename = filePath.split("/").pop()!;

  // Step 0: read the wrapper.
  let msg: MailMessage;
  try {
    msg = readMessageFile(filePath);
  } catch (err: any) {
    const reason = `json parse error: ${err?.message ?? String(err)}`;
    // A re-drive that could not read the payload keeps its existing
    // quarantine evidence: a transient read error is not a verdict on it.
    if (typeof err?.code === "string" && basename(dirname(filePath)) === "dlq") {
      return { ok: false, class: "verify-unavailable", reason };
    }
    rejectToDlq(dirs, filename, filePath, "invalid", reason);
    return { ok: false, class: "invalid", reason };
  }

  // Step 1+2: the SHARED record verification (parse the envelope, and run the
  // ONE mailbox policy: signature, wrapper-sender↔signed-sender binding,
  // recipient binding, messageId/replyToId shapes, timestamp shape). The wrapper
  // was parsed above.
  // This is the SAME function the non-consuming `mail watch` reader calls, so
  // the two cannot diverge. `promote` adds the move below.
  let verified: VerifyRecordResult;
  try {
    verified = await verifyRecordForMailbox(agent, msg, mailRoot, verify);
  } catch (err: any) {
    // Flair did not answer — RETRYABLE, not terminal. Quarantine it and let a
    // later check re-drive it, so an outage self-heals when Flair returns.
    const reason = `verification unavailable: ${err?.message ?? String(err)}`;
    rejectToDlq(dirs, filename, filePath, "verify-unavailable", reason);
    return { ok: false, class: "verify-unavailable", reason };
  }
  if (!verified.ok) {
    rejectToDlq(dirs, filename, filePath, verified.class, verified.reason);
    return { ok: false, class: verified.class, reason: verified.reason };
  }
  const envelope = verified.message.envelope as Envelope;

  // Step 3: acquire the per-mailbox lock. It spans the replay check AND the
  // promotion commit/rollback (the ledger prune and append included): two
  // concurrent promotions must not both pass the replay gate before either
  // records the id, and a prune must not lose a concurrent append. The network
  // verification above deliberately ran BEFORE the lock.
  let lock: MailLock | null;
  try {
    lock = await acquireMailLock(dirs.root, { timeoutMs: 0 });
  } catch (err: any) {
    // Nested acquisition is a programming error, not a delivery decision.
    return { ok: false, class: "busy", reason: `mail lock error: ${err?.message ?? String(err)}` };
  }
  if (!lock) {
    return { ok: false, class: "busy", reason: "mailbox lock busy; not delivered" };
  }

  let relayLock: MailLock | null;
  try { relayLock = tryAcquireRelayMoveLock(msg); }
  catch (error) { lock.release(); throw error; }
  if (!relayLock) {
    lock.release();
    return { ok: false, class: "busy", reason: "relay acceptance busy; not delivered" };
  }

  try {
    // Revalidate the source under the lock: a concurrent checker may have
    // promoted or replaced it between our verification and our acquisition.
    let current: MailMessage;
    try {
      current = readMessageFile(filePath);
    } catch {
      return { ok: false, class: "busy", reason: "source became unreadable during promotion; retry" };
    }
    if (!isDeepStrictEqual(current, msg)) {
      return { ok: false, class: "busy", reason: "source changed during promotion; retry" };
    }

    const replay = mailboxReplayStore(dirs.root);
    const curPath = join(dirs.cur, filename);

    const promoted: MailMessage = {
      ...msg,
      from: envelope.from,
      to: envelope.to,
      body: envelope.body,
      timestamp: envelope.timestamp,
      read: false,
      ackedAt: undefined,
      bridgeSentAt: undefined,
      envelopeId: envelope.messageId,
      envelope,
      trustTier: verifiedMailTier(envelope, mailRoot, verify.bridgeAgentId),
      // Stamp the verified reply-to (or clear it): the binding table checks
      // record.replyToId against envelope.replyToId, so presentation cannot
      // show a reply-to that is not the one that was signed.
      replyToId: envelope.replyToId,
      checkedOutAt: new Date().toISOString(),
      checkedOutBy: agent,
      deliveryAttempts: (msg.deliveryAttempts ?? 0) + 1,
      // The re-delivery marker and count are OUR lease state: discard any
      // incoming values and start both locally. Recovery state is ours too: an
      // incoming stamp does not exempt this record from cleanup.
      redelivered: undefined,
      redeliveryAttempts: undefined,
      reverifyUnavailableAt: undefined,
    };

    let pendingPlacement: boolean;
    let pendingPhase: PlacementPhase | null = null;
    try {
      pendingPlacement = replay.hasPendingPlacement(envelope.messageId, filename);
      if (pendingPlacement) pendingPhase = replay.placementPhase(filename);
    } catch (err) {
      const reason = `placement history unavailable: ${err instanceof Error ? err.message : String(err)}`;
      const cls = err instanceof Error && err.name === "MalformedPlacementIntentError" ? "unverified" : "storage-unavailable";
      rejectToDlq(dirs, filename, filePath, cls, reason, true);
      return { ok: false, class: cls, reason };
    }
    // cli#617 slice (a): only a `placing` intent is finished or rolled back here.
    // An intent whose phase resolves to `in_progress` (a delivery another
    // consumer has declared in flight) or `unknown` (an unsupported value in a
    // recognized field) is left as it is, with its cur/ copy and this source in
    // place; a later check retries.
    if (pendingPlacement && pendingPhase !== "placing") {
      return { ok: false, class: "busy", reason: `placement intent for ${filename} is ${pendingPhase}; not delivered` };
    }
    if (pendingPlacement) {
      let interrupted: MailMessage | undefined;
      const replayReason = `replay (envelope messageId ${envelope.messageId} already consumed)`;
      const refuseCollision = (): PromoteReject => {
        const reason = `destination already exists: ${filename}`;
        rejectToDlq(dirs, filename, filePath, "storage-unavailable", reason, true);
        return { ok: false, class: "storage-unavailable", reason };
      };
      const rejectMismatch = (): PromoteReject => {
        if (!replay.ownsPendingPlacement(envelope.messageId, filename)) return refuseCollision();
        mkdirSync(dirs.dlq, { recursive: true });
        if (sameDirectory(dirname(filePath), dirs.dlq)) {
          writeReasonSidecar(dirs.dlq, filename, "unverified", "placement-copy-mismatch");
          syncMailFile(join(dirs.dlq, `${filename}.reason`));
        } else {
          moveIntoDlq(filePath, dirs.dlq, "unverified", "placement-copy-mismatch", { syncReason: true });
        }
        rmSync(curPath, { force: true });
        if (!isConfirmedAbsent(curPath)) throw new Error("placement copy removal unavailable");
        replay.finishPlacement(envelope.messageId, filename);
        return { ok: false, class: "unverified", reason: "placement-copy-mismatch" };
      };
      try {
        try {
          interrupted = JSON.parse(readFileSync(curPath, "utf8")) as MailMessage;
          if (!interrupted || typeof interrupted !== "object") {
            return rejectMismatch();
          }
        } catch (err: any) {
          if (err instanceof SyntaxError) return rejectMismatch();
          if (err?.code !== "ENOENT" || !isConfirmedAbsent(curPath)) throw err;
        }
        if (interrupted) {
          const decision = await checkPromotedRecord(agent, interrupted, mailRoot, verify, dirs.root, false);
          if (decision.ok && interrupted.envelopeId === envelope.messageId
            && isDeepStrictEqual(readMessageFile(curPath), interrupted)
            && replay.ownsPendingPlacement(envelope.messageId, filename)
            && hasCommittedMessageId(dirs.root, envelope.messageId)) {
            rmSync(filePath, { force: true });
            try { replay.finishPlacement(envelope.messageId, filename); } catch {}
            return { ok: false, class: "replay", reason: replayReason };
          }
          if (!decision.ok || interrupted.id !== msg.id || !isDeepStrictEqual(interrupted.envelope, envelope)) {
            return rejectMismatch();
          }
          if (!isDeepStrictEqual(readMessageFile(curPath), interrupted)) {
            return rejectMismatch();
          }
          if (!replay.ownsPendingPlacement(envelope.messageId, filename)) return refuseCollision();
          if (replay.isConsumed(envelope.messageId, filename)) {
            rmSync(curPath, { force: true });
            if (!isConfirmedAbsent(curPath)) throw new Error("placement copy removal unavailable");
            rmSync(filePath, { force: true });
            try { replay.finishPlacement(envelope.messageId, filename); } catch {}
            return { ok: false, class: "replay", reason: replayReason };
          }
          const now = new Date();
          utimesSync(curPath, now, now);
          replay.recordConsumed(envelope.messageId);
          rmSync(filePath, { force: true });
          try { replay.finishPlacement(envelope.messageId, filename); } catch {}
          return { ok: false, class: "replay", reason: replayReason };
        }
        if (replay.isConsumed(envelope.messageId)) {
          rmSync(filePath, { force: true });
          try { replay.finishPlacement(envelope.messageId, filename); } catch {}
          return { ok: false, class: "replay", reason: replayReason };
        }
        replay.finishPlacement(envelope.messageId, filename);
      } catch (err) {
        return { ok: false, class: "storage-unavailable", reason: `unfinished promotion unavailable: ${err instanceof Error ? err.message : String(err)}` };
      }
    }

    // Pending replay removes the source; ordinary replay attempts dead-lettering.
    let consumed: boolean;
    try {
      consumed = replay.isConsumed(envelope.messageId);
    } catch (err: any) {
      const reason = `replay history unavailable: ${err?.message ?? String(err)}`;
      rejectToDlq(dirs, filename, filePath, "storage-unavailable", reason, true);
      return { ok: false, class: "storage-unavailable", reason };
    }
    if (consumed) {
      const reason = `replay (envelope messageId ${envelope.messageId} already consumed)`;
      rejectToDlq(dirs, filename, filePath, "replay", reason, true);
      return { ok: false, class: "replay", reason };
    }

    // Step 5: atomic → cur/ with verified metadata.
    //
    // Append commits the cur/ copy; source removal is subsequent cleanup.
    const scratchPath = join(dirs.tmp, `${filename}.${randomUUID()}.promote`);
    let scratchCreated = false;
    let movedToCur = false;
    try {
      mkdirSync(dirs.tmp, { recursive: true });
      mkdirSync(dirs.cur, { recursive: true });
      writeFileSync(scratchPath, JSON.stringify(promoted, null, 2), { encoding: "utf-8", flag: "wx" });
      scratchCreated = true;
      const scratchFd = openSync(scratchPath, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        replay.beginPlacement(envelope.messageId, filename, scratchFd);
        const placement = placeCurRecord(scratchPath, curPath);
        if (placement.status !== "placed") {
          replay.finishPlacement(envelope.messageId, filename);
          throw new Error(`destination already exists: ${filename}`);
        }
        movedToCur = true;
        rmSync(scratchPath, { force: true });
        if (!replay.ownsPendingPlacement(envelope.messageId, filename)) throw new Error("placement identity changed");
        replay.recordConsumed(envelope.messageId);
      } finally { closeSync(scratchFd); }
    } catch (err: any) {
      // Cleanup must never itself throw. A real fault (ENOSPC, an unwritable or
      // non-file entry at the scratch path) is expected to persist so a later
      // check can re-drive it; a transient one is cleared here and self-heals.
      try {
        if (scratchCreated) rmSync(scratchPath, { force: true });
      } catch {
        /* fault persists — re-drivable */
      }
      if (movedToCur) {
        try {
          rmSync(curPath, { force: true });
        } catch {
          /* best effort */
        }
      }
      if (isConfirmedAbsent(curPath)) {
        try { replay.finishPlacement(envelope.messageId, filename); } catch {}
      }
      const reason = `storage failure during promote: ${err?.message ?? String(err)}`;
      rejectToDlq(dirs, filename, filePath, "storage-unavailable", reason, true);
      return { ok: false, class: "storage-unavailable", reason };
    }

    try {
      rmSync(filePath, { force: true });
    } catch {}

    try {
      replay.finishPlacement(envelope.messageId, filename);
    } catch {}

    // Success: clear any stale sidecar from a prior quarantine (best-effort
    // cleanup; cannot undo the promotion above).
    try {
      const staleReason = join(dirs.dlq, `${filename}.reason`);
      if (sameDirectory(dirname(filePath), dirs.dlq) && existsSync(staleReason))
        rmSync(staleReason, { force: true });
    } catch {
      // best effort
    }

    logEvent({ event: "read", from: promoted.from, to: agent, messageId: promoted.id, replyToId: promoted.replyToId }, promoted.body);
    return { ok: true, message: promoted, path: curPath };
  } finally {
    relayLock.release();
    lock.release();
  }
}

/**
 * Render a diagnostic for stderr as one physical line: CR and LF become their
 * escape sequences.
 */
function escapeDiagnosticLine(text: string): string {
  return text.replace(/\r/g, "\\r").replace(/\n/g, "\\n");
}

/**
 * Re-drive dlq/ entries whose sidecar class is RETRYABLE through promote().
 * Returns every successful promote() result from the pass, including successes
 * before and after a throwing entry. Throws from individual promotions are logged.
 * When any re-drive entry throws or the re-drive listing of dlq/ fails in a
 * check, that check runs no automatic GC.
 */
export async function redriveRetryable(agent: string, dlqDir: string, verify: MailVerifyConfig = {}): Promise<PromoteOk[]> {
  return (await redriveRetryableImpl(agent, dlqDir, verify)).promoted;
}

async function redriveRetryableImpl(
  agent: string,
  dlqDir: string,
  verify: MailVerifyConfig,
  options: { tolerateListFailure?: boolean } = {},
): Promise<{ promoted: PromoteOk[]; threw: boolean }> {
  assertValidAgentId(agent);
  const promoted: PromoteOk[] = [];
  let threw = false;
  let entries: Dirent[] = [];
  if (existsSync(dlqDir)) {
    // Only the directory read is covered: filtering and mapping run outside.
    try {
      entries = readdirSync(dlqDir, { withFileTypes: true });
    } catch (err) {
      if (!options.tolerateListFailure) throw err;
      console.error(escapeDiagnosticLine(`[mail] could not list dlq/ for re-drive: ${err instanceof Error ? err.message : String(err)}`));
      return { promoted, threw: true };
    }
  }
  const files = messageFilesFrom(entries);
  for (const f of files) {
    const side = readReasonSidecar(dlqDir, f);
    if (!side || !RETRYABLE_REJECT_CLASSES.has(side.cls)) continue;
    let result: PromoteResult;
    try {
      result = await promote(agent, join(dlqDir, f), verify);
    } catch (err) {
      threw = true;
      console.error(escapeDiagnosticLine(`[mail] re-drive of ${f} failed: ${err instanceof Error ? err.message : String(err)}`));
      continue;
    }
    if (result.ok) promoted.push(result);
  }
  return { promoted, threw };
}

/**
 * Unlink stranded scratch unless it shares a pending cur/ file.
 */
export async function sweepStrandedPromoteScratch(root: string): Promise<number> {
  const tmpDir = join(root, "tmp");
  if (!existsSync(tmpDir)) return 0;
  // Coordinate with in-flight promotions: hold the SAME lock promote() holds, so
  // a scratch being composed right now cannot be eaten (an age guard is cleanup
  // policy, not the safety property — a paused promoter outlives any threshold,
  // and stat-then-delete still races with replacement of the same pathname).
  let lock: MailLock | null;
  try {
    lock = await acquireMailLock(root, { timeoutMs: 0 });
  } catch {
    return 0;
  }
  if (!lock) return 0;
  try {
    const held = pendingPlacementEntries(root).filter((entry) => entry.phase !== "failed").flatMap((entry) => {
      try { return [fileIdentity(lstatSync(join(root, "cur", entry.file), { bigint: true }), readFileSync(join(root, "cur", entry.file)))]; }
      catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw err;
      }
    });
    let removed = 0;
    for (const name of readdirSync(tmpDir)) {
      if (!name.endsWith(".promote")) continue;
      try {
        const stat = lstatSync(join(tmpDir, name), { bigint: true });
        if (stat.isFile() && held.some((identity) => matchesFileIdentity(stat, identity, readFileSync(join(tmpDir, name))))) continue;
        rmSync(join(tmpDir, name), { force: true, recursive: true });
        removed++;
      } catch {
        /* best effort — retried on the next sweep */
      }
    }
    return removed;
  } finally {
    lock.release();
  }
}

/**
 * Read-only provenance + policy check for a record already in `cur/`.
 *
 * This is the SAME bar the first-delivery path sets, reused so presentation,
 * crash recovery and the lease sweep cannot diverge: the record must carry the
 * `envelopeId` AND the signed `envelope` that `promote()` stamps (a self-asserted
 * id is not proof — a forger sets it), the record must match the envelope per
 * the binding table, and the envelope must verify through the shared policy
 * (signature, wrapper->envelope from, recipient, messageId, timestamp).
 *
 */
async function checkPromotedRecord(agent: string, record: MailMessage, mailRoot: string, verify: MailVerifyConfig = {}, root = mailboxRoot(agent), requireCommit = true): Promise<EnvelopePolicyResult> {
  // Provenance: only promote() stamps envelopeId + the signed envelope.
  if (typeof record.envelopeId !== "string" || record.envelopeId.trim() === "") {
    return { ok: false, class: "unverified", reason: "record has no envelopeId (did not come through promotion)" };
  }
  const env = record.envelope as Envelope | undefined;
  if (!env || typeof env !== "object") {
    return { ok: false, class: "unverified", reason: "record is missing its stored signed envelope" };
  }
  const binding = recordMatchesEnvelope(record, env);
  if (!binding.ok) {
    return { ok: false, class: "unverified", reason: `record does not match its verified envelope: ${binding.reason}` };
  }
  const decision = await decideEnvelopeForMailbox(agent, env, record.from, mailRoot, verify);
  if (!decision.ok) return decision;
  if (requireCommit && !hasCommittedMessageId(root, env.messageId)) {
    throw new Error("promotion has no consumed ledger commit; not presented");
  }
  return decision;
}

/**
 * May a `cur/` record's body be presented? True only when it proves promotion
 * and re-verifies (see checkPromotedRecord). Any failure — including a Flair
 * outage — withholds the body (fail-closed).
 */
export async function isPresentableCurRecord(agent: string, record: MailMessage, mailRoot: string, verify: MailVerifyConfig = {}): Promise<boolean> {
  try {
    const decision = await checkPromotedRecord(agent, record, mailRoot, verify);
    if (!decision.ok) return false;
    record.trustTier = verifiedMailTier(decision.envelope, mailRoot, verify.bridgeAgentId);
    return true;
  } catch {
    return false;
  }
}

/**
 * Re-verify a `cur/` record that is about to be RE-PRESENTED (crash recovery or
 * the lease sweep).
 *
 * `cur/` is a DESTINATION directory; the enforcement point runs on the SOURCE.
 * Re-presenting from `cur/` therefore bypasses promotion unless the record
 * proves provenance AND re-verifies. Proof is `envelopeId` plus the stored
 * signed `envelope` — both set ONLY by `promote()`. A record that cannot prove
 * it was promoted, or that fails re-verification through the same
 * always-constructed Flair client, is QUARANTINED, not presented. Grandfathering
 * stays for history (cur/ and archive are never swept as mail); LIVE
 * re-delivery is held to the same bar as first delivery.
 *
 */
export async function recoverPromoted(
  agent: string,
  curPath: string,
  verify: MailVerifyConfig = {},
  /**
   * cli#617 slice (b): wait (up to the lock's default bound) for the mailbox
   * lock its final placement decision takes, instead of refusing `busy` at
   * once. For a caller about to block on the same lock anyway (`tps mail
   * ack`/`nack` via verifyMailAction, the plugin's internalInbound); the
   * sweeps keep the fail-fast default.
   */
  options: { waitForLock?: boolean; claim?: string; mailboxRoot?: string } = {},
): Promise<PromoteReject | (PromoteOk & { snapshot: MailMessage })> {
  assertValidAgentId(agent);
  const dirs = dirsForRecordPath(curPath);
  const mailRoot = mailRootForRecordPath(curPath);
  const expectedRoot = options.mailboxRoot ?? mailboxRoot(agent);
  const filename = curPath.split("/").pop()!;

  let msg: MailMessage;
  try {
    msg = readMessageFile(curPath);
  } catch (err: any) {
    const reason = `corrupt cur/ record: ${err?.message ?? String(err)}`;
    if (err?.code !== "ENOENT") {
      const lock = acquireMailLockSync(dirs.root, { timeoutMs: 0 });
      if (!lock) return { ok: false, class: "busy", reason: "mailbox lock busy; not delivered" };
      try {
        const refusal = placementRefusal(mailboxReplayStore(dirs.root), filename, undefined);
        if (refusal !== null) return { ok: false, class: "busy", reason: `${refusal}; not presented` };
        try { readMessageFile(curPath); } catch (freshError: any) {
          if (freshError?.code !== "ENOENT") rejectToDlq(dirs, filename, curPath, "unverified", reason, false, true);
        }
      } finally { lock.release(); }
    }
    return { ok: false, class: "unverified", reason };
  }

  const early = placementRefusal(mailboxReplayStore(dirs.root), filename, msg.envelopeId);
  if (early !== null) return { ok: false, class: "busy", reason: `${early}; not presented` };

  // Provenance + binding + policy, via the ONE shared check — so a record that
  // cannot prove promotion, or that does not re-verify, is not presented. This
  // includes the recipient binding, so a record carrying another mailbox's
  // genuine envelope cannot be presented here. (The first-delivery-only replay
  // gate is unnecessary: this id is already consumed.)
  const decision = await checkPromotedRecord(agent, msg, mailRoot, verify, dirs.root);
  if (!decision.ok) {
    const lock = acquireMailLockSync(dirs.root, { timeoutMs: 0 });
    if (!lock) return { ok: false, class: "busy", reason: "mailbox lock busy; not delivered" };
    try {
      const refusal = placementRefusal(mailboxReplayStore(dirs.root), filename, msg.envelopeId);
      if (refusal !== null) return { ok: false, class: "busy", reason: `${refusal}; not presented` };
      try {
        if (JSON.stringify(readMessageFile(curPath)) === JSON.stringify(msg))
          rejectToDlq(dirs, filename, curPath, decision.class, decision.reason, false, true);
      } catch (err: any) { if (err?.code !== "ENOENT") throw err; }
    } finally { lock.release(); }
    return { ok: false, class: decision.class, reason: decision.reason };
  }
  const env = decision.envelope;
  const presented: MailMessage = {
    ...msg,
    from: env.from,
    to: env.to,
    body: env.body,
    timestamp: env.timestamp,
    envelopeId: env.messageId,
    trustTier: verifiedMailTier(env, mailRoot, verify.bridgeAgentId),
    replyToId: env.replyToId,
  };
  if (options.claim !== undefined) {
    // This claim path keeps an existing recovery stamp (cli#1171).
    const claimed = { ...presented, checkedOutBy: options.claim, checkedOutAt: new Date().toISOString() };
    const result = updateExistingRecord<MailMessage>(curPath, () => claimed, {
      mailboxRoot: expectedRoot,
      snapshot: msg,
      nonBlocking: !options.waitForLock,
      withholdPlacement: true,
      afterWrite: () => mailboxReplayStore(dirs.root).finishPlacement(env.messageId, filename),
    });
    if (result.status === "updated") return { ok: true, message: result.record, path: curPath, snapshot: result.record };
    return { ok: false, class: "busy", reason: result.status === "withheld" ? `${result.reason}; not presented` : `dispatch claim ${result.status}; not presented` };
  }

  let finalLock: MailLock | null;
  try {
    finalLock = acquireMailLockSync(dirs.root, options.waitForLock ? {} : { timeoutMs: 0 });
  } catch (err) {
    return { ok: false, class: "busy", reason: `mail lock error: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (!finalLock) return { ok: false, class: "busy", reason: "mailbox lock busy; not presented" };
  try {
    const refusal = placementRefusal(mailboxReplayStore(dirs.root), filename, msg.envelopeId);
    if (refusal !== null) return { ok: false, class: "busy", reason: `${refusal}; not presented` };
    let current: MailMessage;
    try {
      current = readMessageFile(curPath);
    } catch {
      return { ok: false, class: "busy", reason: "cur/ record unreadable after verification; not presented" };
    }
    if (!isDeepStrictEqual(current, msg)) return { ok: false, class: "busy", reason: "cur/ record changed during verification; not presented" };
    return { ok: true, message: presented, path: curPath, snapshot: msg };
  } finally {
    finalLock.release();
  }
}

/**
 * cli#617 slice (a): the lease sweep presents, checks out and finishes only a
 * record with no placement intent or one whose phase resolves to `placing`. A
 * phase that resolves to `in_progress` (another consumer's delivery in
 * flight), `failed` (terminal), or `unknown` (an unsupported value in a
 * recognized field) makes the sweep skip the record entirely, so this sweep
 * does not present what another consumer has declared in flight; its checkout
 * re-checks under the lock in the same mutation. Slice (b) applies the check
 * inside recoverPromoted (see placementRefusal), which the bridge and plugin
 * startup sweeps, verifyMailAction and the plugin's internalInbound (for a
 * record carrying its stored envelope) call. Throws on a malformed intent; the
 * caller skips.
 */
/**
 * cli#1171: record on a cur/ record that a re-verification attempt could not
 * complete. The write is bound to `snapshot`, the record that attempt read, and
 * the record is re-checked under the lock, so an older failed attempt never
 * stamps a record a newer poll has since presented. Returns true only when the
 * stamp is known to be on the record.
 */
function markReverifyUnavailable(curPath: string, root: string, snapshot: MailMessage): boolean {
  try {
    const result = updateExistingRecord<MailMessage>(curPath, (fresh) => {
      if (fresh.read || fresh.ackedAt || fresh.nackedAt) return null;
      if (fresh.reverifyUnavailableAt) return null;
      return { ...fresh, reverifyUnavailableAt: new Date().toISOString() };
    }, { mailboxRoot: root, snapshot, withholdPlacement: true, nonBlocking: true });
    return result.status === "updated";
  } catch {
    return false;
  }
}

function withheldByPlacementPhase(replay: ReplayStore, file: string): boolean {
  const phase = replay.placementPhase(file);
  return phase !== null && phase !== "placing";
}

/**
 * Check inbox: promote every new/ message through promote() (the one
 * enforcement point), re-drive quarantined verify-unavailable entries so an
 * outage self-heals, then lease-sweep cur/.
 *
 * Verification is mandatory — there is NO client parameter.
 */
export async function checkMessages(agent: string, checkedOutBy = agent, verify: MailVerifyConfig = {}): Promise<MailMessage[]> {
  assertValidAgentId(agent);
  assertValidAgentId(checkedOutBy);
  const inbox = getInbox(agent);

  // Reap stranded `tmp/*.promote` scratch from an interrupted promote — the
  // catch only runs on a thrown error, so a kill leaves orphans no other sweep
  // can see.
  try {
    await sweepStrandedPromoteScratch(inbox.root);
  } catch {
    /* best effort */
  }

  const messages: MailMessage[] = [];
  const nowMs = Date.now();
  // Records this poll tried to recover and did not present are left out of
  // this poll's automatic cleanup, by path (cli#1171).
  const unprotectedFromGc = new Set<string>();

  // 1. Promote new/ → cur/ through the single enforcement point. A promotion
  //    that throws is reported by file and left for a later check; the records
  //    promoted before and after it in this pass are still returned.
  let freshThrew = false;
  for (const f of listMessageFiles(inbox.fresh, true)) {
    let result: PromoteResult;
    try {
      result = await promote(agent, join(inbox.fresh, f), verify);
    } catch (err) {
      freshThrew = true;
      console.error(escapeDiagnosticLine(`[mail] promotion of ${f} failed: ${err instanceof Error ? err.message : String(err)}`));
      continue;
    }
    if (result.ok) messages.push(result.message);
  }

  // 2. Self-heal: re-drive dlq/ entries whose readable sidecar names a class in
  //    RETRYABLE_REJECT_CLASSES. This pass skips every other class.
  const redrive = await redriveRetryableImpl(agent, inbox.dlq, verify, { tolerateListFailure: true });
  for (const result of redrive.promoted) messages.push(result.message);

  try {
    archiveOldCur(agent);
  } catch (e: any) {
    // Non-fatal: archive failure must never block mail processing. Log so
    // operators can see ENOSPC, permissions, or other persistent issues
    // rather than silently letting cur/ grow forever. (K&S #295 follow-up.)
    console.warn(`[mail] archiveOldCur(${agent}) failed: ${e?.message ?? e}`);
  }

  // 3. Lease sweep over cur/ — re-present un-acked records past their lease.
  //    cur/ is a DESTINATION, so this is LIVE delivery and goes through the same
  //    bar as promotion: require proof of promotion (envelopeId) AND re-verify
  //    before presenting. A record that cannot prove provenance, or fails
  //    re-verification, is quarantined, not shown. Acked history never reaches
  //    this branch.
  for (const f of listMessageFiles(inbox.cur)) {
    const full = join(inbox.cur, f);
    let msg: MailMessage;
    try {
      msg = readMessageFile(full);
      const replay = mailboxReplayStore(inbox.root);
      if (withheldByPlacementPhase(replay, f)) continue;
      if (replay.hasPendingFile(f) && (
        !msg.envelopeId || !replay.hasPendingPlacement(msg.envelopeId, f) ||
        !hasCommittedMessageId(inbox.root, msg.envelopeId) ||
        holdsMessageSource(join(inbox.fresh, f), msg.envelopeId) || holdsMessageSource(join(inbox.dlq, f), msg.envelopeId)
      )) continue;
    } catch { continue; }
    if (msg.read || msg.nackedAt) continue;
    if (msg.retryAfter && Date.parse(msg.retryAfter) > nowMs) continue;
    if (!isLeaseExpired(msg, nowMs)) continue;
    let recovered: Awaited<ReturnType<typeof recoverPromoted>>;
    try {
      recovered = await recoverPromoted(agent, full, verify);
    } catch {
      // Recovery did not complete: leave the record in cur/ and retry on a
      // later check. The stamp write below is best effort.
      markReverifyUnavailable(full, inbox.root, msg);
      unprotectedFromGc.add(full);
      continue;
    }
    if (!recovered.ok) {
      // Quarantined, so not presented this poll.
      unprotectedFromGc.add(full);
      continue;
    }
    let presented = false;
    try {
      const result = updateExistingRecord<MailMessage>(full, (fresh) => {
        if (fresh.read || fresh.ackedAt || fresh.nackedAt) return null;
        if (fresh.retryAfter && Date.parse(fresh.retryAfter) > nowMs) return null;
        if (!isLeaseExpired(fresh, nowMs)) return null;
        const replay = mailboxReplayStore(inbox.root);
        if (withheldByPlacementPhase(replay, f)) return null;
        if (replay.hasPendingFile(f)) {
          if (!fresh.envelopeId || !replay.hasPendingPlacement(fresh.envelopeId, f) ||
            !hasCommittedMessageId(inbox.root, fresh.envelopeId) ||
            holdsMessageSource(join(inbox.fresh, f), fresh.envelopeId) || holdsMessageSource(join(inbox.dlq, f), fresh.envelopeId)) return null;
          replay.finishPlacement(fresh.envelopeId, f);
        }
        const previousCheckout = fresh.checkedOutAt;
        if (!previousCheckout) return Object.assign(fresh, recovered.message, { checkedOutAt: new Date().toISOString(), checkedOutBy, reverifyUnavailableAt: undefined });
        const attempt = (fresh.redeliveryAttempts ?? 0) + 1;
        return Object.assign(fresh, recovered.message, {
          checkedOutAt: new Date().toISOString(),
          checkedOutBy,
          redeliveryAttempts: attempt,
          redelivered: { reason: "lease-expired" as const, previousCheckout, attempt },
          // Re-verification completed, so this record no longer waits on it.
          reverifyUnavailableAt: undefined,
        });
      }, { mailboxRoot: inbox.root, snapshot: recovered.snapshot, nonBlocking: true });
      if (result.status === "updated") {
        messages.push(result.record);
        presented = true;
      }
    } catch { /* the record stays in cur/ */ }
    if (!presented) unprotectedFromGc.add(full);
  }

  // When any promotion or re-drive entry throws, or the re-drive listing of
  // dlq/ fails, in a check, that check runs no automatic GC, matching GC
  // deferral on a propagated throw.
  if (!redrive.threw && !freshThrew) {
    try { gcMessages(agent, undefined, undefined, undefined, unprotectedFromGc); } catch { /* never block delivery */ }
  }

  return messages.sort((a, b) => ((a.receivedAt ?? a.timestamp) < (b.receivedAt ?? b.timestamp) ? 1 : -1));
}

export async function listMessages(agent: string): Promise<MailMessage[]> {
  assertValidAgentId(agent);
  const inbox = getInbox(agent);
  // new/ is unverified and dlq/ is quarantined: neither is presentable mail, so
  // both are withheld — body AND thread fields (cli#429).
  const unread = readMessagesFromDir(inbox.fresh, false, "new").map(withholdUnverified);
  const dlq = readMessagesFromDir(inbox.dlq, true, "dlq").map(withholdUnverified);
  // Only a record that PROVES its promotion and re-verifies is presentable from
  // cur/. A self-asserted `envelopeId` is not proof — a forger sets it — so the
  // stored signed envelope is re-checked through the shared policy. Any failure
  // (including an outage) withholds the record like new/ and dlq/.
  const cur: MailMessage[] = [];
  for (const file of listMessageFiles(inbox.cur)) {
    const path = join(inbox.cur, file);
    try {
      const m = readMessageFile(path);
      m.read = true;
      m.location = "cur";
      cur.push((await isPresentableCurRecord(agent, m, mailRootForRecordPath(path))) ? m : withholdUnverified(m));
    } catch (err: any) {
      console.error(`[mail] skipping corrupt message ${file}: ${err.message}`);
    }
  }
  return [...unread, ...cur, ...dlq].sort((a, b) => ((a.receivedAt ?? a.timestamp) < (b.receivedAt ?? b.timestamp) ? 1 : -1));
}

export async function verifyMailAction(agent: string, id: string): Promise<MailMessage | null> {
  const path = messagePathById(agent, id);
  if (!path) return null;
  const record = readMessageFile(path);
  const result = dirname(path).endsWith("/cur")
    ? await recoverPromoted(agent, path, {}, { waitForLock: true })
    : await verifyRecordForMailbox(agent, record, mailRootForRecordPath(path));
  if (!result.ok) throw new Error(`mail action refused: ${result.reason}`);
  if (result.message.trustTier === "external") throw new Error("external-tier mail cannot be acknowledged or nacked by an internal consumer");
  return result.message;
}

export function ackMessage(agent: string, id: string, mailRoot?: string): MailMessage | null {
  const path = messagePathById(agent, id, mailRoot);
  if (!path) return null;
  return ackMessageAtPath(path, mailRoot === undefined ? mailboxRoot(agent) : join(mailRoot, agent));
}

export function setBridgeSentAtPath(path: string, sentAt: string, mailboxRoot: string): void {
  const result = updateExistingRecord<MailMessage>(path, (msg) => {
    msg.bridgeSentAt = sentAt;
    return msg;
  }, { mailboxRoot });
  if (result.status !== "updated") throw new Error(`ENOENT: mail record gone: ${path}`);
}

export function ackMessageAtPath(path: string, mailboxRoot: string): MailMessage {
  // cli#1098: an acked cur/ record is kept, stamped, as the openclaw-tps-mail
  // ack keeps it, so a reply obligation's receipt scan still finds a delivered
  // reply after the recipient acks it; the record can later be removed by GC
  // or archived outside GC's scan. A new/ or dlq/ record is deleted instead,
  // with nothing written to it first (a later check could promote or re-drive
  // it, and promote() clears a stamp); a failed delete fails the ack.
  const result = updateExistingRecord<MailMessage>(path, (msg) => {
    msg.read = true;
    msg.ackedAt = new Date().toISOString();
    delete msg.nackedAt;
    delete msg.nackReason;
    delete msg.nackType;
    delete msg.checkedOutAt;
    delete msg.checkedOutBy;
    delete msg.retryAfter;
    return msg;
  }, { mailboxRoot, removeUnlessIn: "cur", removeReasonSidecar: true, withholdPlacement: true });
  if (result.status === "withheld") throw new Error(`mail action refused: ${result.reason}; not acked`);
  if (result.status !== "updated") throw new Error(`ENOENT: mail record gone: ${path}`);
  return result.record;
}

export function nackMessage(agent: string, id: string, reason: string, type: "transient" | "agent" | "permanent" = "transient", retryAfter?: string): MailMessage | null {
  const path = messagePathById(agent, id);
  if (!path) return null;
  const result = updateExistingRecord<MailMessage>(path, (msg) => {
    if (msg.id !== id && !msg.id.startsWith(id)) return null;
    msg.read = false;
    msg.nackedAt = new Date().toISOString();
    msg.nackReason = reason;
    msg.nackType = type;
    delete msg.checkedOutAt;
    delete msg.checkedOutBy;
    if (type === "transient" && retryAfter) {
      msg.retryAfter = new Date(Date.now() + parseDurationMs(retryAfter, 60_000)).toISOString();
    } else {
      delete msg.retryAfter;
    }
    return msg;
  }, { mailboxRoot: mailboxRoot(agent), reserveRelayMove: type === "permanent", withholdPlacement: true, afterWrite: () => {
    if (type === "permanent") {
      const dlq = getInbox(agent).dlq;
      mkdirSync(dlq, { recursive: true });
      if (!sameDirectory(dirname(path), dlq)) moveIntoDlq(path, dlq);
    }
  } });
  // cli#617 slice (b): as ackMessageAtPath, under the nack's own lock.
  if (result.status === "withheld") throw new Error(`mail action refused: ${result.reason}; not nacked`);
  return result.status === "updated" ? result.record : null;
}

export function gcMessages(agent?: string, maxAge = "24h", prNumber?: number, hardTtl = "48h", excludePaths?: ReadonlySet<string>): number {
  const agents = agent ? [agent] : (existsSync(getMailDir()) ? readdirSync(getMailDir()).filter((d) => existsSync(join(getMailDir(), d, "cur"))) : []);
  let removed = 0;
  const doneCutoff = Date.now() - parseDurationMs(maxAge, 24 * 60 * 60 * 1000);
  const hardCutoff = Date.now() - parseDurationMs(hardTtl, 48 * 60 * 60 * 1000);
  for (const a of agents) {
    const inbox = getInbox(a);
    const lock = acquireMailLockSync(inbox.root, { timeoutMs: 0 });
    if (!lock) continue;
    try {
      for (const dir of [inbox.fresh, inbox.cur, inbox.dlq]) {
        for (const file of listMessageFiles(dir, dir === inbox.fresh)) {
          if (mailboxReplayStore(inbox.root).hasPendingFile(file)) continue;
          const full = join(dir, file);
          if (excludePaths?.has(full)) continue;
          const msg = readMessageFile(full);
          const hardTs = Date.parse(msg.receivedAt ?? msg.timestamp);
          const ts = Math.max(hardTs, Date.parse(msg.ackedAt ?? msg.receivedAt ?? msg.timestamp));
          const done = msg.read && !!msg.ackedAt;
          const prMatch = prNumber == null || msg.prNumber === prNumber || msg.body.includes(`#${prNumber}`) || msg.body.includes(`PR #${prNumber}`);
          if (!prMatch) continue;
          if ((done && ts < doneCutoff) || hardTs < hardCutoff) {
            // cli#1171: a dlq/ entry that may be waiting for verification is
            // kept regardless of its wrapper's read/ackedAt, under either
            // cutoff. A cur/ record with a live checkout or an unfinished
            // recovery is kept under the hard cutoff; other refusal classes
            // keep their cleanup rules.
            if (dir === inbox.dlq) {
              const evidence = quarantineClassAt(inbox.dlq, file);
              if (evidence.kind === "unknown" || (evidence.kind === "known" && evidence.cls === "verify-unavailable")) continue;
            } else if (hardTs < hardCutoff && !done && dir === inbox.cur) {
              // A checkout (lease) of this record is still open.
              if (msg.checkedOutAt && !isLeaseExpired(msg)) continue;
              // Re-verification could not complete; the record waits for it.
              if (!msg.nackedAt && msg.reverifyUnavailableAt) continue;
            }
            rmSync(full, { force: true });
            removed++;
          }
        }
      }
    } finally { lock.release(); }
  }
  return removed;
}
