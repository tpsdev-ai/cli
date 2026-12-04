/**
 * check-dep-ages-collect.mjs — pure logic for the dependency release-age gate.
 *
 * Exported for scripts/check-dep-ages.mjs (the CLI, run by CI) and for
 * test/check-dep-ages.test.ts. Nothing here touches the filesystem or the
 * network, so its logic is exercised by tests over literal inputs.
 *
 */

/** The lowest threshold the gate accepts: cli#529 set a 7-day gate. */
export const MIN_RELEASE_AGE_SECONDS = 7 * 24 * 60 * 60;

/**
 * `minimumReleaseAge` (seconds) from bunfig's `install` table as Bun's TOML
 * parser returned it (scripts/check-dep-ages.mjs gets the table from `Bun.TOML.parse`).
 *
 * @returns {{ seconds: number | null, error: string | null }}
 */
export function thresholdFromInstallTable(install) {
  const table = install !== null && typeof install === "object" && !Array.isArray(install) ? install : {};
  const value = table.minimumReleaseAge;
  if (value === undefined) return { seconds: null, error: "the key is missing" };
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return { seconds: null, error: `expected a non-negative number of seconds, got ${JSON.stringify(value)}` };
  }
  if (value < MIN_RELEASE_AGE_SECONDS) {
    return { seconds: null, error: `${value} is below the ${MIN_RELEASE_AGE_SECONDS}-second (7-day) floor` };
  }
  return { seconds: value, error: null };
}

/**
 * Parse bun.lock. It is JSON with trailing commas (bun writes JSONC), which
 * JSON.parse rejects, so drop a comma that is followed only by whitespace and
 * a closing brace/bracket — a comma inside a string is left alone.
 */
export function parseBunLock(text) {
  let cleaned = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      cleaned += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      cleaned += ch;
      continue;
    }
    if (ch === ",") {
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j])) j++;
      if (text[j] === "}" || text[j] === "]") continue; // trailing comma
    }
    cleaned += ch;
  }
  return JSON.parse(cleaned);
}

/**
 * The external, resolved (name, version) pairs in a parsed bun.lock.
 *
 * A `packages` entry is `["name@version", …]`; its key is the bare name at the
 * root or `parent/name` for a nested copy, so the spec in the value is the
 * one to split. Deduplicated by `name@version` — several keys can carry the
 * same resolution.
 *
 * @returns Array<{name: string, version: string}>
 */
export function collectResolvedDeps(lock) {
  const out = new Map();
  const packages = lock && typeof lock === "object" ? lock.packages : null;
  if (!packages || typeof packages !== "object") return [];
  for (const value of Object.values(packages)) {
    if (!Array.isArray(value) || typeof value[0] !== "string") continue;
    const spec = value[0];
    const at = spec.lastIndexOf("@");
    if (at <= 0) continue;
    const name = spec.slice(0, at);
    const version = spec.slice(at + 1);
    if (!name || !version) continue;
    if (version.startsWith("workspace:")) continue; // local workspace link
    out.set(`${name}@${version}`, { name, version });
  }
  return [...out.values()];
}

/** The `package-lock.json` paths in a list of repository-relative file paths. */
export function lockfilesFromFileList(paths) {
  return [...new Set(paths.filter((path) => path.split("/").pop() === "package-lock.json"))].sort();
}

/**
 * Accepted canonical registry tarball form:
 * `https://registry.npmjs.org/<name>/-/<basename>-<version>.tgz` (also http).
 * Query strings and percent-encoded path components are refused.
 */
const REGISTRY_TARBALL_RE = /^https?:\/\/registry\.npmjs\.org\/((?:@[^/]+\/)?[^/]+)\/-\/([^/]+)\.tgz$/;

/** The `node_modules/...` path segment that names an entry, scoped name included. */
function entryPackageName(entry, marker) {
  return entry.slice(marker + "node_modules/".length);
}

/**
 * Collect npm lockfile v2/v3 entries by the package identified by a canonical
 * registry tarball URL, or by recorded name@version without `resolved`.
 * Refuse URL/name/version disagreement, non-canonical registry URLs and git.
 * Skip the root, `link: true`, and unencoded local `file:`/`workspace:` entries.
 * `inBundle` does not exempt an entry; missing publish times refuse closed.
 * Without a recorded name, use the last `node_modules/` path segment.
 *
 * Model source: npm@11.19.0/node_modules/@npmcli/arborist (version 9.9.1),
 * lib/arborist/reify.js:743-750 selects `resolved` or package name@version;
 * :775-778 passes `resolved` to pacote.extract.
 * npm docs/content/configuring-npm/package-lock-json.md:35 gives shrinkwrap
 * precedence; docs/content/commands/npm-ci.md:27-28 says ci does not write locks.
 * The gate therefore refuses tracked npm-shrinkwrap.json files, and the helper
 * refuses non-empty prefixes before copying package-lock.json.
 *
 * @returns {{ deps: Array<{name: string, version: string, lockfile: string}>,
 *             problems: Array<{lockfile: string, entry: string, message: string}> }}
 */
