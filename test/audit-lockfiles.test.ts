/**
 * test/audit-lockfiles.test.ts — the tracked-lockfile audit gate (cli#1118).
 *
 * Most cases run scripts/audit-lockfiles.mjs against a throwaway git fixture
 * root through TPS_AUDIT_ROOT, with a loopback registry serving the npm bulk
 * advisory endpoint. The `--ci` refusal cases do not use TPS_AUDIT_ROOT: they
 * run the gate in this repository or in a staged copy of it. The report-shim
 * cases replace the engine with a fake command and do not use the loopback
 * registry. The npm engine cases need a real npm; the Docker Integration image
 * ships none, so they skip there. The Unit & Integration lane sets
 * TPS_TEST_REQUIRE_NPM=1 and fails if npm is missing.
 */

import { afterAll, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseAuditExceptions } from "../scripts/lib/check-dep-ages-collect.mjs";
import { isValidRange, satisfies } from "../scripts/lib/audit-lockfiles-lib.mjs";

const REPO = fileURLToPath(new URL("..", import.meta.url));
const GATE = join(REPO, "scripts", "audit-lockfiles.mjs");
const BUN = process.execPath;
const NPM = Bun.which("npm");
const HAVE_NPM = NPM !== null;
if (!HAVE_NPM && process.env.TPS_TEST_REQUIRE_NPM === "1") {
  throw new Error("the Unit & Integration lane requires npm on PATH for the audit gate tests");
}
if (!HAVE_NPM) {
  console.log("audit-lockfiles npm cases: skipped — npm is not on PATH");
}
const npmIt = HAVE_NPM ? it : it.skip;
const T = 60_000;

/** A YYYY-MM-DD expiry a month past the test's UTC day, so fixtures do not lapse. */
function futureExpiry(days = 30) {
  return new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
}

const EXPIRES = futureExpiry();

const SCRATCH = mkdtempSync(join(tmpdir(), "audit-lockfiles-test-"));
const LIVE = [];

afterAll(() => {
  for (const server of LIVE.splice(0)) server.stop(true);
  rmSync(SCRATCH, { recursive: true, force: true });
});

function caseRoot(name) {
  return mkdtempSync(join(SCRATCH, `${name}-`));
}

function write(root, path, content) {
  const absolute = join(root, path);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, content);
}

function writeJson(root, path, value) {
  write(root, path, `${JSON.stringify(value, null, 2)}\n`);
}

function initRepo(root) {
  for (const args of [
    ["init", "-q"],
    ["config", "user.email", "test@example.invalid"],
    ["config", "user.name", "test"],
  ]) {
    const run = spawnSync("git", args, { cwd: root, encoding: "utf8" });
    if (run.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${run.stderr}`);
  }
}

function track(root, ...paths) {
  const run = spawnSync("git", ["add", "--", ...paths], { cwd: root, encoding: "utf8" });
  if (run.status !== 0) throw new Error(`git add failed: ${run.stderr}`);
}

function trackAll(root) {
  const run = spawnSync("git", ["add", "-A"], { cwd: root, encoding: "utf8" });
  if (run.status !== 0) throw new Error(`git add -A failed: ${run.stderr}`);
}

function writeExceptions(root, lines = []) {
  write(
    root,
    "docs/audit-exceptions.md",
    `# Audit exceptions\n\n## Exceptions\n\n${lines.length === 0 ? "" : `${lines.join("\n")}\n`}`,
  );
}

function packageJson(dependencies, dev = false) {
  return {
    name: "fixture",
    version: "1.0.0",
    ...(dev ? { devDependencies: dependencies } : { dependencies }),
  };
}

function npmFixture(name, { dependencies, dev = false, extras = {}, locals = [] } = {}) {
  const root = caseRoot(name);
  const packages = {
    "": {
      name: "fixture",
      version: "1.0.0",
      ...(dev ? { devDependencies: dependencies } : { dependencies }),
    },
  };
  for (const [packageName, version] of Object.entries(dependencies)) {
    packages[`node_modules/${packageName}`] = {
      version,
      resolved: `https://registry.npmjs.org/${packageName}/-/${packageName}-${version}.tgz`,
      integrity: "sha512-aaaa",
      ...(dev ? { dev: true } : {}),
    };
  }
  for (const [path, value] of Object.entries(extras)) packages[path] = value;
  for (const local of locals) packages[local.path] = local.value;
  writeJson(root, "plugins/x/package.json", packageJson(dependencies, dev));
  writeJson(root, "plugins/x/package-lock.json", {
    name: "fixture",
    version: "1.0.0",
    lockfileVersion: 3,
    requires: true,
    packages,
  });
  writeExceptions(root);
  initRepo(root);
  track(
    root,
    "plugins/x/package.json",
    "plugins/x/package-lock.json",
    "docs/audit-exceptions.md",
  );
  return root;
}

function bunLock({ dependencies }) {
  const packages = {};
  for (const [name, version] of Object.entries(dependencies)) {
    packages[name] = [`${name}@${version}`, "", {}, "sha512-aaaa"];
  }
  return {
    lockfileVersion: 1,
    configVersion: 0,
    workspaces: {
      "": { name: "fixture", version: "1.0.0", dependencies },
    },
    packages,
  };
}

function bunFixture(name, { dependencies, at = "plugins/x" } = {}) {
  const root = caseRoot(name);
  write(root, `${at}/package.json`, `${JSON.stringify(packageJson(dependencies), null, 2)}\n`);
  writeJson(root, `${at}/bun.lock`, bunLock({ dependencies }));
  writeExceptions(root);
  initRepo(root);
  track(root, `${at}/package.json`, `${at}/bun.lock`, "docs/audit-exceptions.md");
  return root;
}

/** A loopback registry: the npm bulk advisory endpoint, plus valid packuments. */
function startRegistry() {
  const advisories = new Map();
  const requests = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (request.method === "POST" && url.pathname === "/-/npm/v1/security/advisories/bulk") {
        const bytes = new Uint8Array(await request.arrayBuffer());
        const encoding = (request.headers.get("content-encoding") ?? "").toLowerCase();
        const text = new TextDecoder().decode(encoding.includes("gzip") ? Bun.gunzipSync(bytes) : bytes);
        let body;
        try {
          body = JSON.parse(text);
        } catch {
          return new Response("bad body", { status: 400 });
        }
        requests.push({ path: url.pathname, body });
        const out = {};
        for (const [name, versions] of Object.entries(body)) {
          if (!advisories.has(name) || !Array.isArray(versions)) continue;
          const matched = advisories
            .get(name)
            .filter((advisory) =>
              versions.some((version) => Bun.semver.satisfies(version, advisory.vulnerable_versions)),
            );
          if (matched.length > 0) out[name] = matched;
        }
        return Response.json(out);
      }
      if (request.method === "GET") {
        const name = decodeURIComponent(url.pathname.slice(1));
        return Response.json({ name, "dist-tags": {}, versions: {} });
      }
      return new Response("not found", { status: 404 });
    },
  });
  LIVE.push(server);
  return {
    registry: `http://127.0.0.1:${server.port}`,
    requests,
    set(name, ghsa, range, severity = "high") {
      advisories.set(name, [
        {
          id: 1,
          url: `https://github.com/advisories/${ghsa}`,
          title: `${name} test advisory`,
          severity,
          vulnerable_versions: range,
          cwe: [],
          cvss: { score: 0, vectorString: "" },
        },
      ]);
    },
    clear() {
      advisories.clear();
      requests.length = 0;
    },
  };
}

