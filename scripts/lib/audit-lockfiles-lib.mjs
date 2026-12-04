/**
 * audit-lockfiles-lib.mjs — pure helpers for the tracked-lockfile audit gate.
 *
 * The gate runs `bun audit` against a copy of each tracked bun.lock and
 * `npm audit` in each tracked package-lock.json's directory, then matches the
 * engine's advisories against the copies the lockfile records. These helpers
 * do the parsing, matching and report validation; nothing here touches the
 * filesystem or the network.
 *
 * Semver matching uses Bun.semver (the gate runs under Bun), after a range
 * is checked against the range grammar below.
 */

import { SEMVER_RE } from "./check-dep-ages-collect.mjs";

const GHSA_RE = /GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}/;
const LOCAL_VERSION_RE = /^(?:workspace|file|link):/;

/* The range grammar: comparator atoms over complete strict-semver versions, or a hyphen range. */
const RANGE_NUM = "(?:0|[1-9]\\d*)";
const RANGE_XR = `(?:${RANGE_NUM}|x|X|\\*)`;
const RANGE_PRE = "[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*";
const RANGE_BUILD = "[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*";
const RANGE_PARTIAL = `${RANGE_XR}(?:\\.${RANGE_XR}(?:\\.${RANGE_XR}(?:-${RANGE_PRE})?(?:\\+${RANGE_BUILD})?)?)?`;
const RANGE_OP = "(?:<=|>=|<|>|=)";
const RANGE_HYPHEN = `${RANGE_PARTIAL}\\s+-\\s+${RANGE_PARTIAL}`;
const RANGE_ATOM = `(?:${RANGE_HYPHEN}|\\^\\s*${RANGE_PARTIAL}|~\\s*${RANGE_PARTIAL}|${RANGE_OP}?\\s*${RANGE_PARTIAL})`;
const RANGE_SET = new RegExp(`^\\s*${RANGE_ATOM}(?:\\s+${RANGE_ATOM})*\\s*$`);

const RANGE_OPERATOR_ONLY = /^(?:<=|>=|<|>|=|\^|~)$/;

/** Every comparator's version must be complete strict semver, not a loose partial. */
function comparatorsAreStrict(part) {
  for (const token of part.trim().split(/\s+/)) {
    if (token === "-" || RANGE_OPERATOR_ONLY.test(token)) continue;
    const version = token.replace(/^(?:<=|>=|<|>|=|\^|~)/, "");
    if (version === "" || !SEMVER_RE.test(version)) return false;
  }
  return true;
}

/** A hyphen range is the whole `||` alternative: `A - B` alone, with no other comparator. */
function hyphenRangeStandsAlone(part) {
  const tokens = part.trim().split(/\s+/);
  return !tokens.includes("-") || tokens.length === 3;
}

/**
 * Whether a string follows the gate's comparator grammar over complete
 * strict-semver versions. Some ranges npm accepts, such as `1.2` and `*`, are
 * refused by design, and the grammar does not apply npm's numeric limits.
 */
export function isValidRange(range) {
  if (typeof range !== "string") return false;
  const text = range.trim();
  if (text === "") return false;
  return text
    .split("||")
    .every((part) => RANGE_SET.test(part) && hyphenRangeStandsAlone(part) && comparatorsAreStrict(part));
}

/** The GHSA id in a string containing a GHSA-formatted ID, or null when it carries none. */
export function ghsaFromUrl(url) {
  if (typeof url !== "string") return null;
  const match = url.match(GHSA_RE);
  return match === null ? null : match[0];
}

/** Whether a locked version satisfies an advisory range; an unreadable range is not a match. */
export function satisfies(version, range) {
  if (!isValidRange(range)) return false;
  try {
    return Bun.semver.satisfies(version, range);
  } catch {
    return false;
  }
}

/**
 * The registry copies and local records in a parsed bun.lock.
 *
 * A `packages` entry is a tuple whose first element is `name@version`. A
 * `workspace:`, `file:` or `link:` version is a local record, outside advisory
 * coverage. Anything the collector cannot read is a problem the caller must
 * refuse: a non-tuple record, a spec without a name or version, or a version
 * that is neither local nor semver.
 *
 * @returns {{ copies: Array<{name: string, version: string}>,
 *             locals: Array<{name: string, spec: string}>,
 *             problems: string[] }}
 */
