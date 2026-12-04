#!/usr/bin/env bun
/**
 * audit-lockfiles.mjs — audit the tracked `bun.lock` and `package-lock.json`
 * files, and refuse any other tracked file `isLockfileName` recognizes as a
 * lockfile (cli#1118).
 *
 * The tracked lockfile set comes from `git ls-files`. `bun.lock` files are
 * audited with `bun audit`, from a temporary copy of the lockfile and its
 * package.json, so a nested lock is not audited as the root one. Tracked
 * package-lock.json files are audited with `npm audit --package-lock-only` in
 * their own directory (and with that directory as `--prefix`), so local file:
 * links resolve, under a controlled npm configuration. A tracked file that
 * `isLockfileName` recognizes as another kind — `bun.lockb`, `yarn.lock`,
 * `pnpm-lock.yaml`, `npm-shrinkwrap.json`, `deno.lock`, any name ending
 * `.lock` or `.lockb`, and any `lock.json`/`lock.yaml`/`lock.yml` name or
 * `-lock.json`/`-lock.yaml`/`-lock.yml`/`.lock.json`/`.lock.yaml`/`.lock.yml`
 * suffix — is refused, never skipped.
 *
 * Findings are matched against the lock's own copies and covered by dated,
 * per-lockfile entries in docs/audit-exceptions.md.
 *
 * Exit codes:
 *   0 — clean, or every finding has an exception
 *   1 — a finding without an exception, at any severity
 *   2 — refusal: an unreadable lockfile or engine report, an unknown lockfile
 *       kind, no registry copies, an invalid/expired/unused exception, a git
 *       failure, or a refused CI override
 */

import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseAuditExceptions, parseBunLock } from "./lib/check-dep-ages-collect.mjs";
import {
  collectBunRecords,
  collectNpmRecords,
  evaluateBunReport,
  evaluateNpmReport,
} from "./lib/audit-lockfiles-lib.mjs";

class Refusal extends Error {}

function refuse(message) {
  throw new Refusal(message);
}

function refuseNow(message) {
  console.error(`audit-lockfiles: ${message}`);
  process.exit(2);
}

const ARGS = process.argv.slice(2);
const IS_CI = ARGS.length === 1 && ARGS[0] === "--ci";
if (ARGS.length > 0 && !IS_CI) {
  console.error(`audit-lockfiles: unexpected argument(s): ${ARGS.join(" ")}`);
  console.error("Accepted: no arguments, or exactly --ci (the CI gate's own flag).");
  process.exit(2);
}

const REGISTRY_ENV = [
  "TPS_DEP_AGES_REGISTRY",
  "npm_config_registry",
  "NPM_CONFIG_REGISTRY",
  "BUN_CONFIG_DEFAULT_REGISTRY",
  "BUN_CONFIG_REGISTRY",
  "TPS_AUDIT_REGISTRY",
];
if (IS_CI) {
  if (process.env.TPS_AUDIT_ROOT !== undefined) {
    refuseNow(
      "TPS_AUDIT_ROOT is present, but the CI gate must scan the checked-out repository; unset it.",
    );
  }
  const present = REGISTRY_ENV.filter((name) => process.env[name] !== undefined);
  if (present.length > 0) {
    refuseNow(`Refusing ${present.join(", ")} under --ci; unset registry overrides.`);
  }
  const npmKeys = Object.keys(process.env).filter((name) => /^npm_config_/i.test(name));
  if (npmKeys.length > 0) {
    refuseNow(`Refusing inherited npm configuration under --ci: ${npmKeys.join(", ")}.`);
  }
  if (process.env.NODE_ENV === "production") {
    refuseNow("NODE_ENV=production would narrow npm's dependency classes; unset it.");
  }
}

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = IS_CI ? REPO : process.env.TPS_AUDIT_ROOT ?? REPO;
const REGISTRY = IS_CI
  ? "https://registry.npmjs.org"
  : process.env.TPS_AUDIT_REGISTRY ?? "https://registry.npmjs.org";