const REGISTRY = startRegistry();

async function runGate(root, { args = [], env = {}, registry = REGISTRY.registry, path } = {}) {
  const proc = Bun.spawn([BUN, GATE, ...args], {
    cwd: root,
    env: {
      PATH: path ?? process.env.PATH ?? "",
      HOME: process.env.HOME ?? root,
      TMPDIR: process.env.TMPDIR ?? tmpdir(),
      TPS_AUDIT_ROOT: root,
      TPS_AUDIT_REGISTRY: registry,
      ...env,
    },
    stdout: "pipe",
    stderr: "pipe",
    timeout: T,
  });
  const [stdout, stderr, exit] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exit, stdout, stderr, output: stdout + stderr };
}

/** Run a copied gate script with --ci; ROOT is the script's parent repository. */
async function runCi(root, { env = {} } = {}) {
  const proc = Bun.spawn([BUN, join(root, "scripts", "audit-lockfiles.mjs"), "--ci"], {
    cwd: root,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? root,
      TMPDIR: process.env.TMPDIR ?? tmpdir(),
      ...env,
    },
    stdout: "pipe",
    stderr: "pipe",
    timeout: T,
  });
  const [stdout, stderr, exit] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exit, stdout, stderr, output: stdout + stderr };
}

/** Stage a minimal repository with a copy of the gate and its imports. */
function stageCiRepo() {
  const root = caseRoot("ci");
  for (const path of [
    "scripts/audit-lockfiles.mjs",
    "scripts/lib/audit-lockfiles-lib.mjs",
    "scripts/lib/check-dep-ages-collect.mjs",
  ]) {
    write(root, path, readFileSync(join(REPO, path), "utf8"));
  }
  return root;
}

function fakeCommandBin(name, body) {
  const bin = caseRoot(`bin-${name}`);
  const path = join(bin, name);
  writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  chmodSync(path, 0o755);
  return bin;
}

describe("the exceptions parser's documented rules", () => {
  const NOW = Date.parse("2026-12-15T12:00:00Z");

  it("splits a scoped name from its version", () => {
    const { entries, errors } = parseAuditExceptions(
      "## Exceptions\n\n- plugins/x/package-lock.json @scope/pkg@1.0.0 GHSA-aaaa-bbbb-cccc | expires:2027-01-31 | reason: tracked\n",
      NOW,
    );
    expect(errors).toEqual([]);
    const entry = entries.get("plugins/x/package-lock.json @scope/pkg@1.0.0");
    expect(entry?.name).toBe("@scope/pkg");
    expect(entry?.version).toBe("1.0.0");
  });

  it("accepts an expiry through the end of its UTC day and refuses the next day", () => {
    const line =
      "plugins/x/package-lock.json pkg@1.2.3 GHSA-aaaa-bbbb-cccc | expires:2026-12-31 | reason: tracked";
    const lastMoment = parseAuditExceptions(
      `## Exceptions\n\n- ${line}\n`,
      Date.parse("2026-12-31T23:59:59Z"),
    );
    expect(lastMoment.errors).toEqual([]);
    const nextDay = parseAuditExceptions(
      `## Exceptions\n\n- ${line}\n`,
      Date.parse("2027-01-01T00:00:00Z"),
    );
    expect(nextDay.errors[0]?.message).toBe("exception expired on 2026-12-31");
  });

  it("refuses an impossible calendar date", () => {
    const { errors } = parseAuditExceptions(
      "## Exceptions\n\n- plugins/x/package-lock.json pkg@1.2.3 GHSA-aaaa-bbbb-cccc | expires:2026-02-30 | reason: tracked\n",
      NOW,
    );
    expect(errors[0]?.message).toBe("invalid expiry date: 2026-02-30");
  });

  it("refuses a document with no Exceptions heading", () => {
    const { errors } = parseAuditExceptions("# Audit exceptions\n\nnothing here\n", NOW);
    expect(errors[0]?.message).toContain("no `## Exceptions` heading");
  });
});

describe("the range helpers", () => {
  it("satisfies refuses a loose prerelease and an unparseable range, and matches a strict range", () => {
    expect(satisfies("8.21.3", ">=1.2.3-01")).toBe(false);
    expect(satisfies("8.21.3", "not-a-range")).toBe(false);
    expect(satisfies("8.21.3", ">=8.0.0 <8.23.0")).toBe(true);
  });

  it("isValidRange refuses partial and wildcard comparators", () => {
    for (const range of ["1.2", ">=8.0", "*", "8.x"]) {
      expect(isValidRange(range), range).toBe(false);
    }
  });

  it("refuses a hyphen range combined with another comparator in the same alternative", () => {
    expect(isValidRange("1.2.3 - 2.3.4 >=1.0.0")).toBe(false);
    expect(satisfies("1.5.0", "1.2.3 - 2.3.4 >=1.0.0")).toBe(false);
    expect(isValidRange(">=1.0.0 1.2.3 - 2.3.4")).toBe(false);
    expect(satisfies("1.5.0", ">=1.0.0 1.2.3 - 2.3.4")).toBe(false);
    expect(isValidRange("1.2.3 - 2.3.4")).toBe(true);
    expect(isValidRange("1.2.3 - 2.3.4 || >=3.0.0")).toBe(true);
  });
});

