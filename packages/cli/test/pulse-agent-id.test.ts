import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import * as ed from "@noble/ed25519";
import { verifyEnvelope } from "@tpsdev-ai/agent";
import { createMailVerifyClient } from "../src/utils/mail-verify.js";
import { createPatchShared } from "./helpers/patch-shared.js";
import { startUnverifiedFetchFlair } from "./helpers/fetch-flair.js";
import {
  defaultMailSender,
  handleTransition,
  loadConfig,
  startPollLoop,
  type PrInstance,
  type PulseConfig,
  type PulseState,
} from "../src/commands/pulse.js";

const patchShared = createPatchShared();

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

/** Run startPollLoop's identity preflight, recording the URLs and Authorization headers it sends. */
async function identityPreflight(config: PulseConfig, agentId: string, seed: Buffer) {
  const urls: string[] = [];
  const auth: string[] = [];
  const restoreFetch = patchShared(globalThis, "fetch", (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? String(input) : input.url);
    urls.push(url.pathname);
    auth.push(String((init?.headers as Record<string, string> | undefined)?.Authorization));
    if (url.pathname === `/Agent/${agentId}`) {
      return Response.json({ id: agentId, name: agentId, publicKey: Buffer.from(ed.getPublicKey(seed)).toString("base64") });
    }
    return Response.json([]);
  }) as typeof fetch);
  const callbacks: Array<() => void> = [];
  try {
    const running = startPollLoop(config, emptyState(), {
      runner: () => ({ status: 0, stdout: "[]", stderr: "" }) as never,
      setIntervalFn: ((fn: () => void) => { callbacks.push(fn); return callbacks.length; }) as typeof setInterval,
      clearIntervalFn: (() => {}) as typeof clearInterval,
    });
    for (let i = 0; i < 20 && callbacks.length === 0; i++) await Promise.resolve();
    expect(callbacks.length).toBeGreaterThan(0);
    process.emit("SIGTERM");
    await running;
  } finally {
    restoreFetch();
  }
  return { urls, auth };
}

describe("pulse signing principal from config", () => {
  test("no agentId uses pulse for the key lookup, identity check and sender", async () => {
    const seed = writeKey("pulse", 0x61);
    const config = makeConfig();

    handleTransition("pr:example/repo#42", makeInstance(), "approved", config, defaultMailSender);
    const envelopes = sentEnvelopes("merger");
    expect(envelopes[0]?.from).toBe("pulse");
    expect(envelopes).toHaveLength(1);
    const flair = startUnverifiedFetchFlair({ pulse: seed });
    try {
      expect(await verify("pulse", envelopes[0]!, seed)).toEqual({ ok: true });
    } finally {
      flair.stop();
    }

    const { urls, auth } = await identityPreflight(config, "pulse", seed);
    expect(urls).toContain("/Agent/pulse");
    expect(auth.some((h) => h.startsWith("TPS-Ed25519 pulse:"))).toBe(true);
  });

  test("agentId flint drives the key lookup, identity check and sender, and verifies", async () => {
    const seed = writeKey("flint", 0x62);
    const config = makeConfig({ agentId: "flint" });

    handleTransition("pr:example/repo#42", makeInstance(), "approved", config, defaultMailSender);
    const envelopes = sentEnvelopes("merger");
    expect(envelopes[0]?.from).toBe("flint");
    expect(envelopes).toHaveLength(1);
    const flair = startUnverifiedFetchFlair({ flint: seed });
    try {
      expect(await verify("flint", envelopes[0]!, seed)).toEqual({ ok: true });
    } finally {
      flair.stop();
    }
    expect(await verifyEnvelope(envelopes[0]!, { getAgent: async () => ({ publicKey: Buffer.from(ed.getPublicKey(Buffer.alloc(32, 0x61))) }) })).toMatchObject({ ok: false });

    const { urls, auth } = await identityPreflight(config, "flint", seed);
    expect(urls).toContain("/Agent/flint");
    expect(urls).not.toContain("/Agent/pulse");
    expect(auth.some((h) => h.startsWith("TPS-Ed25519 flint:"))).toBe(true);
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