export function collectNpmLockDeps(lock, lockfile) {
  const deps = [];
  const problems = [];
  const version = lock?.lockfileVersion;
  if (version !== 2 && version !== 3) {
    return {
      deps,
      problems: [{ lockfile, entry: "", message: `a v2 or v3 lockfile is required; lockfileVersion found: ${JSON.stringify(version) ?? "missing"}` }],
    };
  }
  const packages = lock && typeof lock === "object" ? lock.packages : null;
  if (!packages || typeof packages !== "object" || Array.isArray(packages)) {
    return {
      deps,
      problems: [{ lockfile, entry: "", message: "no `packages` map" }],
    };
  }
  for (const [entry, value] of Object.entries(packages)) {
    if (entry === "") continue;
    const marker = entry.lastIndexOf("node_modules/");
    if (marker === -1 || (marker !== 0 && entry[marker - 1] !== "/")) continue;
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      problems.push({ lockfile, entry, message: "entry is not an object" });
      continue;
    }
    if (value.link === true) continue;
    const name =
      typeof value.name === "string" && value.name !== ""
        ? value.name
        : entryPackageName(entry, marker);
    const resolved = value.resolved;
    if (typeof resolved !== "string") {
      const version = value.version;
      if (typeof version !== "string" || version === "") {
        problems.push({ lockfile, entry, message: "entry with no `resolved` URL has no version" });
        continue;
      }
      deps.push({ name, version, lockfile });
      continue;
    }
    if (/[?#]/.test(resolved)) {
      problems.push({ lockfile, entry, message: `resolved URL has a query or fragment delimiter: ${resolved}` });
      continue;
    }
    const urlPath = resolved.replace(/^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/?#]*/, "").split(/[?#]/, 1)[0];
    if (urlPath.includes("%")) {
      problems.push({ lockfile, entry, message: `resolved URL has a percent-encoded path component: ${resolved}` });
      continue;
    }
    if (/^(?:file|workspace):/.test(resolved)) continue;
    if (/^git(?:\+|:)/.test(resolved)) {
      problems.push({
        lockfile,
        entry,
        message: `resolved URL is a git dependency, which has no publish time: ${resolved}`,
      });
      continue;
    }
    const version = value.version;
    if (typeof version !== "string" || version === "") {
      problems.push({ lockfile, entry, message: "registry-resolved entry has no version" });
      continue;
    }
    const match = resolved.match(REGISTRY_TARBALL_RE);
    if (match === null) {
      problems.push({ lockfile, entry, message: `resolved URL is not a registry tarball URL: ${resolved}` });
      continue;
    }
    const urlName = match[1];
    const basename = urlName.slice(urlName.lastIndexOf("/") + 1);
    const file = match[2];
    if (!file.startsWith(`${basename}-`)) {
      problems.push({ lockfile, entry, message: `resolved URL file name does not match ${urlName}: ${resolved}` });
      continue;
    }
    const urlVersion = file.slice(basename.length + 1);
    if (urlName !== name) {
      problems.push({ lockfile, entry, message: `resolved URL identifies ${urlName}, but the entry records ${name}` });
      continue;
    }
    if (urlVersion !== version) {
      problems.push({
        lockfile,
        entry,
        message: `resolved URL identifies ${urlName}@${urlVersion}, but the entry records version ${version}`,
      });
      continue;
    }
    deps.push({ name: urlName, version: urlVersion, lockfile });
  }
  return { deps, problems };
}

/**
 * The semver grammar the exception gate accepts, shared with the exact-pin
 * check and the lockfile audit so they read a version the same way.
 */
export const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

/** The expiry grammar: four digits for the year, then a two-digit month and day. */
const EXPIRY_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * The UTC instant at the start of an expiry day, or null when the value is not
 * a real calendar day (a month outside 01-12, or a day the month lacks).
 *
 * @returns {number | null}
 */
export function expiryDayMs(value) {
  if (!EXPIRY_DATE_RE.test(value)) return null;
  const [year, month, day] = value.split("-").map(Number);
  if (month < 1 || month > 12 || day < 1) return null;
  const date = new Date(0);
  date.setUTCHours(0, 0, 0, 0);
  // An overflowing day (2023-02-29) rolls into the next month; the component
  // round-trip below rejects it instead of accepting the rolled-over date.
  date.setUTCFullYear(year, month - 1, day);
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return null;
  }
  return date.getTime();
}

