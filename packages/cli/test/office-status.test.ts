/**
 * cli#554 — `tps office status` reads Flair through the shared verifying stub
 * (`helpers/stub-flair.ts`). The stub refuses a caller without a valid
 * TPS-Ed25519 signature, so the accepted tests prove office-status signs its
 * requests, and the no-key test asserts the refusal the real server returns
 * (HTTP 403) and how office-status reports it.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createPatchShared } from "./helpers/patch-shared.js";
import { runOfficeStatus } from "../src/commands/office-status.js";
import {
  type FlairRoutes,
  installStubFlairFetch,
  type PresenceRow,
  presenceRecords,
  presenceRoute,
  stubFlairHandler,
  writeKeyFile,
  type StubFlair,
} from "./helpers/stub-flair.js";

const patchShared = createPatchShared();

const SEED = Buffer.alloc(32, 0x71);
/** A key the stub does not hold for the viewer. */
const OTHER_SEED = Buffer.alloc(32, 0x72);

const AGENTS = [
  { id: "agent-a", name: "Agent A", role: "engineer", model: "vendor/model-a", status: "active" },
  { id: "agent-b", name: "Agent B", role: "implementer", status: "active" },
];

/** A stored Presence row: `id`'s last heartbeat `minutesAgo` minutes ago, asserting `coding`. */
const beat = (id: string, minutesAgo: number, over: Partial<PresenceRow> = {}): PresenceRow => ({
  agentId: id, lastHeartbeatAt: Date.now() - minutesAgo * 60_000, activity: "coding", ...over,
});

/** Flair routes the stub serves once it has verified the caller. */
const routes: FlairRoutes = (req, url, caller) => {
  if (url.pathname === "/Agent/") return Response.json(AGENTS);
  return presenceRoute([beat("agent-a", 5, { currentTask: "reviewing a PR" })])(req, url, caller);
};

let root: string;
let stub: StubFlair;
let keyPath: string;
let output: string[];
let savedLog: typeof console.log;
let savedError: typeof console.error;
let savedExit: typeof process.exit;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "cli554-office-status-"));
  keyPath = writeKeyFile(root, "viewer-a", SEED);
  stub = installStubFlairFetch({ "viewer-a": SEED }, routes);
  output = [];
  savedLog = console.log;
  savedError = console.error;
  savedExit = process.exit;
  // A refused Agent read exits the command. Here an exit throws instead of ending the run: an unexpected
  // exit fails its test, and the refusal tests expect it and assert the rejection (`rejects.toThrow`).
  patchShared(process, "exit", ((code?: number) => { throw new Error(`exit:${code ?? 0}`); }) as typeof process.exit);
  patchShared(console, "log", (...args: unknown[]) => { output.push(args.join(" ")); });
  patchShared(console, "error", (...args: unknown[]) => { output.push("[ERR] " + args.join(" ")); });
});

afterEach(() => {
  stub.stop();
  patchShared(console, "log", savedLog);
  patchShared(console, "error", savedError);
  patchShared(process, "exit", savedExit);
  rmSync(root, { recursive: true, force: true });
});

function baseOpts() {
  return { flairUrl: stub.url, agentId: "viewer-a", keyPath, noColor: true };
}

const VIEWER = "viewer-a";
const AGENT_LIST = [
  { id: "agent-a", name: "Agent A", role: "engineer", status: "active" },
  { id: "agent-b", name: "Agent B", role: "reviewer", status: "active" },
];

/**
 * Run office status against a viewer whose Presence read is answered by
 * `answer`; return the output. `afterAgentRead` runs once the Agent list has
 * been answered, before the Presence read.
 */
async function status(
  answer: FlairRoutes,
  opts: { json?: boolean; all?: boolean; noColor?: boolean; agents?: unknown; afterAgentRead?: (keyPath: string) => void } = {},
): Promise<string> {
  stub.stop();
  output.length = 0;
  const key = writeKeyFile(root, VIEWER, SEED);
  stub = installStubFlairFetch({ [VIEWER]: SEED }, (req, url, caller) => {
    if (url.pathname === "/Agent/") {
      opts.afterAgentRead?.(key);
      return Response.json(opts.agents ?? AGENT_LIST);
    }
    return url.pathname === "/Presence" ? answer(req, url, caller) : undefined;
  });
  await runOfficeStatus({ flairUrl: stub.url, agentId: VIEWER, keyPath: key, noColor: opts.noColor ?? true, json: opts.json, all: opts.all });
  return output.join("\n");
}

describe("tps office status", () => {
  test("renders agent table from Flair", async () => {
    await runOfficeStatus(baseOpts());
    const joined = output.join("\n");
    expect(joined).toContain("Agent A");
    expect(joined).toContain("Agent B");
    expect(joined).toContain("implementer");
    expect(joined).toContain("engineer");
  });

  test("shows stored presence status, heartbeat age and current task on the queried instance", async () => {
    await runOfficeStatus(baseOpts());
    const joined = output.join("\n");
    expect(joined).toContain("reviewing a PR");
    expect(joined).toContain("idle (5m ago)");
    expect(joined).toContain("no presence on this instance");
  });

  test("json output includes agents and openPrs arrays", async () => {
    await runOfficeStatus({ ...baseOpts(), json: true });
    const parsed = JSON.parse(output.join(""));
    expect(parsed.agents).toHaveLength(2);
    expect(parsed.openPrs).toBeArray();
    expect(parsed.agents[0].id).toBe("agent-a");
  });

  test("no PR section when repo not configured", async () => {
    await runOfficeStatus(baseOpts());
    expect(output.join("\n")).not.toContain("open PR");
  });

  test("a missing key sends no Authorization and office-status reports the refusal (HTTP 403)", async () => {
    await expect(runOfficeStatus({ ...baseOpts(), keyPath: "/nonexistent" })).rejects.toThrow("exit:1");
    expect(output.join("\n")).toContain(`Flair unreachable at ${stub.url} (HTTP 403)`);
  });
});

/**
 * cli#622 — office status reads the queried Flair instance's Presence roster
 * through `readPresence`. `/Presence` is served by `presenceRoute`, the shared
 * stub's fake of Flair's coded contract: it derives each record's status and
 * activity freshness from stored heartbeat rows as resources/Presence.ts does,
 * and the stub refuses an unsigned read with Flair's 401 (see their docs). The
 * fixtures name no production agent.
 */