describe("the gate on a bun.lock", () => {
  it("exits 0 for a clean lock", async () => {
    const root = bunFixture("bun-clean", { dependencies: { ws: "8.23.0" } });
    const result = await runGate(root);
    expect(result.exit, result.output).toBe(0);
  }, T);

  it("exits 1 and names the copy when the lock resolves a vulnerable version", async () => {
    REGISTRY.clear();
    REGISTRY.set("ws", "GHSA-37g9-w4hg-h9qr", ">=8.0.0 <8.23.0");
    const root = bunFixture("bun-vulnerable", { dependencies: { ws: "8.21.3" } });
    const result = await runGate(root);
    expect(result.exit, result.output).toBe(1);
    expect(result.output).toContain("plugins/x/bun.lock");
    expect(result.output).toContain("ws@8.21.3");
    expect(result.output).toContain("GHSA-37g9-w4hg-h9qr");
  }, T);

  it("exits 1 for an uncovered low-severity advisory", async () => {
    REGISTRY.clear();
    REGISTRY.set("ws", "GHSA-37g9-w4hg-h9qr", ">=8.0.0 <8.23.0", "low");
    const root = bunFixture("bun-low-severity", { dependencies: { ws: "8.21.3" } });
    const result = await runGate(root);
    expect(result.exit, result.output).toBe(1);
    expect(result.output).toContain("ws@8.21.3");
  }, T);

  it("audits a nested bun.lock from a copy, not as the workspace root", async () => {
    REGISTRY.clear();
    REGISTRY.set("ws", "GHSA-37g9-w4hg-h9qr", ">=8.0.0 <8.23.0");
    const root = caseRoot("bun-nested");
    const rootPackage = packageJson({ ws: "8.23.0" });
    rootPackage.workspaces = ["packages/*"];
    write(root, "package.json", `${JSON.stringify(rootPackage, null, 2)}\n`);
    const rootLock = bunLock({ dependencies: { ws: "8.23.0" } });
    rootLock.workspaces["packages/agent"] = {
      name: "agent-fixture",
      version: "1.0.0",
      dependencies: { ws: "8.21.3" },
    };
    rootLock.packages["agent-fixture"] = ["agent-fixture@workspace:packages/agent"];
    writeJson(root, "bun.lock", rootLock);
    write(root, "packages/agent/package.json", `${JSON.stringify({ ...packageJson({ ws: "8.21.3" }), name: "agent-fixture" }, null, 2)}\n`);
    writeJson(root, "packages/agent/bun.lock", bunLock({ dependencies: { ws: "8.21.3" } }));
    writeExceptions(root);
    initRepo(root);
    track(
      root,
      "package.json",
      "bun.lock",
      "packages/agent/package.json",
      "packages/agent/bun.lock",
      "docs/audit-exceptions.md",
    );
    const result = await runGate(root);
    expect(result.exit, result.output).toBe(1);
    expect(result.output).toContain("packages/agent/bun.lock");
    expect(result.output).toContain("ws@8.21.3");
  }, T);

  it("refuses a record shape the collector cannot read", async () => {
    const root = caseRoot("bun-bad-record");
    write(root, "plugins/x/package.json", `${JSON.stringify(packageJson({ ws: "8.21.3" }), null, 2)}\n`);
    writeJson(root, "plugins/x/bun.lock", {
      lockfileVersion: 1,
      configVersion: 0,
      workspaces: { "": { name: "fixture", version: "1.0.0" } },
      packages: { ws: "not-a-tuple" },
    });
    writeExceptions(root);
    initRepo(root);
    track(root, "plugins/x/package.json", "plugins/x/bun.lock", "docs/audit-exceptions.md");
    const result = await runGate(root);
    expect(result.exit, result.output).toBe(2);
    expect(result.output).toContain("not a package tuple");
  }, T);

  it("refuses a lock with no registry copies and prints the local records", async () => {
    const root = caseRoot("bun-no-copies");
    write(root, "plugins/x/package.json", `${JSON.stringify(packageJson({}), null, 2)}\n`);
    writeJson(root, "plugins/x/bun.lock", {
      lockfileVersion: 1,
      configVersion: 0,
      workspaces: { "": { name: "fixture", version: "1.0.0" } },
      packages: { local: ["local@workspace:packages/local"] },
    });
    writeExceptions(root);
    initRepo(root);
    track(root, "plugins/x/package.json", "plugins/x/bun.lock", "docs/audit-exceptions.md");
    const result = await runGate(root);
    expect(result.exit, result.output).toBe(2);
    expect(result.output).toContain("local local");
    expect(result.output).toContain("no registry copies");
  }, T);

  it("refuses an advisory whose range matches no locked copy", async () => {
    const root = bunFixture("bun-unmatched-range", { dependencies: { ws: "8.21.3" } });
    const result = await runWithBunReport(root, {
      ws: [
        {
          url: "https://github.com/advisories/GHSA-37g9-w4hg-h9qr",
          vulnerable_versions: "^9.0.0",
        },
      ],
    });
    expect(result.exit, result.output).toBe(2);
    expect(result.output).toContain("matches no locked copy");
  }, T);

  it("refuses an advisory whose range is unparseable", async () => {
    const root = bunFixture("bun-bad-range", { dependencies: { ws: "8.21.3" } });
    const result = await runWithBunReport(root, {
      ws: [
        {
          url: "https://github.com/advisories/GHSA-37g9-w4hg-h9qr",
          vulnerable_versions: "not-a-range",
        },
      ],
    });
    expect(result.exit, result.output).toBe(2);
    expect(result.output).toContain("unreadable range");
  }, T);

  it("refuses an advisory whose hyphen range is combined with another comparator", async () => {
    const root = bunFixture("bun-hyphen-combined-range", { dependencies: { ws: "8.21.3" } });
    const result = await runWithBunReport(root, {
      ws: [
        {
          url: "https://github.com/advisories/GHSA-37g9-w4hg-h9qr",
          vulnerable_versions: "1.2.3 - 2.3.4 >=1.0.0",
        },
      ],
    });
    expect(result.exit, result.output).toBe(2);
    expect(result.output).toContain("unreadable range");
  }, T);

  it("refuses an advisory range with a loose prerelease version", async () => {
    const root = bunFixture("bun-loose-prerelease-range", { dependencies: { ws: "8.21.3" } });
    const result = await runWithBunReport(root, {
      ws: [
        {
          url: "https://github.com/advisories/GHSA-37g9-w4hg-h9qr",
          vulnerable_versions: ">=1.2.3-01",
        },
      ],
    });
    expect(result.exit, result.output).toBe(2);
    expect(result.output).toContain("unreadable range");
  }, T);

  it("refuses a partial comparator range", async () => {
    const root = bunFixture("bun-partial-range", { dependencies: { ws: "8.21.3" } });
    const result = await runWithBunReport(root, {
      ws: [
        {
          url: "https://github.com/advisories/GHSA-37g9-w4hg-h9qr",
          vulnerable_versions: "1.2",
        },
      ],
    });
    expect(result.exit, result.output).toBe(2);
    expect(result.output).toContain("unreadable range");
  }, T);

  it("refuses a partial comparator range with an operator", async () => {
    const root = bunFixture("bun-partial-comparator-range", { dependencies: { ws: "8.21.3" } });
    const result = await runWithBunReport(root, {
      ws: [
        {
          url: "https://github.com/advisories/GHSA-37g9-w4hg-h9qr",
          vulnerable_versions: ">=8.0",
        },
      ],
    });
    expect(result.exit, result.output).toBe(2);
    expect(result.output).toContain("unreadable range");
  }, T);

  it("refuses a wildcard comparator range", async () => {
    const root = bunFixture("bun-wildcard-range", { dependencies: { ws: "8.21.3" } });
    const result = await runWithBunReport(root, {
      ws: [
        {
          url: "https://github.com/advisories/GHSA-37g9-w4hg-h9qr",
          vulnerable_versions: "*",
        },
      ],
    });
    expect(result.exit, result.output).toBe(2);
    expect(result.output).toContain("unreadable range");
  }, T);

  it("refuses an x-range comparator", async () => {
    const root = bunFixture("bun-x-range", { dependencies: { ws: "8.21.3" } });
    const result = await runWithBunReport(root, {
      ws: [
        {
          url: "https://github.com/advisories/GHSA-37g9-w4hg-h9qr",
          vulnerable_versions: "8.x",
        },
      ],
    });
    expect(result.exit, result.output).toBe(2);
    expect(result.output).toContain("unreadable range");
  }, T);

  it("refuses a record whose version is not strict semver", async () => {
    const root = caseRoot("bun-invalid-version");
    write(root, "plugins/x/package.json", `${JSON.stringify(packageJson({ x: "1.2.3" }), null, 2)}\n`);
    writeJson(root, "plugins/x/bun.lock", {
      lockfileVersion: 1,
      configVersion: 0,
      workspaces: { "": { name: "fixture", version: "1.0.0", dependencies: { x: "1.2.3" } } },
      packages: { x: ["x@1.2.3-.", "", {}, "sha512-aaaa"] },
    });
    writeExceptions(root);
    initRepo(root);
    track(root, "plugins/x/package.json", "plugins/x/bun.lock", "docs/audit-exceptions.md");
    const result = await runGate(root);
    expect(result.exit, result.output).toBe(2);
    expect(result.output).toContain("unreadable version: 1.2.3-.");
  }, T);

  it("keeps a prerelease plus build version in the finding", async () => {
    const root = bunFixture("bun-prerelease-build", { dependencies: { pkg: "1.2.3-rc.1+build.7" } });
    const result = await runWithBunReport(root, {
      pkg: [
        {
          url: "https://github.com/advisories/GHSA-37g9-w4hg-h9qr",
          vulnerable_versions: ">=1.2.3-rc.1 <2.0.0",
        },
      ],
    });
    expect(result.exit, result.output).toBe(1);
    expect(result.output).toContain("pkg@1.2.3-rc.1+build.7");
  }, T);

  it("exits 1 when a reported GHSA is not on the copy's exception line", async () => {
    const root = bunFixture("bun-partial-ghsa", { dependencies: { ws: "8.21.3" } });
    writeExceptions(root, [
      `- plugins/x/bun.lock ws@8.21.3 GHSA-37g9-w4hg-h9qr | expires:${EXPIRES} | reason: tracked`,
    ]);
    track(root, "docs/audit-exceptions.md");
    const result = await runWithBunReport(root, {
      ws: [
        {
          url: "https://github.com/advisories/GHSA-37g9-w4hg-h9qr",
          vulnerable_versions: ">=8.0.0 <8.23.0",
        },
        {
          url: "https://github.com/advisories/GHSA-aaaa-bbbb-cccc",
          vulnerable_versions: ">=8.0.0 <8.23.0",
        },
      ],
    });
    expect(result.exit, result.output).toBe(1);
    expect(result.output).toContain("plugins/x/bun.lock: ws@8.21.3 GHSA-aaaa-bbbb-cccc");
    expect(result.output).not.toContain("unused");
  }, T);

  it("runs the package's audit script through Bun and scans the tracked lockfile", async () => {
    REGISTRY.clear();
    const root = bunFixture("package-script-real", { dependencies: { ws: "8.23.0" } });
    const repoPackage = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8"));
    writeJson(root, "package.json", {
      name: "fixture",
      version: "1.0.0",
      scripts: { audit: repoPackage.scripts.audit },
    });
    for (const path of [
      "scripts/audit-lockfiles.mjs",
      "scripts/lib/audit-lockfiles-lib.mjs",
      "scripts/lib/check-dep-ages-collect.mjs",
    ]) {
      write(root, path, readFileSync(join(REPO, path), "utf8"));
    }
    const proc = Bun.spawn([BUN, "run", "audit"], {
      cwd: root,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: process.env.HOME ?? root,
        TMPDIR: process.env.TMPDIR ?? tmpdir(),
        TPS_AUDIT_REGISTRY: REGISTRY.registry,
      },
      stdout: "pipe",
      stderr: "pipe",
      timeout: T,
    });
    const [stdout, stderr, exit] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    const output = stdout + stderr;
    expect(exit, output).toBe(0);
    expect(output).toContain("Auditing plugins/x/bun.lock");
  }, T);
});