/**
 * Parse `docs/audit-exceptions.md` entries after `## Exceptions`; validate every
 * subsequent nonblank line. An entry is keyed by its lockfile and name@version.
 * This parser has no findings input: the caller checks, after collecting
 * findings, that every GHSA token is currently reported for that copy.
 * Expiry dates include their UTC day.
 *
 * @returns {{ entries: Map<string, {lockfile: string, name: string, version: string,
 *             ghsas: Set<string>, expires: string, reason: string, line: number}>,
 *             errors: Array<{line: number, text: string, message: string, key: string | null}> }}
 */
export function parseAuditExceptions(text, nowMs = Date.now()) {
  const entries = new Map();
  const errors = [];
  const now = new Date(nowMs);
  const todayMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const lines = String(text).split(/\r?\n/);
  const HEADING = /^## Exceptions$/;
  const GHSA = "GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}";
  const ENTRY = new RegExp(
    `^-\\s+(\\S+)\\s+(\\S+@\\S+)\\s+((?:${GHSA})(?:\\s*,\\s*${GHSA})*)\\s*\\|\\s*expires:([^\\s|]+)\\s*\\|\\s*reason:\\s*(\\S.*)$`,
  );
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    if (HEADING.test(lines[i].trim())) {
      start = i + 1;
      break;
    }
  }
  if (start === -1) {
    return {
      entries,
      errors: [
        {
          line: 0,
          text: "",
          message: "no `## Exceptions` heading — the exception list could not be located",
        },
      ],
    };
  }
  for (let i = start; i < lines.length; i++) {
    const t = lines[i].trim();
    if (!t) continue;
    const line = i + 1;
    const m = t.match(ENTRY);
    if (!m) {
      errors.push({
        line,
        text: t,
        key: null,
        message:
          "malformed audit exception: expected `- <lockfile> <name>@<version> GHSA-a,GHSA-b | expires:YYYY-MM-DD | reason: ...`",
      });
      continue;
    }
    const [, lockfile, key, ghsaList, date, reason] = m;
    if (lockfile.startsWith("/") || lockfile.split("/").includes("..")) {
      errors.push({ line, text: t, key, message: `lockfile must be a repository-relative path: ${lockfile}` });
      continue;
    }
    const name = key.slice(0, key.lastIndexOf("@"));
    const version = key.slice(key.lastIndexOf("@") + 1);
    if (!name || !SEMVER_RE.test(version)) {
      errors.push({ line, text: t, key, message: `invalid semver: ${key}` });
      continue;
    }
    const ghsas = ghsaList.split(",").map((token) => token.trim());
    if (new Set(ghsas).size !== ghsas.length) {
      errors.push({ line, text: t, key, message: `repeated GHSA token in: ${ghsaList}` });
      continue;
    }
    const expiresMs = expiryDayMs(date);
    if (expiresMs === null) {
      errors.push({ line, text: t, key, message: `invalid expiry date: ${date}` });
      continue;
    }
    if (expiresMs < todayMs) {
      errors.push({ line, text: t, key, message: `exception expired on ${date}` });
      continue;
    }
    const entryKey = `${lockfile} ${key}`;
    if (entries.has(entryKey)) {
      errors.push({ line, text: t, key, message: `duplicate exception for ${entryKey}` });
      continue;
    }
    entries.set(entryKey, {
      lockfile,
      name,
      version,
      ghsas: new Set(ghsas),
      expires: date,
      reason: reason.trim(),
      line,
    });
  }
  return { entries, errors };
}

/**
 * Parse entries after `## Exceptions`; validate every subsequent nonblank line.
 * Expiry dates include their UTC day.
 *
 * @returns {{ entries: Map<string, {expires: string, reason: string, line: number}>,
 *             errors: Array<{line: number, text: string, message: string, key: string | null}> }}
 *   A rejected line that still carried a `name@version` token reports it as
 *   `key`, so a caller can tell which package an expired or invalid entry named.
 */
