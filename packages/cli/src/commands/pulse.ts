/**
 * tps pulse start|status|list
 *
 * Phase 1: PR review lifecycle poll loop.
 * Polls GitHub for open PRs, tracks state transitions, sends TPS mail notifications.
 */

import { createPublicKey, createPrivateKey } from "node:crypto";
import { agentKeyCandidates, readAgentPrivateKey, resolveAgentKeyPath } from "../utils/agent-keys.js";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createFlairClient } from "../utils/flair-client.js";
import { assertValidAgentId, gcMessages } from "../utils/mail.js";
import { sendSignedMail } from "../utils/mail-producer.js";
import { createMailVerifyClient } from "../utils/mail-verify.js";
import { homeDir } from "../utils/home.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type PrState = "opened" | "reviewing" | "changes-requested" | "approved" | "merged";

export interface HistoryEntry {
  at: string;
  from: PrState | null;
  to: PrState;
}

export interface PrInstance {
  state: PrState;
  prNumber: number;
  repo: string;
  title: string;
  author: string;
  reviewers: string[];
  lastTransitionAt: string;
  reminderSentAt: string | null;
  reviewRequestedAt?: string;
  lastRemindedAt?: string;
  escalatedAt?: string;
  mergeReadyNotifiedAt?: boolean;
  history: HistoryEntry[];
}

export interface PulseState {
  version: 1;
  lastPollAt: string;
  instances: Record<string, PrInstance>;
}

export interface PulseConfig {
  repos: string[];
  reviewers: string[];
  /** GitHub logins whose approval of the PR's current head is required before
   *  pulse reports `approved`. Unset or empty: every reviewer's latest review on
   *  the head must be APPROVED. */
  requiredApprovers?: string[];
  /** Who receives merge-ready and escalation mail. Configured; unset ⇒ the
   *  notification refuses (named error), never a hardcoded person. */
  mergeAuthority?: string;
  /** Configured notification recipient for every PR. */
  author?: string;
  human?: string;
  pollIntervalMs: number;
  remindAfterMs: number;
  /** gh-as identity used to read the GitHub API. Configured; unset ⇒ pulse
   *  refuses to poll rather than act as a hardcoded agent. */
  ghAgent?: string;
  pruneAfterDays: number;
  /** Mail signing principal and startup Flair identity-check principal (Flair event publishing uses `flairAgentId`). Unset ⇒ the default principal. */
  agentId?: string;
  flairUrl?: string;
  flairAgentId?: string;
  flairAgentKey?: string;
}

// Injectable runner type for testing
export type SyncRunner = (cmd: string, args: string[], opts?: { encoding?: BufferEncoding; timeout?: number; env?: NodeJS.ProcessEnv }) => SpawnSyncReturns<string>;

// Injectable mail sender for testing.  May return a Promise for async
// senders; sendMail handles both sync throws and async rejections, and
// races async senders against a timeout so one hung delivery cannot
// wedge the daemon.
export type MailSender = (to: string, body: string, agentId: string) => void | Promise<void>;

// Injectable Flair publisher for testing (null = disabled)
export type FlairPublisher = (
  key: string,
  from: PrState | null,
  to: PrState,
  instance: PrInstance,
) => Promise<void>;

// ---------------------------------------------------------------------------
// Defaults
// ---------------------------------------------------------------------------

/** pulse's mail principal when the config sets no `agentId`. */
export const PULSE_AGENT_ID = "pulse";

const DEFAULT_CONFIG: PulseConfig = {
  repos: ["tpsdev-ai/cli", "tpsdev-ai/flair"],
  reviewers: [],
  pollIntervalMs: 120000,
  remindAfterMs: 1800000,
  pruneAfterDays: 7,
};