describe("the gate's discovery and read refusals", () => {
  it("refuses when git ls-files fails", async () => {
    const root = caseRoot("git-discovery-failure");
    writeExceptions(root);
    const result = await runGate(root);
    expect(result.exit, result.output).toBe(2);
    expect(result.output).toContain("audit-lockfiles: git ls-files exited");
  }, T);

  it("refuses a tracked lockfile that is missing from the working tree", async () => {
    const root = npmFixture("unreadable-tracked-lock", { dependencies: { ws: "8.21.3" } });
    rmSync(join(root, "plugins/x/package-lock.json"));
    const result = await runGate(root);
    expect(result.exit, result.output).toBe(2);
    expect(result.output).toContain("audit-lockfiles: cannot read plugins/x/package-lock.json");
    expect(result.output).toContain("): ENOENT");
  }, T);
});

describe("the gate on a package-lock.json", () => {
  npmIt("exits 1 for a vulnerable copy and 0 at the fixed version, naming the copy", async () => {
    REGISTRY.clear();
    REGISTRY.set("ws", "GHSA-37g9-w4hg-h9qr", ">=8.0.0 <8.23.0");
    const vulnerable = npmFixture("npm-vulnerable", { dependencies: { ws: "8.21.3" } });
    const red = await runGate(vulnerable);
    expect(red.exit, red.output).toBe(1);
    expect(red.output).toContain("plugins/x/package-lock.json");
    expect(red.output).toContain("ws@8.21.3");
    expect(red.output).toContain("GHSA-37g9-w4hg-h9qr");
    const clean = npmFixture("npm-clean", { dependencies: { ws: "8.23.0" } });
    const green = await runGate(clean);
    expect(green.exit, green.output).toBe(0);
  }, T);

  npmIt("an exception covers the copy and a line naming another lockfile is unused", async () => {
    REGISTRY.clear();
    REGISTRY.set("ws", "GHSA-37g9-w4hg-h9qr", ">=8.0.0 <8.23.0");
    const root = npmFixture("npm-exception", { dependencies: { ws: "8.21.3" } });
    writeExceptions(root, [
      `- plugins/x/package-lock.json ws@8.21.3 GHSA-37g9-w4hg-h9qr | expires:${EXPIRES} | reason: waiting for the update`,
    ]);
    track(root, "docs/audit-exceptions.md");
    const covered = await runGate(root);
    expect(covered.exit, covered.output).toBe(0);

    const other = npmFixture("npm-exception-other", { dependencies: { ws: "8.21.3" } });
    writeJson(other, "plugins/y/package.json", packageJson({ ws: "8.23.0" }));
    writeJson(other, "plugins/y/package-lock.json", {
      name: "fixture",
      version: "1.0.0",
      lockfileVersion: 3,
      requires: true,
      packages: {
        "": { name: "fixture", version: "1.0.0", dependencies: { ws: "8.23.0" } },
        "node_modules/ws": {
          version: "8.23.0",
          resolved: "https://registry.npmjs.org/ws/-/ws-8.23.0.tgz",
          integrity: "sha512-aaaa",
        },
      },
    });
    writeExceptions(other, [
      `- plugins/y/package-lock.json ws@8.21.3 GHSA-37g9-w4hg-h9qr | expires:${EXPIRES} | reason: wrong lockfile`,
    ]);
    initRepo(other);
    track(
      other,
      "plugins/x/package.json",
      "plugins/x/package-lock.json",
      "plugins/y/package.json",
      "plugins/y/package-lock.json",
      "docs/audit-exceptions.md",
    );
    const mixed = await runGate(other);
    expect(mixed.exit, mixed.output).toBe(2);
    expect(mixed.output).toContain("Uncovered advisories");
    expect(mixed.output).toContain("plugins/x/package-lock.json: ws@8.21.3");
    expect(mixed.output).toContain("unused");
  }, T);

  npmIt("refuses an expired entry, an entry with no reason, and an unused GHSA", async () => {
    REGISTRY.clear();
    REGISTRY.set("ws", "GHSA-37g9-w4hg-h9qr", ">=8.0.0 <8.23.0");
    const expired = npmFixture("npm-expired", { dependencies: { ws: "8.21.3" } });
    writeExceptions(expired, [
      "- plugins/x/package-lock.json ws@8.21.3 GHSA-37g9-w4hg-h9qr | expires:2020-01-01 | reason: too late",
    ]);
    track(expired, "docs/audit-exceptions.md");
    const expiredResult = await runGate(expired);
    expect(expiredResult.exit, expiredResult.output).toBe(2);
    expect(expiredResult.output).toContain("exception expired on 2020-01-01");

    const noReason = npmFixture("npm-no-reason", { dependencies: { ws: "8.21.3" } });
    writeExceptions(noReason, [
      `- plugins/x/package-lock.json ws@8.21.3 GHSA-37g9-w4hg-h9qr | expires:${EXPIRES} | reason:`,
    ]);
    track(noReason, "docs/audit-exceptions.md");
    const noReasonResult = await runGate(noReason);
    expect(noReasonResult.exit, noReasonResult.output).toBe(2);
    expect(noReasonResult.output).toContain("malformed audit exception");

    const unused = npmFixture("npm-unused", { dependencies: { ws: "8.23.0" } });
    writeExceptions(unused, [
      `- plugins/x/package-lock.json ws@8.23.0 GHSA-aaaa-bbbb-cccc | expires:${EXPIRES} | reason: nothing reports it`,
    ]);
    track(unused, "docs/audit-exceptions.md");
    expect((await runGate(unused)).exit).toBe(2);
  }, T);

  npmIt("a duplicate line and a repeated GHSA token are refused", async () => {
    const duplicate = npmFixture("npm-duplicate", { dependencies: { ws: "8.21.3" } });
    const line = `- plugins/x/package-lock.json ws@8.21.3 GHSA-37g9-w4hg-h9qr | expires:${EXPIRES} | reason: once`;
    writeExceptions(duplicate, [line, line]);
    track(duplicate, "docs/audit-exceptions.md");
    const dup = await runGate(duplicate);
    expect(dup.exit, dup.output).toBe(2);
    expect(dup.output).toContain("duplicate exception");

    const repeated = npmFixture("npm-repeated", { dependencies: { ws: "8.21.3" } });
    writeExceptions(repeated, [
      `- plugins/x/package-lock.json ws@8.21.3 GHSA-37g9-w4hg-h9qr,GHSA-37g9-w4hg-h9qr | expires:${EXPIRES} | reason: twice`,
    ]);
    track(repeated, "docs/audit-exceptions.md");
    const rep = await runGate(repeated);
    expect(rep.exit, rep.output).toBe(2);
    expect(rep.output).toContain("repeated GHSA");
  }, T);

  npmIt("one entry covers two nodes of the same version but not another version", async () => {
    REGISTRY.clear();
    REGISTRY.set("ws", "GHSA-37g9-w4hg-h9qr", ">=8.0.0 <8.23.0");
    const root = caseRoot("npm-two-nodes");
    write(root, "plugins/x/package.json", `${JSON.stringify(packageJson({ ws: "8.21.3", a: "1.0.0" }), null, 2)}\n`);
    writeJson(root, "plugins/x/package-lock.json", {
      name: "fixture",
      version: "1.0.0",
      lockfileVersion: 3,
      requires: true,
      packages: {
        "": { name: "fixture", version: "1.0.0", dependencies: { ws: "8.21.3", a: "1.0.0" } },
        "node_modules/ws": {
          version: "8.21.3",
          resolved: "https://registry.npmjs.org/ws/-/ws-8.21.3.tgz",
          integrity: "sha512-aaaa",
        },
        "node_modules/a": {
          version: "1.0.0",
          resolved: "https://registry.npmjs.org/a/-/a-1.0.0.tgz",
          integrity: "sha512-aaaa",
        },
        "node_modules/a/node_modules/ws": {
          version: "8.21.3",
          resolved: "https://registry.npmjs.org/ws/-/ws-8.21.3.tgz",
          integrity: "sha512-aaaa",
        },
      },
    });
    writeExceptions(root);
    initRepo(root);
    track(root, "plugins/x/package.json", "plugins/x/package-lock.json", "docs/audit-exceptions.md");
    const first = await runGate(root);
    expect(first.exit, first.output).toBe(1);
    expect(first.output).toContain("ws@8.21.3");

    writeExceptions(root, [
      `- plugins/x/package-lock.json ws@8.21.3 GHSA-37g9-w4hg-h9qr | expires:${EXPIRES} | reason: two nodes wait`,
    ]);
    track(root, "docs/audit-exceptions.md");
    const covered = await runGate(root);
    expect(covered.exit, covered.output).toBe(0);

    const otherVersion = caseRoot("npm-other-version");
    write(otherVersion, "plugins/x/package.json", `${JSON.stringify(packageJson({ ws: "8.22.0", a: "1.0.0" }), null, 2)}\n`);
    writeJson(otherVersion, "plugins/x/package-lock.json", {
      name: "fixture",
      version: "1.0.0",
      lockfileVersion: 3,
      requires: true,
      packages: {
        "": { name: "fixture", version: "1.0.0", dependencies: { ws: "8.22.0", a: "1.0.0" } },
        "node_modules/ws": {
          version: "8.22.0",
          resolved: "https://registry.npmjs.org/ws/-/ws-8.22.0.tgz",
          integrity: "sha512-aaaa",
        },
        "node_modules/a": {
          version: "1.0.0",
          resolved: "https://registry.npmjs.org/a/-/a-1.0.0.tgz",
          integrity: "sha512-aaaa",
        },
        "node_modules/a/node_modules/ws": {
          version: "8.21.3",
          resolved: "https://registry.npmjs.org/ws/-/ws-8.21.3.tgz",
          integrity: "sha512-aaaa",
        },
      },
    });
    writeExceptions(otherVersion, [
      `- plugins/x/package-lock.json ws@8.21.3 GHSA-37g9-w4hg-h9qr | expires:${EXPIRES} | reason: wrong version`,
    ]);
    initRepo(otherVersion);
    track(otherVersion, "plugins/x/package.json", "plugins/x/package-lock.json", "docs/audit-exceptions.md");
    const other = await runGate(otherVersion);
    expect(other.exit, other.output).toBe(1);
    expect(other.output).toContain("ws@8.22.0");
  }, T);

  npmIt("refuses a lock with only file: and link records as local, with no registry copies", async () => {
    const fileRoot = npmFixture("npm-file-only", {
      dependencies: {},
      extras: {
        "node_modules/local": { version: "1.0.0", resolved: "file:../local" },
      },
    });
    const file = await runGate(fileRoot);
    expect(file.exit, file.output).toBe(2);
    expect(file.output).toContain("local node_modules/local (file)");
    expect(file.output).toContain("no registry copies");

    const linkRoot = npmFixture("npm-link-only", {
      dependencies: {},
      locals: [{ path: "node_modules/local", value: { resolved: "../local", link: true } }],
    });
    const link = await runGate(linkRoot);
    expect(link.exit, link.output).toBe(2);
    expect(link.output).toContain("local node_modules/local (link)");
  }, T);

  npmIt("audits a nested lock under a parent workspaces glob as its own tree", async () => {
    REGISTRY.clear();
    REGISTRY.set("ws", "GHSA-37g9-w4hg-h9qr", ">=8.0.0 <8.23.0");
    const root = caseRoot("npm-workspace-nested");
    write(
      root,
      "package.json",
      `${JSON.stringify({ name: "fixture", version: "1.0.0", private: true, workspaces: ["plugins/*"] }, null, 2)}\n`,
    );
    write(root, "plugins/x/package.json", `${JSON.stringify(packageJson({ ws: "8.21.3" }), null, 2)}\n`);
    writeJson(root, "plugins/x/package-lock.json", {
      name: "fixture",
      version: "1.0.0",
      lockfileVersion: 3,
      requires: true,
      packages: {
        "": { name: "fixture", version: "1.0.0", dependencies: { ws: "8.21.3" } },
        "node_modules/ws": {
          version: "8.21.3",
          resolved: "https://registry.npmjs.org/ws/-/ws-8.21.3.tgz",
          integrity: "sha512-aaaa",
        },
      },
    });
    writeExceptions(root);
    initRepo(root);
    track(
      root,
      "package.json",
      "plugins/x/package.json",
      "plugins/x/package-lock.json",
      "docs/audit-exceptions.md",
    );
    const result = await runGate(root);
    expect(result.exit, result.output).toBe(1);
    expect(result.output).toContain("plugins/x/package-lock.json: ws@8.21.3");
  }, T);
});

