/**
 * office-status.ts — `tps office status`
 *
 * Full office state at a glance:
 *   - Agents in the Agent list: role, runtime, presence status and last
 *     heartbeat on the queried Flair instance (its Presence roster)
 *   - Current activity (Presence's currentTask, else its activity, shown as
 *     "was: <lastActivity>" once Flair reports the activity stale)
 *   - Open PRs (via gh-as)
 *   - Task loop cursor age per agent
 *   - Git branch + dirty status for known workspaces
 */

import { createPrivateKey, sign } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { cursorFilePosition, positionTimestamp, taskLoopCursorPath } from "../utils/flair-task-loop.js";
import { requireLocalAgentId } from "../utils/local-agent.js";
import { NO_PRESENCE_TEXT, presenceReadNotice, presenceState, readPresence, relativeAgo, type PresenceRecord } from "../utils/presence-read.js";

interface FlairAgent {
  id?: string;
  agentId?: string;
  name?: string;
  role?: string;
  kind?: string;
  runtime?: string | null;
  model?: string;
  workspace?: string;
  status?: string | null;
  lastHeartbeat?: string;
}

interface PrInfo {
  number: number;
  title: string;
  url: string;
}

export interface OfficeStatusOpts {
  flairUrl?: string;
  agentId?: string;
  keyPath?: string;
  repo?: string;
  ghAgent?: string;
  json?: boolean;
  noColor?: boolean;
  /**
   * Show every Agent record. Without it the board hides a record whose
   * `status` is present and not "active" (an explicit null counts as
   * deactivated; an absent status is active) and a record whose kind is
   * "human".
   */
  all?: boolean;
}

// ── ANSI helpers ──────────────────────────────────────────────────────────────
function esc(code: number, text: string, nc: boolean): string {
  return nc ? text : `\x1b[${code}m${text}\x1b[0m`;
}
const bold   = (t: string, nc: boolean) => esc(1,  t, nc);
const green  = (t: string, nc: boolean) => esc(32, t, nc);
const yellow = (t: string, nc: boolean) => esc(33, t, nc);
const cyan   = (t: string, nc: boolean) => esc(36, t, nc);
const magenta = (t: string, nc: boolean) => esc(35, t, nc);
const dim    = (t: string, nc: boolean) => esc(2,  t, nc);

/**
 * The mark for a Presence-derived status: active is a filled circle, idle a
 * half circle, offline a hollow circle. Styling is optional — offline is dim,
 * and with no colour each glyph is returned plain.
 */
function presenceDot(status: PresenceRecord["presenceStatus"], nc: boolean): string {
  switch (status) {
    case "active": return green("●", nc);
    case "idle": return yellow("◐", nc);
    case "offline": return dim("○", nc);
  }
}

/**
 * The mark for a WAITING row: a fresh `waiting` activity means the agent waits
 * on a person. Magenta diamond with colour; the word WAITING without it, so
 * the state survives `--no-color`.
 */
function waitingMark(nc: boolean): string {
  return nc ? "WAITING" : magenta("◆", nc);
}

/**
 * The mark column's width: the plain WAITING mark. Every row reserves it, so
 * the columns after it start at the same offset with and without a waiter.
 */
const MARK_WIDTH = "WAITING".length;