/** Refuse (named error) when a needed identity value is not configured. */
function requireMergeAuthority(config: PulseConfig): string {
  if (typeof config.mergeAuthority !== "string" || !config.mergeAuthority.trim()) {
    throw new Error(
      "pulse: invalid mergeAuthority (merge authority) — set \"mergeAuthority\" in ~/.tps/pulse/config.json",
    );
  }
  return config.mergeAuthority;
}

function requireAuthor(config: PulseConfig): string {
  if (typeof config.author !== "string" || !config.author.trim()) {
    throw new Error(
      "pulse: invalid author — set \"author\" in ~/.tps/pulse/config.json",
    );
  }
  return config.author;
}

function requireRequiredApprovers(config: PulseConfig): void {
  if (config.requiredApprovers === undefined) return;
  const value: unknown = config.requiredApprovers;
  if (!Array.isArray(value) || value.some((login) => typeof login !== "string" || !login.trim())) {
    throw new Error(
      "pulse: invalid requiredApprovers — set \"requiredApprovers\" in ~/.tps/pulse/config.json to a list of GitHub logins",
    );
  }
}

/** The configured signing principal, or the published default when unset. */
export function resolveAgentId(config: PulseConfig): string {
  if (config.agentId === undefined) return PULSE_AGENT_ID;
  if (typeof config.agentId !== "string" || !config.agentId.trim()) {
    throw new Error(
      "pulse: invalid agentId (signing agent) — set \"agentId\" in ~/.tps/pulse/config.json",
    );
  }
  try {
    assertValidAgentId(config.agentId);
  } catch {
    throw new Error(
      `pulse: invalid agentId (signing agent) "${config.agentId}" — the mail sender refuses it; set "agentId" in ~/.tps/pulse/config.json to 1-64 ASCII letters, digits, underscores and hyphens, with no hyphen first or last and no two hyphens in a row`,
    );
  }
  return config.agentId;
}

function requireGhAgent(config: PulseConfig): string {
  if (typeof config.ghAgent !== "string" || !config.ghAgent.trim()) {
    throw new Error(
      "pulse: invalid ghAgent (gh agent) — set \"ghAgent\" in ~/.tps/pulse/config.json",
    );
  }
  return config.ghAgent;
}

function requireIdentities(config: PulseConfig): void {
  resolveAgentId(config);
  requireGhAgent(config);
  requireMergeAuthority(config);
  requireAuthor(config);
}

function requireSigningKey(agentId: string = PULSE_AGENT_ID): string {
  try {
    if (!readAgentPrivateKey(agentId)) {
      throw new Error(`missing ${agentId} signing key; looked at ${agentKeyCandidates(agentId).join(", ")}`);
    }
    return resolveAgentKeyPath(agentId)!;
  } catch (error) {
    throw new Error(`pulse: signing identity refused: ${(error as Error).message}. Run tps agent create --id ${agentId} with Flair available.`);
  }
}

async function requireSigningIdentity(config: PulseConfig): Promise<void> {
  const agentId = resolveAgentId(config);
  const keyPath = requireSigningKey(agentId);
  const client = await createMailVerifyClient(agentId, { flairUrl: config.flairUrl, flairKeyPath: keyPath });
  try {
    const agent = await client.getAgent(agentId);
    if (!agent) throw new Error(`${agentId} is not registered in Flair`);
    const seed = readAgentPrivateKey(agentId)!;
    const privateKey = createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]), format: "der", type: "pkcs8" });
    const publicKey = createPublicKey(privateKey).export({ format: "jwk" }).x!;
    if (!agent.publicKey.equals(Buffer.from(publicKey, "base64url"))) throw new Error(`${agentId} signing key does not match its Flair public key`);
  } catch (error) {
    throw new Error(`pulse: Flair identity refused: ${(error as Error).message}. Run tps agent create --id ${agentId} with Flair available.`);
  }
}

function pulseDir(): string {
  return join(homeDir(), ".tps", "pulse");
}

function configPath(): string {
  return join(pulseDir(), "config.json");
}

function statePath(): string {
  return join(pulseDir(), "state.json");
}