export function parseExceptions(text, nowMs = Date.now()) {
  const entries = new Map();
  const errors = [];
  const now = new Date(nowMs);
  const todayMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const lines = String(text).split(/\r?\n/);
  const HEADING = /^## Exceptions$/;
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    if (HEADING.test(lines[i].trim())) {
      start = i + 1;
      break;
    }
  }
  if (start === -1) {
    return {
      entries,
      errors: [
        {
          line: 0,
          text: "",
          message: "no `## Exceptions` heading — the exception list could not be located",
        },
      ],
    };
  }
  for (let i = start; i < lines.length; i++) {
    const t = lines[i].trim();
    if (!t) continue;
    const line = i + 1;
    const m = t.match(
      /^-\s+(\S+@\S+)\s*\|\s*expires:([^\s|]+)\s*\|\s*reason:\s*(\S.*)$/,
    );
    if (!m) {
      errors.push({
        line,
        text: t,
        key: null,
        message:
          "malformed exception: expected `- name@version | expires:YYYY-MM-DD | reason: ...`",
      });
      continue;
    }
    const [, key, date, reason] = m;
    const version = key.slice(key.lastIndexOf("@") + 1);
    if (!SEMVER_RE.test(version)) {
      errors.push({ line, text: t, key, message: `invalid semver: ${key}` });
      continue;
    }
    const expiresMs = expiryDayMs(date);
    if (expiresMs === null) {
      errors.push({ line, text: t, key, message: `invalid expiry date: ${date}` });
      continue;
    }
    if (expiresMs < todayMs) {
      errors.push({ line, text: t, key, message: `exception expired on ${date}` });
      continue;
    }
    entries.set(key, { expires: date, reason: reason.trim(), line });
  }
  return { entries, errors };
}

/**
 * Split the resolved deps into: young (published within the gate), uncovered
 * young (young with no valid exception — what fails the gate), covered young,
 * and missing (no publish time was available for the pair).
 *
 * A pair is young when its publish time is strictly after `now - gateSeconds`.
 * A pair exactly at the threshold is old enough.
 *
 * @param deps Array<{name, version}>
 * @param publishTimes Map<"name@version", epoch-ms>
 * @param exceptionEntries Map<"name@version", {expires, reason}>
 * @returns {{ young, uncovered, covered, missing }}
 */
export function evaluateAges({ deps, publishTimes, gateSeconds, nowMs, exceptionEntries }) {
  const cutoff = nowMs - gateSeconds * 1000;
  const young = [];
  const covered = [];
  const uncovered = [];
  const missing = [];
  for (const dep of deps) {
    const key = `${dep.name}@${dep.version}`;
    const publishedAt = publishTimes.get(key);
    if (publishedAt === undefined) {
      missing.push(dep);
      continue;
    }
    if (publishedAt <= cutoff) continue;
    const exception = exceptionEntries.get(key) ?? null;
    const row = {
      ...dep,
      publishedAt,
      ageDays: (nowMs - publishedAt) / (24 * 60 * 60 * 1000),
      exception,
    };
    young.push(row);
    (exception ? covered : uncovered).push(row);
  }
  return { young, uncovered, covered, missing };
}

/**
 * The exclusion list from bunfig's `install` table as Bun's TOML parser returned
 * it (scripts/check-dep-ages.mjs gets the table from `Bun.TOML.parse`).
 *
 * @returns {{ names: string[], error: string | null }}
 */
export function excludesFromInstallTable(install) {
  const refuse = (detail) => ({
    names: [], error: `unparseable minimumReleaseAgeExcludes: ${detail}`,
  });
  if (install === null || install === undefined) return { names: [], error: null };
  if (typeof install !== "object" || Array.isArray(install)) return refuse("install is not a table");
  const names = install.minimumReleaseAgeExcludes;
  if (names === undefined) return { names: [], error: null };
  if (!Array.isArray(names) || names.some((name) => typeof name !== "string")) {
    return refuse("expected an array of strings");
  }
  return { names, error: null };
}

/** A bare version such as `4.7.10`; a range, tag or URL is not an exact pin. */
export function isExactVersionPin(spec) {
  return typeof spec === "string" && SEMVER_RE.test(spec.trim());
}

/** The package name in an `name@version` key (`@scope/pkg@1.2.3` keeps its scope). */
function exceptionName(key) {
  return key.slice(0, key.lastIndexOf("@"));
}

const DEP_FIELDS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies", "overrides"];

function pathSegments(path, negated = false) {
  if (negated && (path.includes("\\") || path.split("/").some((segment) => segment === "" || segment === "."))) {
    throw new Error("unsupported negated spelling: empty or `.` path segment, or backslash");
  }
  return String(path)
    .split(/[\\/]/)
    .filter((segment) => segment !== "" && segment !== ".");
}

