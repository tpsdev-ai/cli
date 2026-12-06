// pollOnce must refuse an invalid agentId before it reads GitHub, changes
// state, sends or publishes (cli#1131). Each refusal case compares a JSON
// snapshot of the whole state (state.lastPollAt and every instance, including
// its history) taken before the call with the state after it, and these
// effects are recorded in one ordered log (mail removed by gcMessages is not):
//   gh:<endpoint>        a GitHub API read through the injected runner
//   state.set:<key>      a new key written into state.instances
//   inst.set:<prop>      a property written on an already-tracked instance
//   send:<to>            the injected mail sender invoked
//   publish:<key>        the Flair publisher invoked
//   mailfail:<text>      sendMail's catch swallowed an error (console.error)
//   THROW:<text>         pollOnce threw (the refusal)
import { afterEach, describe, expect, spyOn, mock, test } from "bun:test";
import {
  defaultMailSender,
  pollOnce,
  startPollLoop,
  type MailSender,
  type PrInstance,
  type PulseConfig,
  type PulseState,
  type SyncRunner,
} from "../src/commands/pulse.js";

afterEach(() => {
  mock.restore();
});

function config(agentId: unknown, reviewers: string[]): PulseConfig {
  return {
    repos: ["example/repo"],
    reviewers,
    ghAgent: "github-agent",
    author: "author",
    mergeAuthority: "merger",
    pollIntervalMs: 1000,
    remindAfterMs: 1000,
    pruneAfterDays: 7,
    agentId,
  } as unknown as PulseConfig;
}

const PR = {
  number: 7,
  title: "a pull request",
  created_at: new Date().toISOString(),
  state: "open",
  merged_at: null,
  user: { login: "author" },
  requested_reviewers: [],
  head: { sha: "abc123" },
};

function harness(tracked: boolean) {
  const effects: string[] = [];
  const runner: SyncRunner = ((_cmd: string, args: string[]) => {
    const endpoint = args[2];
    effects.push(`gh:${endpoint}`);
    let body: unknown = [];
    if (endpoint.startsWith("repos/example/repo/pulls?")) body = [PR];
    else if (endpoint.endsWith("/reviews")) body = [];
    else if (endpoint.includes("/commits/")) body = { state: "pending" };
    return { status: 0, stdout: JSON.stringify(body), stderr: "" } as never;
  }) as SyncRunner;
  const sender: MailSender = (to) => {
    effects.push(`send:${to}`);
  };
  const publisher = async (key: string) => {
    effects.push(`publish:${key}`);
  };
  const instances: Record<string, PrInstance> = {};
  if (tracked) {
    const inst = {
      state: "opened",
      prNumber: 7,
      repo: "example/repo",
      title: "old title",
      author: "author",
      reviewers: [],
      lastTransitionAt: new Date(0).toISOString(),
      reminderSentAt: null,
      reviewRequestedAt: new Date(0).toISOString(),
      mergeReadyNotifiedAt: false,
      history: [],
    } as unknown as PrInstance;
    instances["pr:example/repo#7"] = new Proxy(inst, {
      set(t, p, v) {
        effects.push(`inst.set:${String(p)}`);
        (t as Record<string | symbol, unknown>)[p] = v;
        return true;
      },
    });
  }
  const state: PulseState = {
    version: 1,
    lastPollAt: "",
    instances: new Proxy(instances, {
      set(t, p, v) {
        effects.push(`state.set:${String(p)}`);
        (t as Record<string | symbol, unknown>)[p] = v;
        return true;
      },
    }),
  };
  spyOn(console, "log").mockImplementation(() => {});
  spyOn(console, "warn").mockImplementation(() => {});
  spyOn(console, "error").mockImplementation((...a: unknown[]) => {
    effects.push(`mailfail:${String(a[0]).slice(0, 70)}`);
  });
  return { effects, runner, sender, publisher, state, stateAtStart: JSON.stringify(state) };
}