describe("nested, untracked and unknown lockfiles", () => {
  it.each([
    "yarn.lock",
    "pnpm-lock.yaml",
    "bun.lockb",
    "npm-shrinkwrap.json",
    "deno.lock",
    "custom.lock",
    "custom.lockb",
    "lock.json",
    "lock.yaml",
    "lock.yml",
    "custom-lock.json",
    "custom-lock.yaml",
    "custom-lock.yml",
    "custom.lock.json",
    "custom.lock.yaml",
    "custom.lock.yml",
  ])(
    "refuses a tracked %s by name",
    async (name) => {
      const root = caseRoot(`unknown-lock-${name.replace(/\W/g, "")}`);
      write(root, `plugins/x/${name}`, "lockfile bytes\n");
      writeExceptions(root);
      initRepo(root);
      track(root, `plugins/x/${name}`, "docs/audit-exceptions.md");
      const result = await runGate(root);
      expect(result.exit, result.output).toBe(2);
      expect(result.output).toContain(`plugins/x/${name}`);
    },
    T,
  );

  it("ignores an untracked lock and sees it after git add", async () => {
    REGISTRY.clear();
    REGISTRY.set("ws", "GHSA-37g9-w4hg-h9qr", ">=8.0.0 <8.23.0");
    const root = caseRoot("untracked-lock");
    write(root, "package.json", `${JSON.stringify(packageJson({ ws: "8.23.0" }), null, 2)}\n`);
    writeJson(root, "bun.lock", bunLock({ dependencies: { ws: "8.23.0" } }));
    write(root, "plugins/x/package.json", `${JSON.stringify(packageJson({ ws: "8.21.3" }), null, 2)}\n`);
    writeJson(root, "plugins/x/bun.lock", bunLock({ dependencies: { ws: "8.21.3" } }));
    writeExceptions(root);
    initRepo(root);
    track(root, "package.json", "bun.lock", "plugins/x/package.json", "docs/audit-exceptions.md");
    const ignored = await runGate(root);
    expect(ignored.exit, ignored.output).toBe(0);

    track(root, "plugins/x/bun.lock");
    const seen = await runGate(root);
    expect(seen.exit, seen.output).toBe(1);
    expect(seen.output).toContain("plugins/x/bun.lock");
    expect(seen.output).toContain("ws@8.21.3");
  }, T);
});