const TMP_DIRS = [];
process.on("exit", () => {
  for (const dir of TMP_DIRS) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup on exit.
    }
  }
});

function tempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  TMP_DIRS.push(dir);
  return dir;
}

function dropTemp(dir) {
  rmSync(dir, { recursive: true, force: true });
  const index = TMP_DIRS.indexOf(dir);
  if (index !== -1) TMP_DIRS.splice(index, 1);
}

function readOrRefuse(path, what) {
  try {
    return readFileSync(path, "utf8");
  } catch (err) {
    refuse(`cannot read ${what} (${path}): ${err?.code ?? err?.message ?? err}`);
  }
}

function isLockfileName(base) {
  return (
    base === "bun.lock" ||
    base === "package-lock.json" ||
    base === "bun.lockb" ||
    base === "yarn.lock" ||
    base === "pnpm-lock.yaml" ||
    base === "npm-shrinkwrap.json" ||
    base === "deno.lock" ||
    /\.lockb?$/i.test(base) ||
    /(?:^|[-.])lock\.(?:json|ya?ml)$/i.test(base)
  );
}

function lockfileKind(path) {
  const base = path.split("/").pop();
  if (!isLockfileName(base)) return null;
  if (base === "bun.lock") return "bun";
  if (base === "package-lock.json") return "npm";
  return "refused";
}