/** A mark padded to the mark column and its separator, counting visible characters only. */
function markCell(mark: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: deliberate — skip the SGR styling when measuring
  const width = mark.replace(/\x1b\[[0-9;]*m/g, "").length;
  return mark + " ".repeat(Math.max(1, MARK_WIDTH + 1 - width));
}

/**
 * Replace terminal control characters (C0 0x00-0x1F, DEL 0x7F, C1 0x80-0x9F)
 * in a table value with U+FFFD, so each becomes visible. Widths are minimums, not caps.
 * Flair caps a current task but does not redact its content
 * (resources/Presence.ts), so the renderer makes controls visible here.
 */
function visibleControls(text: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: deliberate — replace terminal control chars before they reach stdout
  return text.replace(/[\x00-\x1f\x7f-\x9f]/g, "\uFFFD");
}

// ── Auth helper ───────────────────────────────────────────────────────────────
function makeAuth(viewerId: string, keyPath: string, method: string, urlPath: string): string | undefined {
  if (!existsSync(keyPath)) return undefined;
  try {
    const raw = readFileSync(keyPath);
    let privKey;
    try { privKey = createPrivateKey(raw); } catch {
      const h = Buffer.from("302e020100300506032b657004220420", "hex");
      privKey = createPrivateKey({ key: Buffer.concat([h, raw]), format: "der", type: "pkcs8" });
    }
    const ts = Date.now().toString();
    const nonce = Math.random().toString(36).slice(2, 10);
    const sig = sign(null, Buffer.from(`${viewerId}:${ts}:${nonce}:${method}:${urlPath}`), privKey).toString("base64");
    return `TPS-Ed25519 ${viewerId}:${ts}:${nonce}:${sig}`;
  } catch { return undefined; }
}

// ── PR lookup ─────────────────────────────────────────────────────────────────
function fetchOpenPrs(ghAgent: string, repo: string): PrInfo[] {
  const result = spawnSync("gh-as", [ghAgent, "pr", "list", "--repo", repo,
    "--state", "open", "--json", "number,title,url"], { encoding: "utf-8" });
  if (result.status !== 0 || !result.stdout?.trim()) return [];
  try { return JSON.parse(result.stdout) as PrInfo[]; } catch { return []; }
}

// ── Cursor age ────────────────────────────────────────────────────────────────
/**
 * The timestamp of the agent's task loop cursor: the createdAt of the feed
 * position it persisted (`{ position }`), or a legacy `{ since }`. Null when
 * there is no cursor file or it holds neither.
 */
function loadCursorIso(agentId: string): string | null {
  const p = taskLoopCursorPath(agentId);
  if (!existsSync(p)) return null;
  try {
    const position = cursorFilePosition(JSON.parse(readFileSync(p, "utf-8")));
    return position === undefined ? null : positionTimestamp(position);
  } catch { return null; }
}

// ── Relative time ─────────────────────────────────────────────────────────────
function relTime(iso: string | undefined | null): string {
  if (!iso) return "—";
  const diff = Date.now() - new Date(iso).getTime();
  if (diff < 0) return "just now";
  const m = Math.floor(diff / 60_000);
  if (m < 1) return "just now";
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}

// ── Git branch + dirty check ──────────────────────────────────────────────────
function gitBranchStatus(workspace: string | undefined): string {
  if (!workspace || !existsSync(workspace)) return "—";
  const r = spawnSync("git", ["-C", workspace, "status", "--porcelain", "--branch"], { encoding: "utf-8" });
  if (r.status !== 0) return "?";
  const lines = (r.stdout ?? "").split("\n").filter(Boolean);
  const branch = (lines[0] ?? "").replace(/^##\s+/, "").split("...")[0] ?? "?";
  const dirty = lines.slice(1).length;
  return dirty > 0 ? `${branch} +${dirty}` : branch;
}

// ── Main ──────────────────────────────────────────────────────────────────────
export async function runOfficeStatus(opts: OfficeStatusOpts): Promise<void> {
  const flairUrl = opts.flairUrl ?? process.env.FLAIR_URL ?? "http://127.0.0.1:9926";
  const viewerId = requireLocalAgentId("viewer id", opts.agentId);
  const kp = opts.keyPath ?? join(homedir(), ".tps", "identity", `${viewerId}.key`);
  const repo = opts.repo ?? process.env.TPS_REPO ?? "";
  const ghAgent = opts.ghAgent ?? viewerId;
  const nc = opts.noColor ?? false;

  function a(method: string, path: string) { return makeAuth(viewerId, kp, method, path); }

  // Fetch agents. The body is the Agent list the board renders: keep only
  // object entries whose `id` is a non-empty string without "/" (it names the
  // cursor file). The optional string fields agentId, name, role, model, kind
  // and workspace are each absent, null or a string; a null is normalized to
  // absent. `status` is absent, null or a string. A body that decoded as JSON
  // but is not an array leaves the board with no Agent list: the table says
  // "Agent list unavailable" and the JSON adds `agentListUnavailable: true`.
  let agents: FlairAgent[] = [];
  let agentListUnavailable = false;
  try {
    const auth = a("GET", "/Agent/");
    const res = await fetch(`${flairUrl}/Agent/`, auth ? { headers: { Authorization: auth } } : {});
    if (res.ok) {
      const body = await res.json();
      if (Array.isArray(body)) {
        const optionalStrings = ["agentId", "name", "role", "model", "kind", "workspace"] as const;
        const kept: FlairAgent[] = [];
        for (const entry of body) {
          if (typeof entry !== "object" || entry === null) continue;
          const record = entry as Record<string, unknown>;
          if (typeof record.id !== "string" || record.id.length === 0 || record.id.includes("/")) continue;
          if (record.status !== undefined && record.status !== null && typeof record.status !== "string") continue;
          const agent = { ...record } as FlairAgent;
          let accepted = true;
          for (const field of optionalStrings) {
            const value = record[field];
            if (value === null) { delete agent[field]; continue; }
            if (value !== undefined && typeof value !== "string") { accepted = false; break; }
          }
          if (accepted) kept.push(agent);
        }
        agents = kept;
      } else {
        agentListUnavailable = true;
      }
    }
    else { console.error(`Flair unreachable at ${flairUrl} (HTTP ${res.status})`); process.exit(1); }
  } catch { console.error(`Flair unreachable at ${flairUrl}. Is it running?`); process.exit(1); }

  // Per-agent presence for the last-seen and activity columns: the Presence
  // roster of the Flair instance at flairUrl (see utils/presence-read.ts).
  // Agents push heartbeats and activity there; Flair derives the status and
  // whether the activity is fresh. Only agents in the Agent list are displayed.
  // A listed agent with no stored Presence row on the queried instance reads
  // "no presence on this instance". A read that cannot be signed (it is then
  // not sent) or fails, or that returns a roster the reader does not accept,
  // is reported, and the columns say "unavailable" instead.
  const read = await readPresence({ flairUrl, sign: a });
  const notice = presenceReadNotice(flairUrl, read);
  if (notice) console.error(notice);
  const presenceByAgent = new Map<string, PresenceRecord>();
  for (const rec of read.status === "ok" ? read.agents : []) presenceByAgent.set(rec.id, rec);
  const state = presenceState(read);

  // Flair's lifecycle predicate: a record is deactivated when its `status` is
  // present and is not exactly "active" (an explicit null counts as
  // deactivated; an absent status is active). The board hides a deactivated
  // record and a human record unless --all is given.
  const isDeactivated = (ag: FlairAgent): boolean => ag.status !== undefined && ag.status !== "active";
  const rows = opts.all ? agents : agents.filter((ag) => !isDeactivated(ag) && ag.kind !== "human");

  // A row waits while its Presence activity is `waiting` and still fresh. A
  // stale waiting activity is an ordinary row and keeps its order among the other ordinary rows.
  const idOf = (ag: FlairAgent): string => ag.id ?? ag.agentId ?? "?";
  const isWaiting = (ag: FlairAgent): boolean => {
    const rec = presenceByAgent.get(idOf(ag));
    return rec !== undefined && rec.activity === "waiting" && rec.activityFresh;
  };
  // WAITING rows lead the board; each group keeps the Agent list order.
  const orderedRows = [...rows.filter(isWaiting), ...rows.filter((ag) => !isWaiting(ag))];

  const lastSeenText = (id: string): string => {
    if (state === "unavailable") return "unavailable";
    const rec = presenceByAgent.get(id);
    return rec ? `${rec.presenceStatus} (${relativeAgo(rec.lastHeartbeatAt)})` : NO_PRESENCE_TEXT;
  };
  // What the agent is doing: its current task, else its activity, or
  // "was: <lastActivity>" once Flair reports the activity stale (Flair then
  // serves no current task, and the reader refuses a record that has one).
  // Null for a listed agent with no stored Presence row on the queried instance.
  const doingText = (id: string): string | null => {
    if (state === "unavailable") return "unavailable";
    const rec = presenceByAgent.get(id);
    if (!rec) return null;
    if (rec.currentTask !== null) return rec.currentTask;
    return rec.activityFresh ? rec.activity : `was: ${rec.lastActivity}`;
  };

  // Fetch open PRs
  const openPrs: PrInfo[] = repo ? fetchOpenPrs(ghAgent, repo) : [];

  // JSON output
  if (opts.json) {
    const out = orderedRows.map(ag => {
      const id = idOf(ag);
      const rec = presenceByAgent.get(id);
      return {
        id, name: ag.name, role: ag.role, model: ag.model, status: ag.status,
        waiting: isWaiting(ag),
        runtime: rec?.runtime ?? null,
        presence: rec ?? null,
        lastSeen: lastSeenText(id),
        doing: doingText(id),
        presenceState: state,
        cursorSince: loadCursorIso(id),
        git: gitBranchStatus(ag.workspace),
      };
    });
    const payload = agentListUnavailable
      ? { agents: out, openPrs, agentListUnavailable: true }
      : { agents: out, openPrs };
    console.log(JSON.stringify(payload, null, 2));
    return;
  }

  // Terminal output
  const now = new Date().toLocaleTimeString();
  console.log();
  console.log(`${bold("⚒️  TPS Office", nc)}  ${dim(now, nc)}`);
  console.log(dim("─".repeat(74), nc));
  console.log(
    dim(`${markCell("")}${"AGENT".padEnd(12)} ${"ROLE".padEnd(26)} ${"RUNTIME".padEnd(18)} ${"LAST SEEN".padEnd(28)} ACTIVITY`, nc)
  );
  console.log(dim("─".repeat(74), nc));

  if (agentListUnavailable) {
    console.log(`${dim("?", nc)} ${dim("Agent list unavailable", nc)}`);
  }

  for (const ag of orderedRows) {
    const id   = idOf(ag);
    const name = visibleControls(ag.name ?? id).padEnd(12);
    const role = visibleControls(ag.role ?? "?").padEnd(26);
    const rec  = presenceByAgent.get(id);
    const runtime = visibleControls(rec?.runtime ?? "—").padEnd(18);
    const lastSeen = visibleControls(lastSeenText(id));
    const doing = visibleControls(doingText(id) ?? "—");
    const waiting = isWaiting(ag);
    const dot  = state === "unavailable" ? dim("?", nc) : waiting ? waitingMark(nc) : rec ? presenceDot(rec.presenceStatus, nc) : dim("·", nc);
    const doingColored = waiting ? magenta(doing, nc) : state !== "unavailable" && rec?.currentTask ? cyan(doing, nc) : dim(doing, nc);

    console.log(`${markCell(dot)}${cyan(name, nc)} ${role} ${dim(runtime, nc)} ${lastSeen.padEnd(28)} ${doingColored}`);

    // Sub-lines: git + cursor
    const git = gitBranchStatus(ag.workspace);
    const cursor = loadCursorIso(id);
    const extras: string[] = [];
    if (ag.workspace) extras.push(`git: ${git.includes("+") ? yellow(git, nc) : dim(git, nc)}`);
    if (cursor) extras.push(`cursor: ${relTime(cursor)}`);
    if (extras.length > 0) console.log(`  ${dim(extras.join("  •  "), nc)}`);
  }

  console.log(dim("─".repeat(74), nc));

  // PRs
  if (repo) {
    if (openPrs.length === 0) {
      console.log(`  ${green("✓ No open PRs", nc)}`);
    } else {
      console.log(`  ${yellow(`${openPrs.length} open PR${openPrs.length !== 1 ? "s" : ""}`, nc)}`);
      for (const pr of openPrs) {
        const t = pr.title.length > 62 ? pr.title.slice(0, 62) + "…" : pr.title;
        console.log(`    ${dim(`#${pr.number}`, nc)} ${t}`);
      }
    }
  }

  console.log();
}