// ---------------------------------------------------------------------------
// Config & State I/O
// ---------------------------------------------------------------------------

export function loadConfig(): PulseConfig {
  const config = existsSync(configPath())
    ? { ...DEFAULT_CONFIG, ...JSON.parse(readFileSync(configPath(), "utf-8")) }
    : { ...DEFAULT_CONFIG };
  requireIdentities(config);
  requireRequiredApprovers(config);
  return config;
}

export function loadState(): PulseState {
  if (existsSync(statePath())) {
    try {
      return JSON.parse(readFileSync(statePath(), "utf-8")) as PulseState;
    } catch (e: unknown) {
      console.warn(`[pulse] Failed to parse state: ${(e as Error).message}, starting fresh`);
    }
  }
  return { version: 1, lastPollAt: "", instances: {} };
}

export function saveState(state: PulseState): void {
  mkdirSync(pulseDir(), { recursive: true });
  writeFileSync(statePath(), JSON.stringify(state, null, 2), "utf-8");
}

/**
 * Remove terminal instances (merged/closed) older than pruneAfterDays.
 * Returns the number of instances pruned.
 */
export function pruneState(state: PulseState, pruneAfterDays: number): number {
  const cutoff = Date.now() - pruneAfterDays * 24 * 60 * 60 * 1000;
  const terminalStates = new Set<string>(["merged", "closed"]);
  let pruned = 0;
  for (const key of Object.keys(state.instances)) {
    const inst = state.instances[key];
    if (
      terminalStates.has(inst.state) &&
      new Date(inst.lastTransitionAt).getTime() < cutoff
    ) {
      delete state.instances[key];
      pruned++;
    }
  }
  return pruned;
}

// ---------------------------------------------------------------------------
// GitHub API
// ---------------------------------------------------------------------------

export function ghApi(endpoint: string, ghAgent: string, runner: SyncRunner = spawnSync as unknown as SyncRunner): unknown {
  const r = runner("gh-as", [ghAgent, "api", endpoint], { encoding: "utf-8", timeout: 10000 });
  if (r.status !== 0) throw new Error(r.stderr || "gh api failed");
  return JSON.parse(r.stdout);
}

// ---------------------------------------------------------------------------
// Mail
// ---------------------------------------------------------------------------

/** Per-send timeout — defense in depth.  sendMessage is synchronous and
 * fast, but an injected async sender (e.g. a future bridge transport)
 * could hang.  One hung delivery must not stop notifications for everyone
 * else.
 *
 * Settable at runtime via setSendTimeoutMs for tests that need a short
 * timeout. */
let SEND_TIMEOUT_MS = 5_000;

export function setSendTimeoutMs(ms: number): void {
  SEND_TIMEOUT_MS = ms;
}

export function defaultMailSender(to: string, body: string, agentId: string): void {
  // Sign the body as `agentId` before it is written — the same signing path
  // `tps mail send` uses — for a promote()-reading recipient to verify under its Flair and mailbox policy. Call
  // sendMessage in-process instead of shelling out to the 'tps' PATH shim:
  // the shim hangs on mail send (observed on @tpsdev-ai/cli 0.5.4) and has no
  // spawnSync timeout, so a single undeliverable message wedges the daemon.
  try {
    sendSignedMail(agentId, to, body, { rationale: `agent ${agentId} pulse notification` });
  } catch (e: unknown) {
    // Defense in depth: a single bad recipient must not stop the notification loop.
    // Log loudly and continue. Examples: "Inbox full", a missing signing key, invalid agent id.
    console.error(`[pulse/mail] FAILED to send to ${to}: ${(e as Error).message}`);
  }
}