function npmReport({ via, nodes = ["node_modules/ws"], total = 1, coverage = 1, extra = {} } = {}) {
  return {
    auditReportVersion: 2,
    vulnerabilities: {
      ws: {
        name: "ws",
        severity: "high",
        via,
        effects: [],
        range: "8.21.3",
        nodes,
        fixAvailable: false,
      },
    },
    metadata: {
      vulnerabilities: { info: 0, low: 0, moderate: 0, high: 1, critical: 0, total },
      dependencies: { prod: 1, dev: 0, optional: 0, peer: 0, peerOptional: 0, total: coverage },
    },
    ...extra,
  };
}

function directVia(overrides = {}) {
  return {
    source: 1,
    name: "ws",
    dependency: "ws",
    title: "test advisory",
    url: "https://github.com/advisories/GHSA-37g9-w4hg-h9qr",
    severity: "high",
    range: ">=8.0.0 <8.23.0",
    ...overrides,
  };
}

async function runWithNpmReport(root, report) {
  const reportPath = join(caseRoot("npm-report"), "report.json");
  writeFileSync(reportPath, JSON.stringify(report));
  const bin = fakeCommandBin("npm", `cat '${reportPath}'`);
  return runGate(root, { path: `${bin}:${process.env.PATH ?? ""}` });
}

async function runWithBunReport(root, report) {
  const reportPath = join(caseRoot("bun-report"), "report.json");
  writeFileSync(reportPath, JSON.stringify(report));
  const bin = fakeCommandBin("bun", `cat '${reportPath}'`);
  return runGate(root, { path: `${bin}:${process.env.PATH ?? ""}` });
}

async function runWithBunShim(root, body) {
  const bin = fakeCommandBin("bun", body);
  return runGate(root, { path: `${bin}:${process.env.PATH ?? ""}` });
}