export function collectBunRecords(lock) {
  const copies = new Map();
  const locals = [];
  const problems = [];
  const packages = lock && typeof lock === "object" && !Array.isArray(lock) ? lock.packages : null;
  if (packages === null || typeof packages !== "object" || Array.isArray(packages)) {
    return { copies: [], locals, problems: ["no `packages` map"] };
  }
  for (const [key, value] of Object.entries(packages)) {
    if (!Array.isArray(value) || typeof value[0] !== "string") {
      problems.push(`record ${key} is not a package tuple`);
      continue;
    }
    const spec = value[0];
    const at = spec.lastIndexOf("@");
    if (at <= 0) {
      problems.push(`record ${key} has no name@version spec: ${spec}`);
      continue;
    }
    const name = spec.slice(0, at);
    const version = spec.slice(at + 1);
    if (!name || !version) {
      problems.push(`record ${key} has an empty name or version: ${spec}`);
      continue;
    }
    if (name.indexOf("@", 1) !== -1 || name.includes(":")) {
      problems.push(`record ${key} has an unreadable package name: ${name}`);
      continue;
    }
    if (LOCAL_VERSION_RE.test(version)) {
      locals.push({ name, spec });
      continue;
    }
    if (!SEMVER_RE.test(version)) {
      problems.push(`record ${key} has an unreadable version: ${version}`);
      continue;
    }
    copies.set(`${name}@${version}`, { name, version });
  }
  return { copies: [...copies.values()], locals, problems };
}

/**
 * The non-local records (every versioned non-root entry that is neither a link,
 * `link: true`, nor a local record, a `resolved` value starting `workspace:`,
 * `file:` or `link:`; their origin is not checked), local records and
 * package count in a v2/v3 package-lock.json. The package count is every non-root `packages` entry,
 * including links: that is the number npm's report counts as dependencies.
 *
 * @returns {{ copies: Array<{entry: string, name: string, version: string}>,
 *             locals: Array<{entry: string, kind: string}>,
 *             problems: string[], packageCount: number }}
 */
export function collectNpmRecords(lock) {
  const copies = [];
  const locals = [];
  const problems = [];
  let packageCount = 0;
  const version = lock && typeof lock === "object" ? lock.lockfileVersion : undefined;
  if (version !== 2 && version !== 3) {
    return {
      copies,
      locals,
      problems: [`a v2 or v3 lockfile is required; lockfileVersion found: ${JSON.stringify(version) ?? "missing"}`],
      packageCount,
    };
  }
  const packages = lock.packages;
  if (packages === null || typeof packages !== "object" || Array.isArray(packages)) {
    return { copies, locals, problems: ["no `packages` map"], packageCount };
  }
  for (const [entry, value] of Object.entries(packages)) {
    if (entry === "") continue;
    packageCount++;
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      problems.push(`entry ${entry} is not an object`);
      continue;
    }
    if (value.link === true) {
      locals.push({ entry, kind: "link" });
      continue;
    }
    const resolved = value.resolved;
    if (typeof resolved === "string" && LOCAL_VERSION_RE.test(resolved)) {
      locals.push({ entry, kind: resolved.slice(0, resolved.indexOf(":")) });
      continue;
    }
    const locked = value.version;
    if (typeof locked !== "string" || locked === "") {
      problems.push(`entry ${entry} has no version`);
      continue;
    }
    const marker = entry.lastIndexOf("node_modules/");
    const fallback = marker === -1 ? entry : entry.slice(marker + "node_modules/".length);
    const name = typeof value.name === "string" && value.name !== "" ? value.name : fallback;
    copies.push({ entry, name, version: locked });
  }
  return { copies, locals, problems, packageCount };
}

/**
 * Validate a `bun audit --json` report and match it against the lock's copies.
 *
 * Contract: `{}` is clean; every top-level value is a non-empty array of
 * advisories; every advisory carries a string with a GHSA-formatted ID and a
 * non-empty, parseable `vulnerable_versions` range. A finding is (lockfile,
 * name@version, GHSA) for each copy whose version satisfies the range; a range
 * that matches no locked copy is a problem.
 *
 * @returns {{ findings: Array<{lockfile: string, name: string, version: string, ghsa: string}>,
 *             problems: string[] }}
 */
export function evaluateBunReport({ report, copies, lockfile }) {
  const problems = [];
  const findings = [];
  if (report === null || typeof report !== "object" || Array.isArray(report)) {
    return { findings, problems: ["top level is not an object"] };
  }
  for (const [name, advisories] of Object.entries(report)) {
    if (!Array.isArray(advisories) || advisories.length === 0) {
      problems.push(`advisories for ${name} are not a non-empty array`);
      continue;
    }
    for (const advisory of advisories) {
      if (advisory === null || typeof advisory !== "object" || Array.isArray(advisory)) {
        problems.push(`an advisory for ${name} is not an object`);
        continue;
      }
      const ghsa = ghsaFromUrl(advisory.url);
      if (ghsa === null) {
        problems.push(`an advisory for ${name} has no GHSA url`);
        continue;
      }
      if (
        typeof advisory.vulnerable_versions !== "string" ||
        advisory.vulnerable_versions.trim() === ""
      ) {
        problems.push(`an advisory for ${name} has no vulnerable_versions`);
        continue;
      }
      if (!isValidRange(advisory.vulnerable_versions)) {
        problems.push(`an advisory for ${name} has an unreadable range: ${advisory.vulnerable_versions}`);
        continue;
      }
      let matched = false;
      for (const copy of copies) {
        if (copy.name !== name) continue;
        if (satisfies(copy.version, advisory.vulnerable_versions)) {
          matched = true;
          findings.push({ lockfile, name, version: copy.version, ghsa });
        }
      }
      if (!matched) {
        problems.push(`an advisory for ${name} range ${advisory.vulnerable_versions} matches no locked copy`);
      }
    }
  }
  return { findings: dedupeFindings(findings), problems };
}