describe("cli#622 — office status reads the Presence roster", () => {
  const row = (out: string, name: string) => out.split("\n").find((line) => line.includes(` ${name} `)) ?? "";
  const jsonAgents = () =>
    (JSON.parse(output.filter((l) => !l.startsWith("[ERR] ")).join("\n")) as { agents: Array<Record<string, any>> }).agents;
  /** Flair's records for `rows` with `over` applied to the first. */
  const corrupt = (rows: PresenceRow[], over: Record<string, unknown>): FlairRoutes => () =>
    Response.json(presenceRecords(rows).map((r, i) => (i === 0 ? { ...r, ...over } : r)));

  test("shows presence status and current task, and 'no presence on this instance' for a listed agent with no stored Presence row on the queried instance", async () => {
    const out = await status(presenceRoute([beat("agent-a", 0.5, { currentTask: "reviewing a PR" })]));
    expect(out).not.toContain("Cannot read Presence");
    expect(out).toContain("LAST SEEN");
    expect(row(out, "Agent A")).toContain("active (just now)");
    expect(row(out, "Agent A")).toContain("reviewing a PR");
    expect(row(out, "Agent B")).toContain("no presence on this instance");
    expect(row(out, "Agent B").trimEnd().endsWith(" —")).toBe(true);
    expect(out).not.toContain("never seen");
  });

  test("a current task's control characters are replaced in the table, keeping its other text", async () => {
    // ESC (window/cursor control), BEL, an internal newline and a C1 byte.
    const task = "deploy\x1b[2J\x1b[Howned\x1b]0;pwned\x07\nforged\u009fline";
    const out = await status(presenceRoute([beat("agent-a", 0.5, { currentTask: task })]));
    const line = row(out, "Agent A");
    // The text survives, on the one row.
    expect(line).toContain("deploy");
    expect(line).toContain("owned");
    expect(line).toContain("forged");
    // Each control became a visible placeholder; none reaches the terminal raw
    // (the command runs noColor, so any raw byte here is the task's).
    expect(line).toContain("\uFFFD");
    expect(out).not.toContain("\x1b");
    expect(out).not.toContain("\x07");
    expect(out).not.toContain("\u009f");
  });

  test("the --json output keeps a current task's control characters (JSON escapes them)", async () => {
    const task = "deploy\x1b[2J\nnext\u009f";
    const out = await status(presenceRoute([beat("agent-a", 0.5, { currentTask: task })]), { json: true });
    expect(jsonAgents()[0]!.presence.currentTask).toBe(task);
    expect(jsonAgents()[0]!.doing).toBe(task);
    expect(out).toContain("\\u001b");
  });

  test("accepts a task whose trim-then-slice output ends in a space", async () => {
    const task = "x".repeat(199) + " ";
    const route = presenceRoute([beat("agent-a", 0.5, { currentTask: `  ${task}tail  ` })]);
    const out = await status(route);
    expect(out).not.toContain("Cannot read Presence");
    expect(row(out, "Agent A")).toContain(task);
    await status(route, { json: true });
    expect(jsonAgents()[0]!.presence.currentTask).toBe(task);
    expect(jsonAgents()[0]!.doing).toBe(task);
  });

  test("a heartbeat past Flair's idle threshold reads idle, and its still-fresh activity shows", async () => {
    const out = await status(presenceRoute([beat("agent-a", 5, { activity: "debugging" })]));
    expect(row(out, "Agent A")).toContain("idle (5m ago)");
    expect(row(out, "Agent A")).toContain("debugging");
    expect(row(out, "Agent A")).not.toContain("was:");
  });

  test("a heartbeat past Flair's offline threshold reads offline with its last-known activity, and its stale task is not shown", async () => {
    const out = await status(presenceRoute([beat("agent-a", 3 * 1440, { activity: "debugging", currentTask: "a finished task" })]));
    expect(row(out, "Agent A")).toContain("offline (3d ago)");
    expect(row(out, "Agent A")).toContain("was: debugging");
    expect(out).not.toContain("a finished task");
  });

  test("an activity Flair reports stale reads was: <activity> while the heartbeat is live", async () => {
    const out = await status(presenceRoute([beat("agent-a", 0.5, { activity: "planning", activityUpdatedAt: Date.now() - 20 * 60_000 })]));
    expect(row(out, "Agent A")).toContain("active (just now)");
    expect(row(out, "Agent A")).toContain("was: planning");
  });

  test("a Presence read signed with a key Flair does not hold for the viewer gets Flair's 401, is reported, and the columns read unavailable", async () => {
    const out = await status(presenceRoute([beat("agent-a", 0.5)]), { afterAgentRead: (key) => writeFileSync(key, OTHER_SEED) });
    expect(out).toContain(`Cannot read Presence from ${stub.url} (HTTP 401); presence is unavailable.`);
    expect(row(out, "Agent A").split(" ")[0]).toBe("?");
    expect(row(out, "Agent A")).toContain("unavailable");
    expect(row(out, "Agent B")).toContain("unavailable");
    expect(out).not.toContain("no presence on this instance");
  });

  test("a Presence read the command cannot sign is not sent, is reported, and the columns read unavailable", async () => {
    const out = await status(presenceRoute([beat("agent-a", 0.5)]), { afterAgentRead: (key) => rmSync(key) });
    expect(out).toContain(`Cannot read Presence from ${stub.url} (not signed (no request sent)); presence is unavailable.`);
    expect(row(out, "Agent A").split(" ")[0]).toBe("?");
    expect(row(out, "Agent A")).toContain("unavailable");
    expect(row(out, "Agent B")).toContain("unavailable");
    expect(out).not.toContain("no presence on this instance");
  });

  test("a rejected request is reported with its code, never its message", async () => {
    const out = await status(() => {
      throw Object.assign(new TypeError("message-text-not-printed"), { code: "ECONNREFUSED" });
    });
    expect(out).toContain(`Cannot read Presence from ${stub.url} (request failed (ECONNREFUSED)); presence is unavailable.`);
    expect(out).not.toContain("message-text-not-printed");
    expect(row(out, "Agent A").split(" ")[0]).toBe("?");
    expect(row(out, "Agent A")).toContain("unavailable");
  });

  test.each([
    ["a body that is not an array", () => Response.json({ agents: [] }), "body is not an array"],
    ["a body that is not JSON", () => new Response("not json"), "body is not JSON"],
    ["a status outside Flair's vocabulary", corrupt([beat("agent-a", 0.5)], { presenceStatus: "busy" }), "a presence record has a missing or invalid presenceStatus"],
    ["a current task that is not a string", corrupt([beat("agent-a", 0.5)], { currentTask: 42 }), "a presence record has a missing or invalid currentTask"],
    ["an activityFresh that is not a boolean", corrupt([beat("agent-a", 0.5)], { activityFresh: "yes" }), "a presence record has a missing or invalid activityFresh"],
    ["a record missing lastActivity", corrupt([beat("agent-a", 0.5)], { lastActivity: undefined }), "a presence record has a missing or invalid lastActivity"],
    ["a current task of only whitespace", corrupt([beat("agent-a", 0.5)], { currentTask: "   " }), "a presence record has a missing or invalid currentTask"],
    ["a stale record with a current task", corrupt([beat("agent-a", 60)], { currentTask: "a stale task" }), "a stale presence record carries a current task or an activity other than idle"],
    ["two records for one agent", () => Response.json(presenceRecords([beat("agent-a", 0.5), beat("agent-a", 5)])), "two presence records share an id"],
  ])("a malformed response (%s) is reported, and the columns read unavailable", async (_label, answer, note) => {
    const out = await status(answer);
    expect(out).toContain(`Cannot read Presence from ${stub.url} (malformed response (${note})); presence is unavailable.`);
    expect(row(out, "Agent A").split(" ")[0]).toBe("?");
    expect(row(out, "Agent A")).toContain("unavailable");
    expect(row(out, "Agent B")).toContain("unavailable");
    expect(out).not.toContain("a stale task");
    expect(out).not.toContain("no presence on this instance");
  });

  test("JSON output carries each agent's validated Presence fields, last-seen text, activity and presence state", async () => {
    await status(presenceRoute([beat("agent-a", 5, { currentTask: "reviewing a PR" })]), { json: true });
    const agents = jsonAgents();
    expect(agents.map((a) => a.presenceState)).toEqual(["ok", "ok"]);
    expect(Object.keys(agents[0]!.presence).sort()).toEqual(
      ["activity", "activityFresh", "currentTask", "id", "lastActivity", "lastHeartbeatAt", "presenceStatus", "runtime"],
    );
    expect(agents[0]!.presence.presenceStatus).toBe("idle");
    expect(agents[0]!.lastSeen).toBe("idle (5m ago)");
    expect(agents[0]!.doing).toBe("reviewing a PR");
    expect(agents[1]!.presence).toBeNull();
    expect(agents[1]!.lastSeen).toBe("no presence on this instance");
    expect(agents[1]!.doing).toBeNull();
  });
});