describe("unrecognized engine reports are refused", () => {
  it("refuses non-JSON npm output", async () => {
    const root = npmFixture("npm-non-json", { dependencies: { ws: "8.21.3" } });
    const bin = fakeCommandBin("npm", "printf 'not json'");
    const result = await runGate(root, { path: `${bin}:${process.env.PATH ?? ""}` });
    expect(result.exit, result.output).toBe(2);
    expect(result.output).toContain("non-JSON");
  }, T);

  it("refuses an npm report carrying an error", async () => {
    const root = npmFixture("npm-error", { dependencies: { ws: "8.21.3" } });
    const report = npmReport({ via: [directVia()], extra: { error: { summary: "boom" } } });
    const result = await runWithNpmReport(root, report);
    expect(result.exit, result.output).toBe(2);
    expect(result.output).toContain("error");
  }, T);

  it("refuses an npm report with no vulnerabilities object", async () => {
    const root = npmFixture("npm-no-vulns", { dependencies: { ws: "8.21.3" } });
    const result = await runWithNpmReport(root, {
      auditReportVersion: 2,
      metadata: {
        vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 0, total: 0 },
        dependencies: { prod: 1, dev: 0, optional: 0, peer: 0, peerOptional: 0, total: 1 },
      },
    });
    expect(result.exit, result.output).toBe(2);
    expect(result.output).toContain("vulnerabilities");
  }, T);

  it("refuses a total that disagrees with the entries", async () => {
    const root = npmFixture("npm-bad-total", { dependencies: { ws: "8.21.3" } });
    const result = await runWithNpmReport(root, npmReport({ via: [directVia()], total: 2 }));
    expect(result.exit, result.output).toBe(2);
    expect(result.output).toContain("does not equal");
  }, T);

  it("refuses a string via that names nothing reported", async () => {
    const root = npmFixture("npm-string-via", { dependencies: { ws: "8.21.3" } });
    const result = await runWithNpmReport(root, npmReport({ via: ["other"] }));
    expect(result.exit, result.output).toBe(2);
    expect(result.output).toContain("names no reported entry");
  }, T);

  it("refuses a via url without a GHSA", async () => {
    const root = npmFixture("npm-no-ghsa", { dependencies: { ws: "8.21.3" } });
    const result = await runWithNpmReport(root, npmReport({ via: [directVia({ url: "https://example.invalid/advisory" })] }));
    expect(result.exit, result.output).toBe(2);
    expect(result.output).toContain("no GHSA");
  }, T);

  it("refuses a via object naming another package", async () => {
    const root = npmFixture("npm-other-name", { dependencies: { ws: "8.21.3" } });
    const result = await runWithNpmReport(root, npmReport({ via: [directVia({ name: "hono" })] }));
    expect(result.exit, result.output).toBe(2);
    expect(result.output).toContain("via names");
  }, T);

  it("refuses a via object whose range matches no node", async () => {
    const root = npmFixture("npm-no-node", { dependencies: { ws: "8.21.3" } });
    const result = await runWithNpmReport(root, npmReport({ via: [directVia({ range: "^9.0.0" })] }));
    expect(result.exit, result.output).toBe(2);
    expect(result.output).toContain("matches no node");
  }, T);

  it("refuses a via range that is not a valid range", async () => {
    const root = npmFixture("npm-bad-range", { dependencies: { ws: "8.21.3" } });
    const result = await runWithNpmReport(root, npmReport({ via: [directVia({ range: "not-a-range" })] }));
    expect(result.exit, result.output).toBe(2);
    expect(result.output).toContain("unreadable range");
  }, T);

  it("refuses a via hyphen range combined with another comparator", async () => {
    const root = npmFixture("npm-hyphen-combined-range", { dependencies: { ws: "8.21.3" } });
    const result = await runWithNpmReport(
      root,
      npmReport({ via: [directVia({ range: "1.2.3 - 2.3.4 >=1.0.0" })] }),
    );
    expect(result.exit, result.output).toBe(2);
    expect(result.output).toContain("unreadable range");
  }, T);

  it("refuses a coverage total that disagrees with the lock", async () => {
    const root = npmFixture("npm-coverage", { dependencies: { ws: "8.21.3" } });
    const result = await runWithNpmReport(root, npmReport({ via: [directVia()], coverage: 999 }));
    expect(result.exit, result.output).toBe(2);
    expect(result.output).toContain("coverage");
  }, T);

  it("refuses an auditReportVersion other than 2", async () => {
    const root = npmFixture("npm-version", { dependencies: { ws: "8.21.3" } });
    const result = await runWithNpmReport(root, { auditReportVersion: 1, vulnerabilities: {}, metadata: {} });
    expect(result.exit, result.output).toBe(2);
    expect(result.output).toContain("auditReportVersion");
  }, T);

  it("refuses empty bun stdout", async () => {
    const root = bunFixture("bun-empty-report", { dependencies: { ws: "8.21.3" } });
    const result = await runWithBunShim(root, "exit 1");
    expect(result.exit, result.output).toBe(2);
    expect(result.output).toContain("no output");
  }, T);

  it("refuses a bun advisory without a url", async () => {
    const root = bunFixture("bun-no-url", { dependencies: { ws: "8.21.3" } });
    const result = await runWithBunReport(root, {
      ws: [{ vulnerable_versions: ">=8.0.0 <8.23.0" }],
    });
    expect(result.exit, result.output).toBe(2);
    expect(result.output).toContain("no GHSA url");
  }, T);

  it("refuses a bun advisory without vulnerable_versions", async () => {
    const root = bunFixture("bun-no-range", { dependencies: { ws: "8.21.3" } });
    const result = await runWithBunReport(root, {
      ws: [{ url: "https://github.com/advisories/GHSA-37g9-w4hg-h9qr" }],
    });
    expect(result.exit, result.output).toBe(2);
    expect(result.output).toContain("vulnerable_versions");
  }, T);

  it("refuses a bun value that is not a non-empty array", async () => {
    const root = bunFixture("bun-non-array", { dependencies: { ws: "8.21.3" } });
    for (const report of [{ ws: {} }, { ws: [] }]) {
      const result = await runWithBunReport(root, report);
      expect(result.exit, result.output).toBe(2);
      expect(result.output).toContain("non-empty array");
    }
  }, T);

  it("refuses a bun top level that is not an object", async () => {
    const root = bunFixture("bun-array-top", { dependencies: { ws: "8.21.3" } });
    const result = await runWithBunReport(root, []);
    expect(result.exit, result.output).toBe(2);
    expect(result.output).toContain("top level");
  }, T);
});

describe("the engine child gets a controlled environment", () => {
  npmIt("an inherited OMIT=dev does not narrow the audit", async () => {
    REGISTRY.clear();
    REGISTRY.set("ws", "GHSA-37g9-w4hg-h9qr", ">=8.0.0 <8.23.0");
    const root = npmFixture("npm-omit", { dependencies: { ws: "8.21.3" }, dev: true });
    const result = await runGate(root, { env: { NPM_CONFIG_OMIT: "dev" } });
    expect(result.exit, result.output).toBe(1);
    expect(result.output).toContain("ws@8.21.3");
  }, T);

  npmIt("an omit=dev .npmrc beside the lock does not narrow the audit", async () => {
    REGISTRY.clear();
    REGISTRY.set("ws", "GHSA-37g9-w4hg-h9qr", ">=8.0.0 <8.23.0");
    const root = npmFixture("npm-omit-npmrc", { dependencies: { ws: "8.21.3" }, dev: true });
    write(root, "plugins/x/.npmrc", "omit=dev\n");
    const result = await runGate(root, { env: { NPM_CONFIG_OMIT: "dev" } });
    expect(result.exit, result.output).toBe(1);
    expect(result.output).toContain("ws@8.21.3");
  }, T);

  npmIt("an inherited audit-registry does not move the request away from the fake registry", async () => {
    REGISTRY.clear();
    REGISTRY.set("ws", "GHSA-37g9-w4hg-h9qr", ">=8.0.0 <8.23.0");
    const root = npmFixture("npm-audit-registry", { dependencies: { ws: "8.21.3" } });
    const result = await runGate(root, {
      env: { NPM_CONFIG_AUDIT_REGISTRY: "http://127.0.0.1:1/" },
    });
    expect(result.exit, result.output).toBe(1);
    expect(REGISTRY.requests.length).toBeGreaterThan(0);
  }, T);

  npmIt("an inherited NPM_CONFIG_OFFLINE and an offline .npmrc still audit", async () => {
    REGISTRY.clear();
    REGISTRY.set("ws", "GHSA-37g9-w4hg-h9qr", ">=8.0.0 <8.23.0");
    const root = npmFixture("npm-offline", { dependencies: { ws: "8.21.3" } });
    const result = await runGate(root, { env: { NPM_CONFIG_OFFLINE: "true" } });
    expect(result.exit, result.output).toBe(1);
    expect(result.output).toContain("ws@8.21.3");

    REGISTRY.clear();
    REGISTRY.set("ws", "GHSA-37g9-w4hg-h9qr", ">=8.0.0 <8.23.0");
    const withNpmrc = npmFixture("npm-offline-npmrc", { dependencies: { ws: "8.21.3" } });
    write(withNpmrc, "plugins/x/.npmrc", "offline=true\n");
    const second = await runGate(withNpmrc);
    expect(second.exit, second.output).toBe(1);
    expect(second.output).toContain("ws@8.21.3");
  }, T);

  npmIt("a parent NODE_OPTIONS preload leaves no marker", async () => {
    REGISTRY.clear();
    REGISTRY.set("ws", "GHSA-37g9-w4hg-h9qr", ">=8.0.0 <8.23.0");
    const root = npmFixture("npm-node-options", { dependencies: { ws: "8.21.3" } });
    const marker = join(caseRoot("node-options-marker"), "marker");
    const preload = join(caseRoot("node-options-preload"), "preload.cjs");
    writeFileSync(preload, `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "loaded");\n`);
    const result = await runGate(root, { env: { NODE_OPTIONS: `--require=${preload}` } });
    expect(result.exit, result.output).toBe(1);
    expect(existsSync(marker)).toBe(false);
  }, T);

  npmIt("a parent HOME with .npmrc and .bunfig.toml does not change the registry", async () => {
    REGISTRY.clear();
    REGISTRY.set("ws", "GHSA-37g9-w4hg-h9qr", ">=8.0.0 <8.23.0");
    const parentHome = caseRoot("parent-home");
    write(parentHome, ".npmrc", "registry=http://127.0.0.1:1/\n");
    write(parentHome, ".bunfig.toml", "[install]\nregistry = \"http://127.0.0.1:1/\"\n");
    const npmRoot = npmFixture("npm-home", { dependencies: { ws: "8.21.3" } });
    const npmResult = await runGate(npmRoot, { env: { HOME: parentHome } });
    expect(npmResult.exit, npmResult.output).toBe(1);
    expect(REGISTRY.requests.length).toBeGreaterThan(0);

    REGISTRY.clear();
    REGISTRY.set("ws", "GHSA-37g9-w4hg-h9qr", ">=8.0.0 <8.23.0");
    const bunRoot = bunFixture("bun-home", { dependencies: { ws: "8.21.3" } });
    const bunResult = await runGate(bunRoot, { env: { HOME: parentHome } });
    expect(bunResult.exit, bunResult.output).toBe(1);
    expect(REGISTRY.requests.length).toBeGreaterThan(0);
  }, T);
});