/**
 * Validate an `npm audit --json` v2 report and match it against the lock.
 *
 * Every reported entry is accounted for: it carries at least one direct `via`
 * object, or every string `via` names another reported entry. Each direct
 * object must name its own entry, carry a string with a GHSA-formatted ID and
 * a range, and match at least one of the entry's nodes in the lock. Entries
 * reached only through strings are not findings on their own copy.
 * `metadata.dependencies.total` must equal the lock's non-root package count,
 * which catches an empty report.
 *
 * @returns {{ findings: Array<{lockfile: string, name: string, version: string, ghsa: string}>,
 *             problems: string[] }}
 */
export function evaluateNpmReport({ lock, report, lockfile, packageCount }) {
  const problems = [];
  const findings = [];
  if (report === null || typeof report !== "object" || Array.isArray(report)) {
    return { findings, problems: ["top level is not an object"] };
  }
  if (report.auditReportVersion !== 2) {
    problems.push(`auditReportVersion is ${JSON.stringify(report.auditReportVersion)}; expected 2`);
  }
  if (Object.hasOwn(report, "error")) {
    problems.push(`report carries an error: ${JSON.stringify(report.error)}`);
  }
  const vulnerabilities = report.vulnerabilities;
  if (vulnerabilities === null || typeof vulnerabilities !== "object" || Array.isArray(vulnerabilities)) {
    problems.push("no `vulnerabilities` object");
  }
  const metadata = report.metadata;
  if (metadata === null || typeof metadata !== "object" || Array.isArray(metadata)) {
    problems.push("no `metadata` object");
  }
  if (problems.length > 0) return { findings, problems };

  const entries = Object.entries(vulnerabilities);
  if (metadata.vulnerabilities?.total !== entries.length) {
    problems.push(
      `metadata.vulnerabilities.total ${JSON.stringify(metadata.vulnerabilities?.total)} does not equal the ${entries.length} reported entries`,
    );
  }
  if (metadata.dependencies?.total !== packageCount) {
    problems.push(
      `coverage: metadata.dependencies.total ${JSON.stringify(metadata.dependencies?.total)} does not equal the lock's ${packageCount} non-root packages`,
    );
  }

  const packages = lock.packages;
  for (const [name, entry] of entries) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      problems.push(`entry ${name} is not an object`);
      continue;
    }
    const vias = entry.via;
    if (!Array.isArray(vias) || vias.length === 0) {
      problems.push(`entry ${name} has no via list`);
      continue;
    }
    const nodes = entry.nodes;
    if (!Array.isArray(nodes) || nodes.length === 0) {
      problems.push(`entry ${name} has no nodes`);
      continue;
    }
    const versions = new Map();
    for (const node of nodes) {
      if (typeof node !== "string") {
        problems.push(`entry ${name} has a non-string node`);
        continue;
      }
      const locked = packages[node];
      if (locked === null || typeof locked !== "object" || Array.isArray(locked)) {
        problems.push(`entry ${name} names node ${node}, which is not in the lock's packages`);
        continue;
      }
      if (typeof locked.version !== "string" || locked.version === "") {
        problems.push(`entry ${name} names node ${node}, which has no version`);
        continue;
      }
      versions.set(node, locked.version);
    }
    for (const via of vias) {
      if (typeof via === "string") {
        if (!Object.hasOwn(vulnerabilities, via)) {
          problems.push(`entry ${name} via ${JSON.stringify(via)} names no reported entry`);
        }
        continue;
      }
      if (via === null || typeof via !== "object" || Array.isArray(via)) {
        problems.push(`entry ${name} has an unreadable via`);
        continue;
      }
      if (via.name !== name) {
        problems.push(`entry ${name} via names ${JSON.stringify(via.name)}`);
        continue;
      }
      const ghsa = ghsaFromUrl(via.url);
      if (ghsa === null) {
        problems.push(`entry ${name} via has no GHSA url`);
        continue;
      }
      if (typeof via.range !== "string" || via.range.trim() === "") {
        problems.push(`entry ${name} via has no range`);
        continue;
      }
      if (!isValidRange(via.range)) {
        problems.push(`entry ${name} via has an unreadable range: ${via.range}`);
        continue;
      }
      let matched = false;
      for (const [node, locked] of versions) {
        if (satisfies(locked, via.range)) {
          matched = true;
          findings.push({ lockfile, name, version: locked, ghsa });
        }
      }
      if (!matched) {
        problems.push(`entry ${name} via range ${via.range} matches no node in the lock`);
      }
    }
  }
  return { findings: dedupeFindings(findings), problems };
}

/** Deduplicate findings by lockfile, name, version and GHSA (several nodes can share a copy). */
export function dedupeFindings(findings) {
  const out = new Map();
  for (const finding of findings) {
    out.set(`${finding.lockfile}\0${finding.name}@${finding.version}\0${finding.ghsa}`, finding);
  }
  return [...out.values()];
}