/**
 * Bun's `detect_glob_syntax`: a pattern is a glob when it is `!`-prefixed or
 * carries a `*`, `{`, `[` or `?`.
 */
function isGlobPattern(pattern) {
  if (pattern.startsWith("!")) return true;
  return /[*{[?]/.test(pattern);
}

/** Strip every leading `!`; an odd count is a negation. */
function stripNegation(pattern) {
  let i = 0;
  while (i < pattern.length && pattern[i] === "!") i++;
  return { inner: pattern.slice(i), negated: i % 2 === 1 };
}

/** Split a brace body on its top-level commas (a comma inside `{...}` or `[...]` is a member). */
function splitBraceAlternatives(body) {
  const alternatives = [];
  let depth = 0;
  let inClass = false;
  let start = 0;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch === "[") inClass = true;
    else if (ch === "]") inClass = false;
    else if (!inClass && ch === "{") depth++;
    else if (!inClass && ch === "}") depth--;
    else if (!inClass && depth === 0 && ch === ",") {
      alternatives.push(body.slice(start, i));
      start = i + 1;
    }
  }
  alternatives.push(body.slice(start));
  return alternatives;
}

/**
 * Expand `{a,b}` into its alternatives (Bun matches one comma-separated branch;
 * branches nest). A branch that spans a separator is not a form Bun's directory
 * walk expands, so the whole pattern matches nothing — `null` reports that.
 */
function expandBraces(pattern) {
  const expanded = [];
  const recurse = (current) => {
    const open = current.indexOf("{");
    if (open === -1) {
      expanded.push(current);
      return true;
    }
    let depth = 0;
    let close = -1;
    for (let i = open; i < current.length; i++) {
      if (current[i] === "{") depth++;
      else if (current[i] === "}") {
        depth--;
        if (depth === 0) {
          close = i;
          break;
        }
      }
    }
    if (close === -1) return false;
    const body = current.slice(open + 1, close);
    if (body.includes("/")) return false;
    for (const alternative of splitBraceAlternatives(body)) {
      if (!recurse(current.slice(0, open) + alternative + current.slice(close + 1))) return false;
    }
    return true;
  };
  return recurse(pattern) ? expanded : null;
}

const REGEX_SPECIAL = /[.+^${}()|[\]\\]/;

/**
 * One class member, escaped for a `u`-mode regex: a `]` is literal once the class
 * scanner has taken it as the first member, a backslash is doubled, and a
 * non-ASCII code point is an explicit code-point escape. `[...members]` in the
 * caller walks code points, so a supplementary character is one member.
 */
function classMember(ch) {
  if (ch === "\\") return "\\\\";
  if (ch === "]") return "\\]";
  const codePoint = ch.codePointAt(0);
  return codePoint >= 0x80 ? `\\u{${codePoint.toString(16)}}` : ch;
}

/**
 * Whether one glob segment matches one path segment: `*` and `?` stay inside the
 * segment, `[...]` is a character class (`[!...]`/`[^...]` negate it, `a-z` is a
 * range) and `\` escapes the next character. The regex is compiled with `u`, so
 * `?` and a class member each match one code point, as Bun's glob does.
 */
function segmentRegex(pattern) {
  let source = "^";
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i];
    if (ch === "*") {
      source += "[^/]*";
      i++;
    } else if (ch === "?") {
      source += "[^/]";
      i++;
    } else if (ch === "[") {
      let end = i + 1;
      if (pattern[end] === "!" || pattern[end] === "^") end++;
      if (pattern[end] === "]") end++;
      while (end < pattern.length && pattern[end] !== "]") end++;
      if (end >= pattern.length) {
        source += "\\[";
        i++;
        continue;
      }
      const body = pattern.slice(i + 1, end);
      const negated = body.startsWith("!") || body.startsWith("^");
      const members = negated ? body.slice(1) : body;
      source += `[${negated ? "^" : ""}${[...members].map(classMember).join("")}]`;
      i = end + 1;
    } else if (ch === "\\" && i + 1 < pattern.length) {
      const next = pattern[i + 1];
      source += REGEX_SPECIAL.test(next) ? `\\${next}` : next;
      i += 2;
    } else {
      source += REGEX_SPECIAL.test(ch) ? `\\${ch}` : ch;
      i++;
    }
  }
  return new RegExp(`${source}$`, "u");
}

function matchGlobSegment(value, pattern) {
  return segmentRegex(pattern).test(value);
}