describe("--ci refuses the host's audit overrides", () => {
  async function runRealCi(env) {
    const proc = Bun.spawn([BUN, GATE, "--ci"], {
      cwd: REPO,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: process.env.HOME ?? tmpdir(),
        TMPDIR: process.env.TMPDIR ?? tmpdir(),
        ...env,
      },
      stdout: "pipe",
      stderr: "pipe",
      timeout: T,
    });
    const [stdout, stderr, exit] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { exit, stdout, stderr, output: stdout + stderr };
  }

  it("refuses TPS_AUDIT_ROOT", async () => {
    const result = await runRealCi({ TPS_AUDIT_ROOT: caseRoot("ci-root") });
    expect(result.exit, result.output).toBe(2);
    expect(result.output).toContain("TPS_AUDIT_ROOT");
  }, T);

  it("refuses an inherited npm_config_ key", async () => {
    const result = await runRealCi({ npm_config_omit: "dev" });
    expect(result.exit, result.output).toBe(2);
    expect(result.output).toContain("npm_config_omit");
  }, T);

  it("refuses NODE_ENV=production", async () => {
    const result = await runRealCi({ NODE_ENV: "production" });
    expect(result.exit, result.output).toBe(2);
    expect(result.output).toContain("NODE_ENV");
  }, T);

  it("refuses a registry override", async () => {
    const result = await runRealCi({ TPS_AUDIT_REGISTRY: "http://127.0.0.1:1/" });
    expect(result.exit, result.output).toBe(2);
    expect(result.output).toContain("TPS_AUDIT_REGISTRY");
  }, T);

  it("refuses an .npmrc beside a lockfile", async () => {
    const root = stageCiRepo();
    write(root, "docs/audit-exceptions.md", "# Audit exceptions\n\n## Exceptions\n");
    write(root, "plugins/x/package.json", `${JSON.stringify(packageJson({ ws: "8.21.3" }), null, 2)}\n`);
    writeJson(root, "plugins/x/package-lock.json", {
      name: "fixture",
      version: "1.0.0",
      lockfileVersion: 3,
      requires: true,
      packages: {
        "": { name: "fixture", version: "1.0.0", dependencies: { ws: "8.21.3" } },
        "node_modules/ws": {
          version: "8.21.3",
          resolved: "https://registry.npmjs.org/ws/-/ws-8.21.3.tgz",
          integrity: "sha512-aaaa",
        },
      },
    });
    write(root, "plugins/x/.npmrc", "offline=true\n");
    initRepo(root);
    trackAll(root);
    const result = await runCi(root);
    expect(result.exit, result.output).toBe(2);
    expect(result.output).toContain(".npmrc");
  }, T);
});

describe("the real repository", () => {
  npmIt("audits each tracked bun and npm lockfile byte-identically and goes red on one advisory per engine", async () => {
    REGISTRY.clear();
    const tracked = spawnSync("git", ["ls-files", "-z"], { cwd: REPO, encoding: "utf8" }).stdout
      .split("\0")
      .filter(Boolean);
    const lockfiles = tracked.filter((path) => {
      const base = path.split("/").pop();
      return base === "bun.lock" || base === "package-lock.json";
    });
    const bunLocks = lockfiles.filter((path) => path.split("/").pop() === "bun.lock");
    const npmLocks = lockfiles.filter((path) => path.split("/").pop() === "package-lock.json");
    expect(lockfiles.length).toBeGreaterThan(0);
    const bunWs = readFileSync(join(REPO, "bun.lock"), "utf8").match(/"ws": \["ws@([^"]+)"/)?.[1];
    const npmLock = "plugins/openclaw-github-review/package-lock.json";
    const npmWs = JSON.parse(readFileSync(join(REPO, npmLock), "utf8")).packages["node_modules/ws"].version;
    expect(bunWs).toBeDefined();

    const root = caseRoot("real-repo");
    const copied = [];
    for (const lockfile of lockfiles) {
      write(root, lockfile, readFileSync(join(REPO, lockfile)));
      copied.push(lockfile);
      const manifest = join(dirname(lockfile), "package.json");
      if (existsSync(join(REPO, manifest))) {
        write(root, manifest, readFileSync(join(REPO, manifest)));
        copied.push(manifest);
      }
    }
    for (const manifest of ["packages/agent/package.json", "packages/cli/package.json"]) {
      write(root, manifest, readFileSync(join(REPO, manifest)));
      copied.push(manifest);
    }
    for (const path of [
      "scripts/audit-lockfiles.mjs",
      "scripts/lib/audit-lockfiles-lib.mjs",
      "scripts/lib/check-dep-ages-collect.mjs",
    ]) {
      write(root, path, readFileSync(join(REPO, path)));
    }
    writeExceptions(root);
    initRepo(root);
    trackAll(root);

    const before = new Map(copied.map((path) => [path, readFileSync(join(root, path))]));
    const log = join(caseRoot("engine-log"), "calls.log");
    writeFileSync(log, "");
    const bin = caseRoot("engine-bin");
    for (const [name, real] of [
      ["bun", BUN],
      ["npm", NPM],
    ]) {
      const path = join(bin, name);
      writeFileSync(
        path,
        `#!/bin/sh\nprintf '%s %s\\n' "$(pwd)" "${name}" >> "${log}"\nexec "${real}" "$@"\n`,
        { mode: 0o755 },
      );
      chmodSync(path, 0o755);
    }
    const path = `${bin}:${process.env.PATH ?? ""}`;

    const clean = await runGate(root, { path });
    expect(clean.exit, clean.output).toBe(0);
    const calls = readFileSync(log, "utf8").trim().split("\n").filter(Boolean);
    expect(calls.filter((line) => line.endsWith(" bun")).length).toBe(bunLocks.length);
    expect(calls.filter((line) => line.endsWith(" npm")).length).toBe(npmLocks.length);

    REGISTRY.clear();
    REGISTRY.set("ws", "GHSA-37g9-w4hg-h9qr", "<=8.23.0");
    const red = await runGate(root, { path });
    expect(red.exit, red.output).toBe(1);
    expect(red.output).toContain(`    bun.lock: ws@${bunWs} GHSA-37g9-w4hg-h9qr`);
    expect(red.output).toContain(`    ${npmLock}: ws@${npmWs} GHSA-37g9-w4hg-h9qr`);

    for (const [lockfile, bytes] of before) {
      expect(readFileSync(join(root, lockfile)).equals(bytes), `${lockfile} changed`).toBe(true);
    }
  }, 180_000);
});
