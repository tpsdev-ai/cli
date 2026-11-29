import { readFileSync } from "node:fs";
import { join } from "node:path";
import { load } from "js-yaml";

type WorkflowStep = { name?: string; run?: string; uses?: string; "working-directory"?: string; shell?: string; env?: Record<string, unknown> };
type WorkflowJob = {
  steps: WorkflowStep[];
  defaults?: { run?: { "working-directory"?: string; shell?: string } };
  env?: Record<string, unknown>;
  "runs-on"?: unknown;
  container?: unknown;
  strategy?: { matrix?: Record<string, unknown> | string };
};

/**
 * GitHub-hosted Linux and macOS runner labels whose unspecified-shell default
 * is `bash -e {0}`.  Read from GitHub's "GitHub-hosted runners" reference on
 * 2026-11-29.  Windows labels are absent: their default shell is PowerShell.
 */
const BASH_DEFAULT_LABELS = new Set([
  "ubuntu-slim",
  "ubuntu-latest",
  "ubuntu-24.04",
  "ubuntu-22.04",
  "ubuntu-26.04",
  "ubuntu-24.04-arm",
  "ubuntu-22.04-arm",
  "ubuntu-26.04-arm",
  "macos-15-intel",
  "macos-26-intel",
  "macos-latest",
  "macos-15",
  "macos-26",
  "xcode-27",
]);