function listTrackedLockfiles() {
  const run = spawnSync("git", ["ls-files", "-z"], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 30_000,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (run.error) {
    refuse(`cannot run git ls-files: ${run.error.code ?? run.error.message ?? run.error}`);
  }
  if (run.status !== 0) {
    refuse(`git ls-files exited ${run.status ?? run.signal}: ${String(run.stderr).trim()}`);
  }
  const tracked = run.stdout.split("\0").filter(Boolean);
  const out = [];
  for (const path of tracked) {
    const kind = lockfileKind(path);
    if (kind === "refused") {
      refuse(`${path}: tracked lockfile kind is not audited; refusing rather than skipping it`);
    }
    if (kind !== null) out.push({ path, kind });
  }
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

/**
 * Run an engine. Its exit status is never read: `bun audit` exits 1 both for
 * findings and for a network failure with empty stdout. Empty or non-JSON
 * stdout is a retryable refusal; a findings report is returned as-is.
 */
function runEngine(command, args, cwd, env) {
  let lastRefusal = `could not run ${command}`;
  for (let attempt = 1; attempt <= 2; attempt++) {
    const run = spawnSync(command, args, {
      cwd,
      env,
      encoding: "utf8",
      timeout: 120_000,
      maxBuffer: 64 * 1024 * 1024,
    });
    if (run.error) {
      lastRefusal = `could not run ${command}: ${run.error.code ?? run.error.message}`;
      continue;
    }
    const stdout = run.stdout ?? "";
    if (stdout.trim() === "") {
      lastRefusal = `printed no output${String(run.stderr).trim() ? `: ${String(run.stderr).trim()}` : ""}`;
      continue;
    }
    try {
      return { report: JSON.parse(stdout) };
    } catch {
      lastRefusal = "printed non-JSON output";
      continue;
    }
  }
  return { refusal: lastRefusal };
}

function baseEngineEnv(home, extra = {}) {
  return {
    PATH: process.env.PATH ?? "",
    TMPDIR: process.env.TMPDIR ?? tmpdir(),
    HOME: home,
    BUN_CONFIG_REGISTRY: REGISTRY,
    ...extra,
  };
}

function npmEngineEnv(home) {
  const config = tempDir("audit-lockfiles-npm-config-");
  const userconfig = join(config, "user.npmrc");
  const globalconfig = join(config, "global.npmrc");
  const cache = join(config, "cache");
  writeFileSync(userconfig, "");
  writeFileSync(globalconfig, "");
  mkdirSync(cache);
  return baseEngineEnv(home, {
    npm_config_registry: REGISTRY,
    npm_config_audit_registry: REGISTRY,
    npm_config_offline: "false",
    npm_config_prefer_offline: "false",
    npm_config_userconfig: userconfig,
    npm_config_globalconfig: globalconfig,
    npm_config_cache: cache,
  });
}

function auditBunLock(lockfile) {
  const absolute = join(ROOT, lockfile);
  const lock = (() => {
    try {
      return parseBunLock(readOrRefuse(absolute, lockfile));
    } catch (err) {
      if (err instanceof Refusal) throw err;
      refuse(`${lockfile} is not parseable: ${err?.message ?? err}`);
    }
  })();
  const { copies, locals, problems } = collectBunRecords(lock);
  for (const problem of problems) refuse(`${lockfile}: ${problem}`);
  for (const local of locals) {
    console.log(`    ${lockfile}: local ${local.name} (${local.spec}) — outside advisory coverage`);
  }
  if (copies.length === 0) {
    refuse(`${lockfile}: no registry copies`);
  }

  const manifest = join(dirname(absolute), "package.json");
  if (!existsSync(manifest) || !statSync(manifest).isFile()) {
    refuse(`${lockfile}: no package.json beside it to copy for the bun audit`);
  }
  const work = tempDir("audit-lockfiles-bun-");
  const home = tempDir("audit-lockfiles-home-");
  try {
    copyFileSync(manifest, join(work, "package.json"));
    copyFileSync(absolute, join(work, "bun.lock"));
    const run = runEngine("bun", ["audit", "--json"], work, baseEngineEnv(home));
    if (run.refusal) refuse(`${lockfile}: bun audit ${run.refusal}`);
    const result = evaluateBunReport({ report: run.report, copies, lockfile });
    for (const problem of result.problems) refuse(`${lockfile}: ${problem}`);
    return { findings: result.findings, copies: copies.length, locals: locals.length };
  } finally {
    dropTemp(work);
    dropTemp(home);
  }
}

function auditNpmLock(lockfile) {
  const absolute = join(ROOT, lockfile);
  const directory = dirname(absolute);
  let lock;
  try {
    lock = JSON.parse(readOrRefuse(absolute, lockfile));
  } catch (err) {
    if (err instanceof Refusal) throw err;
    refuse(`${lockfile} is not parseable: ${err?.message ?? err}`);
  }
  if (IS_CI && existsSync(join(directory, ".npmrc"))) {
    refuse(`${join(dirname(lockfile), ".npmrc")}: an .npmrc beside a lockfile is refused under --ci`);
  }
  const { copies, locals, problems, packageCount } = collectNpmRecords(lock);
  for (const problem of problems) refuse(`${lockfile}: ${problem}`);
  for (const local of locals) {
    console.log(`    ${lockfile}: local ${local.entry} (${local.kind}) — outside advisory coverage`);
  }
  if (copies.length === 0) {
    refuse(`${lockfile}: no registry copies`);
  }
  const manifest = join(directory, "package.json");
  if (!existsSync(manifest) || !statSync(manifest).isFile()) {
    refuse(`${lockfile}: no package.json beside it for npm audit`);
  }

  const home = tempDir("audit-lockfiles-home-");
  try {
    const env = npmEngineEnv(home);
    const run = runEngine(
      "npm",
      [
        "audit",
        "--package-lock-only",
        "--ignore-scripts",
        "--json",
        "--include=dev",
        "--include=optional",
        "--include=peer",
        `--prefix=${directory}`,
        `--registry=${REGISTRY}`,
        `--audit-registry=${REGISTRY}`,
      ],
      directory,
      env,
    );
    if (run.refusal) refuse(`${lockfile}: npm audit ${run.refusal}`);
    const result = evaluateNpmReport({
      lock,
      report: run.report,
      lockfile,
      packageCount,
    });
    for (const problem of result.problems) refuse(`${lockfile}: ${problem}`);
    return { findings: result.findings, copies: copies.length, locals: locals.length };
  } finally {
    dropTemp(home);
  }
}

function exceptionKey(finding) {
  return `${finding.lockfile} ${finding.name}@${finding.version}`;
}

function main() {
  const exceptionsPath = join(ROOT, "docs", "audit-exceptions.md");
  const { entries, errors } = parseAuditExceptions(readOrRefuse(exceptionsPath, "docs/audit-exceptions.md"));
  if (errors.length > 0) {
    console.error("audit-lockfiles: docs/audit-exceptions.md has invalid entries:");
    for (const error of errors) {
      const where = error.line ? `    line ${error.line}: ` : "    ";
      console.error(`${where}${error.message}`);
      if (error.text) console.error(`        ${error.text}`);
    }
    refuse("an exception must carry a repository-relative lockfile, valid semver, a GHSA, an unexpired YYYY-MM-DD expiry, and a reason");
  }

  const lockfiles = listTrackedLockfiles();
  const findings = [];
  for (const { path, kind } of lockfiles) {
    console.log(`Auditing ${path} (${kind})...`);
    const result = kind === "bun" ? auditBunLock(path) : auditNpmLock(path);
    console.log(
      `    ${path}: ${result.copies} non-local records, ${result.locals} local records, ${result.findings.length} findings`,
    );
    findings.push(...result.findings);
  }

  const reported = new Set(
    findings.map((finding) => `${finding.lockfile}\0${finding.name}@${finding.version}\0${finding.ghsa}`),
  );
  const unused = [];
  for (const entry of entries.values()) {
    for (const ghsa of entry.ghsas) {
      if (!reported.has(`${entry.lockfile}\0${entry.name}@${entry.version}\0${ghsa}`)) {
        unused.push({ entry, ghsa });
      }
    }
  }
  const uncovered = findings.filter((finding) => {
    const entry = entries.get(exceptionKey(finding));
    return entry === undefined || !entry.ghsas.has(finding.ghsa);
  });
  if (uncovered.length > 0) {
    const groups = new Map();
    for (const finding of uncovered) {
      const key = exceptionKey(finding);
      const group = groups.get(key) ?? { ...finding, ghsas: [] };
      group.ghsas.push(finding.ghsa);
      groups.set(key, group);
    }
    console.error(`Uncovered advisories (${uncovered.length}):`);
    console.error("");
    for (const group of [...groups.values()].sort((a, b) => exceptionKey(a).localeCompare(exceptionKey(b)))) {
      console.error(`    ${group.lockfile}: ${group.name}@${group.version} ${group.ghsas.join(",")}`);
    }
    console.error("");
    console.error("Add one dated entry per line below to docs/audit-exceptions.md:");
    for (const group of [...groups.values()].sort((a, b) => exceptionKey(a).localeCompare(exceptionKey(b)))) {
      console.error(
        `    - ${group.lockfile} ${group.name}@${group.version} ${group.ghsas.join(",")} | expires:YYYY-MM-DD | reason: ...`,
      );
    }
  }

  if (unused.length > 0) {
    console.error("audit-lockfiles: docs/audit-exceptions.md has unused entries:");
    for (const { entry, ghsa } of unused) {
      console.error(
        `    line ${entry.line}: ${entry.lockfile} ${entry.name}@${entry.version} ${ghsa} is not currently reported; remove or narrow the entry.`,
      );
    }
    process.exitCode = 2;
    return;
  }
  if (uncovered.length > 0) {
    process.exitCode = 1;
    return;
  }

  if (findings.length === 0) {
    console.log(`Audited ${lockfiles.length} tracked lockfile(s); no advisories.`);
  } else {
    console.log(
      `Audited ${lockfiles.length} tracked lockfile(s); ${findings.length} findings, covered by ${entries.size} dated exception line(s).`,
    );
  }
}

try {
  main();
} catch (err) {
  if (err instanceof Refusal) {
    console.error(`audit-lockfiles: ${err.message}`);
  } else {
    console.error(err?.stack ?? String(err));
  }
  process.exit(2);
}