function globError(pattern) {
  try {
    const { inner } = stripNegation(pattern);
    pathSegments(inner, pattern.startsWith("!"));
    const expanded = expandBraces(inner);
    if (expanded === null) return null;
    for (const candidate of expanded) for (const segment of pathSegments(candidate, pattern.startsWith("!"))) segmentRegex(segment);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  return null;
}

/** Whether `{` and `[` appear, including braces inside a class body. */
function hasBraceGroupAndClass(pattern) {
  let brace = false;
  let klass = false;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "[") {
      klass = true;
    } else if (ch === "{") {
      brace = true;
    }
  }
  return brace && klass;
}

/**
 * Refuse leading `!` patterns; some spellings differ across supported Bun versions.
 * The gate reads workspace patterns when `minimumReleaseAgeExcludes` is non-empty.
 *
 * @returns {string | null} the reason, naming the shape and the remedy
 */
function versionDependentWorkspacePattern(pattern) {
  if (pattern.startsWith("!")) {
    return "it is `!`-negated, and Bun 1.3.10 and 1.4.4 resolve some negated spellings to different workspace sets; the gate refuses every negated pattern rather than guess. List only the directories to include";
  }
  return null;
}

/**
 * Conservatively refuse backslash escapes and patterns mixing braces and classes.
 *
 * @returns {string | null} the reason, naming the shape and the remedy
 */
function unsupportedWorkspacePattern(pattern) {
  if (pattern.includes("\\")) {
    return "it contains a backslash, which Bun reads as an escape of the next character; name the directory without the escape";
  }
  if (hasBraceGroupAndClass(pattern)) {
    return "it mixes a `{...}` brace group with a `[...]` character class, which is not simple to mirror; use one or the other";
  }
  return null;
}

/**
 * The gate accepts a smaller grammar than Bun.Glob: literals, `/`, `*`, `**`,
 * `?`, `[...]` classes and `{a,b}` alternatives. It refuses
 * `(`, `)` and `|` outside a class (Bun reads a paren
 * literally outside an extglob), the extended globs `?(...)`, `*(...)`,
 * `+(...)`, `@(...)` and `!(...)`, `..` inside a brace group, and a brace group
 * with an empty or `.` alternative. The gate reads workspace patterns only when
 * `minimumReleaseAgeExcludes` is non-empty.
 *
 * @returns {string | null} the reason and remedy
 */
function unmodelledGlobSyntax(pattern) {
  let braces = 0;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "\\") {
      i += 1; // an escape makes the next character a literal; escapes are refused separately
      continue;
    }
    if (ch === "[") {
      // Skip class contents here; segmentRegex interprets their ranges and negation.
      let end = i + 1;
      if (pattern[end] === "!" || pattern[end] === "^") end += 1;
      if (pattern[end] === "]") end += 1;
      while (end < pattern.length && pattern[end] !== "]") end += 1;
      if (end < pattern.length) i = end;
      continue;
    }
    if (ch === "(" || ch === ")" || ch === "|") {
      return "it uses glob syntax the gate does not model; use a literal directory name, `*`, `**`, `?`, a `[...]` class or `{a,b}` alternatives";
    }
    if (ch === "{") braces += 1;
    else if (ch === "}") braces = Math.max(0, braces - 1);
    else if (braces > 0 && ch === "." && pattern[i + 1] === ".") {
      return "it has `..` inside a brace group, which the gate does not model; list the directories explicitly";
    }
  }
  return null;
}

/**
 * Refuse an empty or `.` alternative inside a brace group, at any nesting level.
 *
 * @returns {string | null} the reason, naming the shape and the remedy
 */
function emptyBraceAlternative(pattern) {
  const hasEmpty = (text) => {
    let i = 0;
    while (i < text.length) {
      const open = text.indexOf("{", i);
      if (open === -1) return false;
      let depth = 0;
      let close = -1;
      for (let j = open; j < text.length; j++) {
        if (text[j] === "{") depth += 1;
        else if (text[j] === "}") {
          depth -= 1;
          if (depth === 0) {
            close = j;
            break;
          }
        }
      }
      if (close === -1) return false;
      for (const alternative of splitBraceAlternatives(text.slice(open + 1, close))) {
        if (alternative === "" || alternative === ".") return true;
        if (hasEmpty(alternative)) return true;
      }
      i = close + 1;
    }
    return false;
  };
  return hasEmpty(pattern)
    ? "it has an empty or `.` alternative inside a brace group; list the directories without an empty or `.` alternative"
    : null;
}