/**
 * cli#1153 — the board's columns come from the Presence roster and its own
 * rows: the dot from Flair's derived status, RUNTIME from Presence.runtime, and
 * a record hidden unless --all is given when its status is present and not
 * "active" or its kind is "human".
 */
describe("cli#1153 — office board columns", () => {
  const row = (out: string, name: string) => out.split("\n").find((line) => line.includes(` ${name} `)) ?? "";
  const jsonAgents = () =>
    (JSON.parse(output.filter((l) => !l.startsWith("[ERR] ")).join("\n")) as { agents: Array<Record<string, any>> }).agents;
  /** The RUNTIME cell: the 7-column mark plus its separator, name (12) and role (26), each padded and followed by a space. */
  const runtimeCell = (line: string) => line.slice(48, 66).trim();

  test("a roster with an unknown activity and an unknown last activity renders every row and serves both values", async () => {
    const out = await status(presenceRoute([
      beat("agent-a", 0.5, { activity: "juggling" }),
      beat("agent-b", 0.5, { activity: "standup", activityUpdatedAt: Date.now() - 20 * 60_000 }),
    ]));
    expect(out).not.toContain("Cannot read Presence");
    expect(row(out, "Agent A")).toContain("juggling");
    expect(row(out, "Agent B")).toContain("was: standup");
  });

  test("the dot shows each Presence-derived status and a distinct mark for no presence, not Agent.status", async () => {
    const agents = [
      { id: "agent-a", name: "Agent A", role: "engineer", status: "active" },
      { id: "agent-b", name: "Agent B", role: "engineer", status: "active" },
      { id: "agent-c", name: "Agent C", role: "engineer", status: "active" },
      { id: "agent-d", name: "Agent D", role: "engineer", status: "active" },
    ];
    const out = await status(presenceRoute([
      beat("agent-a", 0.5),
      beat("agent-b", 5),
      beat("agent-c", 3 * 1440),
    ]), { agents });
    const dots = ["Agent A", "Agent B", "Agent C", "Agent D"].map((name) => row(out, name).split(" ")[0]);
    expect(dots).toEqual(["●", "◐", "○", "·"]);
    expect(new Set(dots).size).toBe(4);
  });

  test("with colour on, the offline dot is dim", async () => {
    const agents = [{ id: "agent-c", name: "Agent C", role: "engineer", status: "active" }];
    const out = await status(presenceRoute([beat("agent-c", 3 * 1440)]), { agents, noColor: false });
    const line = out.split("\n").find((l) => l.includes("Agent C")) ?? "";
    expect(line.startsWith("\x1b[2m○\x1b[0m")).toBe(true);
  });

  test("the RUNTIME cell shows a runtime string, and — for an explicit null and for a record with no runtime field", async () => {
    const agents = [
      { id: "agent-a", name: "Agent A", role: "engineer", status: "active" },
      { id: "agent-b", name: "Agent B", role: "reviewer", status: "active" },
      { id: "agent-c", name: "Agent C", role: "reviewer", status: "active" },
    ];
    // agent-a's record carries `runtime: "openclaw"`, agent-b's an explicit
    // `runtime: null`, and agent-c's record has no `runtime` property at all.
    const withoutRuntimeField = presenceRecords([beat("agent-c", 0.5)]).map(
      ({ runtime: _runtime, ...rest }) => rest,
    );
    const answer: FlairRoutes = (req, url) =>
      req.method === "GET" && url.pathname === "/Presence"
        ? Response.json([
            ...presenceRecords([beat("agent-a", 0.5, { runtime: "openclaw" })]),
            ...presenceRecords([beat("agent-b", 0.5)]),
            ...withoutRuntimeField,
          ])
        : undefined;
    const out = await status(answer, { agents });
    expect(out).not.toContain("Cannot read Presence");
    expect(out).toContain("RUNTIME");
    expect(out).not.toContain("MODEL");
    expect(runtimeCell(row(out, "Agent A"))).toBe("openclaw");
    expect(runtimeCell(row(out, "Agent B"))).toBe("—");
    expect(runtimeCell(row(out, "Agent C"))).toBe("—");

    await status(answer, { agents, json: true });
    const presence = (id: string) => jsonAgents().find((a) => a.id === id)!.presence;
    expect(presence("agent-a").runtime).toBe("openclaw");
    expect(presence("agent-b").runtime).toBeNull();
    expect(presence("agent-c").runtime).toBeNull();
  });

  test("a record whose status is \"offline\" or null is hidden by default and shown with --all", async () => {
    const agents = [
      { id: "agent-a", name: "Agent A", role: "engineer", status: "offline" },
      { id: "agent-b", name: "Agent B", role: "engineer", status: null },
    ];
    const live = await status(presenceRoute([]), { agents });
    expect(live).not.toContain("Agent A");
    expect(live).not.toContain("Agent B");
    const every = await status(presenceRoute([]), { agents, all: true });
    expect(every).toContain("Agent A");
    expect(every).toContain("Agent B");

    await status(presenceRoute([]), { agents, json: true });
    expect(jsonAgents()).toEqual([]);
    await status(presenceRoute([]), { agents, all: true, json: true });
    expect(jsonAgents().map((a) => a.id)).toEqual(["agent-a", "agent-b"]);
  });

  test("a record whose status is absent or \"active\" is shown by default", async () => {
    const agents = [
      { id: "agent-a", name: "Agent A", role: "engineer" },
      { id: "agent-b", name: "Agent B", role: "engineer", status: "active" },
    ];
    const live = await status(presenceRoute([]), { agents });
    expect(live).toContain("Agent A");
    expect(live).toContain("Agent B");
    await status(presenceRoute([]), { agents, json: true });
    expect(jsonAgents().map((a) => a.id)).toEqual(["agent-a", "agent-b"]);
  });

  test("all four records — status absent, \"active\", \"offline\" and null — are shown with --all", async () => {
    const agents = [
      { id: "agent-a", name: "Agent A", role: "engineer" },
      { id: "agent-b", name: "Agent B", role: "engineer", status: "active" },
      { id: "agent-c", name: "Agent C", role: "engineer", status: "offline" },
      { id: "agent-d", name: "Agent D", role: "engineer", status: null },
    ];
    await status(presenceRoute([]), { agents, all: true, json: true });
    expect(jsonAgents().map((a) => a.id)).toEqual(["agent-a", "agent-b", "agent-c", "agent-d"]);
  });

  test("a human record is hidden by default and shown with --all", async () => {
    const agents = [
      { id: "agent-a", name: "Agent A", role: "engineer", status: "active" },
      { id: "agent-c", name: "Agent C", role: "coordinator", kind: "human", status: "active" },
    ];
    const live = await status(presenceRoute([]), { agents });
    expect(live).toContain("Agent A");
    expect(live).not.toContain("Agent C");
    const every = await status(presenceRoute([]), { agents, all: true });
    expect(every).toContain("Agent C");
  });
});