function sendMail(to: string, body: string, config: PulseConfig, sender: MailSender): void {
  console.log(`[pulse] mail → ${to}: ${body.slice(0, 80)}…`);
  try {
    const result = sender(to, body, resolveAgentId(config));
    if (result instanceof Promise) {
      // Async sender — race against timeout so one hung delivery cannot
      // wedge the daemon.
      const timeout = new Promise<void>((_, reject) =>
        setTimeout(
          () => reject(new Error(`mail send to ${to} timed out after ${SEND_TIMEOUT_MS}ms`)),
          SEND_TIMEOUT_MS,
        ),
      );
      Promise.race([result, timeout]).catch((e: unknown) => {
        console.error(`[pulse/mail] FAILED to send to ${to}: ${(e as Error).message}`);
      });
    }
  } catch (e: unknown) {
    // One bad recipient must not stop the world. Log loudly and continue.
    console.error(`[pulse/mail] FAILED to send to ${to}: ${(e as Error).message}`);
  }
}

// ---------------------------------------------------------------------------
// PR State Computation
// ---------------------------------------------------------------------------

interface GhReview {
  state: string;
  user?: { login?: string };
  commit_id?: string;
}

interface GhPr {
  number: number;
  title: string;
  created_at: string;
  state: string;
  merged_at: string | null;
  user?: { login?: string };
  requested_reviewers?: Array<{ login?: string }>;
  head?: { sha?: string };
}

interface GhCommitStatus {
  state?: string;
}

/** Latest review state per user; by default restricted to the current head when the PR has one. */
function latestReviewStateByUser(
  pr: GhPr,
  reviews: GhReview[],
  options: { headOnly?: boolean } = {},
): Map<string, string> {
  const headOnly = options.headOnly ?? true;
  const headSha = pr.head?.sha;
  const latestByUser = new Map<string, string>();
  for (const r of reviews) {
    if (headOnly && headSha !== undefined && r.commit_id !== headSha) continue;
    latestByUser.set(r.user?.login ?? "unknown", r.state);
  }
  return latestByUser;
}

export function computePrState(
  pr: GhPr,
  reviews: GhReview[],
  requiredApprovers?: string[],
): PrState {
  if (pr.merged_at || pr.state === "closed") return "merged";

  if (requiredApprovers && requiredApprovers.length > 0 && pr.head?.sha === undefined) return "reviewing";

  const latestByUser = latestReviewStateByUser(pr, reviews);
  if (reviews.length === 0) return "opened";

  const states = [...latestByUser.values()];
  if (states.some((s) => s === "CHANGES_REQUESTED")) return "changes-requested";

  if (requiredApprovers && requiredApprovers.length > 0) {
    if (pr.head?.sha === undefined) return "reviewing";
    const everyRequiredApproved = requiredApprovers.every(
      (login) => latestByUser.get(login) === "APPROVED",
    );
    return everyRequiredApproved ? "approved" : "reviewing";
  }

  if (states.every((s) => s === "APPROVED") && states.length > 0) return "approved";

  return "reviewing";
}

// ---------------------------------------------------------------------------
// Transition Handling
// ---------------------------------------------------------------------------

