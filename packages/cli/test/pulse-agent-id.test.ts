import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import * as ed from "@noble/ed25519";
import { verifyEnvelope } from "@tpsdev-ai/agent";
import { createMailVerifyClient } from "../src/utils/mail-verify.js";
import { installStubFlairFetch, pubkeyFromSeed } from "./helpers/stub-flair.js";
import {
  checkReminders,
  defaultMailSender,
  handleTransition,
  loadConfig,
  makeFlairPublisher,
  pollOnce,
  startPollLoop,
  type PrInstance,
  type PulseConfig,
  type PulseState,
} from "../src/commands/pulse.js";

function makeConfig(overrides: Partial<PulseConfig> = {}): PulseConfig {
  return {
    repos: ["example/repo"],
    reviewers: [],
    ghAgent: "github-agent",
    author: "author",
    mergeAuthority: "merger",
    pollIntervalMs: 1000,
    remindAfterMs: 1000,
    pruneAfterDays: 7,
    flairUrl: "http://flair.test",
    ...overrides,
  };
}

function makeInstance(): PrInstance {
  return {
    state: "reviewing",
    prNumber: 42,
    repo: "example/repo",
    title: "Agent id test",
    history: [],
  } as unknown as PrInstance;
}

function emptyState(): PulseState {
  return { version: 1, lastPollAt: "", instances: {} };
}

let root: string;
let saved: Record<string, string | undefined>;
let keyDir: string;
let mailDir: string;

beforeEach(() => {
  saved = Object.fromEntries(["HOME", "TPS_MAIL_DIR", "TPS_TEST_KEYS_DIR"].map((k) => [k, process.env[k]]));
  root = mkdtempSync(join(tmpdir(), "pulse-agent-id-"));
  keyDir = join(root, "keys");
  mailDir = join(root, "mail");
  mkdirSync(keyDir);
  process.env.HOME = root;
  process.env.TPS_MAIL_DIR = mailDir;
  process.env.TPS_TEST_KEYS_DIR = keyDir;
});

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(root, { recursive: true, force: true });
});

function writeKey(agentId: string, byte: number): Buffer {
  const seed = Buffer.alloc(32, byte);
  writeFileSync(join(keyDir, `${agentId}.key`), seed);
  return seed;
}

function sentEnvelopes(to: string): Array<Record<string, unknown>> {
  const dir = join(mailDir, to, "new");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .map((f) => JSON.parse(JSON.parse(readFileSync(join(dir, f), "utf8")).body));
}

async function verify(agentId: string, envelope: Record<string, unknown>, seed: Buffer) {
  return verifyEnvelope(
    envelope,
    await createMailVerifyClient(agentId, { flairUrl: "http://flair.test", flairKeyPath: join(keyDir, `${agentId}.key`) }),
  );
}

/**
 * Run startPollLoop's identity preflight against the shared stub Flair, which
 * verifies each caller's signature and records the verified (path, caller)
 * pairs it served.
 */
async function identityPreflight(config: PulseConfig, agentId: string, seed: Buffer) {
  const verified: Array<[string, string]> = [];
  const stub = installStubFlairFetch({ [agentId]: seed }, (_req, url, caller) => {
    verified.push([url.pathname, caller]);
    return undefined;
  });
  const state = emptyState();
  const callbacks: Array<() => void> = [];
  let polls = 0;
  const sigintBefore = process.listeners("SIGINT");
  const sigtermBefore = process.listeners("SIGTERM");
  try {
    const running = startPollLoop(config, state, {
      runner: () => { polls++; return { status: 0, stdout: "[]", stderr: "" } as never; },
      setIntervalFn: ((fn: () => void) => { callbacks.push(fn); return callbacks.length; }) as typeof setInterval,
      clearIntervalFn: (() => {}) as typeof clearInterval,
    });
    for (let i = 0; i < 20 && callbacks.length === 0; i++) await Promise.resolve();
    expect(callbacks.length).toBeGreaterThan(0);
    process.emit("SIGTERM");
    await running;
  } finally {
    stub.stop();
    for (const listener of process.listeners("SIGINT")) {
      if (!sigintBefore.includes(listener)) process.removeListener("SIGINT", listener);
    }
    for (const listener of process.listeners("SIGTERM")) {
      if (!sigtermBefore.includes(listener)) process.removeListener("SIGTERM", listener);
    }
  }
  return { verified, state, polls };
}