/**
 * cli#1153 — the CLI's own argument parsing forwards `--all` to the board. The
 * built CLI runs as a child process against a real HTTP stub of Flair, with an
 * isolated HOME holding the viewer key.
 */
describe("cli#1153 — office status argument parsing", () => {
  const TPS_BIN = resolve(import.meta.dir, "../dist/bin/tps.js");
  const PARSED_AGENTS = [
    { id: "agent-a", name: "agent-a", role: "engineer", status: "active" },
    { id: "agent-b", name: "agent-b", role: "engineer", status: "deactivated" },
  ];

  test("office status lists only the active record and office status --all lists both", async () => {
    const home = mkdtempSync(join(tmpdir(), "cli1153-args-"));
    writeKeyFile(join(home, ".tps", "identity"), "viewer-a", SEED);
    const server = Bun.serve({
      port: 0,
      fetch: stubFlairHandler({ [VIEWER]: SEED }, (req, url) => {
        if (req.method !== "GET") return undefined;
        if (url.pathname === "/Agent/") return Response.json(PARSED_AGENTS);
        if (url.pathname === "/Presence") return Response.json([]);
        return undefined;
      }),
    });
    // The stub server answers on this process's event loop, so the child must
    // be awaited asynchronously: a blocking spawn would stall the responses.
    const run = async (args: string[]) => {
      const proc = Bun.spawn(["bun", TPS_BIN, ...args], {
        stdout: "pipe",
        stderr: "pipe",
        env: {
          ...process.env,
          HOME: home,
          TPS_AGENT_ID: "viewer-a",
          TPS_REPO: "",
          FLAIR_URL: `http://127.0.0.1:${server.port}`,
        },
      });
      const [stdout, , exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      return { stdout, status: exitCode };
    };
    try {
      const live = await run(["office", "status"]);
      expect(live.status).toBe(0);
      expect(live.stdout).toContain("agent-a");
      expect(live.stdout).not.toContain("agent-b");

      const every = await run(["office", "status", "--all"]);
      expect(every.status).toBe(0);
      expect(every.stdout).toContain("agent-a");
      expect(every.stdout).toContain("agent-b");

      const json = await run(["office", "status", "--json"]);
      expect(json.status).toBe(0);
      expect(json.stdout).not.toContain("\x1b");
      expect((JSON.parse(json.stdout) as { agents: Array<{ id: string }> }).agents.map((agent) => agent.id)).toEqual(["agent-a"]);

      const plainJson = await run(["office", "status", "--json", "--no-color"]);
      expect(plainJson.status).toBe(0);
      expect(plainJson.stdout).not.toContain("\x1b");
      expect((JSON.parse(plainJson.stdout) as { agents: Array<{ id: string }> }).agents.map((agent) => agent.id)).toEqual(["agent-a"]);
    } finally {
      server.stop(true);
      rmSync(home, { recursive: true, force: true });
    }
  }, 120_000);

  test("office status emits ANSI colour and office status --no-color removes it", async () => {
    const home = mkdtempSync(join(tmpdir(), "cli1155-color-"));
    writeKeyFile(join(home, ".tps", "identity"), "viewer-a", SEED);
    const server = Bun.serve({
      port: 0,
      fetch: stubFlairHandler({ [VIEWER]: SEED }, (req, url) => {
        if (req.method !== "GET") return undefined;
        if (url.pathname === "/Agent/") return Response.json(PARSED_AGENTS);
        if (url.pathname === "/Presence") return Response.json([]);
        return undefined;
      }),
    });
    // office-status writes ANSI itself and does not consult the TTY, so a child
    // process captures colour without forcing FORCE_COLOR.
    const run = async (args: string[]) => {
      const proc = Bun.spawn(["bun", TPS_BIN, ...args], {
        stdout: "pipe",
        stderr: "pipe",
        env: {
          ...process.env,
          HOME: home,
          TPS_AGENT_ID: "viewer-a",
          TPS_REPO: "",
          FLAIR_URL: `http://127.0.0.1:${server.port}`,
        },
      });
      const [stdout, , exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      return { stdout, status: exitCode };
    };
    try {
      const coloured = await run(["office", "status"]);
      expect(coloured.status).toBe(0);
      expect(coloured.stdout).toContain("\x1b");

      const plain = await run(["office", "status", "--no-color"]);
      expect(plain.status).toBe(0);
      expect(plain.stdout).not.toContain("\x1b");
      expect(plain.stdout).toContain("agent-a");

      const repeated = await run(["office", "status", "--no-color", "--no-color"]);
      expect(repeated.status).toBe(0);
      expect(repeated.stdout).not.toContain("\x1b");
    } finally {
      server.stop(true);
      rmSync(home, { recursive: true, force: true });
    }
  }, 120_000);
});

/**
 * cli#1155 — the board validates the Agent list before it renders rows: an
 * array keeps only object entries whose `id` is a non-empty string without
 * "/" and whose optional string fields (agentId, name, role, model, kind,
 * workspace) are each absent, null or a string; `status` is absent, null or a
 * string. A body that decoded as JSON but is not an array renders the Agent
 * list as unavailable in the table and adds `agentListUnavailable: true` to
 * the JSON.
 */
describe("cli#1155 — office status validates the Agent list", () => {
  const questionRows = (out: string) => out.split("\n").filter((line) => line.trimStart().startsWith("?"));

  test("an array keeps object entries whose id is a non-empty string without \"/\", refusing an empty id or one with \"/\", and whose optional string fields (agentId, name, role, model, kind, workspace) are each absent, null or a string and whose status is absent, null or a string", async () => {
    const agents = [
      { id: "agent-valid", name: "Valid", role: "engineer", kind: "agent", status: "active" },
      { id: "agent-null", name: "Nullish", role: null, kind: null, status: "active" },
      "agent-string",
      null,
      { name: "NoId", role: "engineer" },
      { id: "", name: "Empty" },
      { id: "agent/one", name: "Slash" },
      { id: 7, name: "NumId" },
      { id: "agent-held", name: "Held", role: "engineer", status: 7 },
      { id: "agent-agentid", name: "BadAgentId", agentId: 7 },
      { id: "agent-model", name: "BadModel", model: 7 },
      { id: "agent-kind", name: "BadKind", kind: 7 },
      { id: "agent-workspace", name: "BadWorkspace", workspace: 7 },
      { id: "agent-badname", name: 7 },
      { id: "agent-badrole", name: "BadRole", role: 7 },
    ];
    const dataRows = (out: string) => out.split("\n").filter((line) => /^[●◐○·?] /.test(line));
    const names = (out: string) => dataRows(out).map((line) => line.slice(8, 20).trim());

    const live = await status(presenceRoute([]), { agents });
    expect(names(live)).toEqual(["Valid", "Nullish"]);

    const every = await status(presenceRoute([]), { agents, all: true });
    expect(names(every)).toEqual(["Valid", "Nullish"]);

    const liveJson = JSON.parse(await status(presenceRoute([]), { agents, json: true }));
    expect(liveJson.agents.map((agent: { id: string }) => agent.id)).toEqual(["agent-valid", "agent-null"]);

    const everyJson = JSON.parse(await status(presenceRoute([]), { agents, json: true, all: true }));
    expect(everyJson.agents.map((agent: { id: string }) => agent.id)).toEqual(["agent-valid", "agent-null"]);

    const liveNull = liveJson.agents.find((agent: { id: string }) => agent.id === "agent-null") as Record<string, unknown>;
    expect("role" in liveNull).toBe(false);
    expect("kind" in liveNull).toBe(false);
    const everyNull = everyJson.agents.find((agent: { id: string }) => agent.id === "agent-null") as Record<string, unknown>;
    expect("role" in everyNull).toBe(false);
    expect("kind" in everyNull).toBe(false);
  });

  test("a non-array Agent body renders the Agent list as unavailable", async () => {
    const out = await status(presenceRoute([]), { agents: { agents: [] } });
    expect(out).toContain("Agent list unavailable");
    expect(questionRows(out)).toHaveLength(1);
  });

  test("a non-array Agent body and a valid empty list give different JSON, and only the first carries agentListUnavailable", async () => {
    const unavailable = JSON.parse(await status(presenceRoute([]), { agents: { agents: [] }, json: true }));
    const empty = JSON.parse(await status(presenceRoute([]), { agents: [], json: true }));
    expect(unavailable.agents).toEqual([]);
    expect(empty.agents).toEqual([]);
    expect(unavailable.agentListUnavailable).toBe(true);
    expect("agentListUnavailable" in empty).toBe(false);
    expect(unavailable).not.toEqual(empty);
  });
});

/**
 * cli#624 — the task loop persists its cursor as `{ position, updatedAt }`;
 * earlier releases wrote `{ since }`. Office status reads a real cursor file
 * under the current HOME in either format and shows the cursor's timestamp:
 * the position's createdAt, or the legacy since.
 */
describe("cli#624 — office status reads the task loop cursor in either format", () => {
  const savedHome = process.env.HOME;
  beforeEach(() => {
    process.env.HOME = root;
  });
  afterEach(() => {
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
  });

  function writeCursor(agentId: string, content: string): void {
    mkdirSync(join(root, ".tps", "cursors"), { recursive: true });
    writeFileSync(join(root, ".tps", "cursors", `${agentId}-task-loop.json`), content);
  }
  const jsonAgents = () =>
    (JSON.parse(output.filter((l) => !l.startsWith("[ERR] ")).join("\n")) as { agents: Array<Record<string, any>> }).agents;

  test.each([
    ["the position format", (ts: string) => ({ position: `${ts}\te9`, updatedAt: new Date().toISOString() })],
    ["the legacy since format", (ts: string) => ({ since: ts })],
  ])("a cursor in %s gives its timestamp in JSON and its age in the table", async (_label, body) => {
    const ts = new Date(Date.now() - 7 * 60_000).toISOString();
    writeCursor("agent-a", JSON.stringify(body(ts)));

    await runOfficeStatus({ ...baseOpts(), json: true });
    const agents = jsonAgents();
    expect(agents.find((a) => a.id === "agent-a")!.cursorSince).toBe(ts);
    expect(agents.find((a) => a.id === "agent-b")!.cursorSince).toBeNull();

    output.length = 0;
    await runOfficeStatus(baseOpts());
    expect(output.join("\n")).toContain("cursor: 7m ago");
  });

  test.each([
    ["not JSON", "{not json"],
    ["neither a position nor a since", JSON.stringify({ updatedAt: new Date().toISOString() })],
    ["a position with no parseable timestamp", JSON.stringify({ position: "not-a-date\te9" })],
  ])("a cursor file holding %s shows no cursor", async (_label, content) => {
    writeCursor("agent-a", content);
    await runOfficeStatus({ ...baseOpts(), json: true });
    expect(jsonAgents().find((a) => a.id === "agent-a")!.cursorSince).toBeNull();
    output.length = 0;
    await runOfficeStatus(baseOpts());
    expect(output.join("\n")).not.toContain("cursor:");
  });
});

describe("flair#3390 — office status shows agents waiting on a person", () => {
  const lines = (out: string) => out.split("\n");
  const indexOf = (out: string, name: string) => lines(out).findIndex((l) => l.includes(name));
  const lineOf = (out: string, name: string) => lines(out)[indexOf(out, name)] ?? "";
  const jsonOut = (out: string) => JSON.parse(lines(out).filter((l) => !l.startsWith("[ERR] ")).join("\n"));
  const AGENTS = [
    { id: "agent-a", name: "Agent A", role: "engineer", status: "active" },
    { id: "agent-b", name: "Agent B", role: "engineer", status: "active" },
    { id: "agent-c", name: "Agent C", role: "engineer", status: "active" },
  ];
  /** A fresh `waiting` row, with a task when one is supplied. Built at test time. */
  const waiting = (id: string, task?: string): PresenceRow =>
    beat(id, 0.5, task === undefined ? { activity: "waiting" } : { activity: "waiting", currentTask: task });
  // biome-ignore lint/suspicious/noControlCharactersInRegex: deliberate — strip SGR styling to read the leading mark
  const unstyled = (line: string) => line.replace(/\x1b\[[0-9;]*m/g, "");
  // These fixtures use short agent names and an available Agent list. Collect lines beginning with a
  // board mark and read the twelve-character name field after stripping styling.
  const dataRows = (out: string): string[] =>
    lines(out).map(unstyled).filter((line) => /^(?:WAITING |[●◐○·?◆])/.test(line));
  const nameOf = (line: string): string => line.slice(8, 20).trim();
  const rowNames = (out: string): string[] => dataRows(out).map(nameOf);
  const markedNames = (out: string): string[] =>
    dataRows(out).filter((line) => line.startsWith("WAITING ") || line.startsWith("◆")).map(nameOf);

  test("a fresh waiting row leads active and idle rows, with its task and its marker without colour", async () => {
    const out = await status(presenceRoute([beat("agent-a", 0.5), waiting("agent-b", "needs approval"), beat("agent-c", 5)]), { agents: AGENTS });
    expect(rowNames(out)).toEqual(["Agent B", "Agent A", "Agent C"]);
    expect(markedNames(out)).toEqual(["Agent B"]);
    const line = lineOf(out, "Agent B");
    expect(line.startsWith("WAITING ")).toBe(true);
    expect(line).toContain("needs approval");
  });

  test("a fresh waiting row carries the magenta mark and task with colour", async () => {
    const out = await status(presenceRoute([beat("agent-a", 0.5), waiting("agent-b", "needs approval"), beat("agent-c", 5)]), { agents: AGENTS, noColor: false });
    expect(rowNames(out)).toEqual(["Agent B", "Agent A", "Agent C"]);
    const line = lineOf(out, "Agent B");
    expect(line).toContain("\x1b[35m◆\x1b[0m");
    expect(line).toContain("\x1b[35mneeds approval\x1b[0m");
  });

  test("the RUNTIME column starts at the same offset on a waiting and an ordinary row", async () => {
    const agents = [
      { id: "agent-a", name: "Agent A", role: "engineer", status: "active" },
      { id: "agent-b", name: "Agent B", role: "engineer", status: "active" },
    ];
    const answer = () => presenceRoute([
      beat("agent-a", 0.5, { runtime: "runtime-a" }),
      beat("agent-b", 0.5, { activity: "waiting", currentTask: "needs approval", runtime: "runtime-b" }),
    ]);
    for (const noColor of [true, false]) {
      const plain = lines(await status(answer(), { agents, noColor })).map(unstyled);
      const header = plain.find((line) => line.includes("RUNTIME")) ?? "";
      const ordinary = plain.find((line) => line.includes("Agent A")) ?? "";
      const waiter = plain.find((line) => line.includes("Agent B")) ?? "";
      // The mark column is the plain WAITING mark plus its separator, then name
      // (12), a space, and role (26).
      const offset = header.indexOf("RUNTIME");
      expect(offset).toBe(48);
      expect(ordinary.indexOf("runtime-a")).toBe(offset);
      expect(waiter.indexOf("runtime-b")).toBe(offset);
    }
  });

  test("a stale waiting row renders as was: waiting and keeps its order among the ordinary rows", async () => {
    const out = await status(presenceRoute([
      beat("agent-a", 0.5, { activity: "waiting", activityUpdatedAt: Date.now() - 20 * 60_000 }),
      beat("agent-b", 0.5),
    ]));
    expect(indexOf(out, "Agent A")).toBeLessThan(indexOf(out, "Agent B"));
    const line = lineOf(out, "Agent A");
    expect(line.startsWith("● ")).toBe(true);
    expect(line).toContain("was: waiting");
    expect(line).not.toContain("WAITING");
  });

  test("fresh waiting rows lead in Agent list order and a stale waiter keeps its place among the ordinary rows", async () => {
    const agents = [
      { id: "ordinary-c", name: "Agent C", role: "engineer", status: "active" },
      { id: "stale-waiter-b", name: "Agent B", role: "engineer", status: "active" },
      { id: "ordinary-a", name: "Agent A", role: "engineer", status: "active" },
      { id: "fresh-waiter-d", name: "Agent D", role: "engineer", status: "active" },
      { id: "fresh-waiter-e", name: "Agent E", role: "engineer", status: "active" },
    ];
    // The Presence roster arrives in a different order from the Agent list.
    const answer = () => presenceRoute([
      beat("ordinary-c", 0.5),
      waiting("fresh-waiter-e", "task e"),
      beat("ordinary-a", 0.5),
      beat("stale-waiter-b", 0.5, { activity: "waiting", activityUpdatedAt: Date.now() - 20 * 60_000 }),
      waiting("fresh-waiter-d", "task d"),
    ]);
    const expected = ["Agent D", "Agent E", "Agent C", "Agent B", "Agent A"];

    const plain = await status(answer(), { agents });
    expect(rowNames(plain)).toEqual(expected);
    expect(markedNames(plain)).toEqual(["Agent D", "Agent E"]);
    expect(lineOf(plain, "Agent B")).toContain("was: waiting");
    expect(lineOf(plain, "Agent B")).not.toContain("WAITING");

    const coloured = await status(answer(), { agents, noColor: false });
    expect(rowNames(coloured)).toEqual(expected);
    expect(lineOf(coloured, "Agent D")).toContain("\x1b[35m◆\x1b[0m");
    expect(lineOf(coloured, "Agent E")).toContain("\x1b[35m◆\x1b[0m");
    expect(lineOf(coloured, "Agent B")).not.toContain("\x1b[35m◆");

    const parsed = jsonOut(await status(answer(), { agents, json: true })) as { agents: Array<{ id: string; waiting: boolean }> };
    expect(parsed.agents.map((a) => a.id)).toEqual([
      "fresh-waiter-d", "fresh-waiter-e", "ordinary-c", "stale-waiter-b", "ordinary-a",
    ]);
    expect(parsed.agents.map((a) => a.waiting)).toEqual([true, true, false, false, false]);
  });

  test("two waiting rows keep their relative order", async () => {
    const agents = [
      { id: "agent-b", name: "Agent B", role: "engineer", status: "active" },
      { id: "agent-a", name: "Agent A", role: "engineer", status: "active" },
    ];
    const out = await status(presenceRoute([waiting("agent-b", "task b"), waiting("agent-a", "task a")]), { agents });
    expect(indexOf(out, "Agent B")).toBeLessThan(indexOf(out, "Agent A"));
    expect(lineOf(out, "Agent B").startsWith("WAITING ")).toBe(true);
    expect(lineOf(out, "Agent A").startsWith("WAITING ")).toBe(true);
  });

  test("a waiting task's control characters are shown as placeholders in no-colour and colour output", async () => {
    const plain = await status(presenceRoute([waiting("agent-a", "fix\x1bdeploy")]));
    const plainLine = lineOf(plain, "Agent A");
    expect(plainLine).toContain("fix");
    expect(plainLine).toContain("deploy");
    expect(plainLine).toContain("\uFFFD");
    expect(plain).not.toContain("\x1b");

    const coloured = await status(presenceRoute([waiting("agent-a", "fix\x1bdeploy")]), { noColor: false });
    const colouredLine = lineOf(coloured, "Agent A");
    expect(colouredLine).toContain("\x1b[35mfix\uFFFDdeploy\x1b[0m");
    expect(colouredLine).not.toContain("\x1bdeploy");
  });

  test("JSON adds a waiting flag per agent, leading with the waiting rows", async () => {
    const parsed = jsonOut(await status(
      presenceRoute([beat("agent-a", 0.5), waiting("agent-b", "needs approval"), beat("agent-c", 5)]),
      { agents: AGENTS, json: true },
    )) as { agents: Array<{ id: string; waiting: boolean }> };
    expect(parsed.agents.map((a) => a.id)).toEqual(["agent-b", "agent-a", "agent-c"]);
    expect(parsed.agents.map((a) => a.waiting)).toEqual([true, false, false]);
  });

  test("JSON carries the whole populated waiting-agent row, its Presence object and the top-level keys", async () => {
    const id = "waiter-json";
    const now = Date.now();
    const row: PresenceRow = {
      agentId: id,
      lastHeartbeatAt: now - 30_000,
      activity: "waiting",
      activityUpdatedAt: now - 30_000,
      currentTask: "needs approval",
      runtime: "openclaw",
    };
    const agents = [{ id, name: "Agent W", role: "engineer", model: "vendor/model-a", status: "active" }];
    const parsed = jsonOut(await status(presenceRoute([row]), { agents, json: true })) as { agents: Array<Record<string, unknown>> };
    expect(Object.keys(parsed).sort()).toEqual(["agents", "openPrs"]);
    expect(parsed.agents[0]).toEqual({
      id,
      name: "Agent W",
      role: "engineer",
      model: "vendor/model-a",
      status: "active",
      waiting: true,
      runtime: "openclaw",
      presence: {
        id,
        presenceStatus: "active",
        lastHeartbeatAt: now - 30_000,
        activity: "waiting",
        lastActivity: "waiting",
        runtime: "openclaw",
        activityFresh: true,
        currentTask: "needs approval",
      },
      lastSeen: "active (just now)",
      doing: "needs approval",
      presenceState: "ok",
      cursorSince: null,
      git: "—",
    });
  });

  test("the waiting boolean is true only for a fresh waiting activity with a Presence row", async () => {
    const agents = [
      { id: "wait-a", name: "Agent A", role: "engineer", status: "active" },
      { id: "wait-b", name: "Agent B", role: "engineer", status: "active" },
      { id: "wait-c", name: "Agent C", role: "engineer", status: "active" },
      { id: "wait-d", name: "Agent D", role: "engineer", status: "active" },
    ];
    const rows = [
      waiting("wait-a", "task a"),
      waiting("wait-b", "task b"),
      beat("wait-c", 0.5, { activity: "waiting", activityUpdatedAt: Date.now() - 20 * 60_000 }),
    ];
    const parsed = jsonOut(await status(presenceRoute(rows), { agents, json: true })) as { agents: Array<{ id: string; waiting: boolean }> };
    expect(parsed.agents.map((a) => a.id)).toEqual(["wait-a", "wait-b", "wait-c", "wait-d"]);
    expect(parsed.agents.map((a) => a.waiting)).toEqual([true, true, false, false]);
  });

  test("every waiting boolean is false when the Presence read is unavailable", async () => {
    const agents = [
      { id: "out-a", name: "Agent A", role: "engineer", status: "active" },
      { id: "out-b", name: "Agent B", role: "engineer", status: "active" },
    ];
    const answer: FlairRoutes = () => {
      throw Object.assign(new TypeError("message-text-not-printed"), { code: "ECONNREFUSED" });
    };
    const parsed = jsonOut(await status(answer, { agents, json: true })) as { agents: Array<{ waiting: boolean; presenceState: string }> };
    expect(parsed.agents.map((a) => a.presenceState)).toEqual(["unavailable", "unavailable"]);
    expect(parsed.agents.map((a) => a.waiting)).toEqual([false, false]);
  });

  const agent = (id: string, name: string, extra: Record<string, unknown> = {}) => ({ id, name, role: "engineer", status: "active", ...extra });
  const baseAgents = [agent("agent-a", "Agent A"), agent("agent-b", "Agent B")];

  interface WaitingCase {
    label: string;
    agents: Array<Record<string, unknown> & { id: string; name: string }>;
    rows: () => PresenceRow[];
    withoutAll: { rows: string[]; marked: string[]; ids: string[]; waiting: boolean[] };
    withAll: { rows: string[]; marked: string[]; ids: string[]; waiting: boolean[] };
    shows?: { name: string; text: string };
    absent?: string[];
  }

  const cases: WaitingCase[] = [
    {
      label: "a fresh waiter with no task is marked, leads and shows waiting",
      agents: baseAgents,
      rows: () => [beat("agent-a", 0.5), beat("agent-b", 0.5, { activity: "waiting" })],
      withoutAll: { rows: ["Agent B", "Agent A"], marked: ["Agent B"], ids: ["agent-b", "agent-a"], waiting: [true, false] },
      withAll: { rows: ["Agent B", "Agent A"], marked: ["Agent B"], ids: ["agent-b", "agent-a"], waiting: [true, false] },
      shows: { name: "Agent B", text: "waiting" },
    },
    {
      label: "a fresh waiter whose heartbeat is idle is marked and leads",
      agents: baseAgents,
      rows: () => [beat("agent-a", 0.5), beat("agent-b", 5, { activity: "waiting" })],
      withoutAll: { rows: ["Agent B", "Agent A"], marked: ["Agent B"], ids: ["agent-b", "agent-a"], waiting: [true, false] },
      withAll: { rows: ["Agent B", "Agent A"], marked: ["Agent B"], ids: ["agent-b", "agent-a"], waiting: [true, false] },
    },
    {
      label: "a fresh waiter whose heartbeat is old but inside the offline threshold is marked and leads",
      agents: baseAgents,
      rows: () => [beat("agent-a", 0.5), beat("agent-b", 9, { activity: "waiting", activityUpdatedAt: Date.now() })],
      withoutAll: { rows: ["Agent B", "Agent A"], marked: ["Agent B"], ids: ["agent-b", "agent-a"], waiting: [true, false] },
      withAll: { rows: ["Agent B", "Agent A"], marked: ["Agent B"], ids: ["agent-b", "agent-a"], waiting: [true, false] },
    },
    {
      label: "a stale waiting activity with a current heartbeat is not marked and reads was: waiting",
      agents: baseAgents,
      rows: () => [beat("agent-a", 0.5), beat("agent-b", 0.5, { activity: "waiting", activityUpdatedAt: Date.now() - 20 * 60_000 })],
      withoutAll: { rows: ["Agent A", "Agent B"], marked: [], ids: ["agent-a", "agent-b"], waiting: [false, false] },
      withAll: { rows: ["Agent A", "Agent B"], marked: [], ids: ["agent-a", "agent-b"], waiting: [false, false] },
      shows: { name: "Agent B", text: "was: waiting" },
    },
    {
      label: "an agent with a different fresh activity whose task text is waiting is not marked and is not promoted",
      agents: baseAgents,
      rows: () => [beat("agent-a", 0.5), beat("agent-b", 0.5, { activity: "coding", currentTask: "waiting" })],
      withoutAll: { rows: ["Agent A", "Agent B"], marked: [], ids: ["agent-a", "agent-b"], waiting: [false, false] },
      withAll: { rows: ["Agent A", "Agent B"], marked: [], ids: ["agent-a", "agent-b"], waiting: [false, false] },
    },
    {
      label: "a fresh activity that only begins with waiting is not marked",
      agents: baseAgents,
      rows: () => [beat("agent-a", 0.5), beat("agent-b", 0.5, { activity: "waiting-review" })],
      withoutAll: { rows: ["Agent A", "Agent B"], marked: [], ids: ["agent-a", "agent-b"], waiting: [false, false] },
      withAll: { rows: ["Agent A", "Agent B"], marked: [], ids: ["agent-a", "agent-b"], waiting: [false, false] },
    },
    {
      label: "a Presence record for an id absent from the Agent list adds no row",
      agents: baseAgents,
      rows: () => [beat("agent-a", 0.5), waiting("agent-x", "task x")],
      withoutAll: { rows: ["Agent A", "Agent B"], marked: [], ids: ["agent-a", "agent-b"], waiting: [false, false] },
      withAll: { rows: ["Agent A", "Agent B"], marked: [], ids: ["agent-a", "agent-b"], waiting: [false, false] },
      absent: ["agent-x", "task x"],
    },
    {
      label: "a human and a deactivated waiter are absent without --all and present and marked with it",
      agents: [agent("agent-a", "Agent A"), agent("agent-h", "Agent H", { kind: "human" }), agent("agent-d", "Agent D", { status: "deactivated" })],
      rows: () => [waiting("agent-h", "human task"), waiting("agent-d", "inactive task")],
      withoutAll: { rows: ["Agent A"], marked: [], ids: ["agent-a"], waiting: [false] },
      withAll: { rows: ["Agent H", "Agent D", "Agent A"], marked: ["Agent H", "Agent D"], ids: ["agent-h", "agent-d", "agent-a"], waiting: [true, true, false] },
    },
  ];

  test.each(cases.map((c) => [c.label, c] as const))("the waiting predicate: %s", async (_label, c) => {
    for (const showAll of [false, true]) {
      const expected = showAll ? c.withAll : c.withoutAll;
      const opts = showAll ? { agents: c.agents, all: true } : { agents: c.agents };

      const plain = await status(presenceRoute(c.rows()), opts);
      expect(markedNames(plain)).toEqual(expected.marked);
      expect(rowNames(plain)).toEqual(expected.rows);
      if (c.shows) expect(lineOf(plain, c.shows.name)).toContain(c.shows.text);

      const coloured = await status(presenceRoute(c.rows()), { ...opts, noColor: false });
      expect(markedNames(coloured)).toEqual(expected.marked);
      expect(rowNames(coloured)).toEqual(expected.rows);
      if (c.shows) expect(lineOf(coloured, c.shows.name)).toContain(c.shows.text);
      for (const name of expected.marked) {
        expect(lineOf(plain, name).startsWith("WAITING ")).toBe(true);
        expect(lineOf(coloured, name).startsWith("\x1b[35m◆\x1b[0m ")).toBe(true);
      }

      const rawJson = await status(presenceRoute(c.rows()), { ...opts, json: true });
      const parsed = jsonOut(rawJson) as { agents: Array<{ id: string; name: string; waiting: boolean; doing: string | null }> };
      expect(parsed.agents.map((a) => a.id)).toEqual(expected.ids);
      expect(parsed.agents.map((a) => a.waiting)).toEqual(expected.waiting);
      if (c.shows) expect(parsed.agents.find((a) => a.name === c.shows!.name)?.doing).toBe(c.shows.text);

      for (const word of c.absent ?? []) {
        expect(plain).not.toContain(word);
        expect(coloured).not.toContain(word);
        expect(rawJson).not.toContain(word);
      }
    }
  });
});