export function handleTransition(
  key: string,
  instance: PrInstance,
  newState: PrState,
  config: PulseConfig,
  sender: MailSender,
  publisher?: FlairPublisher,
): void {
  requireIdentities(config);
  if (sender === defaultMailSender) requireSigningKey(resolveAgentId(config));
  const oldState = instance.state;
  if (oldState === newState) return;

  const now = new Date().toISOString();
  instance.history.push({ at: now, from: oldState, to: newState });
  instance.state = newState;
  instance.lastTransitionAt = now;
  instance.reminderSentAt = null;

  console.log(`[pulse] ${key}: ${oldState} → ${newState}`);

  // Publish to Flair (non-blocking, best-effort)
  if (publisher) {
    publisher(key, oldState, newState, instance).catch((e: unknown) => {
      console.warn(`[pulse] Flair publish failed: ${(e as Error).message}`);
    });
  }

  // Determine mail targets based on transition
  switch (newState) {
    case "opened": {
      for (const reviewer of config.reviewers) {
        sendMail(
          reviewer,
          `New PR #${instance.prNumber}: ${instance.title}. Review with: gh-as ${reviewer} pr diff ${instance.prNumber} --repo ${instance.repo}`,
          config,
          sender,
        );
      }
      instance.reviewRequestedAt = now;
      instance.lastRemindedAt = undefined;
      instance.escalatedAt = undefined;
      instance.mergeReadyNotifiedAt = false;
      break;
    }
    case "changes-requested": {
      sendMail(
        requireAuthor(config),
        `Changes requested on PR #${instance.prNumber} (${instance.repo}): ${instance.title}`,
        config,
        sender,
      );
      break;
    }
    case "reviewing": {
      // Only mail if coming from changes-requested (re-review needed)
      if (oldState === "changes-requested") {
        for (const reviewer of config.reviewers) {
          sendMail(
            reviewer,
            `PR #${instance.prNumber} updated, please re-review: ${instance.title} (${instance.repo})`,
            config,
            sender,
          );
        }
      }
      break;
    }
    case "approved": {
      sendMail(
        requireMergeAuthority(config),
        `PR #${instance.prNumber} is merge-ready: ${instance.title} (${instance.repo})`,
        config,
        sender,
      );
      break;
    }
    case "merged": {
      sendMail(
        requireAuthor(config),
        `PR #${instance.prNumber} merged: ${instance.title} (${instance.repo})`,
        config,
        sender,
      );
      for (const reviewer of config.reviewers) {
        const removed = gcMessages(reviewer, "24h", instance.prNumber);
        if (removed > 0) {
          console.log(`[pulse] gc → ${reviewer}: removed ${removed} mail item(s) for PR #${instance.prNumber}`);
        }
      }
      break;
    }
  }
}

// ---------------------------------------------------------------------------
// Timer / Reminder Checks
// ---------------------------------------------------------------------------

export function checkReminders(
  state: PulseState,
  config: PulseConfig,
  sender: MailSender,
  pendingReviews: Record<string, string[]>,
  now: Date = new Date(),
): void {
  requireIdentities(config);
  if (sender === defaultMailSender) requireSigningKey(resolveAgentId(config));
  const reminders = Object.entries(state.instances).flatMap(([key, instance]) => {
    if (instance.state === "merged") return [];
    const pending = pendingReviews[key] ?? [];
    if (pending.length === 0) return [];
    const requestedAt = instance.reviewRequestedAt ? Date.parse(instance.reviewRequestedAt) : NaN;
    if (Number.isNaN(requestedAt)) return [];
    const elapsed = now.getTime() - requestedAt;
    const escalate = elapsed >= (2 * config.remindAfterMs) && !instance.escalatedAt;
    const escalationRecipient = escalate ? requireMergeAuthority(config) : undefined;
    return [{ key, instance, pending, elapsed, escalationRecipient }];
  });

  for (const { key, instance, pending, elapsed, escalationRecipient } of reminders) {
    if (elapsed >= config.remindAfterMs) {
      const lastRemindedAt = instance.lastRemindedAt ? Date.parse(instance.lastRemindedAt) : 0;
      if (!instance.lastRemindedAt || (now.getTime() - lastRemindedAt) >= config.remindAfterMs) {
        for (const reviewer of pending) {
          sendMail(
            reviewer,
            `Reminder: PR #${instance.prNumber} still needs your review. Repo: ${instance.repo}. gh-as ${reviewer} pr diff ${instance.prNumber} --repo ${instance.repo}`,
            config,
            sender,
          );
        }
        instance.lastRemindedAt = now.toISOString();
        console.log(`[pulse] ${key}: sent review reminder`);
      }
    }

    if (escalationRecipient) {
      sendMail(
        escalationRecipient,
        `ESCALATE: PR #${instance.prNumber} has no review after 60 min. Repo: ${instance.repo}. Missing: ${pending.join(", ")}`,
        config,
        sender,
      );
      instance.escalatedAt = now.toISOString();
      console.log(`[pulse] ${key}: escalated missing review`);
    }
  }
}