describe("pulse signing principal from config", () => {
  test("no agentId uses pulse for the key lookup, identity check and sender", async () => {
    const seed = writeKey("pulse", 0x61);
    const config = makeConfig();

    handleTransition("pr:example/repo#42", makeInstance(), "approved", config, defaultMailSender);
    const envelopes = sentEnvelopes("merger");
    expect(envelopes[0]?.from).toBe("pulse");
    expect(envelopes).toHaveLength(1);
    const flair = installStubFlairFetch({ pulse: seed });
    try {
      expect(await verify("pulse", envelopes[0]!, seed)).toEqual({ ok: true });
    } finally {
      flair.stop();
    }

    const preflight = await identityPreflight(config, "pulse", seed);
    expect(preflight.verified).toContainEqual(["/Agent/pulse", "pulse"]);
    expect(preflight.verified.some(([path]) => path === "/Agent/flint")).toBe(false);
    expect(preflight.polls).toBe(1);
    expect(preflight.state.lastPollAt).not.toBe("");
  });

  test("pollOnce and checkReminders use the configured principal", async () => {
    const seed = writeKey("flint", 0x62);
    const config = makeConfig({ agentId: "flint" });

    let polls = 0;
    const state = emptyState();
    pollOnce(
      config,
      state,
      (() => { polls++; return { status: 0, stdout: "[]", stderr: "" } as never; }) as never,
      defaultMailSender,
    );
    expect(polls).toBe(1);
    expect(state.lastPollAt).not.toBe("");

    const now = new Date();
    const key = "pr:example/repo#42";
    state.instances[key] = {
      state: "reviewing",
      prNumber: 42,
      repo: "example/repo",
      title: "Agent id test",
      reviewRequestedAt: new Date(now.getTime() - 1500).toISOString(),
      history: [],
    } as unknown as PrInstance;
    checkReminders(state, config, defaultMailSender, { [key]: ["reviewer"] }, now);
    const reminders = sentEnvelopes("reviewer");
    expect(reminders).toHaveLength(1);
    expect(reminders[0]?.from).toBe("flint");
    const flair = installStubFlairFetch({ flint: seed });
    try {
      expect(await verify("flint", reminders[0]!, seed)).toEqual({ ok: true });
    } finally {
      flair.stop();
    }

    const preflight = await identityPreflight(config, "flint", seed);
    expect(preflight.polls).toBe(1);
    expect(preflight.state.lastPollAt).not.toBe("");
    expect(preflight.verified).toContainEqual(["/Agent/flint", "flint"]);
  });

  test("the production Flair publisher signs events and memory writes as flairAgentId, not the mail agentId", async () => {
    const mailSeed = writeKey("flint", 0x62);
    const flairSeed = writeKey("pulse-flair", 0x63);
    const verified: Array<[string, string]> = [];
    const stub = installStubFlairFetch({ flint: mailSeed, "pulse-flair": flairSeed }, (req, url, caller) => {
      if (
        (req.method === "POST" && url.pathname === "/OrgEvent/") ||
        (req.method === "PUT" && url.pathname.startsWith("/Memory/"))
      ) {
        verified.push([`${req.method} ${url.pathname}`, caller]);
      }
      return Response.json({ ok: true });
    });
    try {
      const config = makeConfig({
        agentId: "flint",
        flairAgentId: "pulse-flair",
        flairAgentKey: join(keyDir, "pulse-flair.key"),
      });
      const publisher = makeFlairPublisher(config);
      expect(publisher).toBeDefined();
      const instance = { ...makeInstance(), lastTransitionAt: new Date(0).toISOString() } as PrInstance;

      await publisher!("pr:example/repo#42", null, "reviewing", instance);

      expect(verified.map(([, caller]) => caller)).toEqual(["pulse-flair", "pulse-flair"]);
      expect(verified[0]?.[0]).toBe("POST /OrgEvent/");
      expect(verified[1]?.[0]).toMatch(/^PUT \/Memory\//);
      expect(verified.some(([, caller]) => caller === "flint")).toBe(false);
    } finally {
      stub.stop();
    }
  });

  test("loadConfig reads a valid agentId from disk and it drives the sender, reminders and identity check", async () => {
    const seed = writeKey("flint", 0x62);
    writeKey("pulse", 0x61);
    mkdirSync(join(root, ".tps", "pulse"), { recursive: true });
    writeFileSync(join(root, ".tps", "pulse", "config.json"), JSON.stringify(makeConfig({ agentId: "flint" })));

    const config = loadConfig();
    expect(config.agentId).toBe("flint");

    handleTransition("pr:example/repo#42", makeInstance(), "approved", config, defaultMailSender);
    const envelopes = sentEnvelopes("merger");
    expect(envelopes[0]?.from).toBe("flint");
    expect(envelopes).toHaveLength(1);
    const flair = installStubFlairFetch({ flint: seed });
    try {
      expect(await verify("flint", envelopes[0]!, seed)).toEqual({ ok: true });
    } finally {
      flair.stop();
    }
    expect(await verifyEnvelope(envelopes[0]!, { getAgent: async () => ({ publicKey: Buffer.from(ed.getPublicKey(Buffer.alloc(32, 0x61))) }) })).toMatchObject({ ok: false });

    let polls = 0;
    const state = emptyState();
    pollOnce(
      config,
      state,
      (() => { polls++; return { status: 0, stdout: "[]", stderr: "" } as never; }) as never,
      defaultMailSender,
    );
    expect(polls).toBe(1);
    expect(state.lastPollAt).not.toBe("");

    const now = new Date();
    const key = "pr:example/repo#42";
    state.instances[key] = {
      state: "reviewing",
      prNumber: 42,
      repo: "example/repo",
      title: "Agent id test",
      reviewRequestedAt: new Date(now.getTime() - 1500).toISOString(),
      history: [],
    } as unknown as PrInstance;
    checkReminders(state, config, defaultMailSender, { [key]: ["reviewer"] }, now);
    const reminders = sentEnvelopes("reviewer");
    expect(reminders).toHaveLength(1);
    expect(reminders[0]?.from).toBe("flint");

    const preflight = await identityPreflight(config, "flint", seed);
    expect(preflight.polls).toBe(1);
    expect(preflight.state.lastPollAt).not.toBe("");
    expect(preflight.verified).toContainEqual(["/Agent/flint", "flint"]);
  });

  for (const value of ["", 5] as const) {
    test(`agentId ${JSON.stringify(value)} refuses at startup, naming the field and file, and sends nothing`, async () => {
      mkdirSync(join(root, ".tps", "pulse"), { recursive: true });
      writeFileSync(join(root, ".tps", "pulse", "config.json"), JSON.stringify(makeConfig({ agentId: value as never })));

      expect(() => loadConfig()).toThrow(/agentId/);
      expect(() => loadConfig()).toThrow(/config\.json/);

      let calls = 0;
      await expect(
        startPollLoop(makeConfig({ agentId: value as never }), emptyState(), {
          runner: () => { calls++; throw new Error("must not poll"); },
          sender: () => { calls++; },
          publisher: async () => { calls++; },
          setIntervalFn: (() => { calls++; }) as typeof setInterval,
        }),
      ).rejects.toThrow(/agentId/);
      expect(calls).toBe(0);
      expect(existsSync(mailDir)).toBe(false);
      expect(existsSync(join(root, ".tps", "pulse", "state.json"))).toBe(false);
    });
  }
});

describe("configured agentId refusals", () => {
  const config = () => makeConfig({ agentId: "flint" });

  function start(): Promise<void> {
    return startPollLoop(config(), emptyState(), {
      runner: () => { throw new Error("must not poll"); },
      setIntervalFn: (() => { throw new Error("must not schedule"); }) as typeof setInterval,
    });
  }

  test("a missing flint key is refused by start, pollOnce, handleTransition and checkReminders with the default mail sender", async () => {
    writeKey("pulse", 0x61);
    const expected = /missing flint signing key.*tps agent create --id flint/;
    const state = emptyState();

    await expect(start()).rejects.toThrow(expected);
    expect(() => pollOnce(config(), state, (() => { throw new Error("must not poll"); }) as never, defaultMailSender)).toThrow(expected);
    expect(() => handleTransition("pr:example/repo#42", makeInstance(), "approved", config(), defaultMailSender)).toThrow(expected);
    expect(() => checkReminders(state, config(), defaultMailSender, {})).toThrow(expected);
  });

  test("an agentId the mail sender refuses (\"flint.ops\") is refused at startup, naming the file, the field and the allowed characters", async () => {
    mkdirSync(join(root, ".tps", "pulse"), { recursive: true });
    writeFileSync(join(root, ".tps", "pulse", "config.json"), JSON.stringify(makeConfig({ agentId: "flint.ops" })));

    expect(() => loadConfig()).toThrow(/invalid agentId.*flint\.ops.*config\.json.*ASCII letters, digits, underscores and hyphens/);

    let calls = 0;
    await expect(
      startPollLoop(makeConfig({ agentId: "flint.ops" }), emptyState(), {
        runner: () => { calls++; throw new Error("must not poll"); },
        sender: () => { calls++; },
        publisher: async () => { calls++; },
        setIntervalFn: (() => { calls++; }) as typeof setInterval,
      }),
    ).rejects.toThrow(/invalid agentId.*flint\.ops/);
    expect(calls).toBe(0);
    expect(existsSync(mailDir)).toBe(false);
  });

  test("an agentId with a doubled hyphen (\"a--b\") is refused at startup with the full rule", async () => {
    mkdirSync(join(root, ".tps", "pulse"), { recursive: true });
    writeFileSync(join(root, ".tps", "pulse", "config.json"), JSON.stringify(makeConfig({ agentId: "a--b" })));

    expect(() => loadConfig()).toThrow(/1-64 ASCII letters, digits, underscores and hyphens/);
    expect(() => loadConfig()).toThrow(/no hyphen first or last/);
    expect(() => loadConfig()).toThrow(/no two hyphens in a row/);

    let calls = 0;
    await expect(
      startPollLoop(makeConfig({ agentId: "a--b" }), emptyState(), {
        runner: () => { calls++; throw new Error("must not poll"); },
        sender: () => { calls++; },
        publisher: async () => { calls++; },
        setIntervalFn: (() => { calls++; }) as typeof setInterval,
      }),
    ).rejects.toThrow(/invalid agentId.*a--b/);
    expect(calls).toBe(0);
    expect(existsSync(mailDir)).toBe(false);
  });

  test("an agentId ending in a hyphen (\"flint-\") is refused at startup with the full rule", async () => {
    mkdirSync(join(root, ".tps", "pulse"), { recursive: true });
    writeFileSync(join(root, ".tps", "pulse", "config.json"), JSON.stringify(makeConfig({ agentId: "flint-" })));

    expect(() => loadConfig()).toThrow(/1-64 ASCII letters, digits, underscores and hyphens/);
    expect(() => loadConfig()).toThrow(/no hyphen first or last/);
    expect(() => loadConfig()).toThrow(/no two hyphens in a row/);

    let calls = 0;
    await expect(
      startPollLoop(makeConfig({ agentId: "flint-" }), emptyState(), {
        runner: () => { calls++; throw new Error("must not poll"); },
        sender: () => { calls++; },
        publisher: async () => { calls++; },
        setIntervalFn: (() => { calls++; }) as typeof setInterval,
      }),
    ).rejects.toThrow(/invalid agentId.*flint-/);
    expect(calls).toBe(0);
    expect(existsSync(mailDir)).toBe(false);
  });

  test("an agentId starting with a hyphen (\"-flint\") is refused at startup with the full rule", async () => {
    mkdirSync(join(root, ".tps", "pulse"), { recursive: true });
    writeFileSync(join(root, ".tps", "pulse", "config.json"), JSON.stringify(makeConfig({ agentId: "-flint" })));

    expect(() => loadConfig()).toThrow(/1-64 ASCII letters, digits, underscores and hyphens/);
    expect(() => loadConfig()).toThrow(/no hyphen first or last/);
    expect(() => loadConfig()).toThrow(/no two hyphens in a row/);

    let calls = 0;
    await expect(
      startPollLoop(makeConfig({ agentId: "-flint" }), emptyState(), {
        runner: () => { calls++; throw new Error("must not poll"); },
        sender: () => { calls++; },
        publisher: async () => { calls++; },
        setIntervalFn: (() => { calls++; }) as typeof setInterval,
      }),
    ).rejects.toThrow(/invalid agentId.*-flint/);
    expect(calls).toBe(0);
    expect(existsSync(mailDir)).toBe(false);
  });

  test("a 65-character agentId is refused at startup with the full rule", async () => {
    const agentId = "a".repeat(65);
    mkdirSync(join(root, ".tps", "pulse"), { recursive: true });
    writeFileSync(join(root, ".tps", "pulse", "config.json"), JSON.stringify(makeConfig({ agentId })));

    expect(() => loadConfig()).toThrow(/1-64 ASCII letters, digits, underscores and hyphens/);
    expect(() => loadConfig()).toThrow(/no hyphen first or last/);
    expect(() => loadConfig()).toThrow(/no two hyphens in a row/);

    let calls = 0;
    await expect(
      startPollLoop(makeConfig({ agentId }), emptyState(), {
        runner: () => { calls++; throw new Error("must not poll"); },
        sender: () => { calls++; },
        publisher: async () => { calls++; },
        setIntervalFn: (() => { calls++; }) as typeof setInterval,
      }),
    ).rejects.toThrow(/invalid agentId/);
    expect(calls).toBe(0);
    expect(existsSync(mailDir)).toBe(false);
  });

  test("an unregistered flint is refused as unknown_agent", async () => {
    writeKey("flint", 0x62);
    const flair = installStubFlairFetch({ pulse: Buffer.alloc(32, 0x61) });
    try {
      await expect(start()).rejects.toThrow(/unknown_agent.*--id flint/);
    } finally {
      flair.stop();
    }
  });

  test("a 404 principal record is refused as not registered", async () => {
    writeKey("flint", 0x62);
    const flair = installStubFlairFetch({ flint: Buffer.alloc(32, 0x62) }, (req, url) =>
      req.method === "GET" && url.pathname === "/Agent/flint" ? new Response("not found", { status: 404 }) : undefined,
    );
    try {
      await expect(start()).rejects.toThrow(/flint is not registered in Flair.*--id flint/);
    } finally {
      flair.stop();
    }
  });

  test("a flint key that does not match its Flair key is refused as invalid_signature", async () => {
    writeKey("flint", 0x62);
    const flair = installStubFlairFetch({ flint: Buffer.alloc(32, 0x63) });
    try {
      await expect(start()).rejects.toThrow(/invalid_signature.*--id flint/);
    } finally {
      flair.stop();
    }
  });

  test("a mismatched public key response is refused as a signing-key mismatch", async () => {
    writeKey("flint", 0x62);
    const flair = installStubFlairFetch({ flint: Buffer.alloc(32, 0x62) }, (req, url) =>
      req.method === "GET" && url.pathname === "/Agent/flint"
        ? Response.json({ id: "flint", name: "flint", publicKey: pubkeyFromSeed(Buffer.alloc(32, 0x63)).toString("base64") })
        : undefined,
    );
    try {
      await expect(start()).rejects.toThrow(/flint signing key does not match its Flair public key.*--id flint/);
    } finally {
      flair.stop();
    }
  });
});