/** Whether the path segments match the (brace-expanded) glob segments; `**` spans segments. */
function matchSegments(value, glob) {
  function match(i, j) {
    if (j === glob.length) return i === value.length;
    if (glob[j] === "**") {
      for (let k = i; k <= value.length; k++) if (match(k, j + 1)) return true;
      return false;
    }
    return i < value.length && matchGlobSegment(value[i], glob[j]) && match(i + 1, j + 1);
  }
  return match(0, 0);
}

/** Whether a supported workspace glob matches a manifest's directory. */
function matchGlobDir(dir, pattern, negated = false) {
  const value = pathSegments(dir);
  // Bun's glob walk skips dot-directories; only a pattern without glob syntax reaches one.
  if ((negated || isGlobPattern(pattern)) && value.some((segment) => segment.startsWith("."))) return false;
  const expanded = expandBraces(pattern);
  if (expanded === null) return false;
  if (!negated) {
    for (const candidate of expanded) {
      if (matchSegments(value, pathSegments(candidate))) return true;
    }
    return false;
  }
  const segments = pathSegments(pattern, true);
  if (segments.length === 0 || value.length === 0) return false;
  const first = expandBraces(segments[0]);
  if (first === null || first.some((alternative) => matchGlobSegment(value[0], alternative))) {
    return false;
  }
  const rest = segments.slice(1);
  if (rest.length === 0) return value.length === 1;
  const alternatives = expandBraces(rest.join("/"));
  if (alternatives === null) return false;
  return alternatives.some((alternative) => matchSegments(value.slice(1), pathSegments(alternative)));
}

/**
 * The workspace patterns a root manifest declares, in Bun's two accepted shapes:
 * an array of strings, or an object whose `packages` key is an array of strings.
 * Any other shape is refused with a named error, because a shape the audit
 * misreads would hide the manifests Bun applies.
 *
 * @returns {{ patterns: string[], error: string | null }}
 */
export function workspacePatterns(workspaces) {
  if (workspaces === undefined) return { patterns: [], error: null };
  if (Array.isArray(workspaces)) {
    if (workspaces.some((pattern) => typeof pattern !== "string")) {
      return { patterns: [], error: "`workspaces` is an array, but not every entry is a string" };
    }
    return { patterns: workspaces, error: null };
  }
  if (workspaces !== null && typeof workspaces === "object") {
    const packages = workspaces.packages;
    if (!Array.isArray(packages) || packages.some((pattern) => typeof pattern !== "string")) {
      return {
        patterns: [],
        error: "`workspaces` is an object, but `workspaces.packages` is not an array of strings",
      };
    }
    return { patterns: packages, error: null };
  }
  return {
    patterns: [],
    error: "`workspaces` is neither an array of strings nor an object with a `packages` array",
  };
}

/**
 * Resolve supported workspace patterns; refuse unreadable shapes and spellings.
 *
 * `refuseVersionDependentPatterns` enables refusal of leading `!` patterns. It is off by
 * default so the parity tests can still record what the model resolves.
 * `auditExcludes` sets it, and the gate runs the audit only when
 * `minimumReleaseAgeExcludes` is non-empty.
 *
 * @param {Array<{path: string, json: object}>} manifests
 * @param {{ refuseVersionDependentPatterns?: boolean }} [options]
 * @returns {{ applied: Set<string>, error: string | null, pattern?: string }}
 *   `error` names a `workspaces` shape or pattern the audit cannot read; `applied`
 *   is then incomplete and must not be used. `pattern` is set only for a pattern.
 */
export function appliedManifestPaths(manifests, { refuseVersionDependentPatterns = false } = {}) {
  const applied = new Set(["package.json"]);
  const root = manifests.find((pj) => pj.path === "package.json");
  const { patterns, error } = workspacePatterns(root?.json?.workspaces);
  if (error !== null) return { applied, error };
  const literals = [];
  const globs = [];
  for (const raw of patterns) {
    if (raw === "" || raw === "." || raw === "./" || raw === ".\\") continue;
    const reason =
      (hasBraceGroupAndClass(raw) ? unsupportedWorkspacePattern(raw) : globError(raw)) ??
      unsupportedWorkspacePattern(raw) ??
      unmodelledGlobSyntax(raw) ??
      emptyBraceAlternative(raw);
    if (reason !== null) {
      return { applied, error: `workspaces pattern \`${raw}\` cannot be read: ${reason}`, pattern: raw };
    }
    if (refuseVersionDependentPatterns) {
      const versionReason = versionDependentWorkspacePattern(raw);
      if (versionReason !== null) {
        return { applied, error: `workspaces pattern \`${raw}\` cannot be read: ${versionReason}`, pattern: raw };
      }
    }
    if (isGlobPattern(raw)) globs.push(raw);
    else literals.push(raw);
  }
  const byDir = new Map();
  for (const pj of manifests) {
    if (pj.path === "package.json") continue;
    byDir.set(pathSegments(pj.path).slice(0, -1).join("/"), pj.path);
  }
  for (const literal of literals) {
    const path = byDir.get(pathSegments(literal).join("/"));
    if (path !== undefined) applied.add(path);
  }
  for (let i = 0; i < globs.length; i++) {
    const { inner, negated } = stripNegation(globs[i]);
    for (const [dir, path] of byDir) {
      if (!matchGlobDir(dir, inner, negated)) continue;
      const excluded = globs.slice(i + 1).some((later) => {
        const removed = stripNegation(later);
        return removed.negated && matchGlobDir(dir, removed.inner);
      });
      if (!excluded) applied.add(path);
    }
  }
  return { applied, error: null };
}