// ---------------------------------------------------------------------------
// Single Poll Cycle
// ---------------------------------------------------------------------------

export function pollOnce(
  config: PulseConfig,
  state: PulseState,
  runner: SyncRunner = spawnSync as unknown as SyncRunner,
  sender: MailSender = defaultMailSender,
  publisher?: FlairPublisher,
): void {
  const pollStartedAt = new Date().toISOString();
  const now = new Date().toISOString();
  const pendingReviews: Record<string, string[]> = {};
  const ghAgent = requireGhAgent(config);
  requireMergeAuthority(config);
  requireAuthor(config);
  resolveAgentId(config);
  if (sender === defaultMailSender) requireSigningKey(resolveAgentId(config));

  for (const repo of config.repos) {
    let prs: GhPr[];
    try {
      prs = ghApi(`repos/${repo}/pulls?state=open&sort=updated`, ghAgent, runner) as GhPr[];
    } catch (e: unknown) {
      console.warn(`[pulse] Failed to fetch PRs for ${repo}: ${(e as Error).message}`);
      continue;
    }

    // Also check recently merged/closed PRs we're tracking
    const trackedInRepo = Object.entries(state.instances).filter(
      ([, inst]) => inst.repo === repo && inst.state !== "merged",
    );

    for (const pr of prs) {
      const key = `pr:${repo}#${pr.number}`;
      let reviews: GhReview[];
      try {
        reviews = ghApi(`repos/${repo}/pulls/${pr.number}/reviews`, ghAgent, runner) as GhReview[];
      } catch (e: unknown) {
        console.warn(`[pulse] Failed to fetch reviews for ${key}: ${(e as Error).message}`);
        continue;
      }

      const computed = computePrState(pr, reviews, config.requiredApprovers);
      const latestByUser = latestReviewStateByUser(pr, reviews, { headOnly: false });
      const configuredReviewers = config.reviewers;
      const missingReviews = configuredReviewers.filter((reviewer) => {
        const ghUser = reviewer.startsWith("tps-") ? reviewer : `tps-${reviewer}`;
        return !latestByUser.has(ghUser);
      });
      pendingReviews[key] = missingReviews;
      let ciGreen = false;
      if (pr.head?.sha) {
        try {
          const status = ghApi(`repos/${repo}/commits/${pr.head.sha}/status`, ghAgent, runner) as GhCommitStatus;
          ciGreen = status.state === "success";
        } catch {
          ciGreen = false;
        }
      }
      const existing = state.instances[key];

      if (!existing) {
        // New PR — create instance and handle transition from null
        const instance: PrInstance = {
          state: "opened" as PrState,
          prNumber: pr.number,
          repo,
          title: pr.title,
          author: pr.user?.login ?? "unknown",
          reviewers: (pr.requested_reviewers ?? []).map((r) => r.login ?? "unknown"),
          lastTransitionAt: now,
          reminderSentAt: null,
          reviewRequestedAt: now,
          lastRemindedAt: undefined,
          escalatedAt: undefined,
          mergeReadyNotifiedAt: false,
          history: [{ at: now, from: null, to: "opened" }],
        };
        state.instances[key] = instance;
        console.log(`[pulse] ${key}: new PR tracked (${computed})`);

        // Skip notifications for PRs that existed before this pulse session started
        const isPreExisting =
          state.lastPollAt && new Date(pr.created_at) < new Date(state.lastPollAt);
        if (isPreExisting) {
          console.log(`[pulse] ${key}: pre-existing PR, skipping notification`);
          // Still advance state if needed
          if (computed !== "opened") {
            handleTransition(key, instance, computed, config, sender, publisher);
          }
          continue;
        }

        // Notify reviewers for new PR
        for (const reviewer of config.reviewers) {
          sendMail(
            reviewer,
            `New PR #${pr.number}: ${pr.title}. Review with: gh-as ${reviewer} pr diff ${pr.number} --repo ${repo}`,
            config,
            sender,
          );
        }

        // If PR already has reviews, advance state
        if (computed !== "opened") {
          handleTransition(key, instance, computed, config, sender, publisher);
        }
      } else {
        // Existing PR — check for state change
        existing.title = pr.title;
        handleTransition(key, existing, computed, config, sender, publisher);
      }

      const instance = state.instances[key];
      if (instance.state === "opened" && !instance.reviewRequestedAt) {
        instance.reviewRequestedAt = instance.lastTransitionAt;
      }
      if (instance.state === "approved" && ciGreen && !instance.mergeReadyNotifiedAt) {
        sendMail(
          requireMergeAuthority(config),
          `MERGE READY: PR #${instance.prNumber} — required approvals in, CI green. Repo: ${instance.repo}`,
          config,
          sender,
        );
        instance.mergeReadyNotifiedAt = true;
        console.log(`[pulse] ${key}: merge ready notified`);
      }
    }

    // Check tracked PRs that might have been merged/closed (not in open list)
    const openNumbers = new Set(prs.map((p) => p.number));
    for (const [key, inst] of trackedInRepo) {
      if (openNumbers.has(inst.prNumber)) continue;
      // PR is no longer open — check if merged
      let prData: GhPr;
      try {
        prData = ghApi(`repos/${repo}/pulls/${inst.prNumber}`, ghAgent, runner) as GhPr;
      } catch (e: unknown) {
        console.warn(`[pulse] Failed to check closed PR ${key}: ${(e as Error).message}`);
        continue;
      }
      if (prData.merged_at) {
        handleTransition(key, inst, "merged", config, sender, publisher);
      }
    }
  }

  // Check timers
  checkReminders(state, config, sender, pendingReviews);

  state.lastPollAt = pollStartedAt;
}