/** A literal JSON array, or null when the text is not one. */
function literalArray(text: string): unknown[] | null {
  try {
    const parsed = JSON.parse(text);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * The literal arrays in an `include:` expression, or null for any other shape.
 * Accepted: `fromJSON('<literal>')` and
 * `<condition> && fromJSON('<literal>') || fromJSON('<literal>')`, where the
 * condition has no `fromJSON` or `||` and nothing follows either call.
 */
function includeLiterals(expression: string): unknown[][] | null {
  const inner = expression.trim().match(/^\$\{\{(.*)\}\}$/)?.[1]?.trim();
  if (inner === undefined) return null;
  const single = inner.match(/^fromJSON\('([^']*)'\)$/);
  if (single !== null) {
    const parsed = literalArray(single[1]);
    return parsed === null ? null : [parsed];
  }
  const branches = inner.match(/^(.*?)\s*&&\s*fromJSON\('([^']*)'\)\s*\|\|\s*fromJSON\('([^']*)'\)$/);
  if (branches === null) return null;
  if (branches[1].includes("fromJSON") || branches[1].includes("||")) return null;
  const left = literalArray(branches[2]);
  const right = literalArray(branches[3]);
  return left === null || right === null ? null : [left, right];
}

/**
 * Every value `runs-on` can take, or null when it cannot be read statically.
 * A `${{ matrix.K }}` reads K from a literal matrix list and/or from literal
 * entries of `include`; any other `runs-on` shape is unknown.
 */
function runnerLabels(job: WorkflowJob): string[] | null {
  const runsOn = job["runs-on"];
  if (typeof runsOn !== "string") return null;
  const key = runsOn.match(/^\$\{\{\s*matrix\.([A-Za-z0-9_-]+)\s*\}\}$/)?.[1];
  if (key === undefined) return runsOn.includes("${{") ? null : [runsOn];
  const matrix = job.strategy?.matrix;
  if (matrix === undefined || typeof matrix !== "object" || matrix === null || Array.isArray(matrix)) return null;
  const labels: string[] = [];
  const direct = matrix[key];
  if (direct !== undefined) {
    if (!Array.isArray(direct) || !direct.every((value) => typeof value === "string")) return null;
    labels.push(...direct);
  }
  const include = matrix.include;
  if (typeof include === "string") {
    const literals = includeLiterals(include);
    if (literals === null) return null;
    for (const literal of literals) {
      for (const entry of literal) {
        if (entry === null || typeof entry !== "object") return null;
        const value = (entry as Record<string, unknown>)[key];
        if (value === undefined) continue;
        if (typeof value !== "string") return null;
        labels.push(value);
      }
    }
  } else if (include !== undefined) {
    if (!Array.isArray(include)) return null;
    for (const entry of include) {
      if (entry === null || typeof entry !== "object") return null;
      const value = (entry as Record<string, unknown>)[key];
      if (value === undefined) continue;
      if (typeof value !== "string") return null;
      labels.push(value);
    }
  }
  return labels.length === 0 ? null : labels;
}

/** The step's lint classification: bash when every runner label is in the set and no container is set; otherwise unknown. */
function runnerDefaultShell(job: WorkflowJob): string | undefined {
  if (job.container !== undefined) return undefined;
  // GitHub refuses a job with no runs-on, so its steps never run; classify it bash.
  if (job["runs-on"] === undefined) return "bash";
  const labels = runnerLabels(job);
  return labels !== null && labels.every((label) => BASH_DEFAULT_LABELS.has(label)) ? "bash" : undefined;
}

type SourceLines = WeakMap<object, Map<string, number>>;

export function parseWorkflow(source: string, locations?: SourceLines) {
  const stack: { line: number; children: { value: unknown; line: number }[] }[] = [];
  return load(source, locations === undefined ? undefined : {
    listener(event, state) {
      if (event === "open") {
        stack.push({ line: state.line + 1, children: [] });
        return;
      }
      const node = stack.pop();
      if (node === undefined) return;
      if (state.kind === "mapping" && state.result !== null && typeof state.result === "object") {
        const keys = new Map<string, number>();
        for (let index = 0; index + 1 < node.children.length; index += 2) {
          const key = node.children[index];
          if (key.value === "<<") {
            const merged = node.children[index + 1].value;
            for (const source of Array.isArray(merged) ? merged : [merged]) {
              if (source === null || typeof source !== "object") continue;
              for (const [name, line] of locations.get(source) ?? []) {
                if (!keys.has(name)) keys.set(name, line);
              }
            }
          } else if (typeof key.value === "string") keys.set(key.value, key.line);
        }
        if (keys.size > 0) locations.set(state.result, keys);
      }
      stack.at(-1)?.children.push({ value: state.result, line: node.line });
    },
  }) as { jobs: Record<string, WorkflowJob>; defaults?: WorkflowJob["defaults"]; env?: Record<string, unknown> };
}

export function scanQuotedValue(value: string): string[] | null {
  if (/^'[^'\r\n]*'$/.test(value)) return [];
  if (value.length < 2 || value[0] !== '"' || value[value.length - 1] !== '"') return null;
  const names: string[] = [];
  const end = value.length - 1;
  for (let index = 1; index < end;) {
    const char = value[index++];
    if (/[A-Za-z0-9_./ :+-]/.test(char)) continue;
    if (char !== "$") return null;
    const braced = value[index] === "{";
    if (braced) index++;
    const start = index;
    if (index >= end || !/[A-Za-z_]/.test(value[index])) return null;
    index++;
    while (index < end && /[A-Za-z0-9_]/.test(value[index])) index++;
    names.push(value.slice(start, index));
    if (braced && value[index++] !== "}") return null;
  }
  return names;
}

function resolveRepoDir(base: string, target: string, label: string): string {
  const parts: string[] = [];
  const fold = (path: string) => {
    for (const segment of path.split("/")) {
      if (segment === "" || segment === ".") continue;
      if (segment === "..") {
        if (parts.length === 0) throw new Error(`${label}: ${path} leaves the repository root`);
        parts.pop();
      } else parts.push(segment);
    }
  };
  // The base is normalized too: an anchor such as `scripts/../..` names the
  // path it resolves to, not a literal segment sequence.
  fold(base);
  fold(target);
  return parts.join("/");
}

/** resolveRepoDir for a followed script's own anchor: a path that leaves the root is null, not an error. */
function tryResolveRepoDir(base: string, target: string, label: string): string | null {
  try {
    return resolveRepoDir(base, target, label);
  } catch {
    return null;
  }
}

type PhysicalLine = { text: string; line: number };

/** Split a run block into physical lines. No continuation is joined and no comment is stripped. */
function physicalLines(run: string): PhysicalLine[] {
  const lines: PhysicalLine[] = [];
  const parts = run.split("\n");
  for (let index = 0; index < parts.length; index++) {
    const text = parts[index].replace(/\r$/, "").trim();
    if (text === "") continue;
    lines.push({ text, line: index + 1 });
  }
  return lines;
}

const PACKAGE_NAME = String.raw`(?:@[A-Za-z0-9][A-Za-z0-9._-]*\/)?[A-Za-z0-9][A-Za-z0-9._-]*`;
const VERSION_SEGMENT = "(?:0|[1-9][0-9]{0,8})";
const EXACT_VERSION = `${VERSION_SEGMENT}\\.${VERSION_SEGMENT}\\.${VERSION_SEGMENT}`;
const GLOBAL_TOOL_INSTALL = new RegExp(
  `^npm install (?:-g|--global) (${PACKAGE_NAME})@(${EXACT_VERSION})(?: --registry=https:\\/\\/[A-Za-z0-9._~-]+(?:\\:[0-9]+)?(?:\\/[A-Za-z0-9._~\\/:-]*)?)?$`,
);

/** Accept only a fully anchored global install with a bounded exact version. */
function isAcceptedGlobalToolInstall(line: string): boolean {
  const raw = line.trim();
  if (/[$`'"';&|<>(){}]|\\/.test(raw)) return false;
  return GLOBAL_TOOL_INSTALL.test(raw);
}

const QUOTED_VALUE = String.raw`(?:"(?:[A-Za-z0-9_./ :+-]|\$[A-Za-z_][A-Za-z0-9_]*|\$\{[A-Za-z_][A-Za-z0-9_]*\})*"|'[A-Za-z0-9_./ :+-]*')`;

/** Accept only a tracked-lock helper call: the shape accepted on main, with literal options. */
const HELPER_CALL = new RegExp(
  String.raw`^bash (?:\./)?scripts/npm-ci-tracked-lock\.sh --via (npm|sfw) (?:(--in-place) )?([A-Za-z0-9_./][A-Za-z0-9_./-]*)(?: (${QUOTED_VALUE}))?(?: ((?:--ignore-scripts|--no-audit|--no-fund)(?: (?:--ignore-scripts|--no-audit|--no-fund))*))?$`,
);

type AllowlistEntry = { text: string; reason: string };

/**
 * Approved complete run blocks. Text is pinned here, independent of workflow
 * input. Variable or substitution indirection such as n${x}pm and
 * $(printf n)pm is outside the spelling check.
 */
export const EXACT_BLOCK_ALLOWLIST: readonly AllowlistEntry[] = [
  {
    text: [
      'export HOME=$(mktemp -d)',
      'export TPS_VAULT_KEY="ci-release-smoke"',
      'timeout 15 /tmp/tps-release-smoke branch init --name release-smoke 2>&1 | tee /tmp/tps-branch.log || true',
      'if grep -qE "Branch identity created|Listening on" /tmp/tps-branch.log; then',
      '  echo "✅ Noise handshake OK"',
      'else',
      '  echo "❌ Noise handshake failed"',
      '  exit 1',
      'fi',
    ].join("\n"),
    reason: "release smoke test bounds one branch binary with timeout; it runs no npm or npx",
  },
  {
    text: "bun --no-install scripts/check-npm-pin-release-age.mjs",
    reason: "release npm pin age gate block",
  },
  {
    text: [
      "echo \"::notice::If stage publishing is interrupted, check pending packages before re-running:\"",
      "echo \"::notice::  npm stage list\"",
      "echo \"::notice::  npm stage view <stage-id>\"",
      "echo \"::notice::Reject pending stages for this version with npm stage reject <stage-id> before re-running,\"",
      "echo \"::notice::or approve them and re-run to stage the remaining packages.\"",
    ].join("\n"),
    reason: "release stage interruption recovery notice block",
  },
  {
    text: [
      "set -euo pipefail",
      "VERSION=\"${GITHUB_REF_NAME#v}\"",
      "STAGED=()",
      "SKIPPED=()",
      "stage_recovery() {",
      "  echo \"::error::RECOVERY, from a machine logged in to npm:\"",
      "  echo \"::error::  npm stage list                        # see what is pending\"",
      "  echo \"::error::  npm stage view <stage-id>              # confirm version + contents\"",
      "  echo \"::error::then EITHER reject every pending stage for this version and re-run\"",
      "  echo \"::error::the tag clean:\"",
      "  echo \"::error::  npm stage reject <stage-id>            # for each staged package\"",
      "  echo \"::error::OR approve the ones already staged and let this re-run stage only\"",
      "  echo \"::error::the remainder — the already-PUBLISHED branch above will skip them.\"",
      "  echo \"::error::\"",
      "  echo \"::error::Do NOT leave a partial stage pending: packages/cli pins the platform\"",
      "  echo \"::error::binaries at exact versions, so a half-approved set publishes a CLI\"",
      "  echo \"::error::whose dependencies do not exist. All six go together.\"",
      "}",
      "disclose_pending() {",
      "  if [ \"${#STAGED[@]}\" -gt 0 ]; then",
      "    echo \"::error::PARTIAL STAGE: ${#STAGED[@]} package(s) were staged before this failure and\"",
      "    echo \"::error::are still pending:\"",
      "    echo \"::error::  ${STAGED[*]}\"",
      "    echo \"::error::Clear or approve them BEFORE re-running, or the re-run fails at the first\"",
      "    echo \"::error::already-staged package with an E409 collision, never reaching this one.\"",
      "    echo \"::error::\"",
      "  fi",
      "}",
      "for p in cli-darwin-arm64 cli-darwin-x64 cli-linux-arm64 cli-linux-x64 agent cli; do",
      "  nm=\"$(node -p \"require('./packages/$p/package.json').name\")\"",
      "  echo \"::group::npm stage publish — $nm (packages/$p)\"",
      "  # Capture npm's OWN output, so the failure branch below can branch on the",
      "  # error CODE npm reports rather than on the exit status alone. Exit status",
      "  # cannot tell an auth failure from a stage collision, and naming the wrong",
      "  # cause sends an operator hunting for a pending stage that does not exist.",
      "  set +e",
      "  out=\"$( cd \"packages/$p\" && npm stage publish --tag staged --access public 2>&1 )\"",
      "  rc=$?",
      "  set -e",
      "  printf '%s\\n' \"$out\"",
      "  if [ \"$rc\" -eq 0 ]; then",
      "    echo \"  staged $nm@$VERSION\"",
      "    STAGED+=(\"$nm\")",
      "  elif npm view \"$nm@$VERSION\" version >/dev/null 2>&1; then",
      "    # Already live. The old token path had this skip and the first draft of",
      "    # this step dropped it, which would have made a re-run after a partial",
      "    # failure die at the first package — the exact situation this workflow",
      "    # has to survive, since v0.6.0 failed mid-flight.",
      "    echo \"  already PUBLISHED $nm@$VERSION — skipping\"",
      "    SKIPPED+=(\"$nm\")",
      "  else",
      "    codes=\"$(printf '%s\\n' \"$out\" | awk '/npm error code /{print $4}' | sort -u | paste -sd, -)\"",
      "    if printf '%s\\n' \"$out\" | grep -qE 'ENEEDAUTH|E401|E403'; then",
      "      # Authentication failure for THIS package: npm never got far enough to",
      "      # look at the stage index, so the remedy is the trust relationship, not",
      "      # the staging area. Disclosure comes first (pending packages are",
      "      # cause-independent); then the recovery procedure, then the per-package",
      "      # registration checklist.",
      "      disclose_pending",
      "      echo \"::error::stage publish failed for $nm@$VERSION and it is not published.\"",
      "      echo \"::error::npm reported an authentication failure (${codes:-no error code parsed}) — OIDC\"",
      "      echo \"::error::did not authenticate for this package.\"",
      "      echo \"::error::\"",
      "      if [ \"${#STAGED[@]}\" -gt 0 ]; then",
      "        stage_recovery",
      "        echo \"::error::\"",
      "      fi",
      "      echo \"::error::Check, for THIS exact package name ($nm):\"",
      "      echo \"::error::  - a Trusted Publisher registration exists for $nm on npmjs.com,\"",
      "      echo \"::error::    with repository + workflow filename matching this job (trust is\"",
      "      echo \"::error::    per package, so a missing registration affects only $nm)\"",
      "      echo \"::error::  - this job declares permissions: id-token: write (it mints the\"",
      "      echo \"::error::    OIDC token npm swaps for a short-lived publish credential)\"",
      "      echo \"::error::  - npm is new enough — OIDC trusted publishing needs >= 11.5.1 and\"",
      "      echo \"::error::    the stage subcommands need >= 11.15.0 (see the npm upgrade step\"",
      "      echo \"::error::    for the current pin)\"",
      "      echo \"::error::\"",
      "      echo \"::error::Fix the registration or the OIDC claim, then re-run this tag.\"",
      "      exit 1",
      "    elif printf '%s\\n' \"$out\" | grep -qE 'E409|EPUBLISHCONFLICT|already exists|already staged'; then",
      "      # A stage collision — the case this recovery block is written for.",
      "      # npm-stage(1): staged versions share the semver unique index with",
      "      # published ones, so re-staging errors. CI cannot resolve it itself",
      "      # because a token issued through a trust relationship cannot run the",
      "      # `npm stage` subcommands (list/view/reject/approve) AT ALL. That is a",
      "      # separate rule from 2FA — per npm-stage(1) only approve and reject",
      "      # need interactive proof-of-presence; list and view do not — but the",
      "      # trust-relationship rule covers all four, so CI cannot inspect or",
      "      # reject a stage. Name the ambiguity instead of guessing at it.",
      "      disclose_pending",
      "      echo \"::error::stage publish failed for $nm@$VERSION and it is not published.\"",
      "      echo \"::error::npm reported ${codes:-a conflict} — most likely it is ALREADY STAGED from\"",
      "      echo \"::error::a previous run of this tag.\"",
      "      echo \"::error::\"",
      "      echo \"::error::Why CI cannot resolve this itself: npm-stage(1) shares the semver\"",
      "      echo \"::error::unique index between staged and published versions, and a token issued\"",
      "      echo \"::error::through a trust relationship cannot run the stage subcommands\"",
      "      echo \"::error::(list/view/reject/approve) at all — so this workflow cannot inspect or\"",
      "      echo \"::error::reject a staged package from CI. (2FA is not the reason: list and view\"",
      "      echo \"::error::need no proof-of-presence; only approve and reject do.)\"",
      "      echo \"::error::\"",
      "      stage_recovery",
      "      exit 1",
      "    else",
      "      # No diagnosis for this code. Say so rather than asserting the",
      "      # stage-collision cause, which is what the first real run proved wrong.",
      "      # Disclose any pending packages AND hand over the recovery procedure:",
      "      # both are cause-independent. Only the COLLISION DIAGNOSIS is withheld —",
      "      # we have not established a collision and must not claim one.",
      "      disclose_pending",
      "      echo \"::error::stage publish failed for $nm@$VERSION and it is not published.\"",
      "      echo \"::error::npm error code(s): ${codes:-none reported in npm output}\"",
      "      echo \"::error::The cause is UNCLASSIFIED — this workflow has no diagnosis for this\"",
      "      echo \"::error::code. Read the npm output above and diagnose from it; do not assume a\"",
      "      echo \"::error::staged collision. The collision diagnosis deliberately does not run.\"",
      "      echo \"::error::\"",
      "      if [ \"${#STAGED[@]}\" -gt 0 ]; then",
      "        stage_recovery",
      "        echo \"::error::\"",
      "      fi",
      "      exit 1",
      "    fi",
      "  fi",
      "  echo \"::endgroup::\"",
      "done",
      "{",
      "  echo \"staged_count=${#STAGED[@]}\"",
      "  echo \"skipped_count=${#SKIPPED[@]}\"",
      "} >> \"$GITHUB_OUTPUT\"",
    ].join("\n"),
    reason: "release stage publishing and error handling block",
  },
  {
    text: [
      "VERSION=\"${GITHUB_REF_NAME#v}\"",
      "STAGED_COUNT=\"${STAGED_COUNT:-0}\"",
      "SKIPPED_COUNT=\"${SKIPPED_COUNT:-0}\"",
      "{",
      "  echo \"### 📦 v$VERSION staged (tag: staged)\"",
      "  echo \"\"",
      "  echo \"**$STAGED_COUNT staged**, **$SKIPPED_COUNT skipped** (six packages attempted).\"",
      "  if [ \"$SKIPPED_COUNT\" -eq 0 ]; then",
      "    echo \"\"",
      "    echo \"**Nothing is live yet.**\"",
      "  else",
      "    echo \"\"",
      "    echo \"The $SKIPPED_COUNT skipped packages were already published — those are live.\"",
      "  fi",
      "  # Approval only applies when something was staged. Promotion, however, is",
      "  # the remaining step whenever ANY package exists for this version — including",
      "  # the re-run where all six were already published (STAGED=0, SKIPPED=6) and",
      "  # `latest` still points at the previous version. The two instructions have",
      "  # different preconditions, so they must not share one condition.",
      "  if [ \"$STAGED_COUNT\" -gt 0 ]; then",
      "    echo \"\"",
      "    echo \"**Approve:** a maintainer approves the staged release in npm (2FA). The version\"",
      "    echo \"then becomes public **under the \\`staged\\` dist-tag** — \\`latest\\` does NOT move.\"",
      "  fi",
      "  if [ \"$STAGED_COUNT\" -gt 0 ] || [ \"$SKIPPED_COUNT\" -gt 0 ]; then",
      "    echo \"\"",
      "    echo \"**Promote:** to make \\`npm install\\` serve this version, a maintainer runs, per package:\"",
      "    echo \"  \\`npm dist-tag add @tpsdev-ai/cli@$VERSION latest\\`\"",
      "    echo \"\"",
      "    echo \"Until that promote, \\`npm install -g @tpsdev-ai/cli\\` keeps serving the previous version.\"",
      "  fi",
      "} >> \"$GITHUB_STEP_SUMMARY\"",
    ].join("\n"),
    reason: "release summary block",
  },
  {
    text: [
      "iso_home=\"$(mktemp -d)\"",
      "HOME=\"$iso_home\" TPS_TEST_REQUIRE_NPM=1 bun run test",
      "if [ -e \"$iso_home/.tps\" ]; then",
      "  echo \"::error::the suite wrote $iso_home/.tps — HOME is not isolated\"",
      "  exit 1",
      "fi",
    ].join("\n"),
    reason: "HOME-isolated required-npm test block",
  },
  {
    text: [
      "npm run build             # tsc — REQUIRED: the node-load tests read the built dist/src/index.js",
      "bun run test              # the isolated launcher (see scripts/run-tests.mjs)",
    ].join("\n"),
    reason: "openclaw-tps-mail build and test block",
  },
  {
    text: [
      "npm run build",
      "npm run typecheck:test",
      "bun run test",
    ].join("\n"),
    reason: "openclaw-github-review build, typecheck and test block",
  },
  {
    text: [
      "npm run build           # tsc is GREEN after cli#393 — a compile failure MUST fail the job, never be swallowed",
      "test -f dist/src/index.js",
    ].join("\n"),
    reason: "openclaw-tps-mail node-load build block",
  },
  {
    text: [
      "set -euo pipefail",
      "pin=\"$(node scripts/heartbeat-real-openclaw-lane.mjs --pin)\"",
      "prefix=\"$RUNNER_TEMP/openclaw-$pin\"",
      "bash scripts/npm-ci-tracked-lock.sh --via sfw test/fixtures/heartbeat-openclaw \"$prefix\" --ignore-scripts --no-audit --no-fund",
      "echo \"OPENCLAW_BIN_DIR=$prefix/node_modules/.bin\" >> \"$GITHUB_ENV\"",
    ].join("\n"),
    reason: "pinned OpenClaw tracked-lock installation block",
  },
  {
    text: [
      "npm run build",
      "npm run typecheck:test",
      "test -f dist/src/index.js",
    ].join("\n"),
    reason: "openclaw-github-review gateway build block",
  },
];

function containsNpm(line: string): boolean {
  return line.toLowerCase().replace(/[\\'"]/g, "").includes("npm");
}

function hasUnbalancedLineQuotes(lines: PhysicalLine[]): boolean {
  for (const { text } of lines) {
    let quote = "";
    for (let index = 0; index < text.length; index++) {
      const char = text[index];
      if (char === "\\" && quote !== "'") {
        index++;
      } else if (quote === "") {
        if (char === "$" && text[index + 1] === "'") {
          quote = "ansi";
          index++;
        } else if (char === "'" || char === '"') quote = char;
      } else if (quote === "ansi" ? char === "'" : char === quote) {
        quote = "";
      }
    }
    if (quote !== "") return true;
  }
  return false;
}

function isScalarAssignment(text: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*\+?=/.test(text);
}

/** Check physical run-step lines containing npm against approved blocks and shapes. */
export function npmCiLockDirs(run: string, workdir: string, label: string): string[] {
  const lines = physicalLines(run);
  const refuse = (entry: PhysicalLine, reason: string): never => {
    throw new Error(`${label}: cannot establish the npm ci directory: ${reason}: ${entry.text} (physical line ${entry.line})`);
  };
  const approved = EXACT_BLOCK_ALLOWLIST.some((entry) => entry.text === run.replace(/\n+$/, ""));
  const flagged = lines.filter((entry) => containsNpm(entry.text));
  let unestablished: { entry: PhysicalLine; text: string } | null = null;
  if (!approved) {
    for (const entry of logicalShellLines(run, refuse, true)) {
      if (entry.body) continue;
      for (const clause of splitClauses(entry.text, true)) {
        for (const token of clause.tokens) {
          if (isScalarAssignment(token.text) || (!token.quoted && SHELL_KEYWORDS.has(token.text))) continue;
          if (!token.quoted && SHELL_RESERVED.has(token.text) && !RUN_COMPOUND_HEADERS.has(token.text)) {
            refuse(entry, `an unapproved run block has a ${token.text} reserved word in command position`);
          }
          break;
        }
        const commandIndex = clause.tokens.findIndex((token) =>
          !isScalarAssignment(token.text) && (token.quoted || !SHELL_KEYWORDS.has(token.text)));
        if (commandIndex > 0 && clause.tokens.slice(0, commandIndex).some((token) =>
          isScalarAssignment(token.text) && /[<>]/.test(token.text))) {
          refuse(entry, "an unapproved run block has an assignment containing < or > before a command word (redirection check includes quoted values)");
        }
        const word = commandWord(clause.tokens, true, (reason) => refuse(entry, reason));
        if (word === null) continue;
        if (word.value === null && word.prefixed) {
          refuse(entry, `an unapproved run block has a word without a static value after ${word.prefix}: ${word.token.text}`);
        }
        const text = word.token.text;
        if (/^(?:[0-9]*[<>]|\{[A-Za-z_][A-Za-z0-9_]*\}[<>])/.test(text)) {
          refuse(entry, "an unapproved run block has a leading redirection");
        }
        if (!word.token.quoted && text === "case") {
          refuse(entry, "an unapproved run block has a case reserved word in command position");
        }
        if (text.includes("${{")) {
          refuse(entry, "an unapproved run block has a runner expression in command position");
        }
        if (text.includes("$'")) {
          refuse(entry, "an unapproved run block has a command word with ANSI-C quoting");
        }
        if (text !== "[" && text !== "[[" && /[*?\[]/.test(text)) {
          refuse(entry, "an unapproved run block has a command word with a glob character");
        }
        if (text !== "[" && text !== "[[" && staticWordValue(text) === null && !isVariableWord(text) &&
            unestablished === null) {
          unestablished = { entry, text };
        }
      }
    }
  }
  if (!approved && flagged.length > 0 &&
      (run.includes("`") || run.includes("$(") || hasUnbalancedLineQuotes(lines))) {
    refuse(lines.find((entry) => entry.text.includes("$(")) ?? flagged[0], "unapproved run block has a shell wrapper");
  }
  if (!approved && unestablished !== null) {
    refuse(unestablished.entry, `an unapproved run block cannot establish the command word: ${unestablished.text}`);
  }
  const helpers: PhysicalLine[] = [];
  for (const entry of lines) {
    if (!containsNpm(entry.text)) continue;
    if (approved) {
      if (HELPER_CALL.test(entry.text)) helpers.push(entry);
      continue;
    }
    if (isAcceptedGlobalToolInstall(entry.text)) continue;
    if (HELPER_CALL.test(entry.text)) {
      helpers.push(entry);
      continue;
    }
    refuse(entry, "a run block containing npm is refused unless the whole block is an exact allowlist entry in test/helpers/npm-ci-workflow-guard.ts (add one with its reason), or its flagged lines are tracked-lock helper calls or bounded global tool installs");
  }
  if (!approved && flagged.length > 0 && helpers.length === 0 &&
      lines.some((entry) => !isAcceptedGlobalToolInstall(entry.text))) {
    refuse(flagged[0], "unsupported global-install run block");
  }
  if (helpers.length === 0) return [];
  if (!/^(?!\/)[A-Za-z0-9_./-]*$/.test(workdir)) refuse(helpers[0], "non-literal working-directory");
  {
    const allowedSubstitutions = new Set(['"$(node scripts/heartbeat-real-openclaw-lane.mjs --pin)"']);
    const assigned = new Set<string>(["RUNNER_TEMP"]);
    const quotedValue = (value: string): boolean => {
      const names = scanQuotedValue(value);
      return names !== null && names.every((name) => assigned.has(name));
    };
    const dirs: string[] = [];
    for (const entry of lines) {
      const line = entry.text;
      if (line === "set -euo pipefail") continue;
      const assignment = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
      if (assignment !== null) {
        const [, name, value] = assignment;
        if (!/^[a-z][a-z0-9_]*$/.test(name) || /^(?:PATH|NODE_.*|NPM_.*|GIT_.*|BASH.*|ENV|SHELLOPTS|SHELL|CDPATH|IFS|HOME|TMPDIR|TMP|TEMP|LANG|LANGUAGE|LC_.*|XDG_.*|SFW_.*|SOCKET_.*|LD_.*|DYLD_.*|SSL_.*|OPENSSL_.*|.*_PROXY|COREPACK_.*|GITHUB_.*|RUNNER_.*)$/i.test(name)) {
          refuse(entry, "tool environment assignment is refused");
        }
        if (!quotedValue(value) && !allowedSubstitutions.has(value)) {
          refuse(entry, "unsupported helper-step line");
        }
        assigned.add(name);
        continue;
      }
      const helper = line.match(HELPER_CALL);
      if (helper !== null && !helper[3].startsWith("/") && helper[3] !== "-" &&
          (helper[2] === "--in-place" ? helper[4] === undefined : helper[4] !== undefined && quotedValue(helper[4])) &&
          resolveRepoDir(workdir, "scripts/npm-ci-tracked-lock.sh", `${label} physical line ${entry.line}`) === "scripts/npm-ci-tracked-lock.sh") {
        dirs.push(resolveRepoDir(workdir, helper[3], `${label} physical line ${entry.line}`));
        continue;
      }
      const echo = line.match(/^echo ("[A-Z_][A-Z0-9_]*=[^"\r\n]*") >> "\$GITHUB_ENV"$/);
      if (echo !== null && quotedValue(echo[1].replace(/^"[A-Z_][A-Z0-9_]*=/, '"'))) continue;
      refuse(entry, "unsupported helper-step line (helper requires a literal relative fixture directory and repository-root invocation)");
    }
    return dirs;
  }
}

export function assertNpmCiLockfilesRead(source: string, tracked: Set<string>, workflowName?: string): number {
  const locations: SourceLines = new WeakMap();
  const workflow = parseWorkflow(source, locations);
  let installs = 0;
  for (const [jobName, job] of Object.entries(workflow.jobs ?? {})) {
    const defaultWorkdir = job.defaults?.run?.["working-directory"] ?? workflow.defaults?.run?.["working-directory"] ?? "";
    const defaultShellSource = job.defaults?.run?.shell != null ? job.defaults.run : workflow.defaults?.run;
    const defaultShell = defaultShellSource?.shell;
    for (const [index, step] of job.steps.entries()) {
      const run = step.run;
      if (run === undefined) continue;
      const label = `${workflowName === undefined ? "" : `workflow ${workflowName} `}job ${jobName} step ${index + 1}${step.name ? ` (${step.name})` : ""}`;
      const shell = step.shell ?? defaultShell ?? runnerDefaultShell(job);
      if (shell !== "bash" &&
          !EXACT_BLOCK_ALLOWLIST.some((entry) => entry.text === run.replace(/\n+$/, ""))) {
        const shellSource = step.shell != null ? step : defaultShellSource;
        const line = (shellSource === undefined ? undefined : locations.get(shellSource)?.get("shell")) ?? locations.get(step)?.get("run");
        if (shell === undefined) throw new Error(`${label}: cannot establish the npm ci directory: the job's runner or container does not establish bash as the step's default shell; set shell: bash (physical line ${line})`);
        throw new Error(`${label}: cannot establish the npm ci directory: the step's effective shell is ${shell}, not the default bash (physical line ${line})`);
      }
      const dirs = npmCiLockDirs(run, step["working-directory"] ?? defaultWorkdir, label);
      const helperLines = physicalLines(run).filter((entry) => HELPER_CALL.test(entry.text));
      for (const [installIndex, dir] of dirs.entries()) {
        installs++;
        const lockfile = dir === "" ? "package-lock.json" : `${dir}/package-lock.json`;
        if (!tracked.has(lockfile)) {
          throw new Error(`${label}: ${lockfile} is not a tracked lockfile the gate reads (physical line ${helperLines[installIndex].line})`);
        }
      }
    }
  }
  return installs;
}

/* ─────────── workflow-invoked scripts and local composite actions (#820) ─────────── */

export type WorkflowTreeReport = {
  /** npm installs bound to a tracked lockfile (direct run lines and followed scripts). */
  installs: number;
  /** Repository-relative paths of every script and local action the scan followed. */
  followed: string[];
  /** Script invocations a followed script could not resolve to one repository file. */
  unresolved: string[];
};

export type UnresolvedInvocationAllowlistEntry = {
  script: string;
  line: number;
  token: string;
  /** Repository file the reviewed token resolves to, or the script that generates it. */
  target: string;
  /** Exact assignment (or here-document header) that creates the target; must appear once. */
  assignment: string;
  /** Repository file whose content is copied into a generated target; scanned like a followed script. */
  source?: string;
  reason: string;
};

/**
 * Computed script paths reviewed by hand because the scan cannot resolve them to
 * one repository file. Keyed by script path, physical line and exact token; the
 * variable's single assignment must equal the pinned text, its target must exist
 * and is followed, and an entry whose line no longer holds that token or
 * assignment is stale and fails the scan.
 */
export const UNRESOLVED_INVOCATION_ALLOWLIST: readonly UnresolvedInvocationAllowlistEntry[] = [
  { script: "scripts/test-promote-latest.sh", line: 1770, token: '"$supervisor_format"', target: "scripts/test-promote-latest.sh", assignment: "supervisor_format=\"$work/supervisor-format.mjs\"", reason: "$supervisor_format is the generated supervisor format checker written by this script (no npm install)" },
  { script: "scripts/test-promote-latest.sh", line: 2060, token: '"$supervisor_log_parser"', target: "scripts/test-promote-latest.sh", assignment: "supervisor_log_parser=\"$work/supervisor-log.mjs\"", reason: "$supervisor_log_parser is the generated supervisor log parser written by this script (no npm install)" },
  { script: "scripts/test-promote-latest.sh", line: 2218, token: '"$supervisor_format"', target: "scripts/test-promote-latest.sh", assignment: "supervisor_format=\"$work/supervisor-format.mjs\"", reason: "$supervisor_format is the generated supervisor format checker written by this script (no npm install)" },
  { script: "scripts/test-promote-latest.sh", line: 2414, token: '"$supervisor_log_parser"', target: "scripts/test-promote-latest.sh", assignment: "supervisor_log_parser=\"$work/supervisor-log.mjs\"", reason: "$supervisor_log_parser is the generated supervisor log parser written by this script (no npm install)" },
  { script: "scripts/test-promote-latest.sh", line: 497, token: '"$registry_js"', target: "scripts/test-promote-latest.sh", assignment: 'registry_js="$work/registry.js"', reason: "$registry_js is the generated registry fixture written by this script (no npm install)" },
  { script: "scripts/test-promote-latest.sh", line: 1014, token: '"$work/mkstate.mjs"', target: "scripts/test-promote-latest.sh", assignment: "cat >\"$work/mkstate.mjs\" <<'MK'", reason: "$work/mkstate.mjs is the generated fixture writer written by this script (no npm install)" },
  { script: "scripts/test-promote-latest.sh", line: 1016, token: '"$work/latest.mjs"', target: "scripts/test-promote-latest.sh", assignment: "cat >\"$work/latest.mjs\" <<'LM'", reason: "$work/latest.mjs is the generated fixture reader written by this script (no npm install)" },
  { script: "scripts/test-promote-latest.sh", line: 1767, token: '"$count_signalled"', target: "scripts/test-promote-latest.sh", assignment: 'count_signalled="$work/count-signalled.mjs"', reason: "$count_signalled is the generated signalled-call counter written by this script (no npm install)" },
  { script: "scripts/test-promote-latest.sh", line: 1768, token: '"$supervisor_log_parser"', target: "scripts/test-promote-latest.sh", assignment: 'supervisor_log_parser="$work/supervisor-log.mjs"', reason: "$supervisor_log_parser is the generated supervisor log parser written by this script (no npm install)" },
  { script: "scripts/test-promote-latest.sh", line: 1970, token: '"$supervisor_log_parser"', target: "scripts/test-promote-latest.sh", assignment: 'supervisor_log_parser="$work/supervisor-log.mjs"', reason: "$supervisor_log_parser is the generated supervisor log parser written by this script (no npm install)" },
  { script: "scripts/test-promote-latest.sh", line: 2011, token: '"$relax_parser"', target: "scripts/test-promote-latest.sh", assignment: 'relax_parser="$work/relax-parser.mjs"', reason: "$relax_parser is the generated parser relaxer written by this script (no npm install)" },
  { script: "scripts/test-promote-latest.sh", line: 2016, token: '"$d/relaxed.mjs"', target: "scripts/test-promote-latest.sh", assignment: 'node "$relax_parser" "$supervisor_log_parser" "$d/relaxed.mjs" "$relax_name"', reason: "$d/relaxed.mjs is the relaxed parser this line writes into the fixture directory (no npm install)" },
  { script: "scripts/test-promote-latest.sh", line: 2040, token: '"$work/mutate-parser.mjs"', target: "scripts/test-promote-latest.sh", assignment: "cat >\"$work/mutate-parser.mjs\" <<'MUTPARSER'", reason: "$work/mutate-parser.mjs is the generated parser mutation helper written by this script (no npm install)" },
  { script: "scripts/test-promote-latest.sh", line: 2044, token: '"$mut_parser"', target: "scripts/test-promote-latest.sh", assignment: 'mut_parser="$work/supervisor-log-any-signalled.mjs"', reason: "$mut_parser is the generated mutated parser this script builds into its work dir (no npm install)" },
  { script: "scripts/test-promote-latest.sh", line: 2189, token: '"$supervisor_log_parser"', target: "scripts/test-promote-latest.sh", assignment: 'supervisor_log_parser="$work/supervisor-log.mjs"', reason: "$supervisor_log_parser is the generated supervisor log parser written by this script (no npm install)" },
  { script: "scripts/test-promote-latest.sh", line: 2216, token: '"$supervisor_log_parser"', target: "scripts/test-promote-latest.sh", assignment: 'supervisor_log_parser="$work/supervisor-log.mjs"', reason: "$supervisor_log_parser is the generated supervisor log parser written by this script (no npm install)" },
  { script: "scripts/test-promote-latest.sh", line: 2166, token: '"$supervisor_log_parser"', target: "scripts/test-promote-latest.sh", assignment: 'supervisor_log_parser="$work/supervisor-log.mjs"', reason: "$supervisor_log_parser is the generated supervisor log parser written by this script (no npm install)" },
  { script: "scripts/test-promote-latest.sh", line: 2161, token: '"$work/mutate-supervisor.mjs"', target: "scripts/test-promote-latest.sh", assignment: "cat >\"$work/mutate-supervisor.mjs\" <<'MUTSUP'", reason: "$work/mutate-supervisor.mjs is the generated supervisor mutation helper written by this script (no npm install)" },
  { script: "scripts/test-promote-latest.sh", line: 2206, token: '"$work/mutate-supervisor.mjs"', target: "scripts/test-promote-latest.sh", assignment: "cat >\"$work/mutate-supervisor.mjs\" <<'MUTSUP'", reason: "$work/mutate-supervisor.mjs is the generated supervisor mutation helper written by this script (no npm install)" },
  { script: "scripts/test-promote-latest.sh", line: 2233, token: '"$work/mutate.mjs"', target: "scripts/test-promote-latest.sh", assignment: "cat >\"$work/mutate.mjs\" <<'MUT'", reason: "$work/mutate.mjs is the generated mutation helper written by this script (no npm install)" },
  { script: "scripts/test-promote-latest.sh", line: 2245, token: '"$work/mutate.mjs"', target: "scripts/test-promote-latest.sh", assignment: "cat >\"$work/mutate.mjs\" <<'MUT'", reason: "$work/mutate.mjs is the generated mutation helper written by this script (no npm install)" },
  { script: "scripts/test-promote-latest.sh", line: 2257, token: '"$work/mutate.mjs"', target: "scripts/test-promote-latest.sh", assignment: "cat >\"$work/mutate.mjs\" <<'MUT'", reason: "$work/mutate.mjs is the generated mutation helper written by this script (no npm install)" },
  { script: "scripts/test-promote-latest.sh", line: 2269, token: '"$work/mutate.mjs"', target: "scripts/test-promote-latest.sh", assignment: "cat >\"$work/mutate.mjs\" <<'MUT'", reason: "$work/mutate.mjs is the generated mutation helper written by this script (no npm install)" },
  { script: "scripts/test-promote-latest.sh", line: 2281, token: '"$work/mutate.mjs"', target: "scripts/test-promote-latest.sh", assignment: "cat >\"$work/mutate.mjs\" <<'MUT'", reason: "$work/mutate.mjs is the generated mutation helper written by this script (no npm install)" },
  { script: "scripts/test-promote-latest.sh", line: 2297, token: '"$work/mutate.mjs"', target: "scripts/test-promote-latest.sh", assignment: "cat >\"$work/mutate.mjs\" <<'MUT'", reason: "$work/mutate.mjs is the generated mutation helper written by this script (no npm install)" },
  { script: "scripts/test-promote-latest.sh", line: 2313, token: '"$work/mutate.mjs"', target: "scripts/test-promote-latest.sh", assignment: "cat >\"$work/mutate.mjs\" <<'MUT'", reason: "$work/mutate.mjs is the generated mutation helper written by this script (no npm install)" },
  { script: "scripts/test-promote-latest.sh", line: 2333, token: '"$work/mutate.mjs"', target: "scripts/test-promote-latest.sh", assignment: "cat >\"$work/mutate.mjs\" <<'MUT'", reason: "$work/mutate.mjs is the generated mutation helper written by this script (no npm install)" },
  { script: "scripts/test-promote-latest.sh", line: 2361, token: '"$work/mutate.mjs"', target: "scripts/test-promote-latest.sh", assignment: "cat >\"$work/mutate.mjs\" <<'MUT'", reason: "$work/mutate.mjs is the generated mutation helper written by this script (no npm install)" },
  { script: "scripts/test-promote-latest.sh", line: 2378, token: '"$work/mutate-supervisor.mjs"', target: "scripts/test-promote-latest.sh", assignment: "cat >\"$work/mutate-supervisor.mjs\" <<'MUTSUP'", reason: "$work/mutate-supervisor.mjs is the generated supervisor mutation helper written by this script (no npm install)" },
  { script: "scripts/test-promote-latest.sh", line: 2409, token: '"$work/mutate-supervisor.mjs"', target: "scripts/test-promote-latest.sh", assignment: "cat >\"$work/mutate-supervisor.mjs\" <<'MUTSUP'", reason: "$work/mutate-supervisor.mjs is the generated supervisor mutation helper written by this script (no npm install)" },
  { script: "scripts/test-promote-latest.sh", line: 2580, token: '"$work/mutate-supervisor.mjs"', target: "scripts/test-promote-latest.sh", assignment: "cat >\"$work/mutate-supervisor.mjs\" <<'MUTSUP'", reason: "$work/mutate-supervisor.mjs is the generated supervisor mutation helper written by this script (no npm install)" },
  { script: "scripts/test-promote-latest.sh", line: 2702, token: '"$work/mutate-supervisor.mjs"', target: "scripts/test-promote-latest.sh", assignment: "cat >\"$work/mutate-supervisor.mjs\" <<'MUTSUP'", reason: "$work/mutate-supervisor.mjs is the generated supervisor mutation helper written by this script (no npm install)" },
  { script: "scripts/test-promote-latest.sh", line: 2756, token: '"$work/mutate-supervisor.mjs"', target: "scripts/test-promote-latest.sh", assignment: "cat >\"$work/mutate-supervisor.mjs\" <<'MUTSUP'", reason: "$work/mutate-supervisor.mjs is the generated supervisor mutation helper written by this script (no npm install)" },
  { script: "scripts/test-promote-latest.sh", line: 2771, token: '"$work/mutate-supervisor.mjs"', target: "scripts/test-promote-latest.sh", assignment: "cat >\"$work/mutate-supervisor.mjs\" <<'MUTSUP'", reason: "$work/mutate-supervisor.mjs is the generated supervisor mutation helper written by this script (no npm install)" },
  { script: "scripts/test-promote-latest.sh", line: 2894, token: '"$work/mutate-supervisor.mjs"', target: "scripts/test-promote-latest.sh", assignment: "cat >\"$work/mutate-supervisor.mjs\" <<'MUTSUP'", reason: "$work/mutate-supervisor.mjs is the generated supervisor mutation helper written by this script (no npm install)" },
  { script: "scripts/test-promote-latest.sh", line: 2429, token: '"$work/mutate.mjs"', target: "scripts/test-promote-latest.sh", assignment: "cat >\"$work/mutate.mjs\" <<'MUT'", reason: "$work/mutate.mjs is the generated mutation helper written by this script (no npm install)" },
  { script: "scripts/test-promote-latest.sh", line: 2456, token: '"$work/mutate.mjs"', target: "scripts/test-promote-latest.sh", assignment: "cat >\"$work/mutate.mjs\" <<'MUT'", reason: "$work/mutate.mjs is the generated mutation helper written by this script (no npm install)" },
  { script: "scripts/test-promote-latest.sh", line: 2496, token: '"$work/mutate.mjs"', target: "scripts/test-promote-latest.sh", assignment: "cat >\"$work/mutate.mjs\" <<'MUT'", reason: "$work/mutate.mjs is the generated mutation helper written by this script (no npm install)" },
  { script: "scripts/test-promote-latest.sh", line: 2531, token: '"$work/mutate.mjs"', target: "scripts/test-promote-latest.sh", assignment: "cat >\"$work/mutate.mjs\" <<'MUT'", reason: "$work/mutate.mjs is the generated mutation helper written by this script (no npm install)" },
  { script: "scripts/test-promote-latest.sh", line: 2559, token: '"$work/mutate.mjs"', target: "scripts/test-promote-latest.sh", assignment: "cat >\"$work/mutate.mjs\" <<'MUT'", reason: "$work/mutate.mjs is the generated mutation helper written by this script (no npm install)" },
  { script: "scripts/reviewer/image-checks.sh", line: 434, token: "-c", target: "scripts/reviewer/image-checks.sh", assignment: `gitcreds="$(docker run --rm "$IMG" sh -c 'git config --list --show-origin 2>/dev/null | grep -iE "credential|extraheader|authorization|://[^/@[:space:]]+@"' 2>/dev/null)"`, reason: "reads the image's git config in a container; the payload runs no npm install" },
  { script: "scripts/reviewer/per-job-isolation-checks.sh", line: 170, token: '"$HOSTMOD/scripts/reviewer/evidence-harness.mjs"', target: "scripts/reviewer/per-job-isolation-checks.sh", assignment: "cat >\"$HOSTMOD/scripts/reviewer/evidence-harness.mjs\" <<'JS'", reason: "$HOSTMOD is the scratch host module generated by this test (no npm install)" },
  { script: "scripts/test-tps-office-supervisor.sh", line: 142, token: "-c", target: "scripts/test-tps-office-supervisor.sh", assignment: 'part_c_gate_output="$(su -s /bin/bash nobody -c "TPS_TEST_REQUIRE_NONO=1 TPS_TEST_NONROOT_GATE_FIXTURE=1 bash \'$repo_root/scripts/test-tps-office-supervisor.sh\'" 2>&1)"', reason: "runs this test script again as an unprivileged user (no npm install)" },
  { script: "scripts/test-tps-office-supervisor.sh", line: 158, token: '"$hook_fixture/startup.sh"', target: "scripts/test-tps-office-supervisor.sh", source: "docker/tps-office-supervisor.sh", assignment: "sed -n '1,/^validate_control_values$/p' \"$sup\" >\"$hook_fixture/startup.sh\"", reason: "generated supervisor slice written by this test (no npm install)" },
  { script: "scripts/test-tps-office-supervisor.sh", line: 166, token: '"$hook_fixture/startup.sh"', target: "scripts/test-tps-office-supervisor.sh", source: "docker/tps-office-supervisor.sh", assignment: "sed -n '1,/^validate_control_values$/p' \"$sup\" >\"$hook_fixture/startup.sh\"", reason: "generated supervisor slice written by this test (no npm install)" },
  { script: "scripts/test-tps-office-supervisor.sh", line: 173, token: '"$hook_fixture/startup.sh"', target: "scripts/test-tps-office-supervisor.sh", source: "docker/tps-office-supervisor.sh", assignment: "sed -n '1,/^validate_control_values$/p' \"$sup\" >\"$hook_fixture/startup.sh\"", reason: "generated supervisor slice written by this test (no npm install)" },
  { script: "scripts/test-tps-office-supervisor.sh", line: 1089, token: "-c", target: "scripts/test-tps-office-supervisor.sh", assignment: 'ps_as_agent() { su -s /bin/bash "agent-probe" -c "exec \'$real_nono\' ps --json"; }', reason: "reads the agent's nono session registry; no npm install" },
  { script: "scripts/test-tps-office-supervisor.sh", line: 1160, token: '"$bare_sup"', target: "scripts/test-tps-office-supervisor.sh", source: "docker/tps-office-supervisor.sh", assignment: "sed -E 's|--profile \\\\?\"\\$NONO_PROFILE\\\\?\"|--profile tps-office|g' \"$sup\" >\"$bare_sup\"", reason: "runs the supervisor copy with its profile argument rewritten" },
  { script: "scripts/test-tps-office-supervisor.sh", line: 197, token: '"$secret_fixture/startup.sh"', target: "scripts/test-tps-office-supervisor.sh", source: "docker/tps-office-supervisor.sh", assignment: "sed -n '/^SECRETS_DIR=/,/^validate_control_values$/p' \"$sup\" | sed \"s|^SECRETS_DIR=.*|SECRETS_DIR=\\\"$secret_fixture/secrets\\\"|\"", reason: "generated supervisor slice written by this test's group from $sup (no npm install)" },
  { script: "scripts/test-tps-office-supervisor.sh", line: 251, token: '"$shutdown_fixture/run.sh"', target: "scripts/test-tps-office-supervisor.sh", assignment: "cat >\"$shutdown_fixture/run.sh\" <<'RUN'", reason: "$shutdown_fixture/run.sh is the generated supervisor fixture written by this script (no npm install)" },
  { script: "docker/tps-office-supervisor.sh", line: 351, token: "-c", target: "docker/tps-office-supervisor.sh", assignment: 'su -s /bin/bash "$user" -c "echo probe > \'$probe_file\'" >/dev/null 2>&1', reason: "inline landlock probe run as another user; no npm install" },
  { script: "docker/tps-office-supervisor.sh", line: 357, token: "-c", target: "docker/tps-office-supervisor.sh", assignment: 'su -s /bin/bash "$user" -c "exec nono run --profile \\"$NONO_PROFILE\\" --allow \'$workdir\' --allow \'$tmpdir\' -- bash -lc \'cat \\"$probe_file\\" >/dev/null\'" >/dev/null 2>&1', reason: "inline landlock probe run as another user; no npm install" },
  { script: "docker/tps-office-supervisor.sh", line: 359, token: "-c", target: "docker/tps-office-supervisor.sh", assignment: 'su -s /bin/bash "$user" -c "rm -f \'$probe_file\'" >/dev/null 2>&1 || true', reason: "inline probe cleanup run as another user; no npm install" },
  { script: "docker/tps-office-supervisor.sh", line: 487, token: "-c", target: "docker/tps-office-supervisor.sh", assignment: 'su -m -s /bin/bash "$user" -c "HOME=\'$AGENT_HOME\' exec nono ${launch_args[*]} -- tps-agent start --id \'$id\' --config \'$config_path\'" &', reason: "inline agent launch run as another user; no npm install" },
];

/** Exact non-install shell lines the install classifier flags (help or fixture text), reviewed by hand. */
export type ReviewedScriptLineEntry = { script: string; line: number; text: string; reason: string };

export const REVIEWED_SCRIPT_LINE_ALLOWLIST: readonly ReviewedScriptLineEntry[] = [
  { script: "scripts/reviewer/image-checks.sh", line: 380, text: "for kv in HOME=/tmp/review/home TMPDIR=/tmp/review/tmp XDG_CACHE_HOME=/tmp/review/cache XDG_CONFIG_HOME=/tmp/review/config       npm_config_cache=/tmp/review/cache/npm BUN_INSTALL_CACHE_DIR=/tmp/review/cache/bun CI=true       home_fs=tmpfs tmp_fs=tmpfs cache_fs=tmpfs writable=yes; do", reason: "loop over environment assignments; npm_config_cache and CI are variables, not an install" },
  { script: "scripts/test-promote-latest.sh", line: 606, text: "fail('npm error code E401\\nnpm error fake npm: rollback add refused');", reason: "fixture output text; never executed as an npm command" },
  { script: "scripts/test-promote-latest.sh", line: 1570, text: "assert_contains \"AD add-timeout: command and bound\" \"$ERR\" \"timed out after 1 seconds: npm dist-tag add @tpsdev-ai/cli-linux-arm64@0.5.4\"", reason: "assertion on product output; never executed as an npm command" },
  { script: "scripts/test-promote-latest.sh", line: 1706, text: "assert_contains \"AJ real npm PUT hang: timed out\" \"$ERR\" \"timed out after 5 seconds: npm dist-tag add @tpsdev-ai/cli-darwin-arm64@0.5.4\"", reason: "assertion on product output; never executed as an npm command" },
];

/**
 * Exact logical lines whose wrapped interpreter payload is a non-literal string.
 * The line is reviewed as a whole; its payload is not parsed, so a wrapped
 * interpreter anywhere else is refused.
 */
export type ReviewedWrappedPayloadEntry = { text: string; reason: string };

export const REVIEWED_WRAPPED_PAYLOAD_ALLOWLIST: readonly ReviewedWrappedPayloadEntry[] = [
  {
    text: "if docker run --rm \"$IMG\" sh -c 'test -e \"${GH_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/gh}\" || test -e \"$HOME/.config/gh\" || test -e /home/reviewer/.config/gh' >/dev/null 2>&1; then",
    reason: "reads whether a gh config directory exists in the image; the payload runs no npm install",
  },
  {
    text: "docker run --rm -v \"$HOME/.local/nono-pin-bookworm:/out\" -e COMMIT=\"${{ steps.pin.outputs.commit }}\" rust:bookworm bash -c '",
    reason: "builds the pinned nono in a bookworm container: the payload installs distro packages and builds Rust, and runs no npm or npx",
  },
];

type UnresolvedEntry = { script: string; line: number; token: string; label: string; chain: string[]; remedy?: string };

type TreeContext = {
  root: string;
  tracked: Set<string>;
  installs: number;
  followed: string[];
  unresolved: string[];
  unresolvedEntries: UnresolvedEntry[];
  reviewedLines: string[];
  visiting: Set<string>;
  visitingActions: Set<string>;
  /** Workflow, job and step env names that reach each followed script. */
  scriptEnv: Map<string, Set<string>>;
  /** Env names on the current workflow/action step path. */
  envNames: Set<string>;
};

const SCRIPT_FILE = String.raw`(?:\.\/)?(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+\.(?:sh|bash|mjs|cjs|js|ts)`;
const PREFIX_COMMANDS = new Set(["env", "command", "exec", "sudo", "xargs", "nohup", "time"]);
// Words after which the next word is the command of the clause. `{`, `(` and
// `}` are not here: shellTokens emits them as single-character tokens and
// splitClauses splits on them before any word is judged.
const SHELL_KEYWORDS = new Set(["then", "elif", "else", "do", "!", "if", "while", "until"]);
// Words that start a clause the guard does not treat as an invocation.
const SHELL_HEADERS = new Set(["for", "case", "select", "in", "fi", "done", "esac", "function", "[[", "]]"]);
// Bash's own reserved-word list, written out: independent of the two sets above,
// so dropping a word from them cannot drop it from this one. A reserved word the
// guard does not model is refused, never skipped.
const SHELL_RESERVED = new Set([
  "!", "case", "coproc", "do", "done", "elif", "else", "esac", "fi", "for",
  "function", "if", "in", "select", "then", "time", "until", "while", "{", "}", "[[", "]]",
]);
const RUN_COMPOUND_HEADERS = new Set(["for", "select", "fi", "done", "esac", "{", "}", "[["]);
const SHELL_INTERPRETERS = new Set(["bash", "sh", "zsh", "dash", "ksh"]);
const JS_INTERPRETERS = new Set(["node", "bun", "deno", "tsx"]);
const INTERPRETERS = new Set([...SHELL_INTERPRETERS, ...JS_INTERPRETERS]);
const SCRIPT_EXTENSION = /\.(?:sh|bash|mjs|cjs|js|ts)$/;
const INSTALL_VERB = /(?:^|[^A-Za-z0-9_-])(?:ci|install|i|add|exec|x)(?![A-Za-z0-9_-])/;
const BUN_SUBCOMMANDS = new Set(["run", "test", "install", "i", "add", "remove", "rm", "update", "audit", "build", "x", "pm", "link", "unlink", "publish", "init", "create", "upgrade", "repl", "exec", "outdated", "why", "patch", "prune"]);
const DENO_SUBCOMMANDS = new Set(["run", "test", "task", "install", "cache", "check", "lint", "fmt", "bench", "doc", "info", "eval", "repl", "publish", "compile", "coverage"]);
const VERSION_FLAGS = new Set(["--version", "-v", "--help", "-h", "--revision"]);
const EMBEDDED_WRAPPERS = new Set(["docker", "su", "setsid", "timeout", "nice", "chroot", "stdbuf"]);
// Command words the guard handles by decoded value: it follows the word,
// validates its invocation shape, or knows it runs no repository script. A
// name-shaped quoted command word whose decoded value is absent is refused.
// `env` is here for its leading-assignment form: the guard follows leading
// `NAME=value` assignments and refuses a leading option other than a lone `-`;
// see the docs' Limits for the `env` forms that are not followed or refused.
// `builtin` and `hash` are not handled.
const HANDLED_COMMAND_WORDS = new Set([
  "source", ".", "eval",
  "cd", "pushd", "popd",
  "bash", "sh", "zsh", "dash", "ksh", "node", "bun", "deno", "tsx",
  "npm", "npx", "su",
  "env", "command", "exec", "sudo", "xargs", "nohup", "time",
  "[", "[[",
  "docker", "setsid", "timeout", "nice", "chroot", "stdbuf",
  "ionice", "chrt", "taskset", "flock", "unbuffer", "script", "watch",
]);

/** The decoded static command word the guard compares, or null when it has none. */
function decodedCommandWord(word: WalkedWord): string | null {
  return word.value;
}

// Finite prefix-option grammars for unapproved run blocks. Unlisted options
// refuse the step: guessing an option's arity can turn its value into the
// command word.
type PrefixOptionGrammar = {
  shortValue: Set<string>;
  shortFlag: Set<string>;
  longValue: Set<string>;
  longFlag: Set<string>;
};
const PREFIX_OPTION_GRAMMAR: Record<string, PrefixOptionGrammar> = {
  sudo: {
    shortValue: new Set(["u", "g", "C", "D", "h", "p", "r", "t", "U"]),
    shortFlag: new Set(["A", "B", "b", "E", "e", "H", "K", "k", "l", "n", "P", "S", "V", "v"]),
    longValue: new Set(["user", "group", "close-from", "chdir", "host", "prompt", "role", "type", "other-user"]),
    longFlag: new Set(["askpass", "background", "bell", "preserve-env", "edit", "set-home", "remove-timestamp", "reset-timestamp", "list", "non-interactive", "no-update", "preserve-groups", "stdin", "version", "validate"]),
  },
  exec: {
    shortValue: new Set(["a"]),
    shortFlag: new Set(["c", "l"]),
    longValue: new Set(["argv0"]),
    longFlag: new Set(["clear", "login", "help", "version"]),
  },
  xargs: {
    shortValue: new Set(["a", "d", "E", "I", "L", "n", "P", "s"]),
    shortFlag: new Set(["0", "o", "p", "r", "t", "x", "e", "i"]),
    longValue: new Set(["arg-file", "delimiter", "eof", "replace", "max-lines", "max-args", "max-procs", "max-chars"]),
    longFlag: new Set(["null", "open-tty", "interactive", "no-run-if-empty", "verbose", "exit", "show-limits", "help", "version"]),
  },
};

// Command words the guard refuses rather than models: `builtin` runs another
// builtin and `hash` changes command lookup. The tests pin `hash` and a quoted
// `builtin`.
const UNRECOGNISED_COMMAND_WORDS = new Set(["builtin", "hash"]);

// A listed exec wrapper is refused outright in unapproved run blocks.
const UNMODELLED_WRAPPERS = new Set([
  "timeout", "nice", "stdbuf", "setsid", "chroot", "ionice", "chrt",
  "taskset", "flock", "unbuffer", "script", "watch",
]);

function stripOuterQuotes(value: string): string {
  if (value.length >= 2 && ((value[0] === '"' && value[value.length - 1] === '"') || (value[0] === "'" && value[value.length - 1] === "'"))) {
    return value.slice(1, -1);
  }
  return value;
}

/**
 * A word's static value, decoded with bash's quoting rules. Null when the word
 * contains a parameter, command, arithmetic or brace expansion, an unescaped
 * backquote, an unquoted `~` anywhere (bash also expands one after `=` or `:` in
 * an assignment value), or an unquoted glob: the shell may run a different word
 * than the text spells, so the guard cannot establish it statically. The guard
 * never evaluates an expansion.
 */
export function staticWordValue(text: string): string | null {
  const expansionAt = (index: number, doubleQuoted: boolean): boolean => {
    const next = text[index + 1];
    if (next === undefined) return false;
    if (next === "(" || next === "{" || next === "[") return true;
    return /[A-Za-z0-9_@*#?$!-]/.test(next) || (!doubleQuoted && (next === "'" || next === '"'));
  };
  const braces: boolean[] = [];
  let value = "";
  let quote: "" | "'" | '"' = "";
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (quote === "'") {
      // Inside single quotes every character is literal, a backslash included.
      if (char === "'") quote = "";
      else value += char;
      continue;
    }
    if (quote === '"') {
      if (char === '"') {
        quote = "";
        continue;
      }
      if (char === "\\") {
        const next = text[index + 1];
        if (next === "$" || next === "`" || next === '"' || next === "\\") {
          value += next;
          index++;
        } else if (next === "\n") index++;
        else value += "\\";
        continue;
      }
      if (char === "`" || (char === "$" && expansionAt(index, true))) return null;
      value += char;
      continue;
    }
    if (char === "'") {
      quote = "'";
      continue;
    }
    if (char === '"') {
      quote = '"';
      continue;
    }
    if (char === "\\") {
      const next = text[index + 1];
      if (next === "\n") index++;
      else if (next === undefined) value += "\\";
      else {
        value += next;
        index++;
      }
      continue;
    }
    if (char === "`" || (char === "$" && expansionAt(index, false))) return null;
    if (char === "*") return null;
    if (braces.length > 0 && (char === "," || (char === "." && text[index + 1] === "."))) braces[braces.length - 1] = true;
    if (char === "{") {
      braces.push(false);
      value += char;
      continue;
    }
    if (char === "}") {
      if (braces.pop() === true) return null;
      value += char;
      continue;
    }
    if (char === "?" || char === "[") return null;
    if (char === "~") return null;
    value += char;
  }
  return value;
}

/**
 * A variable word: `$NAME` or `${NAME}` (optionally indexed), optionally followed
 * by `/` and any non-space text, which may itself expand. It is an accepted
 * dynamic form here; the tree scanner resolves such words where it can.
 */
function isVariableWord(text: string): boolean {
  return /^\$(?:\{?[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?\}?)(?:\/\S*)?$/.test(stripOuterQuotes(text));
}

function isShellScript(rel: string, content: string): boolean {
  if (/\.(?:sh|bash)$/i.test(rel)) return true;
  const first = content.split("\n")[0] ?? "";
  return /^#!.*\b(?:ba)?sh\b/.test(first);
}

function scriptExists(ctx: TreeContext, rel: string): boolean {
  try {
    return readFileSync(join(ctx.root, rel), "utf8") !== null;
  } catch {
    return false;
  }
}

/** Resolve the literal suffix of a computed script path to one repository file; one that leaves the root is not resolved. */
function resolveDynamicSuffix(ctx: TreeContext, token: string, bases: string[] = []): string | null {
  const value = stripOuterQuotes(token);
  const variable = value.match(/^\$(?:\{?[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?(?:[%#][^}]*)?\}?|\([^)]*\)|`[^`]*`)/);
  if (variable === null) return null;
  let suffix = value.slice(variable[0].length);
  if (suffix.startsWith("/")) suffix = suffix.slice(1);
  if (suffix === "" || !SCRIPT_EXTENSION.test(suffix)) return null;
  const rel = suffix.replace(/^\.\//, "");
  for (const base of ["", ...bases]) {
    let candidate: string;
    try {
      candidate = resolveRepoDir(base, rel, "dynamic suffix");
    } catch {
      // A suffix that leaves the repository root is not a repository file.
      continue;
    }
    if (scriptExists(ctx, candidate)) return candidate;
  }
  return null;
}

type Invocation = { rel: string } | { dynamic: string; cwdUnknown?: true; missing?: true };
type ShellToken = { text: string; quoted: boolean; hereDocument?: number; literalHereDocuments?: number[] };
type WordToken = { text: string; quoted: boolean; end?: number };
type LogicalLine = { text: string; line: number; body: boolean; quoteContinued?: boolean; tail?: string };
type Clause = { tokens: ShellToken[]; piped: boolean };

/**
 * A brace is a shell operator only as a standalone word: `{n,}pm` and
 * `dir/{a,b}` are one word, `{ echo ok; }` is a group.
 */
function standaloneBrace(line: string, index: number): boolean {
  const separates = (char: string | undefined): boolean => char === undefined || /[\s;&|()<>]/.test(char);
  return separates(line[index - 1]) && separates(line[index + 1]);
}

/** Split a line into words, keeping quoted spans whole and honoring escapes and substitutions. */
function shellTokens(line: string, keepRedirectAmpersand = false, hereDocuments = false): ShellToken[] {
  const tokens: ShellToken[] = [];
  let index = 0;
  while (index < line.length) {
    const char = line[index];
    if (hereDocuments && char === "\n") {
      tokens.push({ text: "\n", quoted: false });
      index++;
      continue;
    }
    if (/\s/.test(char)) {
      index++;
      continue;
    }
    if (char === "#") {
      if (!hereDocuments) break;
      const end = line.indexOf("\n", index);
      index = end === -1 ? line.length : end;
      continue;
    }
    if (hereDocuments && line.startsWith("<<<", index)) {
      tokens.push({ text: "<<<", quoted: false });
      index += 3;
      continue;
    }
    if (hereDocuments && line.startsWith("<<", index)) {
      const operator = line.startsWith("<<-", index) ? "<<-" : "<<";
      tokens.push({ text: operator, quoted: false, hereDocument: index });
      index += operator.length;
      continue;
    }
    if (/[;&|()]/.test(char) || ((char === "{" || char === "}") && standaloneBrace(line, index))) {
      tokens.push({ text: char, quoted: false });
      index++;
      continue;
    }
    let text = "";
    let quoted = false;
    const literalHereDocuments: number[] = [];
    while (index < line.length) {
      const next = line[index];
      if (hereDocuments && line.startsWith("<<", index)) break;
      if (/\s/.test(next) || (/[;&|()]/.test(next) &&
          !(keepRedirectAmpersand && ((next === "&" && /[<>]$/.test(text)) || (next === "|" && />$/.test(text)))))) break;
      if (next === "\\") {
        text += next;
        index++;
        if (index < line.length) text += line[index++];
        continue;
      }
      if (next === "'" || next === '"') {
        const quote = next;
        quoted = true;
        text += quote;
        index++;
        while (index < line.length) {
          const inner = line[index];
          // Keep quoted substitutions whole when locating the outer command word.
          if (hereDocuments && quote === '"' && inner === "`") {
            const end = backtickEnd(line, index);
            const after = end === null ? line.length : end + 1;
            text += line.slice(index, after);
            index = after;
            continue;
          }
          if (hereDocuments && quote === '"' && inner === "$" && /[({\[]/.test(line[index + 1] ?? "")) {
            const end = expansionEnd(line, index + 1, literalHereDocuments);
            text += line.slice(index, end);
            index = end;
            continue;
          }
          if (keepRedirectAmpersand && quote === '"' && isScalarAssignment(text) && inner === "$" && line[index + 1] === "(") {
            const span = parenSpan(line, index + 1);
            if (span !== null && "end" in span) {
              text += line.slice(index, span.end + 1);
              index = span.end + 1;
              continue;
            }
          }
          if (inner === "\\" && quote === '"') {
            text += inner;
            index++;
            if (index < line.length) text += line[index++];
            continue;
          }
          if (hereDocuments && line.startsWith("<<", index)) literalHereDocuments.push(index);
          text += inner;
          index++;
          if (inner === quote) break;
        }
        continue;
      }
      if (next === "$" && line[index + 1] === "'") {
        // ANSI-C quoting: a backslash escapes the next character, and a
        // `$(`/backtick inside it is literal text.
        text += "$'";
        quoted = true;
        index += 2;
        while (index < line.length) {
          const inner = line[index];
          if (inner === "\\") {
            text += inner;
            index++;
            if (index < line.length) text += line[index++];
            continue;
          }
          if (hereDocuments && line.startsWith("<<", index)) literalHereDocuments.push(index);
          text += inner;
          index++;
          if (inner === "'") break;
        }
        continue;
      }
      if (hereDocuments && next === "$" && /[({\[]/.test(line[index + 1] ?? "")) {
        const end = expansionEnd(line, index + 1, literalHereDocuments);
        text += line.slice(index, end);
        index = end;
        continue;
      }
      if (next === "$" && line[index + 1] === "(") {
        text += next;
        index++;
        let depth = 0;
        while (index < line.length) {
          const inner = line[index++];
          text += inner;
          if (inner === "(") depth++;
          else if (inner === ")" && --depth === 0) break;
        }
        continue;
      }
      if (next === "$" && line[index + 1] === "{") {
        text += next;
        index++;
        let depth = 0;
        while (index < line.length) {
          const inner = line[index++];
          text += inner;
          if (inner === "{") depth++;
          else if (inner === "}" && --depth === 0) break;
        }
        continue;
      }
      if (hereDocuments && next === "`") {
        const end = backtickEnd(line, index);
        const after = end === null ? line.length : end + 1;
        text += line.slice(index, after);
        index = after;
        continue;
      }
      if (next === "`") {
        text += next;
        index++;
        while (index < line.length) {
          const inner = line[index++];
          text += inner;
          if (inner === "`") break;
        }
        continue;
      }
      text += next;
      index++;
    }
    tokens.push({ text, quoted, ...(hereDocuments ? { literalHereDocuments } : {}) });
  }
  return tokens;
}

/** Keep expansion contents opaque when recognizing top-level redirections. */
function expansionEnd(line: string, open: number, literalHereDocuments?: number[]): number {
  const close = ({ "(": ")", "{": "}", "[": "]" } as Record<string, string>)[line[open]];
  let quote = "";
  for (let index = open + 1; index < line.length; index++) {
    const char = line[index];
    if (char === "\\" && quote !== "'") { index++; continue; }
    if (quote === '"' && char === "$" && /[({\[]/.test(line[index + 1] ?? "")) {
      index = expansionEnd(line, index + 1, literalHereDocuments) - 1;
      continue;
    }
    if (quote === '"' && char === "`") {
      index = backtickEnd(line, index) ?? line.length;
      continue;
    }
    if (quote !== "") {
      if (quote !== "`" && line.startsWith("<<", index)) literalHereDocuments?.push(index);
      if (char === (quote === "ansi" ? "'" : quote)) quote = "";
      continue;
    }
    if (char === "$" && line[index + 1] === "'") { quote = "ansi"; index++; continue; }
    if (char === "'" || char === '"' || char === "`") { quote = char; continue; }
    if (char === "$" && /[({\[]/.test(line[index + 1] ?? "")) {
      index = expansionEnd(line, index + 1, literalHereDocuments) - 1;
      continue;
    }
    if (close !== "}" && char === line[open]) { index = expansionEnd(line, index, literalHereDocuments) - 1; continue; }
    if (char === close) return index + 1;
  }
  return line.length;
}

/** Strip a word-boundary comment, preserving `#` inside quoted spans and URLs. */
function stripWordBoundaryComment(line: string): string {
  let quote = "";
  for (let index = 0; index < line.length; index++) {
    const char = line[index];
    if (char === "\\" && quote !== "'") {
      index++;
      continue;
    }
    if (quote === "") {
      if (char === "$" && line[index + 1] === "'") {
        quote = "ansi";
        index++;
      } else if (char === "'" || char === '"') quote = char;
      else if (char === "#" && (index === 0 || /\s|[;&|()]/.test(line[index - 1]))) return line.slice(0, index);
    } else if (quote === "ansi" ? char === "'" : char === quote) quote = "";
  }
  return line;
}

type HereDocument = { delimiter: string; quoted: boolean; stripTabs: boolean; line: number };
type HereDocumentState = { pending: HereDocument[]; continued: string };

function hereDocumentHeaders(line: string, number: number): HereDocument[] {
  return shellTokens(line, true, true).flatMap((token) => {
    if (token.hereDocument === undefined) return [];
    const match = line.slice(token.hereDocument).match(/^<<(-)?[ \t]*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\2(?=[ \t\n]|[;&|<>]|$)/);
    return match === null ? [] : [{
      delimiter: match[3], quoted: match[2] !== "", stripTabs: match[1] === "-", line: number,
    }];
  });
}

/** Both scanners must agree on where command scanning resumes. */
function hereDocumentLine(state: HereDocumentState, physical: string): "body" | "end" | null {
  const header = state.pending[0];
  if (header === undefined) return null;
  const backslashes = physical.match(/\\+$/)?.[0].length ?? 0;
  if (!header.quoted && backslashes % 2 === 1) {
    state.continued += physical.slice(0, -1);
    return "body";
  }
  const joined = state.continued + physical;
  const candidate = header.stripTabs ? joined.replace(/^\t+/, "") : joined;
  state.continued = "";
  if (candidate !== header.delimiter) return "body";
  state.pending.shift();
  return "end";
}

/**
 * Physical-line positions that begin inside a multi-line quote. Command scanning
 * skips these lines: they are string data, not shell words.
 */
function quoteStartMask(raw: string[]): boolean[] {
  const mask: boolean[] = [];
  let quote = "";
  const documents: HereDocumentState = { pending: [], continued: "" };
  for (const [number, rawLine] of raw.entries()) {
    const physical = rawLine.replace(/\r$/, "");
    if (hereDocumentLine(documents, physical) !== null) {
      mask.push(true);
      continue;
    }
    mask.push(quote !== "");
    const line = quote === "" ? stripWordBoundaryComment(physical) : physical;
    for (let index = 0; index < line.length; index++) {
      const char = line[index];
      if (quote === "") {
        if (char === "\\") {
          index++;
          continue;
        }
        if (char === "$" && line[index + 1] === "'") {
          quote = "ansi";
          index++;
          continue;
        }
        if (char === "'" || char === '"') quote = char;
      } else if (char === "\\" && (quote === '"' || quote === "ansi")) {
        index++;
      } else if (quote === "ansi" ? char === "'" : char === quote) quote = "";
    }
    if (quote === "") {
      // Unknown => refuse: a here-document header is matched after the comment
      // is stripped, so `# <<EOF` prose cannot swallow the lines below it.
      documents.pending.push(...hereDocumentHeaders(line, number + 1));
    }
  }
  return mask;
}

/**
 * Join continuations, strip word-boundary comments and mark here-document body
 * lines. Bodies are kept for the install classifier; command scanning ignores
 * body lines.
 */
function logicalShellLines(text: string, refuseHeader: ((entry: PhysicalLine, reason: string) => never) | null = (entry, reason) => {
  throw new Error(`${reason}: ${entry.text} (physical line ${entry.line})`);
}, strictRunBlock = false): LogicalLine[] {
  const raw = text.split("\n");
  const mask = quoteStartMask(raw);
  const lines: LogicalLine[] = [];
  let headerPrefix = "";
  let buffer = "";
  let start = 0;
  const documents: HereDocumentState = { pending: [], continued: "" };
  // A trailing backslash continues the line only when it is unescaped: an even
  // run of backslashes ends in a literal backslash, so `echo ok \\` is a
  // complete command and bash starts a new line after it.
  const endsWithContinuation = (value: string): boolean => {
    let backslashes = 0;
    for (let at = value.length - 1; at >= 0 && value[at] === "\\"; at--) backslashes++;
    return backslashes % 2 === 1;
  };
  const flush = (quoteContinued = false, tail = "") => {
    const trimmed = buffer.trim();
    if (trimmed !== "") lines.push({ text: trimmed, line: start, body: false, quoteContinued, tail });
    buffer = "";
  };
  for (let index = 0; index < raw.length; index++) {
    const physical = raw[index].replace(/\r$/, "");
    const body = hereDocumentLine(documents, physical);
    if (body !== null) {
      if (body === "end") continue;
      const trimmed = physical.trim();
      if (trimmed !== "") lines.push({ text: trimmed, line: index + 1, body: true });
      continue;
    }
    const physicalStart = headerPrefix.length;
    headerPrefix += (mask[index] ? physical : stripWordBoundaryComment(physical)) + "\n";
    let headerCount = 0;
    if (refuseHeader !== null && physical.includes("<<")) {
      const operators = shellTokens(headerPrefix, true, true);
      const literal = new Set(operators.flatMap((token) => token.literalHereDocuments ?? []));
      const accepted = new Set<number>();
      let simple = true;
      let commandPosition = true;
      let depth = 0;
      for (const token of operators) {
        if (!token.quoted && /^[({]$/.test(token.text)) depth++;
        else if (!token.quoted && /^[)}]$/.test(token.text)) depth--;
        if (!token.quoted && /^[;&|\n]$/.test(token.text)) {
          simple = !strictRunBlock || depth === 0;
          commandPosition = true;
        } else {
          if (!token.quoted && (/^[(){}]$/.test(token.text) ||
              (commandPosition && (SHELL_HEADERS.has(token.text) || SHELL_KEYWORDS.has(token.text))))) simple = false;
          if (!isScalarAssignment(token.text)) commandPosition = false;
        }
        if (simple && token.hereDocument !== undefined &&
            headerPrefix[token.hereDocument - 1] !== "<" && headerPrefix[token.hereDocument + 2] !== "<") {
          accepted.add(token.hereDocument);
        }
      }
      for (let at = headerPrefix.indexOf("<<", physicalStart); at !== -1; at = headerPrefix.indexOf("<<", at + 1)) {
        if (literal.has(at) || (!strictRunBlock && (headerPrefix[at - 1] === "<" || headerPrefix[at + 2] === "<"))) continue;
        if (!accepted.has(at) || !/^<<-?[ \t]*(['"]?)[A-Za-z_][A-Za-z0-9_]*\1(?=[ \t\n]|[;&|<>]|$)/.test(headerPrefix.slice(at))) {
          refuseHeader({ text: physical.trim(), line: index + 1 }, strictRunBlock ? "an unapproved run block has << outside a standalone top-level simple-command here-document redirection" : "an unclassified here-document header outside a standalone simple-command redirection");
        }
        headerCount++;
      }
    }
    if (mask[index]) {
      if (refuseHeader !== null && headerCount > 0) {
        refuseHeader({ text: physical.trim(), line: index + 1 }, "an unclassified here-document header in a continued quote");
      }
      buffer = "";
      continue;
    }
    const line = stripWordBoundaryComment(physical);
    if (buffer === "") start = index + 1;
    const heredocs = hereDocumentHeaders(line, index + 1);
    if (refuseHeader !== null && (headerCount !== heredocs.length ||
        (headerCount > 0 && hasUnbalancedLineQuotes([{ text: line, line: index + 1 }])))) {
      refuseHeader({ text: physical.trim(), line: index + 1 }, "an unclassified here-document header");
    }
    if (refuseHeader !== null && heredocs.length > 0 && (buffer !== "" || endsWithContinuation(line))) {
      refuseHeader({ text: physical.trim(), line: index + 1 }, "an unclassified here-document header continuation");
    }
    if (endsWithContinuation(line)) {
      const joined = line.slice(0, -1);
      const next = index + 1 < raw.length ? raw[index + 1].replace(/\r$/, "") : "";
      if (refuseHeader !== null && strictRunBlock && joined !== "" && !/\s$/.test(joined) &&
          next !== "" && !/^\s/.test(next)) {
        refuseHeader({ text: physical.trim(), line: index + 1 }, "an unapproved run block has a backslash-newline continuation inside a word");
      }
      buffer += joined;
      continue;
    }
    buffer += line;
    flush(
      heredocs.length === 0 && index + 1 < raw.length && mask[index + 1] === true,
      raw.slice(index + 1).join("\n"),
    );
    documents.pending.push(...heredocs);
  }
  const unclosed = documents.pending[0];
  if (refuseHeader !== null && unclosed !== undefined) {
    refuseHeader({ text: raw[unclosed.line - 1].trim(), line: unclosed.line }, "an unclassified here-document body boundary (missing delimiter)");
  }
  flush();
  return lines;
}

/**
 * The first character a word decodes to, and whether a quote produced it, so a
 * brace after empty quotes (`''{n,}pm`) is still an unquoted brace. Null when
 * the word decodes to nothing but quotes.
 */
function leadingDecodedChar(text: string): { char: string; quoted: boolean } | null {
  let quote: "" | "'" | '"' = "";
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (quote === "'") {
      if (char === "'") { quote = ""; continue; }
      return { char, quoted: true };
    }
    if (quote === '"') {
      if (char === '"') { quote = ""; continue; }
      if (char === "\\") {
        const next = text[index + 1];
        if (next === "$" || next === "`" || next === '"' || next === "\\") return { char: next, quoted: true };
        if (next === "\n") { index++; continue; }
        return { char: "\\", quoted: true };
      }
      return { char, quoted: true };
    }
    if (char === "'" || char === '"') { quote = char; continue; }
    if (char === "\\") {
      const next = text[index + 1];
      return next === undefined ? null : { char: next, quoted: true };
    }
    return { char, quoted: false };
  }
  return null;
}

/**
 * The command-word walk refuses a word whose first decoded character is an
 * unquoted `{`, so `''{n,}pm` counts and `'{n,}pm'` does not: the guard does not
 * read brace expansion statically, and bash can run a different word than the
 * text spells. A `{`-delimited descriptor followed by a redirection (`{fd}>out`)
 * is left to the leading-redirection check.
 */
function isBraceCommandWord(text: string): boolean {
  const lead = leadingDecodedChar(text);
  return lead !== null && lead.char === "{" && !lead.quoted &&
    !/^\{[A-Za-z_][A-Za-z0-9_]*\}[<>]/.test(text);
}

function splitClauses(line: string, keepRedirectAmpersand = false): Clause[] {
  const clauses: Clause[] = [];
  let current: ShellToken[] = [];
  let piped = false;
  let nextPiped = false;
  for (const token of shellTokens(line, keepRedirectAmpersand)) {
    if (/^(?:;|&|\||\(|\)|\{|\})$/.test(token.text)) {
      if (current.length > 0) clauses.push({ tokens: current, piped });
      current = [];
      piped = nextPiped;
      nextPiped = token.text === "|";
    } else current.push(token);
  }
  if (current.length > 0) clauses.push({ tokens: current, piped });
  return clauses;
}

/**
 * Consume a prefix command's options and return the index of the first token
 * after them, which may be an assignment. An option the grammar does not list
 * refuses the step.
 */
function consumePrefixOptionWords(
  command: string,
  grammar: PrefixOptionGrammar,
  tokens: readonly WordToken[],
  index: number,
  refuse: (reason: string) => never,
): number {
  const stop = (reason: string): number => refuse(reason);
  while (index < tokens.length) {
    const token = tokens[index];
    const text = staticWordValue(token.text);
    // A nonstatic word may expand to an option; it is returned to the caller,
    // which refuses it in a run block (a followed script may skip it without
    // recording it).
    if (text === null) return index;
    if (!text.startsWith("-") || text === "-") return index;
    if (text === "--") return index + 1;
    if (text.startsWith("--")) {
      const equals = text.indexOf("=");
      const name = equals === -1 ? text.slice(2) : text.slice(2, equals);
      if (grammar.longValue.has(name)) {
        if (equals !== -1) {
          index++;
          continue;
        }
        if (index + 1 >= tokens.length) return stop(`an unapproved run block has a ${command} option without a value`);
        if (staticWordValue(tokens[index + 1].text) === null) {
          return stop(`an unapproved run block cannot establish the command word: ${tokens[index + 1].text}`);
        }
        index += 2;
        continue;
      }
      if (grammar.longFlag.has(name)) {
        index++;
        continue;
      }
      return stop(`an unapproved run block has an unrecognised ${command} option`);
    }
    const letters = text.slice(1);
    let takesNext = false;
    let known = true;
    for (let letter = 0; letter < letters.length; letter++) {
      const flag = letters[letter];
      if (grammar.shortValue.has(flag)) {
        takesNext = letter === letters.length - 1;
        break;
      }
      if (!grammar.shortFlag.has(flag)) {
        known = false;
        break;
      }
    }
    if (!known) return stop(`an unapproved run block has an unrecognised ${command} option`);
    if (takesNext) {
      if (index + 1 >= tokens.length) return stop(`an unapproved run block has a ${command} option without a value`);
      if (staticWordValue(tokens[index + 1].text) === null) {
        return stop(`an unapproved run block cannot establish the command word: ${tokens[index + 1].text}`);
      }
    }
    index += takesNext ? 2 : 1;
  }
  return index;
}

/** One clause's command word and the words after it, decoded where static. */
type WalkedWord = {
  index: number;
  token: WordToken;
  /** The command word decoded with bash's quoting rules; null when it is not static. */
  value: string | null;
  /** True when a prefix command was consumed before the command word. */
  prefixed: boolean;
  /** The prefix command word consumed before the command word, or null. */
  prefix: string | null;
  /** The words after the command word, each decoded when it has a static value. */
  args: WordToken[];
  /** The same words as written, with their quotes and escapes. */
  rawArgs: readonly WordToken[];
};

/** Decode each word that has a static value, keeping the raw word otherwise. */
function decodedWords(tokens: readonly WordToken[]): WordToken[] {
  return tokens.map((token) => {
    const value = staticWordValue(token.text);
    return value === null ? token : { ...token, text: value };
  });
}

/**
 * Walk a clause's words and return its command word. Prefixes, options and
 * command names are recognised by their decoded static value. `refuse` is
 * required:
 * an option outside the modelled `env`, `sudo`, `exec` or `xargs` grammar, a leading `env` option other than a lone
 * `-`, a word in `UNRECOGNISED_COMMAND_WORDS`, or a command word beginning with an unquoted `{`
 * is refused. `env` follows leading `NAME=value` assignments; a quoted or
 * escaped assignment and `env -` are not followed. A
 * word after a prefix with no static value is returned with a null value, so
 * the caller judges it (a run block refuses it; a followed script may skip it
 * without recording it). `refuseWrapper` is supplied only by run-block
 * validation; discovery follows a listed wrapper's payload. The result carries
 * the command word and the arguments decoded where they have a static value, so
 * discovery consumes that one result.
 */
function walkCommandWord(
  tokens: readonly WordToken[],
  includeCase: boolean,
  refuse: (reason: string) => never,
  braceRefuse?: (reason: string) => never,
  refuseWrapper?: (reason: string) => never,
): WalkedWord | null {
  let index = 0;
  let sawPrefix = false;
  let prefix = "";
  const onBrace = braceRefuse ?? refuse;
  const walked = (at: number, token: WordToken, value: string | null): WalkedWord =>
    ({ index: at, token, value, prefixed: sawPrefix, prefix: sawPrefix ? prefix : null, args: decodedWords(tokens.slice(at + 1)), rawArgs: tokens.slice(at + 1) });
  while (index < tokens.length) {
    const token = tokens[index];
    if (isBraceCommandWord(token.text)) {
      onBrace("an unapproved run block conservatively refuses a command word beginning with an unquoted {");
    }
    const value = staticWordValue(token.text);
    // After a prefix every word up to and including the command word must be
    // static; the caller judges a null value.
    if (sawPrefix && value === null) return walked(index, token, null);
    if (isScalarAssignment(token.text)) {
      index++;
      continue;
    }
    const text = value ?? stripOuterQuotes(token.text);
    if (includeCase && !token.quoted && text === "case") return walked(index, token, value);
    if (!token.quoted && SHELL_HEADERS.has(text)) return null;
    if (PREFIX_COMMANDS.has(text)) {
      // `command -v`/`-V` looks a name up; it runs no command.
      if (text === "command") {
        const next = tokens[index + 1];
        const nextText = next === undefined ? null : staticWordValue(next.text);
        if (nextText !== null && /^-[vV]$/.test(nextText)) return null;
      }
      sawPrefix = true;
      prefix = text;
      index++;
      if (text === "env") {
        // Leading NAME=value assignments, then the command word. A lone `-` is returned
        // as the command word, so `env -` stops payload discovery (see the docs' Limits).
        while (index < tokens.length) {
          const word = tokens[index];
          const decoded = staticWordValue(word.text);
          if (decoded === null) {
            if (isBraceCommandWord(word.text)) {
              onBrace("an unapproved run block conservatively refuses a command word beginning with an unquoted {");
            }
            return walked(index, word, null);
          }
          if (isScalarAssignment(word.text)) {
            index++;
            continue;
          }
          if (decoded.startsWith("-") && decoded !== "-") {
            refuse(`an unapproved run block has an env option: ${decoded}`);
          }
          break;
        }
        continue;
      }
      const grammar = PREFIX_OPTION_GRAMMAR[text];
      if (grammar !== undefined) index = consumePrefixOptionWords(text, grammar, tokens, index, refuse);
      continue;
    }
    if (UNRECOGNISED_COMMAND_WORDS.has(text)) {
      refuse(`an unapproved run block has an unrecognised command word: ${text}`);
    }
    if (UNMODELLED_WRAPPERS.has(text)) {
      // In an unapproved run block a listed wrapper is refused without
      // inspecting its arguments; discovery follows its payload instead.
      if (refuseWrapper !== undefined) refuseWrapper(`an unapproved run block has a listed exec wrapper: ${text}`);
      return walked(index, token, value);
    }
    if (!token.quoted && SHELL_KEYWORDS.has(text)) {
      index++;
      continue;
    }
    if (sawPrefix && text.startsWith("-") && text !== "-") {
      index++;
      continue;
    }
    return walked(index, token, value);
  }
  return null;
}

/**
 * Skip variable assignments, env/command/exec/sudo/xargs/nohup/time prefixes and
 * the reserved words that introduce a command clause; a `for`/`case`/`select`
 * header is not an invocation unless `case` is requested for refusal. Prefix
 * options of `env`, `sudo`, `exec` and `xargs` are consumed from their finite
 * grammars and their unmodelled options are refused; other prefixes' options are
 * not checked. This entry point is run-block validation, so a listed wrapper is
 * refused too.
 */
function commandWord(
  tokens: ShellToken[],
  includeCase: boolean,
  refuse: (reason: string) => never,
  braceRefuse?: (reason: string) => never,
): WalkedWord | null {
  return walkCommandWord(tokens, includeCase, refuse, braceRefuse, refuse);
}

function firstNonFlag(tokens: ShellToken[]): ShellToken | undefined {
  for (const token of tokens) {
    const text = stripOuterQuotes(token.text);
    if (!token.quoted && text.startsWith("-") && text !== "-") continue;
    if (!token.quoted && /^(?:\d*)?[<>]/.test(text)) continue;
    return token;
  }
  return undefined;
}

type SpanMatch = { end: number } | { unparsed: string };

/**
 * The closing backtick for the span at `start`, or null when the line has none.
 * An old-style body ends at the next unescaped backtick: quotes inside it do
 * not count, and `\``/`\\` escape.
 */
function backtickEnd(line: string, start: number): number | null {
  for (let index = start + 1; index < line.length; index++) {
    if (line[index] === "\\") {
      if (index + 1 >= line.length) return null;
      index++;
      continue;
    }
    if (line[index] === "`") return index;
  }
  return null;
}

/** One `$(...)` span starting at its `(`, quote-aware, skipping backtick bodies. */
function parenSpan(line: string, open: number): SpanMatch | null {
  let depth = 0;
  let quote = "";
  for (let index = open; index < line.length; index++) {
    const char = line[index];
    if (quote !== "") {
      if (quote === "ansi") {
        if (char === "\\") {
          index++;
          continue;
        }
        if (char === "'") quote = "";
        continue;
      }
      if (char === "\\" && quote === '"') {
        index++;
        continue;
      }
      if (char === "`" && quote === '"') {
        const end = backtickEnd(line, index);
        if (end === null) return { unparsed: line.slice(index) };
        index = end;
        continue;
      }
      if (char === quote) quote = "";
      continue;
    }
    if (char === "\\") {
      index++;
      continue;
    }
    if (char === "$" && line[index + 1] === "'") {
      quote = "ansi";
      index++;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      continue;
    }
    if (char === "`") {
      const end = backtickEnd(line, index);
      if (end === null) return { unparsed: line.slice(index) };
      index = end;
      continue;
    }
    if (char === "(") depth++;
    else if (char === ")") {
      depth--;
      if (depth === 0) return { end: index };
    }
  }
  return null;
}

/**
 * Outermost command substitution bodies in one line. One left-to-right pass
 * carries quote state and span nesting together, so a quote inside a nested
 * body cannot change the outer state; nested bodies are left to the recursive
 * scan of the body. A body whose own lexing ends inside a quote or an open span
 * is returned as unparsed, so the caller refuses it. So is a line that ends
 * inside a quote, unless `quoteContinued` says the next physical line continues
 * it. A span that closes on a later physical line is not followed; `tail` is
 * the remaining text, used only to decide whether it closes.
 */
function commandSubstitutions(line: string, tail = "", quoteContinued = false): { bodies: string[]; unparsed: string[] } {
  const bodies: string[] = [];
  const unparsed: string[] = [];
  let quote: "" | "'" | '"' | "ansi" = "";
  let index = 0;
  while (index < line.length) {
    const char = line[index];
    if (quote === "'") {
      if (char === "'") quote = "";
      index++;
      continue;
    }
    if (quote === "ansi") {
      // ANSI-C quoting: a backslash escapes the next character, and `$(` and a
      // backtick inside it are literal.
      if (char === "\\") {
        index += 2;
        continue;
      }
      if (char === "'") quote = "";
      index++;
      continue;
    }
    if (quote === '"') {
      if (char === "\\") {
        const next = line[index + 1] ?? "";
        index += next === "$" || next === "`" || next === '"' || next === "\\" || next === "\n" ? 2 : 1;
        continue;
      }
      if (char === '"') {
        quote = "";
        index++;
        continue;
      }
    } else {
      if (char === "\\") {
        index += 2;
        continue;
      }
      if (char === "$" && line[index + 1] === "'") {
        quote = "ansi";
        index += 2;
        continue;
      }
      if (char === "'" || char === '"') {
        quote = char;
        index++;
        continue;
      }
    }
    if (char === "`") {
      const end = backtickEnd(line, index);
      if (end === null) {
        // The span closes on a later physical line, so this line contributes no
        // body; the scan does not follow a substitution across physical lines.
        if (backtickEnd(`${line}\n${tail}`, index) !== null) return { bodies, unparsed };
        unparsed.push(line.slice(index));
        break;
      }
      const raw = line.slice(index + 1, end);
      if (commandSubstitutions(raw).unparsed.length > 0) {
        unparsed.push(line.slice(index));
        break;
      }
      // Inside backticks, `\`` becomes a nested delimiter and `\\` a backslash.
      bodies.push(raw.replace(/\\([$`\\])/g, "$1"));
      index = end + 1;
      continue;
    }
    if (char === "$" && line[index + 1] === "(") {
      const match = parenSpan(line, index + 1);
      if (match === null || "unparsed" in match) {
        const continued = match === null ? parenSpan(`${line}\n${tail}`, index + 1) : null;
        if (continued !== null && !("unparsed" in continued)) return { bodies, unparsed };
        unparsed.push(match === null ? line.slice(index) : match.unparsed);
        break;
      }
      const body = line.slice(index + 2, match.end);
      if (commandSubstitutions(body).unparsed.length > 0) {
        unparsed.push(line.slice(index));
        break;
      }
      bodies.push(body);
      index = match.end + 1;
      continue;
    }
    index++;
  }
  if (quote !== "" && !quoteContinued) unparsed.push(line);
  return { bodies, unparsed };
}

function pushUnresolved(ctx: TreeContext, rel: string, line: number, token: string, label: string, chain: string[], remedy?: string) {
  const entry = { script: rel, line, token, label, chain, remedy };
  const key = `${rel}\0${line}\0${token}`;
  if (ctx.unresolvedEntries.some((existing) => `${existing.script}\0${existing.line}\0${existing.token}` === key)) return;
  ctx.unresolvedEntries.push(entry);
  ctx.unresolved.push(`${rel} (line ${line}): ${token}`);
}

type VariableBinding = { text: string; value: string };

const ASSIGNMENT_PREFIXES = new Set(["export", "local", "readonly", "declare", "typeset"]);
const ENV_OVERRIDABLE = /\$\{[A-Za-z_][A-Za-z0-9_]*:?[-=]/;

function assignmentToken(text: string): { name: string; value: string } | null {
  const match = text.match(/^([A-Za-z_][A-Za-z0-9_]*)\+?=(.*)$/s);
  return match === null ? null : { name: match[1], value: match[2] };
}

/** Variable bindings in one shell script: assignments with their prefixes, read/mapfile, and for/select loop names. */
function collectBindings(content: string): Map<string, VariableBinding[]> {
  const bindings = new Map<string, VariableBinding[]>();
  const add = (name: string, text: string, value: string) => {
    const list = bindings.get(name) ?? [];
    list.push({ text, value });
    bindings.set(name, list);
  };
  for (const entry of logicalShellLines(content)) {
    if (entry.body) continue;
    for (const clause of splitClauses(entry.text)) {
      const tokens = clause.tokens;
      let index = 0;
      let sawPrefix = false;
      while (index < tokens.length) {
        const token = tokens[index];
        const text = stripOuterQuotes(token.text);
        const assignment = assignmentToken(token.text);
        if (assignment !== null) {
          add(assignment.name, text, assignment.value);
          index++;
          continue;
        }
        if (!token.quoted && ASSIGNMENT_PREFIXES.has(text)) {
          sawPrefix = true;
          index++;
          continue;
        }
        if (sawPrefix && !token.quoted && text.startsWith("-")) {
          index++;
          continue;
        }
        if (sawPrefix && !token.quoted && /^[A-Za-z_][A-Za-z0-9_]*$/.test(text)) {
          add(text, token.text, "");
          index++;
          continue;
        }
        break;
      }
      for (let at = 0; at < tokens.length; at++) {
        if (tokens[at].quoted) continue;
        const text = stripOuterQuotes(tokens[at].text);
        if (/^(?:read|mapfile|readarray)$/.test(text)) {
          for (let argument = at + 1; argument < tokens.length; argument++) {
            const name = stripOuterQuotes(tokens[argument].text);
            if (name.startsWith("-")) {
              if (/^-(?:p|d|n|t|u|a|N|i)$/.test(name)) argument++;
              continue;
            }
            if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) add(name, tokens[argument].text, "");
          }
        }
        if ((text === "for" || text === "select") && tokens[at + 1] !== undefined) {
          const name = stripOuterQuotes(tokens[at + 1].text);
          if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) add(name, tokens[at + 1].text, "");
        }
      }
    }
  }
  return bindings;
}

/** The repo directory a `$(dirname "$0")`/`$here` expression names, or null. */
function scriptDirBase(
  value: string,
  scriptDir: string,
  bindings: Map<string, VariableBinding[]>,
  seen = new Set<string>(),
): string | null {
  const raw = stripOuterQuotes(value.trim());
  if (!/[$`]/.test(raw)) return null;
  const cd = raw.match(/^\$\(\s*cd\s+"(.*)"\s*&&\s*pwd\s*\)$/);
  const path = cd === null ? null : cd[1];
  if (path !== null) {
    const alias = path.match(/^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?(\/.*)?$/);
    if (alias !== null) {
      const name = alias[1];
      if (seen.has(name)) return null;
      const list = bindings.get(name) ?? [];
      if (list.length !== 1) return null;
      const base = scriptDirBase(list[0].value, scriptDir, bindings, new Set([...seen, name]));
      return base === null ? null : tryResolveRepoDir(base, alias[2] ?? "", "script dir");
    }
    const dirname = path.match(/^\$\(dirname\s+(?:"\$0"|"\$\{?BASH_SOURCE(?:\[0\])?\}?")\s*\)(.*)$/);
    if (dirname !== null && !/[$`]/.test(dirname[1])) return tryResolveRepoDir(scriptDir, dirname[1], "script dir");
    return null;
  }
  const direct = raw.match(/^\$\(dirname\s+(?:"\$0"|"\$\{?BASH_SOURCE(?:\[0\])?\}?")\s*\)(.*)$/);
  if (direct !== null && !/[$`]/.test(direct[1])) return tryResolveRepoDir(scriptDir, direct[1], "script dir");
  const alias = raw.match(/^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?(\/.*)?$/);
  if (alias !== null) {
    const name = alias[1];
    if (seen.has(name)) return null;
    const list = bindings.get(name) ?? [];
    if (list.length !== 1) return null;
    const base = scriptDirBase(list[0].value, scriptDir, bindings, new Set([...seen, name]));
    return base === null ? null : tryResolveRepoDir(base, alias[2] ?? "", "script dir");
  }
  return null;
}

function tokenVariableName(token: string): string | null {
  const value = stripOuterQuotes(token);
  const match = value.match(/^\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))(?:\/|$)/);
  return match === null ? null : (match[1] ?? match[2]);
}

function tokenVariableSuffix(token: string): string {
  const value = stripOuterQuotes(token);
  const match = value.match(/^\$(?:\{[A-Za-z_][A-Za-z0-9_]*\}|[A-Za-z_][A-Za-z0-9_]*)(.*)$/s);
  return match === null ? "" : match[1];
}

function joinVariableSuffix(base: string, suffix: string): string {
  const tail = suffix.replace(/^\//, "");
  if (tail === "") return base;
  return base === "" ? tail : `${base}/${tail}`;
}

type ResolvedAssignment = { kind: "scriptDir" | "cwd" | "absolute"; path: string };

/**
 * Resolve a variable whose script binds it exactly once to a literal path, or to
 * a path relative to the script's own directory. Anything else is unresolved.
 */
function resolveAssignmentReference(
  name: string,
  bindings: Map<string, VariableBinding[]>,
  scriptDir: string,
): ResolvedAssignment | null {
  const list = bindings.get(name) ?? [];
  if (list.length !== 1) return null;
  const raw = stripOuterQuotes(list[0].value.trim());
  if (raw === "" || ENV_OVERRIDABLE.test(raw)) return null;
  const scriptDirPath = scriptDirBase(raw, scriptDir, bindings);
  if (scriptDirPath !== null) return { kind: "scriptDir", path: scriptDirPath };
  if (raw.startsWith("/")) return /[$`]/.test(raw) ? null : { kind: "absolute", path: raw };
  if (/[$`~*?]/.test(raw)) return null;
  return { kind: "cwd", path: raw };
}

function repoRelativePath(ctx: TreeContext, value: string): string | null {
  if (value !== ctx.root && !value.startsWith(`${ctx.root}/`)) return null;
  return tryResolveRepoDir("", value.slice(ctx.root.length), "repository path");
}

/**
 * How a cd target anchors: `absolute` (a repository path spelled in full),
 * `scriptDir` (the followed script's own directory, or a path derived from it)
 * or `cwd` (relative to the directory the script is in at that point).
 */
type CdTarget = { kind: "absolute" | "scriptDir" | "cwd"; path: string };

/**
 * A cd target that resolves to a repository directory, with the kind of anchor
 * it used. `null` means the target cannot be resolved, so the cwd is unknown.
 * A literal relative target is `cwd`-anchored; a literal absolute target inside
 * the repository is `absolute`; a target anchored to the script directory or to
 * `git rev-parse --show-toplevel` is `absolute`/`scriptDir`. An absolute target
 * outside the repository is unknown, never a repository-relative path.
 */
function resolveCdTarget(
  ctx: TreeContext,
  target: string,
  directory: string,
  scriptDir: string,
  bindings: Map<string, VariableBinding[]> | undefined,
  at: string,
): CdTarget | null {
  if (target === "" || target === "-" || target === "--" || /[~*?]/.test(target)) return null;
  const toplevel = target.match(/^\$\(\s*git\s+rev-parse\s+--show-toplevel\s*\)(?:\/(.*))?$/s);
  if (toplevel !== null) {
    const suffix = toplevel[1] ?? "";
    if (/[$`]/.test(suffix)) return null;
    const path = tryResolveRepoDir("", joinVariableSuffix("", suffix), at);
    return path === null ? null : { kind: "absolute", path };
  }
  if (!/[$`]/.test(target)) {
    if (target.startsWith("/")) {
      const rel = repoRelativePath(ctx, target);
      return rel === null ? null : { kind: "absolute", path: rel };
    }
    const rel = tryResolveRepoDir(directory, target, at);
    return rel === null ? null : { kind: "cwd", path: rel };
  }
  if (bindings === undefined) return null;
  const name = tokenVariableName(target);
  if (name === null) return null;
  const suffix = tokenVariableSuffix(target);
  if (/[$`]/.test(suffix)) return null;
  const resolved = resolveAssignmentReference(name, bindings, scriptDir);
  if (resolved === null) return null;
  if (resolved.kind === "scriptDir") {
    const path = tryResolveRepoDir(resolved.path, suffix, at);
    return path === null ? null : { kind: "scriptDir", path };
  }
  if (resolved.kind === "absolute") {
    const rel = repoRelativePath(ctx, joinVariableSuffix(resolved.path, suffix));
    return rel === null ? null : { kind: "absolute", path: rel };
  }
  const rel = tryResolveRepoDir(directory, joinVariableSuffix(resolved.path, suffix), at);
  return rel === null ? null : { kind: "cwd", path: rel };
}

function resolveScriptArgument(ctx: TreeContext, token: ShellToken, directory: string, at: string, scriptDir = "", rootOnly = false, bindings?: Map<string, VariableBinding[]>): Invocation {
  const value = stripOuterQuotes(token.text);
  if (/[$`]/.test(value)) {
    const name = tokenVariableName(token.text);
    if (name !== null && bindings !== undefined && bindings.has(name)) {
      const resolved = resolveAssignmentReference(name, bindings, scriptDir);
      const suffix = tokenVariableSuffix(token.text);
      if (resolved === null || /[$`]/.test(suffix)) return { dynamic: token.text };
      if (resolved.kind === "scriptDir") {
        let path: string;
        try {
          path = resolveRepoDir("", joinVariableSuffix(resolved.path, suffix), at);
        } catch {
          return { dynamic: token.text };
        }
        return scriptExists(ctx, path) ? { rel: path } : { dynamic: token.text };
      }
      if (resolved.kind === "absolute") {
        const rel = repoRelativePath(ctx, joinVariableSuffix(resolved.path, suffix));
        if (rel === null) return { dynamic: token.text };
        let path: string;
        try {
          path = resolveRepoDir("", rel, at);
        } catch {
          return { dynamic: token.text };
        }
        return scriptExists(ctx, path) ? { rel: path } : { dynamic: token.text };
      }
      if (rootOnly) return { dynamic: token.text };
      const rel = resolveRepoDir(directory, joinVariableSuffix(resolved.path, suffix), at);
      return scriptExists(ctx, rel) ? { rel } : { dynamic: token.text };
    }
    const bases = rootOnly ? [scriptDir] : scriptDir === "" ? [directory] : [scriptDir, directory];
    const resolved = resolveDynamicSuffix(ctx, token.text, bases);
    return resolved !== null ? { rel: resolved } : { dynamic: token.text };
  }
  if (value === "" || value === "-") return { dynamic: token.text };
  if (value.startsWith("/")) {
    const rel = repoRelativePath(ctx, value);
    if (rel !== null && scriptExists(ctx, rel)) return { rel };
    return { dynamic: token.text };
  }
  if (rootOnly) return { dynamic: token.text };
  {
    const resolved = resolveRepoDir(directory, value, at);
    if (scriptExists(ctx, resolved)) return { rel: resolved };
  }
  const fromRoot = resolveRepoDir("", value, at);
  if (scriptExists(ctx, fromRoot)) return { rel: fromRoot };
  return { dynamic: token.text };
}

type InvocationSource = "run-block" | "followed-script";

/** Where one shell unit starts: directory, unknown flag, message label and invocation path. */
type ShellOrigin = { cwd: string; cwdUnknown: boolean; label: string; chain: string[] };

/** One shell text being scanned, plus how its invocations and installs are judged. */
type ShellState = ShellOrigin & {
  /** Repository file being scanned; empty for a workflow or action run block. */
  file: string;
  /** The scanned file's own directory, the anchor for a script-directory path. */
  scriptDir: string;
  bindings?: Map<string, VariableBinding[]>;
  source: InvocationSource;
  /** A run block's own install lines stay with rule 1; a followed file's are judged here. */
  classifyInstalls: boolean;
  rule1Exempt: boolean;
  staged: boolean;
  /** Physical line reported for every invocation inside a command substitution. */
  lineOverride?: number;
  reviewedHeaders?: boolean;
  /** Command-substitution nesting depth. */
  depth: number;
};

function scanAt(state: ShellState): string {
  if (state.source === "run-block") return state.label;
  return `${state.label}: script ${state.file} (invocation ${state.chain.join(" -> ")})`;
}

function lineAt(state: ShellState, line: number): string {
  return `${scanAt(state)}, line ${line}`;
}

/**
 * Resolve one script argument against the scan state. A target that needs the
 * cwd and finds it unknown is marked, so every caller refuses it; an absolute
 * or script-directory anchor still resolves.
 */
function resolveInvocation(
  ctx: TreeContext,
  state: ShellState,
  token: ShellToken,
  at: string,
): Invocation {
  const result = resolveScriptArgument(ctx, token, state.cwd, at, state.scriptDir, state.cwdUnknown, state.bindings);
  if ("rel" in result) return result;
  const value = stripOuterQuotes(token.text);
  if (state.cwdUnknown && !value.startsWith("/")) return { dynamic: token.text, cwdUnknown: true };
  if (state.source === "run-block" && !/[$`]/.test(value) && !value.startsWith("/") && (SCRIPT_EXTENSION.test(value) || value.includes("/"))) {
    return { dynamic: value, missing: true };
  }
  return { dynamic: token.text };
}

type DynamicInvocation = { dynamic: string; cwdUnknown?: true; missing?: true };

/**
 * Refuse a script the scan cannot follow: a run block throws, a followed file
 * records the token for the unresolved-invocation allowlist.
 */
function refuseInvocation(
  ctx: TreeContext,
  state: ShellState,
  invocation: DynamicInvocation,
  entryText: string,
  number: number,
): void {
  if (state.source === "followed-script") {
    pushUnresolved(ctx, state.file, number, invocation.dynamic, state.label, state.chain);
    return;
  }
  if (invocation.cwdUnknown === true) {
    throw new Error(
      `${state.label}: cannot resolve a script invocation after a non-literal directory change: ${entryText} (physical line ${number})`,
    );
  }
  if (invocation.missing === true) {
    throw new Error(`${state.label}: invoked script is not a repository file: ${invocation.dynamic} (physical line ${number})`);
  }
  throw new Error(
    `${state.label}: cannot resolve a dynamic script path to one repository file: ${invocation.dynamic} (physical line ${number})`,
  );
}

/** The tracked-lock helper is only accepted as its literal whole-line shape. */
function isTrackedLockHelper(rel: string): boolean {
  return rel.replace(/^\.\//, "") === "scripts/npm-ci-tracked-lock.sh";
}

function followInvocation(
  ctx: TreeContext,
  state: ShellState,
  invocation: Invocation,
  entryText: string,
  number: number,
): void {
  if ("rel" in invocation) {
    // A run block's literal helper line was validated by npmCiLockDirs before
    // this scan; every other route (another spelling, a followed script, or a
    // command substitution) is refused here.
    if (!state.rule1Exempt && isTrackedLockHelper(invocation.rel) &&
        !(state.source === "run-block" && HELPER_CALL.test(entryText))) {
      throw new Error(`${lineAt(state, number)}: tracked-lock helper call is not the literal accepted shape: ${entryText}`);
    }
    followScript(ctx, invocation.rel, { cwd: state.cwd, cwdUnknown: state.cwdUnknown, label: state.label, chain: state.chain });
    return;
  }
  refuseInvocation(ctx, state, invocation, entryText, number);
}

type ClauseInvocation = { invocation: Invocation; embedded: boolean };

/**
 * The script invocations one clause names: its command word (interpreter,
 * source, script file) and any interpreter wrapped in a known wrapper.
 */
function clauseInvocations(
  ctx: TreeContext,
  state: ShellState,
  clause: Clause,
  entryText: string,
  number: number,
  word: WalkedWord | null,
): ClauseInvocation[] {
  const at = state.source === "run-block" ? `${state.label}: ${entryText}` : lineAt(state, number);
  const found: ClauseInvocation[] = [];
  const embedded = (): ClauseInvocation[] => {
    for (const invocation of embeddedInvocations(word)) {
      const token = "rel" in invocation ? { text: invocation.rel, quoted: false } : { text: invocation.dynamic, quoted: false };
      found.push({ invocation: resolveInvocation(ctx, state, token, at), embedded: true });
    }
    return found;
  };
  if (word === null) return embedded();
  const quote = word.token.text[0];
  if ((quote === "'" || quote === '"') && !word.token.text.endsWith(quote)) return embedded();
  const command = decodedCommandWord(word);
  const base = command === null ? "" : command.split("/").pop() ?? command;
  // A reserved word the guard does not model is never a command it can judge.
  if (command !== null && SHELL_RESERVED.has(command)) {
    return [{ invocation: { dynamic: command }, embedded: false }];
  }
  if (command === "source" || command === ".") {
    const argument = firstNonFlag(word.args);
    found.push({ invocation: argument === undefined ? { dynamic: command } : resolveInvocation(ctx, state, argument, at), embedded: false });
    return found;
  }
  if (command === "eval") return [{ invocation: { dynamic: "eval" }, embedded: false }];
  if (command === "cd" || command === "pushd" || command === "popd") return [];
  if (base === "npm" || base === "npx") return [];
  if (command === "su") {
    const args = word.args.map((token) => stripOuterQuotes(token.text));
    return args.includes("-c") ? [{ invocation: { dynamic: "-c" }, embedded: false }] : [];
  }
  if (INTERPRETERS.has(base)) {
    const args = word.args;
    const options: string[] = [];
    let argument: ShellToken | undefined;
    for (let index = 0; index < args.length; index++) {
      const text = stripOuterQuotes(args[index].text);
      if (text === "--") {
        argument = args[index + 1];
        break;
      }
      if (/^(?:\d*)?[<>]/.test(text) || (text.startsWith("-") && text !== "-")) {
        options.push(text);
        if (base === "bash" && (text === "-o" || text === "-O")) index++;
        continue;
      }
      argument = args[index];
      break;
    }
    // For an interpreter in command position (a listed wrapper's payload is
    // judged by embeddedInvocations instead), a real script operand takes
    // precedence over stdin redirection. A heredoc or here-string is a word
    // that begins, as written, with an unquoted `<<` or `0<<`; a quoted or
    // escaped `<<` is an ordinary argument. Shell program heredocs are refused;
    // a JS program supplied by a heredoc on stdin is not followed, like `-e`.
    // Without such a heredoc, the checks below judge a `-` operand.
    const stdinProgram = argument === undefined || stripOuterQuotes(argument.text) === "-";
    const heredocAt = stdinProgram ? word.rawArgs.findIndex((token) => /^0?<</.test(token.text)) : -1;
    if (heredocAt !== -1) {
      const heredoc = stripOuterQuotes(args[heredocAt].text);
      return SHELL_INTERPRETERS.has(base) ? [{ invocation: { dynamic: heredoc }, embedded: false }] : [];
    }
    const inline = options.find((text) => text === "-c" || text === "-s");
    if (inline !== undefined) return [{ invocation: { dynamic: inline }, embedded: false }];
    if (JS_INTERPRETERS.has(base) && options.some((text) => text === "-e" || text === "-p")) return [];
    if (options.some((text) => VERSION_FLAGS.has(text))) return [];
    if (clause.piped && argument === undefined) return [{ invocation: { dynamic: "stdin" }, embedded: false }];
    if (base === "bun" || base === "deno") {
      const subcommands = base === "bun" ? BUN_SUBCOMMANDS : DENO_SUBCOMMANDS;
      const first = args[0] === undefined ? "" : stripOuterQuotes(args[0].text);
      if (args.length === 0 || subcommands.has(first)) {
        if (first !== "run") return [];
        const rest: ShellToken[] = [];
        for (let argIndex = 1; argIndex < args.length; argIndex++) {
          const value = stripOuterQuotes(args[argIndex].text);
          if (value === "--filter" || value === "--cwd" || value === "--env-file") {
            argIndex++;
            continue;
          }
          rest.push(args[argIndex]);
        }
        const script = firstNonFlag(rest);
        if (script === undefined) return [];
        const value = stripOuterQuotes(script.text);
        if (!SCRIPT_EXTENSION.test(value) && !value.includes("/") && !value.startsWith(".")) return [];
        return [{ invocation: resolveInvocation(ctx, state, script, at), embedded: false }];
      }
    }
    if (argument === undefined) return [{ invocation: { dynamic: "stdin" }, embedded: false }];
    if (stripOuterQuotes(argument.text) === "-") return [{ invocation: { dynamic: "stdin" }, embedded: false }];
    return [{ invocation: resolveInvocation(ctx, state, argument, at), embedded: false }];
  }
  const spelled = command ?? stripOuterQuotes(word.token.text);
  if (SCRIPT_EXTENSION.test(spelled)) {
    return [{ invocation: resolveInvocation(ctx, state, { ...word.token, text: spelled }, at), embedded: false }];
  }
  return embedded();
}

/**
 * Scan one shell unit — a workflow or action run block, or a followed shell
 * file — with one set of rules. Clause splitting, cd tracking, command
 * substitutions (each with its own cd and nested state), wrapped interpreters,
 * here-document bodies, the install classifier and script resolution all live
 * here; the two callers differ in their initial state, including whether the
 * install classifier runs.
 */
function scanShellText(ctx: TreeContext, initial: ShellState, text: string): void {
  const state: ShellState = { ...initial };
  const reviewed = state.reviewedHeaders || (state.source === "run-block" && EXACT_BLOCK_ALLOWLIST.some((entry) => entry.text === text.replace(/\n+$/, "")));
  const refuseHeader = (entry: PhysicalLine, reason: string): never => {
    throw new Error(`${lineAt(state, state.lineOverride ?? entry.line)}: ${reason}: ${entry.text} (physical line ${entry.line})`);
  };
  for (const entry of logicalShellLines(text, reviewed ? null : refuseHeader, state.source === "run-block")) {
    const number = state.lineOverride ?? entry.line;
    if (entry.body) {
      if (state.classifyInstalls && !state.rule1Exempt && isInstallLine(entry.text)) {
        handleInstall(ctx, state.file, entry.text, entry.text, number, lineAt(state, number), state.cwd, state.cwdUnknown, state.staged);
      }
      continue;
    }
    if (state.classifyInstalls) {
      if (/^(?:cp|mv|ln|install|rsync|tee)\s/.test(entry.text) && /(?:package-lock\.json|npm-shrinkwrap\.json)/.test(entry.text)) state.staged = true;
      if (/^(?:sed\s+-i|perl\s+-i)/.test(entry.text) && /(?:package-lock\.json|npm-shrinkwrap\.json)/.test(entry.text)) state.staged = true;
      if (/(?:^|[^0-9])>{1,2}\s*[^;&|]*package-lock\.json/.test(entry.text)) state.staged = true;

      // A tracked-lock helper call is a whole-line shape. Unknown cwd => refuse:
      // its directory argument is resolved against the cwd the helper runs in.
      const helper = entry.text.match(HELPER_CALL);
      if (helper !== null) {
        if (!state.rule1Exempt) {
          const dir = helper[3];
          if (dir.startsWith("/") || dir === "-") throw new Error(`${lineAt(state, number)}: tracked-lock helper directory is not relative: ${entry.text}`);
          if (state.cwdUnknown) {
            throw new Error(`${lineAt(state, number)}: cannot bind the tracked-lock helper after a non-literal directory change: ${entry.text}`);
          }
          const resolved = resolveRepoDir(state.cwd, dir, lineAt(state, number));
          const lockfile = resolved === "" ? "package-lock.json" : `${resolved}/package-lock.json`;
          if (!ctx.tracked.has(lockfile)) throw new Error(`${lineAt(state, number)}: ${lockfile} is not a tracked lockfile the gate reads: ${entry.text}`);
          ctx.installs++;
          const helperRel = resolveRepoDir(state.cwd, "scripts/npm-ci-tracked-lock.sh", lineAt(state, number));
          if (scriptExists(ctx, helperRel)) {
            followScript(ctx, helperRel, { cwd: state.cwd, cwdUnknown: state.cwdUnknown, label: state.label, chain: state.chain });
          }
        }
        continue;
      }
      if (entry.text.startsWith("bash scripts/npm-ci-tracked-lock.sh") || entry.text.startsWith("bash ./scripts/npm-ci-tracked-lock.sh")) {
        throw new Error(`${lineAt(state, number)}: tracked-lock helper call is not the literal accepted shape: ${entry.text}`);
      }
    }

    let clauseInstall = false;
    const reviewedWrapped = REVIEWED_WRAPPED_PAYLOAD_ALLOWLIST.some((reviewed) => reviewed.text === entry.text);
    for (const clause of splitClauses(entry.text)) {
      const word = walkCommandWord(clause.tokens, false,
        (reason) => { throw new Error(`${lineAt(state, number)}: ${reason}: ${entry.text}`); },
        state.source === "run-block" && !reviewed
          ? (reason) => { throw new Error(`${lineAt(state, number)}: ${reason}: ${entry.text}`); }
          : undefined);
      if (word !== null && word.value === null && word.prefixed && state.source === "run-block") {
        throw new Error(`${lineAt(state, number)}: an unapproved run block has a word without a static value after ${word.prefix}: ${word.token.text}: ${entry.text}`);
      }
      if (word !== null && word.value === null && word.token.text !== "[" && word.token.text !== "[[" &&
          !/[$`*?\[]/.test(word.token.text) && (word.prefixed || !isVariableWord(word.token.text))) {
        // Refuse a non-static command word instead of passing it to discovery
        // unfollowed; plain variables, substitutions and glob/case patterns
        // keep their existing handling.
        if (state.source === "followed-script") {
          pushUnresolved(ctx, state.file, number, word.token.text, state.label, state.chain);
          continue;
        }
        throw new Error(`${lineAt(state, number)}: cannot establish the command word: ${word.token.text}: ${entry.text}`);
      }
      if (word !== null && word.value !== null && /^[A-Za-z0-9_][A-Za-z0-9_.+-]*$/.test(word.value) &&
          word.value !== word.token.text && !HANDLED_COMMAND_WORDS.has(word.value) &&
          !SCRIPT_EXTENSION.test(word.value)) {
        throw new Error(`${lineAt(state, number)}: unrecognised quoted or escaped command word: ${word.token.text}: ${entry.text}`);
      }
      if (word !== null) {
        const command = decodedCommandWord(word);
        if (command === "cd") {
          const argument = firstNonFlag(word.args);
          const target = argument === undefined ? "" : stripOuterQuotes(argument.text).replace(/^--\s*/, "");
          const at = state.source === "run-block" ? `${state.label}: ${entry.text}` : lineAt(state, number);
          const resolved = resolveCdTarget(ctx, target, state.cwd, state.scriptDir, state.bindings, at);
          if (resolved === null) {
            state.cwdUnknown = true;
          } else if (state.cwdUnknown && resolved.kind === "cwd") {
            // Unknown => sticky: a cwd-relative cd cannot re-anchor an unknown
            // cwd; only an absolute-in-repository or script-directory anchor can.
          } else {
            state.cwd = resolved.path;
            state.cwdUnknown = false;
          }
          continue;
        }
        if (command === "pushd" || command === "popd") {
          state.cwdUnknown = true;
          continue;
        }
      }
      // Every install clause on the line is judged, in order, so an earlier
      // install cannot consume the check for a later one.
      const clauseText = clause.tokens.map((token) => token.text).join(" ");
      if (state.classifyInstalls && !state.rule1Exempt && isInstallLine(clauseText)) {
        handleInstall(ctx, state.file, entry.text, clauseText, number, lineAt(state, number), state.cwd, state.cwdUnknown, state.staged);
        clauseInstall = true;
      }
      // A clause whose first word is an assignment whose value holds a command
      // substitution. With more words after it the clause is a prefix
      // environment assignment plus a command, and the value cannot be
      // evaluated, so the clause is refused: a run block throws and a followed
      // script records an unresolved entry. A `cd`, `pushd` or `popd` clause is
      // handled above and continues before this check, so it is not refused
      // (cli#975). An assignment-only clause is judged
      // by that substitution's own scan below. A value the lexer cannot close
      // (nested quotes, cli#975) keeps the earlier skip: its clause words are
      // not the shell's words. A `$(` the lexer reads as literal (single
      // quotes, ANSI-C quoting, an escaped dollar) is not a substitution, so
      // the clause is scanned normally.
      const assignment = clause.tokens[0] === undefined ? null : assignmentToken(clause.tokens[0].text);
      const substitution = assignment === null ? null : commandSubstitutions(assignment.value);
      const assignmentSubstitution =
        substitution !== null && substitution.bodies.length > 0 && substitution.unparsed.length === 0;
      const assignmentClause = assignment !== null && substitution !== null && substitution.unparsed.length > 0;
      if (assignmentSubstitution && clause.tokens.length > 1) {
        const token = clause.tokens.slice(1).map((item) => item.text).join(" ");
        if (state.source === "followed-script") {
          const remedy = "compute the value on its own line, or name the script in a reviewed entry";
          pushUnresolved(ctx, state.file, number, token, state.label, state.chain, remedy);
          continue;
        }
        const remedy = "compute the value on its own line";
        throw new Error(
          `${state.label}: cannot resolve a prefix assignment whose value holds a command substitution: ${entry.text} (physical line ${number}); ${remedy}`,
        );
      }
      if (!assignmentSubstitution && !assignmentClause) {
        for (const item of clauseInvocations(ctx, state, clause, entry.text, number, word)) {
          if (item.embedded && reviewedWrapped) continue;
          followInvocation(ctx, state, item.invocation, entry.text, number);
        }
      }
    }
    if (state.classifyInstalls && !state.rule1Exempt && !clauseInstall && isInstallLine(entry.text)) {
      handleInstall(ctx, state.file, entry.text, entry.text, number, lineAt(state, number), state.cwd, state.cwdUnknown, state.staged);
    }
    if (state.depth >= 8) {
      if (state.source === "followed-script") {
        pushUnresolved(ctx, state.file, number, entry.text, state.label, state.chain);
      } else {
        throw new Error(
          `${state.label}: command substitution nesting is too deep to resolve: ${entry.text} (physical line ${number})`,
        );
      }
      continue;
    }
    // A command substitution runs in its own subshell: it starts from the
    // enclosing state and keeps its own cd and nested substitutions. An unparsed
    // token is refused as unresolved, never skipped.
    const substitutions = commandSubstitutions(entry.text, entry.tail ?? "", entry.quoteContinued === true);
    for (const token of substitutions.unparsed) {
      if (state.source === "followed-script") {
        pushUnresolved(ctx, state.file, number, token, state.label, state.chain);
      } else {
        throw new Error(
          `${state.label}: unresolved backtick command substitution: ${entry.text} (physical line ${number})`,
        );
      }
    }
    for (const body of substitutions.bodies) {
      scanShellText(ctx, { ...state, depth: state.depth + 1, classifyInstalls: false, lineOverride: number, reviewedHeaders: reviewed }, body);
    }
  }
}

/** Remove C-style comments from a JavaScript/TypeScript body, preserving line numbers. */
function stripCStyleComments(text: string): string {
  let out = "";
  let index = 0;
  while (index < text.length) {
    const char = text[index];
    if (char === '"' || char === "'" || char === "`") {
      const quote = char;
      out += char;
      index++;
      while (index < text.length) {
        const inner = text[index];
        if (inner === "\\") {
          out += inner;
          index++;
          if (index < text.length) out += text[index++];
          continue;
        }
        out += inner;
        index++;
        if (inner === quote) break;
      }
      continue;
    }
    if (char === "/" && text[index + 1] === "/") {
      while (index < text.length && text[index] !== "\n") {
        out += " ";
        index++;
      }
      continue;
    }
    if (char === "/" && text[index + 1] === "*") {
      out += "  ";
      index += 2;
      while (index < text.length && !(text[index] === "*" && text[index + 1] === "/")) {
        out += text[index] === "\n" ? "\n" : " ";
        index++;
      }
      if (index < text.length) {
        out += "  ";
        index += 2;
      }
      continue;
    }
    out += char;
    index++;
  }
  return out;
}

function addFollowed(ctx: TreeContext, rel: string) {
  if (!ctx.followed.includes(rel)) ctx.followed.push(rel);
  const env = ctx.scriptEnv.get(rel) ?? new Set<string>();
  for (const name of ctx.envNames) env.add(name);
  ctx.scriptEnv.set(rel, env);
}

function followScript(ctx: TreeContext, rel: string, origin: ShellOrigin) {
  if (ctx.visiting.has(rel)) return;
  if (!scriptExists(ctx, rel)) return;
  addFollowed(ctx, rel);
  const content = readFileSync(join(ctx.root, rel), "utf8");
  ctx.visiting.add(rel);
  try {
    scanScript(ctx, rel, content, origin);
  } finally {
    ctx.visiting.delete(rel);
  }
}

function normalizeNpmText(line: string): string {
  return line.toLowerCase().replace(/[\\'"]/g, "");
}

/** Rule 1: npx as a word, or npm as a word followed later by an install verb word. */
function isInstallLine(line: string): boolean {
  const normalized = normalizeNpmText(line);
  const word = (name: string) => new RegExp(`(?:^|[^A-Za-z0-9_-])${name}(?![A-Za-z0-9_-])`, "g");
  if (word("npx").test(normalized)) return true;
  for (const match of normalized.matchAll(word("npm"))) {
    const after = normalized.slice((match.index ?? 0) + match[0].length);
    if (INSTALL_VERB.test(after)) return true;
  }
  return false;
}

function reviewedLineKey(entry: ReviewedScriptLineEntry): string {
  return `${entry.script}\0${entry.line}\0${entry.text}`;
}

const NPM_DIRECTORY_FLAGS = new Set(["--prefix", "-C", "--workspace", "-w"]);
const NPM_VALUE_FLAGS = new Set([
  ...NPM_DIRECTORY_FLAGS,
  "--registry",
  "--tag",
  "--access",
  "--userconfig",
  "--globalconfig",
  "--cache",
  "--otp",
  "--scope",
  "--omit",
  "--include",
  "--loglevel",
  "--depth",
  "--save-prefix",
  "--install-strategy",
  "--location",
  "--before",
  "--audit-level",
]);

function npmTokens(line: string): { command: string; args: string[] } | null {
  const tokens = shellTokens(line);
  for (let index = 0; index < tokens.length; index++) {
    // A quoted or backslash-escaped command word is still a literal `npm` when
    // its shell value is exactly `npm`/`npx`; anything else (e.g. `$NPM`) is not
    // a shape this scanner can read, and handleInstall refuses it.
    const text = staticWordValue(tokens[index].text);
    if (text !== "npm" && text !== "npx") continue;
    return { command: text, args: tokens.slice(index + 1).map((token) => stripOuterQuotes(token.text)) };
  }
  return null;
}

function npmSubcommand(args: string[]): string {
  for (let index = 0; index < args.length; index++) {
    const text = args[index];
    if (text.startsWith("-")) {
      if (NPM_VALUE_FLAGS.has(text)) index++;
      continue;
    }
    return text;
  }
  return "";
}

/** The shape of an npm/npx invocation, or null when the line holds none. */
function npmInstallShape(line: string): "npx" | "exec" | "run" | "install" | null {
  const parsed = npmTokens(line);
  if (parsed === null) return null;
  if (parsed.command === "npx") return "npx";
  const subcommand = npmSubcommand(parsed.args);
  if (subcommand === "exec" || subcommand === "x") return "exec";
  if (subcommand === "run" || subcommand === "run-script") return "run";
  if (subcommand === "ci" || subcommand === "install" || subcommand === "i" || subcommand === "add") return "install";
  return null;
}

/** npm's effective install directory after `--prefix`, `-C` and `--workspace`/`-w`. */
function npmInstallDirectory(line: string, directory: string, at: string): string {
  const parsed = npmTokens(line);
  if (parsed === null) return directory;
  let base = directory;
  let sawDirectoryFlag = false;
  for (let index = 0; index < parsed.args.length; index++) {
    const text = parsed.args[index];
    // npm workspaces share the root lockfile and never read a nested one, so a
    // workspace filter cannot bind an install to the directory it names.
    if (text === "--workspaces" || /^(?:--workspace|-w)(?:=|$)/.test(text)) {
      throw new Error(`${at}: an npm install with a workspace flag is refused: npm workspaces read the root lockfile: ${line}`);
    }
    const equals = text.match(/^(--prefix|-C)=(.*)$/);
    const flag = equals !== null ? equals[1] : NPM_DIRECTORY_FLAGS.has(text) ? text : null;
    if (flag === null) continue;
    if (sawDirectoryFlag) {
      throw new Error(`${at}: an npm install repeats a directory flag (${flag}); the effective directory is refused: ${line}`);
    }
    sawDirectoryFlag = true;
    let value: string | null;
    if (equals !== null) value = equals[2];
    else {
      value = parsed.args[index + 1] ?? null;
      index++;
    }
    if (value === null || value === "" || value.startsWith("-") || /[$`~*?]/.test(value)) {
      throw new Error(`${at}: cannot bind an npm install: directory flag ${flag} is not a literal repository path: ${line}`);
    }
    base = resolveRepoDir(base, value, at);
  }
  return base;
}

function handleInstall(
  ctx: TreeContext,
  rel: string,
  line: string,
  shapeLine: string,
  number: number,
  at: string,
  directory: string,
  directoryUnresolved: boolean,
  staged: boolean,
) {
  const reviewed = REVIEWED_SCRIPT_LINE_ALLOWLIST.find(
    (entry) => entry.script === rel && entry.line === number && entry.text === line,
  );
  if (reviewed !== undefined) ctx.reviewedLines.push(reviewedLineKey(reviewed));
  if (reviewed !== undefined) return;
  const shape = npmInstallShape(shapeLine);
  // Unknown => refuse: an install-classified line whose command word or flags
  // the parser cannot read is never bound to the cwd lockfile.
  if (shape === null) {
    throw new Error(
      `${at}: an npm install line whose npm/npx shape cannot be read is refused: ${shapeLine}`,
    );
  }
  if (shape === "run") return;
  if (shape === "npx" || shape === "exec") {
    throw new Error(
      `${at}: ${shape === "npx" ? "npx" : "npm exec/x"} does not read the lockfile and is refused: ${line}`,
    );
  }
  if (line.includes("--no-package-lock")) throw new Error(`${at}: npm install with --no-package-lock is refused: ${line}`);
  if (directoryUnresolved) throw new Error(`${at}: cannot bind an npm install after a non-literal directory change: ${line}`);
  if (staged) throw new Error(`${at}: cannot bind an npm install after the script stages or copies a different lockfile before installing: ${line}`);
  if (isAcceptedGlobalToolInstall(shapeLine)) return;
  const installDirectory = npmInstallDirectory(shapeLine, directory, at);
  const lockfile = installDirectory === "" ? "package-lock.json" : `${installDirectory}/package-lock.json`;
  if (!ctx.tracked.has(lockfile)) {
    throw new Error(`${at}: cannot bind the npm install to a tracked lockfile: ${lockfile} is not a lockfile the gate reads: ${line}`);
  }
  ctx.installs++;
}

function embeddedInvocations(word: WalkedWord | null): Invocation[] {
  const found: Invocation[] = [];
  const command = word === null ? "" : word.value ?? stripOuterQuotes(word.token.text);
  const base = command.split("/").pop() ?? "";
  if (word !== null && (word.token.quoted || /^\$/.test(word.token.text))) {
    const argument = word.args[0];
    if (argument !== undefined && !argument.quoted && /^(?:\.\/|scripts\/|\.github\/scripts\/)/.test(argument.text) && SCRIPT_EXTENSION.test(argument.text)) {
      found.push({ rel: argument.text });
    }
  }
  if (!EMBEDDED_WRAPPERS.has(base)) return found;
  for (const [index, token] of word.args.entries()) {
    const text = stripOuterQuotes(token.text);
    if (!/^(?:bash|sh|node|bun)$/.test(text)) continue;
    const argument = word.args[index + 1];
    // Unknown => refuse: a wrapped interpreter whose payload is absent or
    // `-c`/`-s`, or a wrapped shell whose next word holds `<<`, cannot be
    // resolved to one repository file. The direct interpreter's `-` and
    // heredoc rules are not applied here (cli#975).
    if (argument === undefined) {
      found.push({ dynamic: `${text} stdin` });
      continue;
    }
    const value = stripOuterQuotes(argument.text);
    if (value === "-c" || value === "-s") {
      found.push({ dynamic: value });
    } else if (value.includes("<<")) {
      if (SHELL_INTERPRETERS.has(text)) found.push({ dynamic: value });
    } else if (/[$`]/.test(value)) found.push({ dynamic: argument.text });
    else if (SCRIPT_EXTENSION.test(value)) found.push({ rel: value });
  }
  return found;
}

function scanNonShellScript(ctx: TreeContext, rel: string, content: string, origin: ShellOrigin) {
  const chain = [...origin.chain, rel];
  const at = `${origin.label}: script ${rel} (invocation ${chain.join(" -> ")})`;
  const directory = resolveRepoDir("", origin.cwd, at);
  const text = stripCStyleComments(content);
  for (const entry of physicalLines(text)) {
    for (const invocation of invocationsIn(entry.text)) {
      // Unknown => refuse: a path in this file resolves against the cwd the
      // process was started in, which a non-literal directory change cannot name.
      if (origin.cwdUnknown) {
        throw new Error(`${at}, line ${entry.line}: cannot resolve a script invocation after a non-literal directory change: ${entry.text}`);
      }
      if ("dynamic" in invocation) {
        const resolved = resolveDynamicSuffix(ctx, invocation.dynamic);
        if (resolved !== null) {
          if (isTrackedLockHelper(resolved)) {
            throw new Error(`${at}, line ${entry.line}: tracked-lock helper call is not the literal accepted shape: ${entry.text}`);
          }
          followScript(ctx, resolved, { cwd: directory, cwdUnknown: false, label: origin.label, chain });
        } else {
          pushUnresolved(ctx, rel, entry.line, invocation.dynamic, origin.label, chain);
        }
        continue;
      }
      const resolved = resolveRepoDir(directory, invocation.rel, at);
      const fromRoot = resolved === invocation.rel ? null : resolveRepoDir("", invocation.rel, at);
      if (isTrackedLockHelper(resolved) || (fromRoot !== null && isTrackedLockHelper(fromRoot))) {
        throw new Error(`${at}, line ${entry.line}: tracked-lock helper call is not the literal accepted shape: ${entry.text}`);
      }
      if (scriptExists(ctx, resolved)) followScript(ctx, resolved, { cwd: directory, cwdUnknown: false, label: origin.label, chain });
      else if (fromRoot !== null && scriptExists(ctx, fromRoot)) {
        followScript(ctx, fromRoot, { cwd: directory, cwdUnknown: false, label: origin.label, chain });
      } else pushUnresolved(ctx, rel, entry.line, invocation.rel, origin.label, chain);
    }
  }
}

function scanScript(ctx: TreeContext, rel: string, content: string, origin: ShellOrigin) {
  if (!isShellScript(rel, content)) {
    scanNonShellScript(ctx, rel, content, origin);
    return;
  }
  let bindings: Map<string, VariableBinding[]>;
  try {
    bindings = collectBindings(content);
  } catch (error) {
    throw new Error(`${origin.label}: script ${rel}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  scanShellText(
    ctx,
    {
      cwd: resolveRepoDir("", origin.cwd, `${origin.label}: script ${rel}`),
      cwdUnknown: origin.cwdUnknown,
      label: origin.label,
      chain: [...origin.chain, rel],
      file: rel,
      scriptDir: rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "",
      bindings,
      source: "followed-script",
      classifyInstalls: true,
      rule1Exempt: rel === "scripts/npm-ci-tracked-lock.sh",
      staged: false,
      depth: 0,
    },
    content,
  );
}

function scanRunBlock(ctx: TreeContext, run: string, cwd: string, label: string) {
  // A working-directory the scan cannot spell as a literal relative path (a
  // `${{ ... }}` expression, any other `$`, or a leading `/`) starts at an
  // unknown cwd, so a relative invocation or a cwd-bound install on it is
  // unresolved, except a computed token whose literal suffix names an existing
  // repository file (docs/dep-age-exceptions.md).
  const cwdUnknown = cwd.includes("$") || cwd.startsWith("/");
  scanShellText(
    ctx,
    {
      cwd: cwdUnknown ? "" : resolveRepoDir("", cwd, label),
      cwdUnknown,
      label,
      chain: [],
      file: "",
      scriptDir: "",
      source: "run-block",
      classifyInstalls: false,
      rule1Exempt: false,
      staged: false,
      depth: 0,
    },
    run,
  );
}

/** Literal and computed repository-script invocations written in one non-shell line. */
function invocationsIn(line: string, found: Invocation[] = [], seen = new Set<string>()): Invocation[] {
  const add = (rel: string) => {
    const normalized = rel.replace(/^\.\//, "");
    if (seen.has(normalized)) return;
    seen.add(normalized);
    found.push({ rel: normalized });
  };
  const tokens = shellTokens(line);
  const scriptFile = new RegExp(String.raw`^${SCRIPT_FILE}$`);
  const isCommandWord = (token: ShellToken) => {
    const value = staticWordValue(token.text);
    return value !== null && /^(?:bash|sh|node|bun)$/.test(value);
  };
  const isScriptWord = (token: ShellToken | undefined) => {
    if (token === undefined) return false;
    const value = staticWordValue(token.text);
    return value !== null && scriptFile.test(value);
  };
  const isCommandPosition = (index: number): boolean => {
    if (index === 0) return true;
    const previous = tokens[index - 1].text;
    if (/^(?:;|&|\||\(|\)|\{|\})$/.test(previous)) return true;
    return previous === "then" || previous === "do" || previous === "else";
  };
  for (const [index, token] of tokens.entries()) {
    if (isCommandWord(token)) {
      const argument = tokens[index + 1];
      if (argument === undefined || /^[;&|(){}]$/.test(argument.text)) continue;
      if (/[$`]/.test(argument.text)) {
        if (!isCommandPosition(index)) continue;
        const key = `dynamic\0${argument.text}`;
        if (!seen.has(key)) {
          seen.add(key);
          found.push({ dynamic: argument.text });
        }
      } else if (isScriptWord(argument)) {
        add(staticWordValue(argument.text)!);
      }
      continue;
    }
    if (!isCommandPosition(index)) continue;
    const value = staticWordValue(token.text);
    if (value === "source" || value === ".") {
      const argument = tokens[index + 1];
      if (isScriptWord(argument)) add(staticWordValue(argument!.text)!);
      continue;
    }
    if (value !== null && value.startsWith("./") && scriptFile.test(value)) {
      add(value);
      continue;
    }
    if ((token.quoted || /^\$/.test(token.text)) && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(token.text)) {
      const argument = tokens[index + 1];
      if (argument !== undefined && !argument.quoted && /^(?:\.\/|scripts\/|\.github\/scripts\/)/.test(argument.text) && scriptFile.test(argument.text)) {
        add(argument.text);
      }
    }
  }
  return found;
}

function resolveStaticInvocation(token: ShellToken): Invocation {
  const value = stripOuterQuotes(token.text);
  if (/[$`]/.test(value)) return { dynamic: token.text };
  if (value.startsWith("/")) return { dynamic: token.text };
  return { rel: value };
}

function followAction(ctx: TreeContext, actionPath: string, label: string, inheritedEnv: Set<string> = ctx.envNames) {
  const rel = actionPath.replace(/^\.\//, "").replace(/\/$/, "");
  if (ctx.visitingActions.has(rel)) return;
  let source: string | null = null;
  for (const name of ["action.yml", "action.yaml"]) {
    try {
      source = readFileSync(join(ctx.root, rel, name), "utf8");
      break;
    } catch {
      // try the other spelling
    }
  }
  if (source === null) throw new Error(`${label}: local action ${rel} has no action.yml or action.yaml`);
  addFollowed(ctx, rel);
  ctx.visitingActions.add(rel);
  const outerEnv = ctx.envNames;
  try {
    const action = load(source) as { runs?: { steps?: WorkflowStep[] } };
    const steps = action.runs?.steps ?? [];
    for (const [index, step] of steps.entries()) {
      const stepLabel = `${label} action ${rel} step ${index + 1}${step.name ? ` (${step.name})` : ""}`;
      ctx.envNames = new Set(inheritedEnv);
      for (const name of Object.keys(step.env ?? {})) ctx.envNames.add(name);
      if (step.uses?.startsWith("./")) {
        followAction(ctx, step.uses, stepLabel, ctx.envNames);
        continue;
      }
      if (step.run === undefined) continue;
      const workdir = step["working-directory"] ?? "";
      const direct = npmCiLockDirs(step.run, workdir, stepLabel);
      for (const dir of direct) {
        const lockfile = dir === "" ? "package-lock.json" : `${dir}/package-lock.json`;
        if (!ctx.tracked.has(lockfile)) {
          throw new Error(`${stepLabel}: ${lockfile} is not a tracked lockfile the gate reads`);
        }
        ctx.installs++;
      }
      scanRunBlock(ctx, step.run, workdir, stepLabel);
    }
  } finally {
    ctx.envNames = outerEnv;
    ctx.visitingActions.delete(rel);
  }
}
function unresolvedKey(entry: { script: string; line: number; token: string }): string {
  return `${entry.script}\0${entry.line}\0${entry.token}`;
}

function assignmentToVariable(assignment: string, name: string): boolean {
  return (
    new RegExp(`^(?:export|local|readonly|declare|typeset)\\s+(?:-[A-Za-z]+\\s+)*${name}=`).test(assignment) ||
    new RegExp(`^${name}\\+?=`).test(assignment)
  );
}

/**
 * The repository files a pinned assignment names. A variable is resolved through
 * the script's single assignment; a literal path is taken as written. Unknown
 * => absent: a `source` the pinned text does not derive is refused.
 */
function assignmentSourcePaths(
  ctx: TreeContext,
  assignment: string,
  content: string,
  script: string,
): Set<string> {
  const bindings = collectBindings(content);
  const scriptDir = script.includes("/") ? script.slice(0, script.lastIndexOf("/")) : "";
  const out = new Set<string>();
  const addLiteral = (value: string) => {
    const rel = value.replace(/^\.\//, "");
    if (/^(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+$/.test(rel) && scriptExists(ctx, rel)) out.add(rel);
  };
  for (const token of shellTokens(assignment)) {
    const value = stripOuterQuotes(token.text);
    if (!/[$`]/.test(value)) {
      addLiteral(value);
      continue;
    }
    for (const match of token.text.matchAll(/\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/g)) {
      const name = match[1] ?? match[2];
      const resolved = resolveAssignmentReference(name, bindings, scriptDir);
      if (resolved === null) continue;
      if (resolved.kind === "scriptDir") {
        if (scriptExists(ctx, resolved.path)) out.add(resolved.path);
      } else if (resolved.kind === "absolute") {
        const rel = repoRelativePath(ctx, resolved.path);
        if (rel !== null && scriptExists(ctx, rel)) out.add(rel);
      }
    }
  }
  return out;
}

/** Verify one reviewed entry: its single assignment, env reach, target and source. */
function verifyAllowlistEntry(ctx: TreeContext, entry: UnresolvedInvocationAllowlistEntry, observed: UnresolvedEntry) {
  let content: string;
  try {
    content = readFileSync(join(ctx.root, entry.script), "utf8");
  } catch {
    throw new Error(`assertNpmCiWorkflowTree: stale UNRESOLVED_INVOCATION_ALLOWLIST entry: ${entry.script} line ${entry.line} is not readable`);
  }
  const variable = tokenVariableName(entry.token);
  if (variable !== null && assignmentToVariable(entry.assignment, variable)) {
    const bindings = collectBindings(content).get(variable) ?? [];
    if (bindings.length !== 1) {
      throw new Error(
        `assertNpmCiWorkflowTree: stale UNRESOLVED_INVOCATION_ALLOWLIST entry: ${entry.script} line ${entry.line} assigns ${variable} ${bindings.length} times, expected exactly one`,
      );
    }
    if (bindings[0].text !== entry.assignment) {
      throw new Error(
        `assertNpmCiWorkflowTree: stale UNRESOLVED_INVOCATION_ALLOWLIST entry: ${entry.script} line ${entry.line} assignment to ${variable} does not match the pinned text`,
      );
    }
  } else {
    const occurrences = content.split(entry.assignment).length - 1;
    if (occurrences !== 1) {
      throw new Error(
        `assertNpmCiWorkflowTree: stale UNRESOLVED_INVOCATION_ALLOWLIST entry: ${entry.script} line ${entry.line} assignment text appears ${occurrences} times, expected exactly once`,
      );
    }
  }
  // Unknown => refuse: `${VAR:-default}` and `${VAR-default}` depend on the
  // runtime environment the scan cannot see, so no reviewed entry may pin one.
  if (ENV_OVERRIDABLE.test(entry.assignment)) {
    throw new Error(
      `assertNpmCiWorkflowTree: UNRESOLVED_INVOCATION_ALLOWLIST entry ${entry.script} line ${entry.line} pins an env-overridable default (${entry.assignment}); an unresolved value may not be pinned`,
    );
  }
  if (!scriptExists(ctx, entry.target)) {
    throw new Error(
      `assertNpmCiWorkflowTree: stale UNRESOLVED_INVOCATION_ALLOWLIST entry: ${entry.script} line ${entry.line} target ${entry.target} is not a repository file`,
    );
  }
  if (entry.source !== undefined) {
    if (!scriptExists(ctx, entry.source)) {
      throw new Error(
        `assertNpmCiWorkflowTree: stale UNRESOLVED_INVOCATION_ALLOWLIST entry: ${entry.script} line ${entry.line} source ${entry.source} is not a repository file`,
      );
    }
    // Unknown => refuse: the source must be tied to the pinned assignment text,
    // not merely declared next to it.
    const derived = assignmentSourcePaths(ctx, entry.assignment, content, entry.script);
    if (!derived.has(entry.source)) {
      throw new Error(
        `assertNpmCiWorkflowTree: UNRESOLVED_INVOCATION_ALLOWLIST entry ${entry.script} line ${entry.line} source ${entry.source} is not derived from the pinned assignment ${entry.assignment}`,
      );
    }
    followScript(ctx, entry.source, { cwd: "", cwdUnknown: false, label: observed.label, chain: observed.chain });
  }
  if (entry.target !== entry.script) {
    followScript(ctx, entry.target, { cwd: "", cwdUnknown: false, label: observed.label, chain: observed.chain });
  }
}

/** Verify each reviewed entry and follow its target and source (including nested entries). */
function followAllowlistTargets(ctx: TreeContext, allowlist: readonly UnresolvedInvocationAllowlistEntry[]) {
  const verified = new Set<string>();
  const rounds = allowlist.length + 1;
  for (let round = 0; round < rounds; round++) {
    let progressed = false;
    for (const entry of allowlist) {
      const key = unresolvedKey(entry);
      if (verified.has(key)) continue;
      if (!ctx.followed.includes(entry.script)) continue;
      if (!ctx.unresolvedEntries.some((observed) => unresolvedKey(observed) === key)) continue;
      const observed = ctx.unresolvedEntries.find((entry) => unresolvedKey(entry) === key);
      if (observed === undefined) continue;
      verifyAllowlistEntry(ctx, entry, observed);
      verified.add(key);
      progressed = true;
    }
    if (!progressed) break;
  }
  for (const entry of allowlist) {
    const key = unresolvedKey(entry);
    if (!ctx.followed.includes(entry.script)) continue;
    if (!ctx.unresolvedEntries.some((observed) => unresolvedKey(observed) === key)) continue;
    if (!verified.has(key)) {
      throw new Error(
        `assertNpmCiWorkflowTree: UNRESOLVED_INVOCATION_ALLOWLIST entry ${entry.script} line ${entry.line} was never verified`,
      );
    }
  }
}

/** Refuse an unresolved invocation the reviewed allowlist does not name, and a stale entry. */
function assertUnresolvedInvocationsKnown(
  ctx: TreeContext,
  allowlist: readonly UnresolvedInvocationAllowlistEntry[],
) {
  const observed = new Map<string, UnresolvedEntry>();
  for (const entry of ctx.unresolvedEntries) observed.set(unresolvedKey(entry), entry);
  const followed = new Set(ctx.followed);
  const stale = allowlist.filter((entry) => followed.has(entry.script) && !observed.has(unresolvedKey(entry)));
  if (stale.length > 0) {
    const entry = stale[0];
    throw new Error(
      `assertNpmCiWorkflowTree: stale UNRESOLVED_INVOCATION_ALLOWLIST entry: ${entry.script} line ${entry.line} no longer holds ${entry.token}`,
    );
  }
  const allowed = new Set(allowlist.map(unresolvedKey));
  for (const entry of observed.values()) {
    if (allowed.has(unresolvedKey(entry))) continue;
    const remedy = entry.remedy === undefined ? "" : `; ${entry.remedy}`;
    throw new Error(
      `assertNpmCiWorkflowTree: unresolved script invocation in ${entry.script} (line ${entry.line}) token ${entry.token}: not on UNRESOLVED_INVOCATION_ALLOWLIST in test/helpers/npm-ci-workflow-guard.ts; a computed path is refused until reviewed; step ${entry.label}; invocation ${entry.chain.join(" -> ")}${remedy}`,
    );
  }
}

/** Refuse a reviewed install-classifier line that no longer holds its exact text. */
function assertReviewedScriptLinesKnown(ctx: TreeContext) {
  const followed = new Set(ctx.followed);
  const observed = new Set(ctx.reviewedLines);
  for (const entry of REVIEWED_SCRIPT_LINE_ALLOWLIST) {
    if (!followed.has(entry.script)) continue;
    if (observed.has(reviewedLineKey(entry))) continue;
    throw new Error(
      `assertNpmCiWorkflowTree: stale REVIEWED_SCRIPT_LINE_ALLOWLIST entry: ${entry.script} line ${entry.line} no longer holds the reviewed text`,
    );
  }
}

/**
 * Scan a workflow, the repository scripts its steps invoke by a literal path
 * (recursively), and the local composite actions it uses. Direct run-line
 * decisions stay with
 * assertNpmCiLockfilesRead; this adds the installs found in followed files.
 */
export function assertNpmCiWorkflowTree(
  source: string,
  tracked: Set<string>,
  repoRoot: string,
  workflowName?: string,
  unresolvedAllowlist: readonly UnresolvedInvocationAllowlistEntry[] = UNRESOLVED_INVOCATION_ALLOWLIST,
): WorkflowTreeReport {
  const ctx: TreeContext = { root: repoRoot, tracked, installs: 0, followed: [], unresolved: [], unresolvedEntries: [], reviewedLines: [], visiting: new Set(), visitingActions: new Set(), scriptEnv: new Map(), envNames: new Set() };
  ctx.installs += assertNpmCiLockfilesRead(source, tracked, workflowName);
  const workflow = parseWorkflow(source);
  const workflowEnv = new Set(Object.keys(workflow.env ?? {}));
  for (const [jobName, job] of Object.entries(workflow.jobs ?? {})) {
    const defaultWorkdir = job.defaults?.run?.["working-directory"] ?? workflow.defaults?.run?.["working-directory"] ?? "";
    const jobEnv = new Set(workflowEnv);
    for (const name of Object.keys(job.env ?? {})) jobEnv.add(name);
    for (const [index, step] of job.steps.entries()) {
      const label = `${workflowName === undefined ? "" : `workflow ${workflowName} `}job ${jobName} step ${index + 1}${step.name ? ` (${step.name})` : ""}`;
      ctx.envNames = new Set(jobEnv);
      for (const name of Object.keys(step.env ?? {})) ctx.envNames.add(name);
      if (step.uses?.startsWith("./")) {
        followAction(ctx, step.uses, label);
        continue;
      }
      if (step.run === undefined) continue;
      scanRunBlock(ctx, step.run, step["working-directory"] ?? defaultWorkdir, label);
    }
  }
  ctx.envNames = new Set();
  followAllowlistTargets(ctx, unresolvedAllowlist);
  assertUnresolvedInvocationsKnown(ctx, unresolvedAllowlist);
  assertReviewedScriptLinesKnown(ctx);
  return { installs: ctx.installs, followed: ctx.followed, unresolved: ctx.unresolved };
}