/**
 * Check bunfig's install-time excludes against the dated exceptions and the
 * exact pins Bun applies. Only a declaration Bun applies counts: an exact entry
 * in a dependency section of the root manifest (`package.json`) or of a manifest
 * a root `workspaces` pattern names, and in the root manifest's `overrides`. Bun
 * applies `overrides` from the root manifest, not from a nested one, so an
 * excluded name in a nested `overrides` is refused. A name pinned exactly only in
 * a manifest Bun does not apply is reported with that manifest's path. Bun 1.3.10
 * applies root `resolutions` (key `name` or `**\/name`) over a direct pin, and
 * ignores them while the root has an `overrides` key, so a resolutions key naming
 * an excluded package is refused in any manifest.
 *
 * @param {{ excludes: string[], exceptionEntries: Map<string, object>,
 *           exceptionErrors: Array<{key: string | null, message: string}>,
 *           packageJsons: Array<{path: string, json: object}> }}
 * @returns Array<{kind: "uncovered", name: string,
 *                 error: {message: string} | null}
 *             | {kind: "range", name: string, path: string, spec: string}
 *             | {kind: "nested-override", name: string, path: string}
 *             | {kind: "resolution", name: string, path: string, key: string}
 *             | {kind: "unused-manifest", name: string, path: string}
 *             | {kind: "unpinned", name: string}
 *             | {kind: "workspaces", message: string, pattern?: string}>
 */
export function auditExcludes({ excludes, exceptionEntries, exceptionErrors, packageJsons }) {
  const problems = [];
  const manifests = packageJsons ?? [];
  const { applied, error: workspacesError, pattern } = appliedManifestPaths(manifests, {
    refuseVersionDependentPatterns: true,
  });
  if (workspacesError !== null) return [{ kind: "workspaces", message: workspacesError, pattern }];
  for (const name of excludes ?? []) {
    let covered = false;
    for (const key of (exceptionEntries ?? new Map()).keys()) {
      if (exceptionName(key) === name) {
        covered = true;
        break;
      }
    }
    if (!covered) {
      const error =
        (exceptionErrors ?? []).find(
          (e) => typeof e?.key === "string" && exceptionName(e.key) === name,
        ) ?? null;
      problems.push({ kind: "uncovered", name, error });
    }
    let declared = false;
    const unappliedExact = [];
    for (const pj of manifests) {
      const isApplied = applied.has(pj.path);
      const resolutions = pj.json?.resolutions;
      if (resolutions && typeof resolutions === "object") {
        for (const key of Object.keys(resolutions)) {
          if ((key.startsWith("**/") ? key.slice(3) : key) === name) {
            problems.push({ kind: "resolution", name, path: pj.path, key });
          }
        }
      }
      for (const field of DEP_FIELDS) {
        const deps = pj.json?.[field];
        if (!deps || typeof deps !== "object" || !Object.hasOwn(deps, name)) continue;
        if (field === "overrides" && pj.path !== "package.json") {
          problems.push({ kind: "nested-override", name, path: pj.path });
          continue;
        }
        const spec = deps[name];
        if (isApplied) declared = true;
        if (!isExactVersionPin(spec)) {
          problems.push({ kind: "range", name, path: pj.path, spec });
        } else if (!isApplied) {
          unappliedExact.push(pj.path);
        }
      }
    }
    if (!declared) {
      if (unappliedExact.length > 0) {
        for (const path of unappliedExact) problems.push({ kind: "unused-manifest", name, path });
      } else {
        problems.push({ kind: "unpinned", name });
      }
    }
  }
  return problems;
}