// ---------------------------------------------------------------------------
// Poll Loop (foreground)
// ---------------------------------------------------------------------------

export function makeFlairPublisher(config: PulseConfig): FlairPublisher | undefined {
  if (!config.flairUrl || !config.flairAgentId || !config.flairAgentKey) return undefined;
  try {
    const client = createFlairClient(config.flairAgentId, config.flairUrl, config.flairAgentKey);
    return async (key: string, from: PrState | null, to: PrState, instance: PrInstance) => {
      // Publish OrgEvent for state transition
      await client.publishEvent({
        kind: `pr.${to}`,
        scope: key,
        summary: `PR #${instance.prNumber} (${instance.repo}): ${from ?? "new"} → ${to}`,
        detail: instance.title,
        refId: key,
      });
      // Store as persistent memory (stable id per PR key — same PUT overwrites)
      const memId = `${config.flairAgentId}-pulse-${key.replace(/[^a-z0-9]/gi, "-")}`;
      const content = `PR ${key} state: ${to}. Title: "${instance.title}". Transition: ${from ?? "new"} → ${to} at ${instance.lastTransitionAt}.`;
      await client.writeMemory(memId, content, {
        durability: "persistent",
        type: "fact",
        tags: ["pulse", "pr-lifecycle", to],
      });
    };
  } catch (e: unknown) {
    console.warn(`[pulse] Failed to create Flair publisher: ${(e as Error).message}`);
    return undefined;
  }
}