function run(cfg: PulseConfig, h: ReturnType<typeof harness>, sender: MailSender) {
  let threw = false;
  try {
    pollOnce(cfg, h.state, h.runner, sender, h.publisher);
  } catch (e) {
    threw = true;
    h.effects.push(`THROW:${(e as Error).message.slice(0, 70)}`);
  }
  return threw;
}

function report(name: string, effects: string[]) {
  process.stdout.write(`EFFECTS [${name}]\n${effects.map((e, i) => `  ${i + 1}. ${e}`).join("\n")}\n`);
}

function refusalMessage(effects: string[]) {
  return effects.find((e) => e.startsWith("THROW:"))?.slice("THROW:".length) ?? "";
}

function beforeRefusal(effects: string[]) {
  const i = effects.findIndex((e) => e.startsWith("THROW:"));
  return i === -1 ? effects : effects.slice(0, i);
}

describe("pollOnce refuses an invalid agentId before any GitHub read, state change, send or publish", () => {
  for (const agentId of ["flint.ops", "a--b", ""]) {
    test(`injected sender, new PR, one reviewer, agentId ${JSON.stringify(agentId)}`, () => {
      const h = harness(false);
      const threw = run(config(agentId, ["reviewer-a"]), h, h.sender);
      report(`new PR, reviewer, agentId=${JSON.stringify(agentId)}`, h.effects);
      expect(threw).toBe(true);
      expect(refusalMessage(h.effects)).toStartWith("pulse: invalid agentId (signing agent)");
      expect(JSON.stringify(h.state)).toBe(h.stateAtStart);
      expect(beforeRefusal(h.effects)).toEqual([]);
    });
  }

  test("injected sender, new PR, no reviewers, agentId \"flint.ops\"", () => {
    const h = harness(false);
    const threw = run(config("flint.ops", []), h, h.sender);
    report("new PR, no reviewers", h.effects);
    expect(threw).toBe(true);
    expect(refusalMessage(h.effects)).toStartWith("pulse: invalid agentId (signing agent)");
    expect(JSON.stringify(h.state)).toBe(h.stateAtStart);
    expect(beforeRefusal(h.effects)).toEqual([]);
  });

  test("injected sender, already-tracked PR, agentId \"flint.ops\"", () => {
    const h = harness(true);
    const threw = run(config("flint.ops", ["reviewer-a"]), h, h.sender);
    report("tracked PR", h.effects);
    expect(threw).toBe(true);
    expect(refusalMessage(h.effects)).toStartWith("pulse: invalid agentId (signing agent)");
    expect(JSON.stringify(h.state)).toBe(h.stateAtStart);
    expect(beforeRefusal(h.effects)).toEqual([]);
  });

  test("CONTROL: defaultMailSender refuses before any GitHub read, state change, send or publish", () => {
    const h = harness(false);
    const threw = run(config("flint.ops", ["reviewer-a"]), h, defaultMailSender);
    report("defaultMailSender", h.effects);
    expect(threw).toBe(true);
    expect(refusalMessage(h.effects)).toStartWith("pulse: invalid agentId (signing agent)");
    expect(JSON.stringify(h.state)).toBe(h.stateAtStart);
    expect(beforeRefusal(h.effects)).toEqual([]);
  });

  test("CONTROL: startPollLoop (the CLI path, dry-run sender) refuses before any poll", async () => {
    const h = harness(false);
    let rejected = "";
    await startPollLoop(config("flint.ops", ["reviewer-a"]), h.state, {
      dryRun: true,
      runner: h.runner,
      setIntervalFn: (() => 0) as never,
      clearIntervalFn: (() => {}) as never,
    }).catch((e: Error) => {
      rejected = e.message;
    });
    report("startPollLoop dry-run", [...h.effects, `REJECT:${rejected.slice(0, 70)}`]);
    expect(rejected).toStartWith("pulse: invalid agentId (signing agent)");
    expect(JSON.stringify(h.state)).toBe(h.stateAtStart);
    expect(h.effects).toEqual([]);
  });
});