export async function startPollLoop(
  config: PulseConfig,
  state: PulseState,
  opts: {
    dryRun?: boolean;
    runner?: SyncRunner;
    sender?: MailSender;
    publisher?: FlairPublisher;
    setIntervalFn?: typeof setInterval;
    clearIntervalFn?: typeof clearInterval;
  } = {},
): Promise<void> {
  requireIdentities(config);
  await requireSigningIdentity(config);
  const runner = opts.runner ?? (spawnSync as unknown as SyncRunner);
  const setIntervalFn = opts.setIntervalFn ?? setInterval;
  const clearIntervalFn = opts.clearIntervalFn ?? clearInterval;
  const sender = opts.dryRun
    ? (to: string, body: string, _agentId: string) => {
        console.log(`[pulse/dry-run] would mail ${to}: ${body.slice(0, 80)}…`);
      }
    : (opts.sender ?? defaultMailSender);
  const publisher = opts.dryRun ? undefined : (opts.publisher ?? makeFlairPublisher(config));

  console.log(`[pulse] Starting poll loop (interval=${config.pollIntervalMs}ms, repos=${config.repos.join(", ")})`);

  const poll = () => {
    try {
      // Prune stale terminal instances before each poll
      const pruned = pruneState(state, config.pruneAfterDays);
      if (pruned > 0) console.log(`[pulse] Pruned ${pruned} completed instance(s) older than ${config.pruneAfterDays} days`);
      pollOnce(config, state, runner, sender, publisher);
      saveState(state);
    } catch (e: unknown) {
      console.error(`[pulse] Poll error: ${(e as Error).message}`);
    }
  };

  // First poll immediately
  poll();

  // Then on interval
  const handle = setIntervalFn(poll, config.pollIntervalMs);
  const keepalive = setIntervalFn(() => {}, 1 << 30);

  // Graceful shutdown
  await new Promise<void>((resolve) => {
    const stop = () => {
      clearIntervalFn(handle);
      clearIntervalFn(keepalive);
      saveState(state);
      console.log("[pulse] Stopped.");
      resolve();
    };
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
  });
}

// ---------------------------------------------------------------------------
// Subcommands
// ---------------------------------------------------------------------------

export function printStatus(args: Pick<PulseArgs, "json"> = {}, state = loadState()): void {
  if (!state.lastPollAt) {
    console.log("Pulse has not run yet.");
    return;
  }
  const active = Object.values(state.instances).filter((i) => i.state !== "merged");
  if (args.json) {
    console.log(
      JSON.stringify({
        lastPollAt: state.lastPollAt,
        activeCount: active.length,
        active,
      }),
    );
    return;
  }
  console.log(`Last poll: ${state.lastPollAt}`);
  console.log(`Active PRs: ${active.length}`);
  for (const inst of active) {
    console.log(`  PR #${inst.prNumber} (${inst.repo}): ${inst.state} since ${inst.lastTransitionAt}`);
  }
}

function printList(): void {
  const state = loadState();
  const entries = Object.entries(state.instances);
  if (entries.length === 0) {
    console.log("No tracked PR instances.");
    return;
  }
  for (const [key, inst] of entries) {
    const transitions = inst.history.length;
    console.log(`  ${key}: ${inst.state} (${transitions} transitions) — ${inst.title}`);
  }
}

// ---------------------------------------------------------------------------
// Command Entry Point
// ---------------------------------------------------------------------------

export interface PulseArgs {
  action: string;
  repo?: string;
  interval?: number;
  dryRun?: boolean;
  json?: boolean;
}

export async function runPulse(args: PulseArgs): Promise<void> {
  switch (args.action) {
    case "start": {
      const config = loadConfig();
      if (args.repo) {
        config.repos = [args.repo];
      }
      if (args.interval) {
        config.pollIntervalMs = args.interval * 1000;
      }
      try {
        requireGhAgent(config);
        requireMergeAuthority(config);
        requireAuthor(config);
      } catch (e: unknown) {
        console.error((e as Error).message);
        process.exit(1);
      }
      const state = loadState();
      await startPollLoop(config, state, { dryRun: args.dryRun });
      break;
    }
    case "status": {
      printStatus({ json: args.json });
      break;
    }
    case "list": {
      printList();
      break;
    }
    default: {
      console.error("Usage:\n  tps pulse start [--repo <repo>] [--interval <seconds>] [--dry-run]\n  tps pulse status\n  tps pulse list");
      process.exit(1);
    }
  }
}
