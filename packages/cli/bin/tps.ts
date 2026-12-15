#!/usr/bin/env node
import { requireLocalAgentId } from "../src/utils/local-agent.js";
import meow from "meow";
import { cliFlagDefinitions } from "../src/utils/cli-flags.js";
import { parseCliArgs } from "../src/utils/cli-args.js";
import { enforceLaunchControl, ownFlag, readLaunchFlags, SANDBOXED_FLAG } from "../src/utils/nono.js";

// Injected at compile time via --define flag; falls back to "dev" in dev mode.
declare const INJECTED_VERSION: string;


let helpArgs: ReturnType<typeof parseCliArgs>;
try {
  helpArgs = parseCliArgs(process.argv.slice(2));
} catch (err) {
  console.error((err as Error).message);
  process.exit(1);
}

/** Parsed CLI arguments, with `--` separating payload. */
function ownArgv(): string[] {
  return [process.argv[0]!, process.argv[1]!, ...helpArgs.argv];
}

const launchFlags = readLaunchFlags(ownArgv());
if (launchFlags.refusal) enforceLaunchControl({ argv: ownArgv() });

const getRuntimeFlag = (action: "create" | "set-runtime"): string | undefined => {
  const args = process.argv.slice(2);
  const values: (string | undefined)[] = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--") break;
    if (arg === "--runtime") {
      const next = args[index + 1];
      values.push(next?.startsWith("-") ? undefined : next);
    } else if (arg.startsWith("--runtime=")) {
      values.push(arg.slice("--runtime=".length));
    }
  }
  const reasons: string[] = [];
  if (values.some((value) => !value)) reasons.push("it requires a value");
  if (values.length > 1) reasons.push("give --runtime once");
  if (reasons.length > 0) {
    console.error(`❌ Refusing --runtime: ${reasons.join("; ")}; only 'openclaw' and 'native' are accepted.`);
    console.error(`   Run: tps agent ${action} --id <agent-id> --runtime <openclaw|native>`);
    process.exit(1);
  }
  return values[0];
};

/** Refuse a repeated flag by name, then exit. */
const refuseRepeatedFlag = (name: string): never => {
  console.error(`Usage error: --${name} can only be given once`);
  process.exit(1);
};

/**
 * Shared reader for the subcommand flag blocks.
 *
 * A `--` before the subcommand is meow's positionals separator, not the end of
 * the subcommand's own options, so the scan passes it. The first `--` after the
 * subcommand ends option parsing, so a positional payload that begins with a
 * flag (`mail send <agent> -- --agent=x`) is never read as one. Accepts
 * `--name value` and `--name=value`, and refuses more than one value for the
 * same flag.
 */
const getFlag = (name: string): string | undefined => {
  const args = helpArgs.argv;
  const commandIndex = args.indexOf(helpArgs.positionals[0] ?? "");
  const values: (string | undefined)[] = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--" && index > commandIndex) break;
    if (arg === `--${name}`) {
      const next = args[index + 1];
      if (next === undefined || next.startsWith("-")) {
        values.push(undefined);
      } else {
        values.push(next);
        index++;
      }
    } else if (arg.startsWith(`--${name}=`)) {
      values.push(arg.slice(`--${name}=`.length));
    }
  }
  if (values.length > 1) refuseRepeatedFlag(name);
  return values[0];
};

/**
 * Like getFlag, but for a flag whose value is REQUIRED: absent is undefined,
 * while `--name` with no value (or followed by another flag) is the empty
 * string, so the caller can refuse it by name instead of silently taking a
 * default. `--ack-timeout -3` is this case too: the next token is a flag.
 */
const getFlagWithRequiredValue = (name: string): string | undefined => {
  const args = helpArgs.argv;
  const commandIndex = args.indexOf(helpArgs.positionals[0] ?? "");
  const values: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--" && index > commandIndex) break;
    if (arg === `--${name}`) {
      const next = args[index + 1];
      if (next === undefined || next.startsWith("-")) {
        values.push("");
      } else {
        values.push(next);
        index++;
      }
    } else if (arg.startsWith(`--${name}=`)) {
      values.push(arg.slice(`--${name}=`.length));
    }
  }
  if (values.length > 1) refuseRepeatedFlag(name);
  return values[0];
};

const [rawCommand, rawAction] = helpArgs.positionals;
const agentRuntime = rawCommand === "agent" && (rawAction === "create" || rawAction === "set-runtime")
  ? getRuntimeFlag(rawAction) : undefined;

function parseCli() {
  try {
    return meow(
  `
  Usage
    $ tps <command> [options]

  Commands
    init              Scaffold a new TPS agent workspace (identity, config, Flair registration)
    hire <report>     Onboard a new agent from a .tps report or persona
    roster <action>   Agent directory (list/show/find)
    review <name>     Performance review for a specific agent
    office <action>   Branch office sandbox lifecycle (start/stop/list/status/kill)
    bootstrap <agent-id>  Bring a hired agent to operational state
    backup <agent-id>|keys  Archive an agent workspace or host keys
    restore <agent-id> <archive> [--clone] [--overwrite] [--from <archive>] Restore agent workspace from a backup
    status [agent-id] [--auto-prune] [--prune] [--json] [--cost] [--shared]
    heartbeat <agent-id> [--quiet-nono-check] Send a heartbeat/ping for an agent
    context <action>  Workstream context memory (read/update/list)
    mail <action>     Mailroom operations (send/check/list/search)
    gal <action>      Global Address List (list/set/remove/sync)
    auth <action>     OAuth provider authentication (login/status/revoke/refresh)
    agent run|start|health  Manage tps-agent runtime from config
    identity <action> Key management (init/show/register/list/revoke/verify)
    secrets <action>  Secret management (set/list/remove)
    secrets-guard <cmd> [args...]  Wrap a command through the leak-shape guard
    git <action>      Git utilities (worktree)
    branch <action>   Branch office node (init/start/stop/status/log)
    stats            Aggregate structured JSONL telemetry events
    bridge start|stop|status  OpenClaw mail bridge (connects Discord → TPS mail)
    skill <action>    Skill governance (list/register/scan/revoke/show)
    flair install|start|stop|restart|status|logs|sync  Flair (Harper backend) launchd service + sync
    facts <action>   Facts substrate (list/show/get/verify/register/unregister)
    pulse start|status|list  Office process engine — PR review workflow daemon

  Options
    --help            Show this help text
    --version         Show version number
    --config <path>   Path to openclaw.json (default: auto-discover)
    --sandbox-required[=true|false]  Require isolation (alias: --sandboxRequired)
    --no-sandbox      Interactive TTY opt-out; conflicts with required isolation
    Sandbox flag values: true or false only; --sandbox=false does not opt out

  Examples
    $ tps hire developer --name Fred
    $ tps hire ./reports/strategy-lead.tps --dry-run
    $ tps hire developer --name Scout --runtime claude-code
    $ tps hire ops --name Monitor --runtime ollama --base-model llama3.1:8b
    $ tps hire developer --name Coder --runtime codex
    $ tps roster list
    $ tps roster show flint --json
    $ tps roster find --channel discord
    $ tps roster list --config ~/custom/openclaw.json
    $ tps mail send kern "hi"
    $ tps mail check kern
    $ tps mail log --limit 10
    $ tps mail log flint --since 2026-02-20
    $ tps office start branch-a
    $ tps office status branch-a
    $ tps bootstrap flint
    $ tps backup flint
    $ tps restore flint ~/.tps/backups/flint/old.tps-backup.tar.gz
    $ tps status
    $ tps status flint --cost
    $ tps heartbeat flint
    $ tps review flint

  Built-in personas: developer, designer, support, ea, ops, strategy, security

  If you could just go ahead and use the correct command, that'd be great.
`,
  {
    importMeta: import.meta,
    flags: cliFlagDefinitions,
    argv: helpArgs.argv,
  }
    );
  } catch (err) {
    // A conflicting repeat (`--agent a --agent=b`) reaches here as a meow
    // parse error; report it as a usage error naming the flag, without a stack.
    const message = err instanceof Error ? err.message : String(err);
    const repeated = /^The flag (--[\w-]+) can only be set once\.?$/.exec(message);
    if (repeated) refuseRepeatedFlag(repeated[1]!.slice(2));
    console.error(`Usage error: ${message}`);
    process.exit(1);
  }
}

const cli = parseCli();

const [command, ...rest] = cli.input;

/**
 * Launch-path control (cli#341 S1a). Fail-closed: refuses `--no-sandbox` outside
 * an interactive TTY, and refuses a non-interactive agent launch that did not
 * assert `--sandbox-required`. Implementation lives in src/utils/nono.ts.
 */
async function enforceLaunchControlOrExit() {
  const { enforceLaunchControl, isInteractiveTty, NO_SANDBOX_FLAG } = await import(
    "../src/utils/nono.js"
  );
  const { attestConfinement, LAUNCH_SOCK_ENV } = await import(
    "../src/utils/launch-attestation.js"
  );
  let confinement: { released: boolean; reason?: string } | undefined;
  let worktreeBinding: import("../src/utils/agent-lifecycle.js").WorktreeLaunchBinding | undefined;
  if (ownFlag(ownArgv(), SANDBOXED_FLAG) && process.env[LAUNCH_SOCK_ENV]) {
    const attestation = await attestConfinement();
    confinement = { released: attestation.ok, reason: attestation.reason };
    worktreeBinding = attestation.worktreeBinding;
  }
  const sandboxed = confinement?.released === true;
  enforceLaunchControl({ command, rest, argv: ownArgv(), parsedFlags: cli.flags,
    confinement: { released: sandboxed, reason: confinement?.reason } });
  const flags = readLaunchFlags(ownArgv(), cli.flags);
  if (flags.noSandbox && isInteractiveTty()) {
    console.warn(`⚠️  ${NO_SANDBOX_FLAG}: running WITHOUT nono isolation (interactive override).`);
  }
  return { ...flags, sandboxed, worktreeBinding: confinement?.released ? worktreeBinding : undefined };
}

// nono availability check (skip for --quiet-nono-check or office/mail relay commands)
async function checkNono() {
  // --nonono → --quiet-nono-check (cli#341 S1a). Hidden alias for one release.
  const legacyNonono = Boolean(cli.flags.nonono);
  if (legacyNonono && !cli.flags.quietNonoCheck) {
    console.warn(
      "⚠️  --nonono is deprecated and will be removed after one release; use --quiet-nono-check. " +
        "It only skips the loud availability check — it is not a sandbox bypass."
    );
  }
  if (cli.flags.quietNonoCheck || legacyNonono) return;
  if (command === "office" && rest[0] === "relay") return; // relay runs in background
  const { findNono } = await import("../src/utils/nono.js");
  // Suppress warning if already running inside nono sandbox
  const alreadySandboxed = process.env.NONO_ACTIVE === "1" || process.env.SANDBOX_ACTIVE === "1";
  if (!findNono() && !alreadySandboxed) {
    console.warn(
      "⚠️  nono not found. Host agents will run without process isolation.\n" +
      "   Install nono for syscall filtering + filesystem boundaries.\n" +
      "   Use --quiet-nono-check to silence this check (it does NOT disable isolation).\n"
    );
  }
}

const USAGE: Record<string, string> = {
  init: "Usage: tps init [--id <agent-id>] [--name <name>] [--model <provider/model>]",
  hire: "I'm gonna need you to specify a TPS report file or persona.\n\n  tps hire <report.tps | persona> [--name Name]\n\nBuilt-in personas: developer, designer, support, ea, ops, strategy, security",
  roster: "Usage:\n  tps roster\n  tps roster list\n  tps roster show <agent> [--json]\n  tps roster find --channel <channel> [--json]\n  tps roster dashboard [--json]",
  review: "Review who? I'm gonna need a name.\n\n  tps review <agent-name>",
  bootstrap: "Usage: tps bootstrap <agent-id>",
  agent: "Usage:\n" +
          "  tps agent create --id <agent-id> [--runtime <openclaw|native>] [--name <name>] [--model <provider/model>] [--display-name <name>] [--soul-file <path>] [--no-seed]\n" +
          "  tps agent set-runtime --id <agent-id> --runtime <openclaw|native>\n" +
          "  tps agent list [--json]\n" +
          "  tps agent status --id <agent-id> [--json]\n" +
          "  tps agent decommission --id <agent-id> [--force]\n" +
          "  tps agent run --id <agent-id> --message <text>\n" +
          "  tps agent start --id <agent-id> [--runtime <runtime>] [--sandbox-required[=true|false]] [--no-sandbox]\n" +
          "  tps agent health --id <agent-id>\n" +
          "  tps agent logs --id <agent-id> [--lines <N>] [--follow]\n" +
          "  tps agent healthcheck <agent-id>\n" +
          "  tps agent commit --repo <path> --branch <name> --message <msg> --author <name> <email> [--path <f>] [--push] [--pr-title <t>] [--ack-scope-expansion] [--scope-warn-threshold <factor>]",
  auth: "Usage:\n  tps auth login <provider>\n  tps auth status\n  tps auth revoke <provider>\n  tps auth refresh <provider>",
  office: "Usage:\n  tps office start <agent>\n  tps office stop <agent>\n  tps office list\n  tps office status [--all] [--no-color]\n                                    Flair office board; a fresh waiting activity leads with its own mark\n  tps office status <agent>\n  tps office exec <agent> -- <command...>\n  tps office join <name> <join-token>\n  tps office revoke <name>\n  tps office sync <name>\n  tps office connect <name>\n  tps office setup <agent> [--dry-run]\n  tps office kill",
  context: "Usage:\n  tps context read <workstream>\n  tps context update <workstream> --summary \"...\"\n  tps context list",
  mail: "Usage:\n  tps mail send <agent> <message>   Send signed mail to a local or remote agent\n  tps mail send <agent> --stdin [--reply-to <messageId>] [--message-id <id>] [--ack-timeout <ms>]\n                                    Read the body from stdin; --reply-to threads it to a signed messageId.\n                                    Every send is signed with the sender's key (~/.flair/keys/<id>.key and/or\n                                    ~/.tps/identity/<id>.key; two different keys are refused); with no usable key\n                                    it fails and writes nothing. TPS_INBOUND_CHAIN_JSON with 16 or more entries\n                                    is refused before signing (the envelope would exceed the 16-hop maximum).\n                                    --message-id <id> signs with that envelope id; a\n                                    re-send with the same id re-sends the stored signed envelope (same id,\n                                    timestamp and payload) only when it still verifies with the sender's\n                                    current key and both the inbound delegation chain and --reply-to\n                                    match; an EXISTING stored entry that fails those checks is refused\n                                    by name and nothing is sent; a stored entry that is missing is\n                                    signed again under that id and sent, and one older than 7 days is\n                                    signed again when it can be cleared, otherwise the re-send is\n                                    refused; while the first copy is still in the branch's inbox, a\n                                    re-send with the same id adds no second copy, and if the branch's\n                                    inbox still holds a different payload under that id, it refuses this\n                                    one as a same-id conflict; a remote send without the flag stores its\n                                    generated id's envelope too, for the retry the unconfirmed message\n                                    prints;\n                                    --ack-timeout <ms> (or\n                                    TPS_MAIL_ACK_TIMEOUT_MS) bounds the wait for the remote branch's ACK\n                                    (default 30000); a missing ACK, or a connection the branch closes\n                                    before the ACK, exits 75 as delivery unconfirmed (the message may\n                                    still have arrived); --json prints delivery metadata, never the body\n  tps mail check [agent]             Read available messages (leases processing)\n  tps mail ack <id> [--agent <id>]   Mark a message as done\n  tps mail nack <id> --reason <txt> [--agent <id>]  Mark a message as failed\n  tps mail gc [--agent <id>]         Garbage collect done/expired mail\n  tps mail watch [agent]             Watch inbox, non-consuming [--exec cmd args] [--daemon install|uninstall|status]\n                                    --exec hook: presented ONLY records that verify (verified body on stdin; the four\n                                    TPS_MAIL_ID/FROM/TO/TIMESTAMP vars the watcher sets for the hook come from verified fields);\n                                    unverifiable records are skipped and logged.\n  tps mail list [agent]              List all messages (read + unread)\n  tps mail read <agent> <id>         Show a specific message by ID (prefix ok)\n  tps mail search <query>            Search mail history using full-text search\n  tps mail log [agent]               Show audit log [--since YYYY-MM-DD] [--limit N]\n  tps mail relay [start|stop|status] Mail relay daemon\n  tps mail topic create <name>       Create a topic [--desc \"...\"]\n  tps mail topic list                List all topics\n  tps mail subscribe <topic>         Subscribe to a topic [--id <agentId>] [--from-beginning]\n  tps mail unsubscribe <topic>       Unsubscribe from a topic [--id <agentId>]\n  tps mail publish <topic> <message> Publish to a topic [--from <agentId>]",
  identity: "Usage:\n  tps identity init [--expires-in 90d]\n  tps identity show\n  tps identity register <branch> [--expires-in 90d] [--trust standard]\n  tps identity list\n  tps identity revoke <branch> --reason \"...\"\n  tps identity verify <branch>",
  secrets: [
          "Usage:",
          "  tps secrets set <KEY>=<VALUE>",
          "  tps secrets list [--json]",
          "  tps secrets remove <KEY>",
          "  tps secrets show <name> [--json]",
          "  tps secrets emit <name>",
          "  tps secrets register <name> --path <p> [--cred-type <t>] [--owner <o>] [--scope <s>] [--expires <iso>] [--sensitivity <level>]",
          "  tps secrets unregister <name>",
          "  tps secrets adopt [--apply] [--non-interactive] [--secrets-dir <dir>] [--identity-dir <dir>] [--flair-keys-dir <dir>]",
          "  tps secrets adopt <path-or-name>  (single candidate)",
          "  tps secrets verify [--scope <s>] [--cred-type <t>] [--fix] [--fail-on-drift] [--json]",
          "  tps secrets scan [--root <path>] [--json]",
          "  tps secrets rotate-github-pat <agent>     (reads token from stdin/pipe; never on argv)",
          "  tps secrets list-github-pats              (probes all PATs + keyring entries)",
          "  tps secrets audit tail [-n <count>]       Show last N audit log entries",
          "  tps secrets audit grep <pattern>           Filter audit log by op or name",
          "  tps secrets audit stats [--window <d>] [--json]   Audit log statistics",
        ].join("\n"),
  "secrets-guard": "Usage:\n  tps secrets-guard [--no-guard] <cmd> [args...]\n  tps secrets-guard --check",
  backup: "Usage: tps backup <agent-id>\n  tps backup keys",
  restore: "Usage: tps restore <agent-id> <archive> [--from <archive>] [--clone] [--overwrite] [--force]",
  heartbeat: "Usage: tps heartbeat <agent-id>",
  stats: "Usage: tps stats [--today] [--agent <id>] [--costs]",
  status: "Usage: tps status [agent-id] [--json] [--cost] [--shared] [--auto-prune] [--prune]",
  facts: [
          "Usage:",
          "  tps facts list [--scope <s>] [--json]",
          "  tps facts show <name> [--json]",
          "  tps facts get <name> [--no-verify] [--verify-preview] [--json]",
          "  tps facts verify [--scope <s>] [--fail-on-drift]",
          "  tps facts register <name> --command <cmd> --args <json-array> --cred-type <t> [--schedule <ttl>] [--scope <s>] --reason <text>",
          "  tps facts unregister <name>",
          "  tps facts init [--strict] [--json]",
          "  tps facts refresh [--strict] [--json]",
          "  tps facts schemas [--json]",
          "  tps facts which <name> [--json]",
        ].join("\n"),
  gal: "Usage:\n  tps gal list                      List all GAL entries\n  tps gal set <agentId> <branchId>  Map agent name → branch ID\n  tps gal remove <agentId>          Remove a GAL entry\n  tps gal sync                      Seed GAL from branch-office registrations",
  branch: "Usage:\n  tps branch init [--listen <port>] [--host <hostname>] [--transport ws|tcp] [--agent <id>]\n  tps branch start\n  tps branch stop\n  tps branch status\n  tps branch log [--lines N] [--follow]",
  git: "Usage: tps git worktree <agent> <repo-path> [branch-name]",
  service: "Usage:\n  tps service register <name> <url> [--port <local-port>] [--desc <text>]\n  tps service list [--json]\n  tps service remove <name>",
  memory: "Usage:\n" +
          "  tps memory reflect <agentId> [--scope recent|tagged|all] [--since ISO] [--focus lessons_learned|patterns|decisions|errors] [--limit N]\n" +
          "  tps memory consolidate <agentId> [--scope persistent|standard|all] [--older-than 30d] [--limit N]\n" +
          "  tps memory review|list <agentId> [--limit N] [--json]\n" +
          "  tps memory search <agentId> <query> [--limit N] [--json]\n" +
          "  tps memory approve|reject|archive|unarchive|purge|show <memoryId>",
  proxy: "Usage:\n  tps proxy start [--port 6459]\n  tps proxy stop\n  tps proxy status",
  bridge: "Usage:\n" +
          "  tps bridge start [--port 7891] [--openclaw-url <url>] [--bridge-agent-id openclaw-bridge] [--default-agent <id>]\n" +
          "  tps bridge start --adapter discord [--discord-token <token>] [--discord-token-file <path>] [--discord-channel <id>] [--webhook-url <url>]\n" +
          "  tps bridge stop\n" +
          "  tps bridge status [--json]",
  skill: "Usage:\n" +
          "  tps skill list --agent <id>                                    List skills assigned to an agent\n" +
          "  tps skill register <source> --name <n> --version <hash> --agent <id> [--priority standard]\n" +
          "  tps skill scan <file>                                          Static analysis of skill content\n" +
          "  tps skill revoke <name> --agent <id>                           Remove skill assignment\n" +
          "  tps skill show <name> --agent <id>                             Show skill details\n" +
          "  tps skill add-pack <npm-package> --agent <id>                  Bulk-import npm-shipped skill pack",
  flair: "Usage:\n" +
          "  tps flair install [--flair-dir ~/ops/flair] [--dev]\n" +
          "  tps flair uninstall\n" +
          "  tps flair start|stop|restart\n" +
          "  tps flair status\n" +
          "  tps flair logs\n" +
          "  tps flair health [--agent <id>] [--flair-url <url>] [--verbose]\n" +
          "  tps flair sync [--once] [--interval <seconds>] [--dry-run]\n" +
          "  tps flair set-hub <url> [--auth-mode admin-pass-file --auth-path <path>] [--port <n>]\n" +
          "  tps flair clear-hub\n" +
          "  tps flair show [--json]\n" +
          "  tps flair probe [--json]",
  tui: "Usage: tps tui [--agent <id>] [--repo <owner/name>]",
  ui: "Usage: tps tui [--agent <id>] [--repo <owner/name>]",
  pulse: "Usage: tps pulse [start|status|list] [--json] [--dry-run] [--interval <seconds>] [--repo <owner/name>]",
};

async function main() {
  if (helpArgs.versionRequested) {
    // Version is injected at build time to avoid runtime package.json reads,
    // which fail in compiled Bun binaries (the $bunfs path is inaccessible).
    // See: https://bun.sh/docs/bundler/executables#embed-a-file
    // INJECTED_VERSION is replaced by the build script with the actual semver.
    const version = typeof INJECTED_VERSION !== "undefined" ? INJECTED_VERSION : "dev";
    console.log(version);
    return;
  }

  if (helpArgs.requested) {
    console.log(USAGE[command ?? ""] ?? cli.help);
    return;
  }

  const launchDecision = await enforceLaunchControlOrExit();
  await checkNono();
  switch (command) {
    case "init": {
      const { runInit } = await import("../src/commands/init.js");
      await runInit({
        agentId: (cli.flags.id as string | undefined) ?? rest[0],
        name: cli.flags.name as string | undefined,
        flairUrl: (cli.flags.flairUrl as string | undefined) ?? process.env.FLAIR_URL,
        model: cli.flags.model as string | undefined,
        force: cli.flags.force as boolean | undefined,
      });
      break;
    }

    case "hire": {
      const reportPath = rest[0];
      if (!reportPath) {
        console.error(
          "I'm gonna need you to specify a TPS report file or persona.\n\n  tps hire <report.tps | persona> [--name Name]\n\nBuilt-in personas: developer, designer, support, ea, ops, strategy, security"
        );
        process.exit(1);
      }
      const { runHire } = await import("../src/cli/hire.js");
      runHire({
        reportPath,
        name: cli.flags.name,
        workspace: cli.flags.workspace,
        dryRun: cli.flags.dryRun,
        jsonOutput: cli.flags.json,
        configPath: cli.flags.config,
        branch: cli.flags.branch,
        inject: cli.flags.inject,
        runtime: cli.flags.runtime as any,
        baseModel: cli.flags.baseModel,
      });
      break;
    }
    case "roster": {
      // Backward-compatible path (keeps nono re-exec behavior used by existing tests):
      // `tps roster` with no subcommand routes to the legacy CLI implementation.
      if (!rest[0]) {
        const { runRoster } = await import("../src/cli/roster.js");
        runRoster({ configPath: cli.flags.config });
        break;
      }

      const action = rest[0] as "list" | "show" | "find" | "dashboard" | "dash";
      if (action === "dashboard" || action === "dash") {
        const { runDashboard } = await import("../src/commands/roster.js");
        await runDashboard({ flairUrl: process.env.FLAIR_URL, json: cli.flags.json });
        break;
      }
      if (!["list", "show", "find"].includes(action)) {
        console.error(
          "Usage:\n  tps roster\n  tps roster list\n  tps roster show <agent> [--json]\n  tps roster find --channel <channel> [--json]\n  tps roster dashboard [--json]"
        );
        process.exit(1);
      }
      const { runRoster } = await import("../src/commands/roster.js");
      runRoster({
        action: action as "list" | "show" | "find",
        agent: rest[1],
        channel: cli.flags.channel || undefined,
        json: cli.flags.json,
        configPath: cli.flags.config,
      });
      break;
    }
    case "review": {
      const agentName = rest[0];
      if (!agentName) {
        console.error(
          "Review who? I'm gonna need a name.\n\n  tps review <agent-name>"
        );
        process.exit(1);
      }
      const { runReview } = await import("../src/cli/review.js");
      runReview({ agentName, configPath: cli.flags.config, deep: cli.flags.deep });
      break;
    }
    case "bootstrap": {
      const agentId = rest[0];
      if (!agentId) {
        console.error("Usage: tps bootstrap <agent-id>");
        process.exit(1);
      }

      const { runBootstrap } = await import("../src/commands/bootstrap.js");
      await runBootstrap({
        agentId,
        configPath: cli.flags.config,
        channel: cli.flags.channel,
      });
      break;
    }

    case "agent": {
      const validActions = ["run", "start", "health", "create", "list", "status", "decommission", "commit", "isolate", "logs", "healthcheck", "set-runtime"];
      const action = rest[0] as "run" | "start" | "health" | "create" | "list" | "status" | "decommission" | "commit" | "isolate" | "logs" | "healthcheck" | "set-runtime" | undefined;
      if (!action || !validActions.includes(action)) {
        console.error(
          "Usage:\n" +
          "  tps agent create --id <agent-id> [--runtime <openclaw|native>] [--name <name>] [--model <provider/model>] [--display-name <name>] [--soul-file <path>] [--no-seed]\n" +
          "  tps agent set-runtime --id <agent-id> --runtime <openclaw|native>\n" +
          "  tps agent list [--json]\n" +
          "  tps agent status --id <agent-id> [--json]\n" +
          "  tps agent decommission --id <agent-id> [--force]\n" +
          "  tps agent run --id <agent-id> --message <text>\n" +
          "  tps agent start --id <agent-id> [--runtime <runtime>] [--sandbox-required[=true|false]] [--no-sandbox]\n" +
          "  tps agent health --id <agent-id>\n" +
          "  tps agent logs --id <agent-id> [--lines <N>] [--follow]\n" +
          "  tps agent healthcheck <agent-id>\n" +
          "  tps agent commit --repo <path> --branch <name> --message <msg> --author <name> <email> [--path <f>] [--push] [--pr-title <t>] [--ack-scope-expansion] [--scope-warn-threshold <factor>]",
        );
        process.exit(1);
      }

      const { runAgent } = await import("../src/commands/agent.js");

      if (action === "create") {
        await runAgent({
          action: "create",
          id: getFlag("id") ?? rest[1],
          runtime: agentRuntime,
          name: getFlag("name"),
          model: getFlag("model"),
          flairUrl: getFlag("flair-url") ?? process.env.FLAIR_URL,
          displayName: getFlag("display-name"),
          soulFile: getFlag("soul-file"),
          noSeed: process.argv.includes("--no-seed"),
        });
      } else if (action === "set-runtime") {
        await runAgent({
          action: "set-runtime",
          id: getFlag("id") ?? rest[1],
          runtime: agentRuntime,
        });
      } else if (action === "list") {
        await runAgent({ action: "list", json: cli.flags.json, flairUrl: getFlag("flair-url") });
      } else if (action === "status") {
        await runAgent({
          action: "status",
          id: getFlag("id") ?? rest[1],
          json: cli.flags.json,
          verbose: cli.flags.verbose as boolean | undefined,
          flairUrl: getFlag("flair-url"),
        });
      } else if (action === "decommission") {
        await runAgent({
          action: "decommission",
          id: getFlag("id") ?? rest[1],
          flairUrl: getFlag("flair-url"),
          force: cli.flags.force,
        });
      } else if (action === "healthcheck") {
        await runAgent({
          action: "healthcheck",
          id: rest[1] ?? getFlag("id"),
          flairUrl: getFlag("flair-url"),
          json: cli.flags.json as boolean | undefined,
        });
      } else if (action === "logs") {
        await runAgent({
          action: "logs",
          id: getFlag("id") ?? rest[1],
          lines: cli.flags.lines as number | undefined,
          follow: (cli.flags.follow as boolean | undefined) || process.argv.includes("-f"),
        });
      } else if (action === "commit") {
        // Inline helpers (getAuthor/getRepeatedFlags defined in else block below)
        const authorIdx = process.argv.indexOf("--author");
        const repoAuthorName = authorIdx >= 0 ? process.argv[authorIdx + 1] : undefined;
        const repoAuthorEmail = authorIdx >= 0 ? process.argv[authorIdx + 2] : undefined;
        const pathValues: string[] = [];
        for (let i = 0; i < process.argv.length; i++) {
          if (process.argv[i] === "--path" && process.argv[i + 1]) pathValues.push(process.argv[i + 1]!);
        }
        await runAgent({
          action: "commit",
          repo: getFlag("repo"),
          branchName: getFlag("branch"),
          commitMessage: getFlag("message"),
          authorName: repoAuthorName,
          authorEmail: repoAuthorEmail,
          paths: pathValues,
          push: process.argv.includes("--push"),
          prTitle: getFlag("pr-title"),
          ackScopeExpansion: process.argv.includes("--ack-scope-expansion"),
          scopeWarnThreshold: getFlag("scope-warn-threshold") ? parseInt(getFlag("scope-warn-threshold")!, 10) : undefined,
        });
      } else if (action === "isolate") {
        const portArg = getFlag("port");
        await runAgent({
          action: "isolate",
          id: getFlag("id") ?? rest[1],
          port: portArg ? parseInt(portArg, 10) : undefined,
        });
      } else {
        // run / start / health — support both --id and --config
        const configPath = getFlag("config");
        const agentId = getFlag("id") ?? rest[1];
        if (action === "run") {
          const msgIdx = process.argv.indexOf("--message");
          const message = msgIdx >= 0 ? process.argv.slice(msgIdx + 1).join(" ") : undefined;
          await runAgent({ action: "run", config: configPath, id: agentId, message });
        } else if (action === "start") {
          const payloadStart = helpArgs.argv.indexOf("--");
          const ownArgs = payloadStart === -1 ? helpArgs.argv : helpArgs.argv.slice(0, payloadStart);
          const runtimeArg = ownArgs.some((arg) => arg === "--runtime" || arg.startsWith("--runtime=")) ? cli.flags.runtime : undefined;
          const attestedRuntime = runtimeArg === "claude-code" || runtimeArg === "codex" || runtimeArg === "gemini";
          if (runtimeArg !== undefined && runtimeArg !== "openclaw" && !attestedRuntime) {
            console.error(`❌ refusing to launch runtime '${runtimeArg}': unsupported runtime`);
            process.exit(78);
          }
          const sandboxed = launchDecision.sandboxed;
          const noSandbox = launchDecision.noSandbox;
          // Selected runners execute after launcher release or an interactive
          // TTY `--no-sandbox` opt-out.
          if (attestedRuntime && (sandboxed || noSandbox)) {
            // Claude Code CLI runtime — OAuth, no TPS proxy needed
            const { join } = await import("node:path");
            const { homedir } = await import("node:os");
            const { readFileSync, existsSync } = await import("node:fs");
            const { load: parseYaml } = await import("js-yaml");
            const cfgPath = configPath ?? join(homedir(), ".tps", "agents", agentId!, "agent.yaml");

            function resolveWorktreeGitDir(workspace: string): string | null {
              try {
                const dotGit = join(workspace, ".git");
                const content = readFileSync(dotGit, "utf-8").trim();
                // If it's a worktree, .git is a file with "gitdir: /path"
                const match = content.match(/^gitdir:\s*(.+)$/);
                if (match) return match[1].trim();
              } catch { /* not a worktree — .git is a directory, readFileSync throws */ }
              return null;
            }
            const agentCfg = parseYaml(readFileSync(cfgPath, "utf-8")) as any;
            const { agentWorkspace: resolveWorkspace, resolveAutoCommitRepo } = await import("../src/utils/agent-workspace.js");
            const { interpolateEnvInString, readConfiguredWorkspace } = await import("@tpsdev-ai/agent");
            // Expand ${NAME} in the two path keys only (cli#680); a sandboxed child
            // receives the parent loader's resolved workspace instead.
            const pathFields: Record<string, unknown> = {};
            for (const key of ["workspace", "repo"] as const) {
              if (!Object.hasOwn(agentCfg, key)) continue;
              const value = agentCfg[key];
              pathFields[key] = !sandboxed && typeof value === "string" ? interpolateEnvInString(value) : value;
            }
            const configured = readConfiguredWorkspace(pathFields);
            const agentWorkspace = resolveWorkspace(
              cfgPath,
              configured.workspace ?? configured.repo ?? join(homedir(), "ops", "tps"),
              sandboxed ? process.env : undefined,
            );
            // A relative autoCommit.repo follows the workspace convention: it is
            // anchored at the config file's directory, never the process cwd.
            // Only the Codex runtime reads autoCommit, so only it resolves the
            // value and expands ${NAME}; a sandboxed child receives the
            // snapshot's absolute value. An empty YAML entry is absent, so the
            // runtime's workspace fallback applies.
            const autoCommit = runtimeArg === "codex" && agentCfg.autoCommit
              ? { ...agentCfg.autoCommit, repo: resolveAutoCommitRepo(agentCfg.autoCommit.repo, cfgPath, !sandboxed) }
              : undefined;

            // OPS-47: Build workspace provider from agent.yaml config
            const { GitWorkspaceProvider } = await import("../src/utils/workspace-provider.js");
            let workspaceProvider;
            const wpCfg = agentCfg.workspaceProvider;
            if (wpCfg?.type === "git") {
              workspaceProvider = new GitWorkspaceProvider(agentWorkspace, {
                remote: wpCfg.remote,
                baseBranch: wpCfg.baseBranch,
                author: wpCfg.author,
                failureMode: wpCfg.failureMode,
              });
            } else if (!wpCfg) {
              // Default: use git provider if workspace is a git repo
              try {
                const { spawnSync } = await import("node:child_process");
                const check = spawnSync("git", ["rev-parse", "--is-inside-work-tree"], {
                  cwd: agentWorkspace, encoding: "utf-8",
                });
                if (check.status === 0 && check.stdout.trim() === "true") {
                  workspaceProvider = new GitWorkspaceProvider(agentWorkspace, {
                    author: `${agentId} <${agentId}@tps.dev>`,
                  });
                }
              } catch {
                // Not a git repo — no workspace provider
              }
            }

            // Complete this launch's deferred checkout before starting the runtime.
            const { onStart, onStop, checkoutWorktree, worktreeLaunchBinding, worktreeLaunchGit } = await import("../src/utils/agent-lifecycle.js");
            const pendingCheckout = process.env.TPS_WORKTREE_PENDING;
            let worktreeCreated = false;
            if (sandboxed && pendingCheckout !== undefined) {
              const checkedOut = checkoutWorktree(agentWorkspace);
              console.log(`[${agentId}] worktree: ${checkedOut.reason}`);
            } else if (!sandboxed) {
              const startResult = onStart(agentId!, agentWorkspace);
              worktreeCreated = startResult.changed;
              if (startResult.changed) console.log(`[${agentId}] worktree: ${startResult.reason}`);
            }

            try {
              if (runtimeArg === "codex") {
              const worktreeGit = worktreeLaunchGit(sandboxed
                ? launchDecision.worktreeBinding ?? { kind: "none" }
                : worktreeLaunchBinding(agentWorkspace));

              const { runCodexRuntime } = await import("../src/utils/codex-runtime.js");
              const { parseReviewTriggerConfig } = await import("../src/utils/pr-review-trigger.js");
              await runCodexRuntime({
                agentId: agentId!,
                workspace: agentWorkspace,
                mailDir: agentCfg.mailDir ?? join(homedir(), ".tps", "mail"),
                model: agentCfg.llm?.model,
                extraDirs: [
                  join(homedir(), ".tps", "mail", agentId!),
                  join(homedir(), "ops", "tps"),
                  join(homedir(), "ops", "flair"),
                  ...(worktreeGit ? [worktreeGit.gitDir, worktreeGit.gitCommonDir] : []),
                  ...(agentCfg.codex?.extraDirs ?? []),
                ],
                taskTimeoutMs: agentCfg.taskTimeoutMs,
                watchdogTimeoutMs: agentCfg.codex?.watchdogTimeoutMs,
                flairUrl: agentCfg.flair?.url ?? process.env.FLAIR_URL,
                flairKeyPath: agentCfg.flair?.keyPath,
                systemPrompt: typeof agentCfg.systemPrompt === "string" ? agentCfg.systemPrompt : undefined,
                workspaceProvider,
                autoCommit,
                reviewTrigger: parseReviewTriggerConfig(agentCfg),
              });
            } else if (runtimeArg === "gemini") {
              const { runGeminiRuntime } = await import("../src/utils/gemini-runtime.js");
              const DEFAULT_GEMINI_SUFFIX =
                "Be concise. Output only your final answer or conclusion. No thinking narration, no \"I'll do X\", no step-by-step commentary.";
              await runGeminiRuntime({
                agentId: agentId!,
                workspace: agentWorkspace,
                mailDir: agentCfg.mailDir ?? join(homedir(), ".tps", "mail"),
                model: agentCfg.llm?.model,
                extraDirs: [join(homedir(), ".tps", "mail", agentId!), join(homedir(), "ops", "tps")],
                taskTimeoutMs: agentCfg.taskTimeoutMs,
                flairUrl: agentCfg.flair?.url ?? process.env.FLAIR_URL,
                flairKeyPath: agentCfg.flair?.keyPath,
                workspaceProvider,
                systemPromptSuffix: (agentCfg.gemini?.systemPromptSuffix as string | undefined) ?? DEFAULT_GEMINI_SUFFIX,
              });
            } else {
              const { runClaudeCodeRuntime } = await import("../src/utils/claude-code-runtime.js");
              await runClaudeCodeRuntime({
                agentId: agentId!,
                workspace: agentWorkspace,
                mailDir: agentCfg.mailDir ?? join(homedir(), ".tps", "mail"),
                model: agentCfg.llm?.model,
                allowedTools: ["Bash", "Read", "Write", "Edit"],
                extraDirs: [
                  join(homedir(), ".tps", "mail", agentId!),
                  join(homedir(), "ops", "tps"),
                  join(homedir(), "ops", "flair"),
                  ...((worktreeGitDir) => worktreeGitDir ? [worktreeGitDir] : [])(resolveWorktreeGitDir(agentWorkspace)),
                ],
                taskTimeoutMs: agentCfg.taskTimeoutMs,
                flairUrl: agentCfg.flair?.url ?? process.env.FLAIR_URL,
                flairKeyPath: agentCfg.flair?.keyPath,
                workspaceProvider,
              });
            }
            } finally {
              if (worktreeCreated) {
                const stopResult = onStop(agentId!, agentWorkspace);
                if (stopResult.changed) console.log(`[${agentId}] worktree removed: ${stopResult.reason}`);
              }
            }
          } else {
            await runAgent({
              action: "start",
              config: configPath,
              id: agentId,
              sandbox: !noSandbox,
              sandboxed,
              sandboxRequired: launchDecision.sandboxRequired,
              // Carry the runtime into the re-exec so the sandboxed child runs the
              // runtime runner (cli#363 slice B); undefined for the default path.
              runtime: attestedRuntime ? runtimeArg : undefined,
            });
          }
        } else {
          await runAgent({ action: "health", config: configPath, id: agentId });
        }
      }
      break;
    }

    case "auth": {
      const action = rest[0] as "login" | "status" | "revoke" | "refresh" | undefined;
      if (!action || !["login", "status", "revoke", "refresh"].includes(action)) {
        console.error("Usage:\n  tps auth login <provider>\n  tps auth status\n  tps auth revoke <provider>\n  tps auth refresh <provider>");
        process.exit(1);
      }
      const { runAuth } = await import("../src/commands/auth.js");
      await runAuth({ action, provider: rest[1] });
      break;
    }

    case "office": {
      const action = rest[0] as "start" | "stop" | "list" | "status" | "relay" | "exec" | "join" | "revoke" | "sync" | "connect" | "kill" | "setup" | "health" | undefined;
      const validActions = ["start", "stop", "list", "status", "relay", "exec", "join", "revoke", "sync", "connect", "kill", "setup", "health"];
      // Backward compatibility: `tps office <agent>` maps to `start <agent>`.
      const isLegacy = action && !validActions.includes(action);
      if ((!action && !isLegacy) || (!isLegacy && !validActions.includes(action!))) {
        console.error(
          "Usage:\n  tps office start <agent>\n  tps office stop <agent>\n  tps office list\n  tps office status [--all] [--no-color]\n                                    Flair office board; a fresh waiting activity leads with its own mark\n  tps office status <agent>\n  tps office exec <agent> -- <command...>\n  tps office join <name> <join-token>\n  tps office revoke <name>\n  tps office sync <name>\n  tps office connect <name>\n  tps office setup <agent> [--dry-run]\n  tps office kill"
        );
        process.exit(1);
      }

      // `tps office health` — continuous monitor
      if (action === "health") {
        const { runOfficeHealth } = await import("../src/commands/office-health.js");
        const healthInterval = process.argv.find((a: string) => a.startsWith("--interval="))?.split("=")[1];
        await runOfficeHealth({
          flairUrl: process.env.FLAIR_URL,
          viewerId: requireLocalAgentId("office health viewer id", cli.flags.agent ?? cli.flags.id ?? rest[1]),
          interval: healthInterval ? Number(healthInterval) : 60,
          json: cli.flags.json as boolean | undefined,
          local: process.argv.includes("--local"),
          once: process.argv.includes("--once"),
        });
        break;
      }

      // `tps office status` with no agent = full Flair office view
      if (action === "status" && !rest[1]) {
        const { runOfficeStatus } = await import("../src/commands/office-status.js");
        await runOfficeStatus({
          flairUrl: process.env.FLAIR_URL,
          repo: process.env.TPS_REPO,
          json: cli.flags.json,
          noColor: cli.flags.color === false,
          all: Boolean(cli.flags.all),
        });
        break;
      }

      const { runOffice } = await import("../src/commands/office.js");
      if (isLegacy) {
        await runOffice({ action: "start", agent: rest[0] });
      } else if (action === "exec") {
        // Everything after "--" is the command
        const dashIdx = process.argv.indexOf("--");
        const execCmd = dashIdx >= 0 ? process.argv.slice(dashIdx + 1) : rest.slice(2);
        await runOffice({ action: "exec", agent: rest[1], command: execCmd });
      } else if (action === "join") {
        const joinToken = rest[2];
        if (!rest[1] || !joinToken) {
          console.error("Usage: tps office join <name> <join-token-url> [--tunnel-via <ssh-host>] [--port <n>] [--force] [--no-flair] [--force-reinstall-flair]");
          process.exit(1);
        }
        await runOffice({
          action: "join",
          agent: rest[1],
          joinToken,
          tunnelVia: cli.flags.tunnelVia as string | undefined,
          port: cli.flags.port as number | undefined,
          force: cli.flags.force as boolean,
          noFlair: cli.flags.noFlair as boolean,
          forceReinstallFlair: cli.flags.forceReinstallFlair as boolean,
        });
      } else if (action === "revoke") {
        if (!rest[1]) {
          console.error("Usage: tps office revoke <name> [--keep-units] [--purge-flair]");
          process.exit(1);
        }
        await runOffice({
          action: "revoke",
          agent: rest[1],
          keepUnits: cli.flags.keepUnits as boolean,
          purgeFlair: cli.flags.purgeFlair as boolean,
        });
      } else if (action === "setup") {
        const dryRun = process.argv.includes("--dry-run") || process.argv.includes("--dry");
        await runOffice({ action: "setup", agent: rest[1], dryRun });
      } else {
        const soundstageIdx = process.argv.indexOf("--soundstage");
        const isSoundstage = soundstageIdx >= 0 || cli.flags.soundstage;
        if (soundstageIdx >= 0) process.argv.splice(soundstageIdx, 1);

        await runOffice({ action: action!, agent: rest[1], manifest: cli.flags.manifest, soundstage: isSoundstage, json: cli.flags.json });
      }
      break;
    }
    case "context": {
      const action = rest[0] as "read" | "update" | "list" | undefined;
      const workstream = rest[1];
      if (!action || !["read", "update", "list"].includes(action)) {
        console.error(
          "Usage:\n  tps context read <workstream>\n  tps context update <workstream> --summary \"...\"\n  tps context list"
        );
        process.exit(1);
      }
      const { runContext } = await import("../src/commands/context.js");
      runContext({
        action,
        workstream,
        summary: cli.flags.summary,
        json: cli.flags.json,
      });
      break;
    }
    case "mail": {
      const action = rest[0] as "send" | "check" | "list" | "stats" | "log" | "read" | "watch" | "search" | "relay" | "topic" | "subscribe" | "unsubscribe" | "publish" | "ack" | "nack" | "gc" | undefined;
      const validMailActions = ["send", "check", "list", "stats", "log", "read", "watch", "search", "relay", "topic", "subscribe", "unsubscribe", "publish", "ack", "nack", "gc"];
      if (!action || !validMailActions.includes(action)) {
        console.log(
          "Usage:\n  tps mail send <agent> <message>   Send signed mail to a local or remote agent\n  tps mail send <agent> --stdin [--reply-to <messageId>] [--message-id <id>] [--ack-timeout <ms>]\n                                    Read the body from stdin; --reply-to threads it to a signed messageId.\n                                    Every send is signed with the sender's key (~/.flair/keys/<id>.key and/or\n                                    ~/.tps/identity/<id>.key; two different keys are refused); with no usable key\n                                    it fails and writes nothing. TPS_INBOUND_CHAIN_JSON with 16 or more entries\n                                    is refused before signing (the envelope would exceed the 16-hop maximum).\n                                    --message-id <id> signs with that envelope id; a\n                                    re-send with the same id re-sends the stored signed envelope (same id,\n                                    timestamp and payload) only when it still verifies with the sender's\n                                    current key and both the inbound delegation chain and --reply-to\n                                    match; an EXISTING stored entry that fails those checks is refused\n                                    by name and nothing is sent; a stored entry that is missing is\n                                    signed again under that id and sent, and one older than 7 days is\n                                    signed again when it can be cleared, otherwise the re-send is\n                                    refused; while the first copy is still in the branch's inbox, a\n                                    re-send with the same id adds no second copy, and if the branch's\n                                    inbox still holds a different payload under that id, it refuses this\n                                    one as a same-id conflict; a remote send without the flag stores its\n                                    generated id's envelope too, for the retry the unconfirmed message\n                                    prints;\n                                    --ack-timeout <ms> (or\n                                    TPS_MAIL_ACK_TIMEOUT_MS) bounds the wait for the remote branch's ACK\n                                    (default 30000); a missing ACK, or a connection the branch closes\n                                    before the ACK, exits 75 as delivery unconfirmed (the message may\n                                    still have arrived); --json prints delivery metadata, never the body\n  tps mail check [agent]             Read available messages (leases processing)\n  tps mail ack <id> [--agent <id>]   Mark a message as done\n  tps mail nack <id> --reason <txt> [--agent <id>]  Mark a message as failed\n  tps mail gc [--agent <id>]         Garbage collect done/expired mail\n  tps mail watch [agent]             Watch inbox, non-consuming [--exec cmd args] [--daemon install|uninstall|status]\n                                    --exec hook: presented ONLY records that verify (verified body on stdin; the four\n                                    TPS_MAIL_ID/FROM/TO/TIMESTAMP vars the watcher sets for the hook come from verified fields);\n                                    unverifiable records are skipped and logged.\n  tps mail list [agent]              List all messages (read + unread)\n  tps mail read <agent> <id>         Show a specific message by ID (prefix ok)\n  tps mail search <query>            Search mail history using full-text search\n  tps mail log [agent]               Show audit log [--since YYYY-MM-DD] [--limit N]\n  tps mail relay [start|stop|status] Mail relay daemon\n  tps mail topic create <name>       Create a topic [--desc \"...\"]\n  tps mail topic list                List all topics\n  tps mail subscribe <topic>         Subscribe to a topic [--id <agentId>] [--from-beginning]\n  tps mail unsubscribe <topic>       Unsubscribe from a topic [--id <agentId>]\n  tps mail publish <topic> <message> Publish to a topic [--from <agentId>]"
        );
        process.exit(1);
      }

      if ((action === "ack" || action === "nack") && rest.length > 2) {
        console.error(`Unexpected argument: ${rest[2]}`);
        console.error(`Usage: tps mail ${action} <id>${action === "nack" ? " --reason <text>" : ""} [--agent <id>]`);
        process.exit(1);
      }

      if (action === "gc" && rest.length > 1) {
        console.error(`Unexpected argument: ${rest[1]}`);
        console.error("Usage: tps mail gc [--agent <id>]");
        process.exit(1);
      }

      if (action === "ack" || action === "nack" || action === "gc") {
        const hasEmptyAgent = process.argv.some((arg, index) => {
          if (arg === "--agent=") return true;
          if (arg !== "--agent") return false;
          const next = process.argv[index + 1];
          return next === undefined || next === "" || next.startsWith("-");
        });
        if (hasEmptyAgent) {
          console.error("--agent requires a value");
          process.exit(1);
        }
      }

      const { runMail } = await import("../src/commands/mail.js");

      if (action === "topic") {
        await runMail({
          action: "topic",
          topicAction: rest[1], // create | list
          agent: rest[2],       // topic name for create
          desc: getFlag("desc"),
          json: cli.flags.json,
        });
      } else if (action === "subscribe") {
        await runMail({
          action: "subscribe",
          agent: rest[1], // topic name
          from: getFlag("id"),
          fromBeginning: process.argv.includes("--from-beginning"),
          json: cli.flags.json,
        });
      } else if (action === "unsubscribe") {
        await runMail({
          action: "unsubscribe",
          agent: rest[1], // topic name
          from: getFlag("id"),
          json: cli.flags.json,
        });
      } else if (action === "publish") {
        await runMail({
          action: "publish",
          agent: rest[1], // topic name
          message: rest.slice(2).join(" "),
          from: getFlag("from"),
          json: cli.flags.json,
        });
      } else {
        await runMail({
          action,
          agent: action === "ack" || action === "nack" || action === "gc" ? getFlag("agent") : rest[1],
          message: action === "relay" ? rest[2] : (action === "send" ? rest.slice(2).join(" ") : (action === "ack" || action === "nack" ? rest[1] : undefined)),
          messageId: action === "read" ? rest[2] : undefined,
          json: cli.flags.json,
          count: cli.flags.count,
          since: cli.flags.since,
          limit: cli.flags.limit ? Number(cli.flags.limit) : undefined,
          reason: getFlag("reason"),
          type: getFlag("type") as any,
          retryAfter: getFlag("retry-after"),
          maxAge: getFlag("max-age"),
          pr: getFlag("pr") ? Number(getFlag("pr")) : undefined,
          status: getFlag("status") as any,
          // mail watch flags
          hook: action === "watch" ? (() => {
            const idx = process.argv.indexOf("--exec");
            if (idx < 0) return undefined;
            return process.argv.slice(idx + 1);
          })() : undefined,
          interval: cli.flags.interval ? Number(cli.flags.interval) : undefined,
          daemon: cli.flags.daemon as string | undefined,
          // Task envelope flags
          task: cli.flags.task as string | undefined,
          taskId: cli.flags.taskId as string | undefined,
          title: cli.flags.title as string | undefined,
          spec: cli.flags.spec as string | undefined,
          branch: typeof cli.flags.branch === "string" ? cli.flags.branch : undefined,
          priority: cli.flags.priority as string | undefined,
          output: cli.flags.output as string | undefined,
          taskContext: cli.flags.taskContext as string | undefined,
          // cli#429: stdin body / reply-to threading (send only); `unsigned` is
          // passed through only so `mail send` refuses it by name.
          stdin: action === "send" ? Boolean(cli.flags.stdin) : undefined,
          ackTimeout: action === "send" ? getFlagWithRequiredValue("ack-timeout") : undefined,
          replyTo: action === "send" ? getFlag("reply-to") : undefined,
          sendMessageId: action === "send" ? getFlag("message-id") : undefined,
          unsigned: action === "send" ? Boolean(cli.flags.unsigned) : undefined,
        });
      }
      break;
    }
    case "identity": {
      const action = rest[0] as "init" | "show" | "register" | "list" | "revoke" | "verify" | undefined;
      if (!action || !["init", "show", "register", "list", "revoke", "verify"].includes(action)) {
        console.error(
          "Usage:\n  tps identity init [--expires-in 90d]\n  tps identity show\n  tps identity register <branch> [--expires-in 90d] [--trust standard]\n  tps identity list\n  tps identity revoke <branch> --reason \"...\"\n  tps identity verify <branch>"
        );
        process.exit(1);
      }
      const { runIdentity } = await import("../src/commands/identity.js");
      await runIdentity({
        action,
        branch: rest[1],
        reason: cli.flags.reason,
        json: cli.flags.json,
        expiresIn: cli.flags.expiresIn,
        trust: cli.flags.trust as any,
        pubkey: cli.flags.pubkey,
        encPubkey: cli.flags.encPubkey,
      });
      break;
    }
    case "secrets-guard": {
      const { runSecretsGuard } = await import("../src/commands/secrets-guard.js");

      const mode = helpArgs.guardMode;

      // --check mode: read stdin, print match count
      if (mode.check) {
        // Collect stdin
        let data = "";
        process.stdin.setEncoding("utf-8");
        for await (const chunk of process.stdin) {
          data += chunk;
        }
        await runSecretsGuard({ action: "check", stdinText: data });
        break;
      }

      // Guard mode: wrap a command
      const cmd = rest[0];
      if (!cmd) {
        console.error([
          "Usage:",
          "  tps secrets-guard <cmd> [args...]       Wrap a command through the leak guard",
          "  tps secrets-guard --check                Read stdin, print match count (dry-run)",
        ].join("\n"));
        process.exit(1);
      }

      await runSecretsGuard({
        action: "guard",
        cmd,
        args: rest.slice(1),
        noGuard: mode.noGuard,
      });
      break;
    }
    case "secrets": {
      const action = rest[0];
      const allowedActions = [
        "set", "list", "remove",
        "show", "emit", "register", "unregister", "adopt", "verify", "scan",
        "rotate-github-pat", "list-github-pats",
        "audit",
      ];
      if (!action || !allowedActions.includes(action)) {
        console.error([
          "Usage:",
          "  tps secrets set <KEY>=<VALUE>",
          "  tps secrets list [--json]",
          "  tps secrets remove <KEY>",
          "  tps secrets show <name> [--json]",
          "  tps secrets emit <name>",
          "  tps secrets register <name> --path <p> [--cred-type <t>] [--owner <o>] [--scope <s>] [--expires <iso>] [--sensitivity <level>]",
          "  tps secrets unregister <name>",
          "  tps secrets adopt [--apply] [--non-interactive] [--secrets-dir <dir>] [--identity-dir <dir>] [--flair-keys-dir <dir>]",
          "  tps secrets adopt <path-or-name>  (single candidate)",
          "  tps secrets verify [--scope <s>] [--cred-type <t>] [--fix] [--fail-on-drift] [--json]",
          "  tps secrets scan [--root <path>] [--json]",
          "  tps secrets rotate-github-pat <agent>     (reads token from stdin/pipe; never on argv)",
          "  tps secrets list-github-pats              (probes all PATs + keyring entries)",
          "  tps secrets audit tail [-n <count>]       Show last N audit log entries",
          "  tps secrets audit grep <pattern>           Filter audit log by op or name",
          "  tps secrets audit stats [--window <d>] [--json]   Audit log statistics",
        ].join("\n"));
        process.exit(1);
      }
      // GitHub PAT helpers (ops-njgl)
      if (action === "rotate-github-pat") {
        const agent = rest[1];
        if (!agent) {
          console.error("Usage: tps secrets rotate-github-pat <agent>");
          process.exit(1);
        }
        const { runRotateGithubPat } = await import("../src/commands/pat-rotate.js");
        await runRotateGithubPat(agent);
        break;
      }
      if (action === "list-github-pats") {
        const { runListGithubPats } = await import("../src/commands/pat-rotate.js");
        await runListGithubPats({ json: cli.flags.json });
        break;
      }
      // Audit log commands (read-only — these do NOT write to audit log themselves)
      if (action === "audit") {
        const { runSecrets } = await import("../src/commands/secrets.js");
        const subAction = rest[1];
        await runSecrets({
          action: "audit",
          auditSubAction: subAction,
          auditLimit: cli.flags.n !== undefined ? parseInt(String(cli.flags.n), 10) : 50,
          auditPattern: rest[2],
          auditWindow: (cli.flags as any).window as string | undefined,
          json: cli.flags.json as boolean,
        });
        break;
      }

      // Cred substrate commands (ops-568p)
      if (
        action === "show" || action === "emit" ||
        action === "register" || action === "unregister" ||
        action === "adopt" || action === "verify" ||
        action === "scan"
      ) {
        const { runSecrets } = await import("../src/commands/secrets.js");

        // Detect adopt-single: `tps secrets adopt <path-or-name>` with a positional arg
        const effectiveAction = (action === "adopt" && rest[1])
          ? "adopt-single"
          : action;

        await runSecrets({
          action: effectiveAction as any,
          key: rest[1],
          owner: cli.flags.owner as string | undefined,
          scope: cli.flags.scope as string | undefined,
          type: cli.flags.credType as string | undefined,
          staleOnly: (cli.flags as any).staleOnly as boolean | undefined,
          expiresWithin: cli.flags.expiresWithin as string | undefined,
          registerPath: cli.flags.path as string | undefined,
          registerType: cli.flags.credType as string | undefined,
          registerOwner: cli.flags.owner as string | undefined,
          registerScope: cli.flags.scope as string | undefined,
          registerExpires: cli.flags.expires as string | undefined,
          registerSensitivity: cli.flags.sensitivity as string | undefined,
          adoptApply: cli.flags.apply as boolean,
          adoptNonInteractive: (cli.flags as any).nonInteractive as boolean | undefined,
          adoptSecretsDir: (cli.flags as any).secretsDir as string | undefined,
          adoptIdentityDir: (cli.flags as any).identityDir as string | undefined,
          adoptFlairKeysDir: (cli.flags as any).flairKeysDir as string | undefined,
          verifyFix: cli.flags.fix as boolean,
          failOnDrift: (cli.flags as any).failOnDrift as boolean | undefined,
          scanRoot: (cli.flags as any).root as string | undefined,
          json: cli.flags.json as boolean,
        });
        break;
      }
      // Vault secrets (existing: set / list / remove)
      const { runSecrets } = await import("../src/commands/secrets.js");
      let key: string | undefined;
      let value: string | undefined;
      if (action === "set") {
        const parts = rest[1]?.split("=");
        key = parts?.[0];
        value = parts?.slice(1).join("=");
      } else {
        key = rest[1];
      }
      await runSecrets({ action: action as "set" | "list" | "remove", key, value, json: cli.flags.json });
      break;
    }
    case "backup": {
      const subCmd = rest[0];
      if (subCmd === "keys") {
        const { runBackupSecrets } = await import("../src/commands/backup.js");
        await runBackupSecrets();
      } else {
        const { runBackup } = await import("../src/commands/backup.js");
        await runBackup({ agentId: subCmd });
      }
      break;
    }
    case "restore": {
      const agentId = rest[0];
      const archivePath = cli.flags.from || rest[1];
      if (!agentId || !archivePath) {
        console.error("Usage: tps restore <agent-id> <archive> [--from <archive>] [--clone] [--overwrite] [--force]");
        process.exit(1);
      }
      const { runRestore } = await import("../src/commands/backup.js");
      await runRestore({
        agentId,
        archivePath,
        force: !!cli.flags.force,
        overwrite: !!cli.flags.overwrite,
        clone: !!cli.flags.clone,
        configPath: cli.flags.config,
      });
      break;
    }
    case "heartbeat": {
      const agentId = rest[0];
      if (!agentId) {
        console.error("Usage: tps heartbeat <agent-id>");
        process.exit(1);
      }
      const { runHeartbeat } = await import("../src/commands/status.js");
      await runHeartbeat({
        agentId,
        configPath: cli.flags.config,
        status: (cli.flags.statusOverride as any) || undefined,
        nonono: !!(cli.flags.nonono || cli.flags.quietNonoCheck),
        profile: "tps-status",
      });
      break;
    }
    case "stats": {
      const { runStats } = await import("../src/commands/stats.js");
      runStats({
        today: !!cli.flags.today,
        agent: (cli.flags.agent as string) || undefined,
        costs: !!cli.flags.costs,
      });
      break;
    }
    case "status": {
      const agentId = rest[0];
      const { runStatus } = await import("../src/commands/status.js");
      await runStatus({
        agentId,
        autoPrune: !!cli.flags.autoPrune,
        prune: !!cli.flags.prune,
        json: !!cli.flags.json,
        staleMinutes: cli.flags.staleMinutes ? Number(cli.flags.staleMinutes) : undefined,
        offlineHours: cli.flags.offlineHours ? Number(cli.flags.offlineHours) : undefined,
        cost: !!cli.flags.cost,
        shared: !!cli.flags.shared,
      });
      break;
    }
    case "facts": {
      const { runFacts } = await import("../src/commands/facts.js");

      // Build args from meow flags
      const validActions = [
        "list", "show", "get", "verify", "register", "unregister",
        "init", "refresh", "schemas", "which",
      ];

      if (!rest[0] || !validActions.includes(rest[0])) {
        console.error([
          "Usage:",
          "  tps facts list [--scope <s>] [--json]",
          "  tps facts show <name> [--json]",
          "  tps facts get <name> [--no-verify] [--verify-preview] [--json]",
          "  tps facts verify [--scope <s>] [--fail-on-drift]",
          "  tps facts register <name> --command <cmd> --args <json-array> --cred-type <t> [--schedule <ttl>] [--scope <s>] --reason <text>",
          "  tps facts unregister <name>",
          "  tps facts init [--strict] [--json]",
          "  tps facts refresh [--strict] [--json]",
          "  tps facts schemas [--json]",
          "  tps facts which <name> [--json]",
        ].join("\n"));
        process.exit(1);
      }

      // Build args from meow flags
      const action = rest[0];
      const argsObj: Record<string, unknown> = { action };

      if (cli.flags.json) argsObj.json = true;
      if (cli.flags.scope) argsObj.scope = cli.flags.scope as string;
      if (cli.flags.name) argsObj.name = cli.flags.name as string;
      if (cli.flags.credType) argsObj.type = cli.flags.credType as string;
      if (cli.flags.schedule) argsObj.ttl = cli.flags.schedule as string;
      if (cli.flags.reason) argsObj.rationale = cli.flags.reason as string;
      // --command and --args are passed positionally via rest
      if (rest[1]) argsObj.name = rest[1]; // positional name comes after action

      if (action === "register") {
        // Parse --command and --args from CLI
        const cmdIdx = process.argv.indexOf("--command");
        if (cmdIdx !== -1 && process.argv[cmdIdx + 1]) {
          argsObj.command = process.argv[cmdIdx + 1];
        }
        const argsArgIdx = process.argv.indexOf("--args");
        if (argsArgIdx !== -1 && process.argv[argsArgIdx + 1]) {
          try {
            const parsed = JSON.parse(process.argv[argsArgIdx + 1]);
            if (Array.isArray(parsed)) argsObj.parsedArgs = parsed;
          } catch {
            console.error("--args must be a JSON array, e.g. --args '[\"a\",\"b\"]'");
            process.exit(1);
          }
        }
        argsObj.name = rest[1] as string | undefined;
      } else if (action === "get") {
        if (process.argv.includes("--no-verify")) argsObj.noVerify = true;
        if (process.argv.includes("--verify-preview")) argsObj.verifyPreview = true;
        argsObj.name = rest[1] as string | undefined;
      } else if (action === "verify") {
        if (process.argv.includes("--fail-on-drift")) argsObj.failOnDrift = true;
      }

      await runFacts(argsObj as any);
      break;
    }
    case "gal": {
      const action = rest[0] as "list" | "set" | "remove" | "sync" | undefined;
      const valid = ["list", "set", "remove", "sync"];
      if (!action || !valid.includes(action)) {
        console.log(
          "Usage:\n  tps gal list                      List all GAL entries\n  tps gal set <agentId> <branchId>  Map agent name → branch ID\n  tps gal remove <agentId>          Remove a GAL entry\n  tps gal sync                      Seed GAL from branch-office registrations"
        );
        process.exit(1);
      }
      const { runGal } = await import("../src/commands/gal.js");
      runGal({
        action,
        agentId: rest[1],
        branchId: rest[2],
        json: !!cli.flags.json,
      });
      break;
    }

    case "branch": {
      const action = rest[0] as "init" | "start" | "stop" | "status" | "log" | undefined;
      const valid = ["init", "start", "stop", "status", "log"];
      if (!action || !valid.includes(action)) {
        console.error("Usage:\n  tps branch init [--listen <port>] [--host <hostname>] [--transport ws|tcp] [--agent <id>]\n  tps branch start\n  tps branch stop\n  tps branch status\n  tps branch log [--lines N] [--follow]");
        process.exit(1);
      }
      const { runBranch } = await import("../src/commands/branch.js");
      await runBranch({
        action,
        port: typeof cli.flags.listen === "number" ? Number(cli.flags.listen) : undefined,
        host: cli.flags.host,
        transport: cli.flags.transport === "tcp" ? "tcp" : cli.flags.transport === "ws" ? "ws" : undefined,
        agent: cli.flags.agent,
        force: cli.flags.force,
        lines: typeof cli.flags.lines === "number" ? Number(cli.flags.lines) : undefined,
        follow: !!cli.flags.follow,
      });
      break;
    }
    case "git": {
      const action = rest[0];
      if (action === "worktree") {
        const agent = rest[1];
        const repoPath = rest[2];
        const branchName = rest[3];
        if (!agent || !repoPath) {
          console.error("Usage: tps git worktree <agent> <repo-path> [branch-name]");
          process.exit(1);
        }
        const { runGit } = await import("../src/commands/git.js");
        await runGit({ action, agent, repoPath, branchName });
      } else {
        console.error("Unknown git action. Supported: worktree");
        process.exit(1);
      }
      break;
    }
    case "service": {
      const action = rest[0] as "register" | "list" | "remove" | undefined;
      if (!action || !["register", "list", "remove"].includes(action)) {
        console.error("Usage:\n  tps service register <name> <url> [--port <local-port>] [--desc <text>]\n  tps service list [--json]\n  tps service remove <name>");
        process.exit(1);
      }
      const { runService } = await import("../src/commands/service.js");
      await runService({
        action,
        name: action === "register" ? rest[1] : rest[1],
        url: action === "register" ? rest[2] : undefined,
        port: cli.flags.port ? Number(cli.flags.port) : undefined,
        desc: cli.flags.desc as string | undefined,
        json: cli.flags.json as boolean | undefined,
      });
      break;
    }

    case "memory": {
      const governanceActions = ["review", "approve", "reject", "archive", "unarchive", "purge", "list", "show", "search"];
      if (governanceActions.includes(rest[0] ?? "")) {
        const { runMemory } = await import("../src/commands/memory.js");
        const action = rest[0] as import("../src/commands/memory.js").MemoryArgs["action"];
        const targetsAgent = ["review", "list", "search"].includes(action);
        await runMemory({
          action,
          agentId: targetsAgent ? rest[1] : undefined,
          memoryId: targetsAgent ? undefined : rest[1],
          query: action === "search" ? rest.slice(2).join(" ") : undefined,
          durability: getFlag("durability"),
          limit: getFlag("limit") ? Number(getFlag("limit")) : undefined,
          includeArchived: process.argv.includes("--include-archived"),
          flairUrl: getFlag("flair-url") ?? process.env.FLAIR_URL,
          json: cli.flags.json,
        });
        break;
      }
      const action = rest[0] as "reflect" | "consolidate" | undefined;
      if (!action || !["reflect", "consolidate"].includes(action)) {
        console.error(USAGE.memory);
        process.exit(1);
      }

      const agentId = rest[1];
      if (!agentId) { console.error(`Usage: tps memory ${action} <agentId>`); process.exit(1); }

      const { runMemoryLearn } = await import("../src/commands/memory-learn.js");
      await runMemoryLearn({
        action,
        agentId,
        scope: getFlag("scope"),
        since: getFlag("since"),
        focus: getFlag("focus"),
        tag: getFlag("tag"),
        olderThan: getFlag("older-than"),
        durabilityScope: getFlag("scope"),
        limit: getFlag("limit") ? parseInt(getFlag("limit")!, 10) : undefined,
        flairUrl: getFlag("flair-url") ?? process.env.FLAIR_URL,
        json: cli.flags.json,
      });
      break;
    }

    case "proxy": {
      const subAction = rest[0] as "start" | "stop" | "status" | undefined;
      if (!subAction || !["start", "stop", "status"].includes(subAction)) {
        console.error("Usage:\n  tps proxy start [--port 6459]\n  tps proxy stop\n  tps proxy status");
        process.exit(1);
      }

      const { startProxyDaemon, proxyStatus } = await import("../src/utils/llm-proxy.js");
      const portIdx = process.argv.indexOf("--port");
      const port = portIdx >= 0 ? parseInt(process.argv[portIdx + 1], 10) : undefined;

      if (subAction === "start") {
        startProxyDaemon(port);
      } else if (subAction === "stop") {
        const { readFileSync, rmSync, existsSync } = await import("node:fs");
        const { homedir } = await import("node:os");
        const { join } = await import("node:path");
        const pidPath = join(homedir(), ".tps", "run", "llm-proxy.pid");
        if (!existsSync(pidPath)) {
          console.log("Proxy is not running.");
          break;
        }
        const pid = parseInt(readFileSync(pidPath, "utf-8").trim(), 10);
        try {
          process.kill(pid, "SIGTERM");
          rmSync(pidPath, { force: true });
          console.log(`Proxy (pid ${pid}) stopped.`);
        } catch {
          rmSync(pidPath, { force: true });
          console.log("Proxy was not running (stale pid cleaned up).");
        }
      } else if (subAction === "status") {
        const st = proxyStatus();
        if (st.running) {
          console.log(`Proxy running: pid=${st.pid}, port=${st.port}`);
        } else {
          console.log("Proxy is not running.");
        }
      }
      break;
    }

    case "bridge": {
      const action = rest[0] as "start" | "stop" | "status" | undefined;
      if (!action || !["start", "stop", "status"].includes(action)) {
        console.error(
          "Usage:\n" +
          "  tps bridge start [--port 7891] [--openclaw-url <url>] [--bridge-agent-id openclaw-bridge] [--default-agent <id>]\n" +
          "  tps bridge start --adapter discord [--discord-token <token>] [--discord-token-file <path>] [--discord-channel <id>] [--webhook-url <url>]\n" +
          "  tps bridge stop\n" +
          "  tps bridge status [--json]"
        );
        process.exit(1);
      }

      const { runBridge } = await import("../src/commands/bridge.js");
      await runBridge({
        action,
        adapter: getFlag("adapter") as "openclaw" | "discord" | "stdio" | undefined,
        port: getFlag("port") ? parseInt(getFlag("port")!, 10) : undefined,
        openClawUrl: getFlag("openclaw-url") ?? process.env.OPENCLAW_MESSAGE_URL,
        discordToken: getFlag("discord-token") ?? process.env.DISCORD_BOT_TOKEN,
        discordTokenFile: getFlag("discord-token-file"),
        discordChannel: getFlag("discord-channel") ?? process.env.DISCORD_CHANNEL_ID,
        discordWebhookUrl: getFlag("webhook-url"),
        bridgeAgentId: getFlag("bridge-agent-id"),
        defaultAgentId: getFlag("default-agent"),
        mailDir: getFlag("mail-dir"),
        botUserId: getFlag("bot-user-id"),
        requireMention: getFlag("require-mention") !== "false",
        discordPollMs: getFlag("discord-poll-ms") ? parseInt(getFlag("discord-poll-ms")!, 10) : undefined,
        discordContextPrompt: getFlag("discord-prompt"),
        json: cli.flags.json,
      });
      if (action === "start") await new Promise<void>(() => {});
      break;
    }

    case "skill": {
      const action = rest[0] as "list" | "register" | "scan" | "revoke" | "show" | "add-pack" | undefined;
      const validSkillActions = ["list", "register", "scan", "revoke", "show", "add-pack"];
      if (!action || !validSkillActions.includes(action)) {
        console.error(
          "Usage:\n" +
          "  tps skill list --agent <id>                                    List skills assigned to an agent\n" +
          "  tps skill register <source> --name <n> --version <hash> --agent <id> [--priority standard]\n" +
          "  tps skill scan <file>                                          Static analysis of skill content\n" +
          "  tps skill revoke <name> --agent <id>                           Remove skill assignment\n" +
          "  tps skill show <name> --agent <id>                             Show skill details\n" +
          "  tps skill add-pack <npm-package> --agent <id>                  Bulk-import npm-shipped skill pack"
        );
        process.exit(1);
      }

      const { runSkill, skillNameFromCli } = await import("../src/commands/skill.js");
      await runSkill({
        action: action === "add-pack" ? "addPack" : action,
        agent: getFlag("agent"),
        name: skillNameFromCli(action, rest, getFlag("name")),
        version: getFlag("version"),
        source: action === "register" ? rest[1] : (action === "add-pack" ? rest[1] : undefined),
        file: action === "scan" ? rest[1] : (action === "register" ? rest[1] : undefined),
        priority: getFlag("priority"),
        json: cli.flags.json,
        flairUrl: getFlag("flair-url") ?? process.env.FLAIR_URL,
        includeRules: getFlag("include-rules"),
        ruleNameFormat: getFlag("rule-name-format"),
        registry: getFlag("registry"),
      });
      break;
    }

    case "flair": {
      const action = rest[0];
      const validActions = [
        "install", "uninstall", "start", "stop", "restart", "status", "logs", "health", "sync",
        // Config actions (ops-wn6g)
        "set-hub", "clear-hub", "show", "probe",
      ];
      if (!action || !validActions.includes(action)) {
        console.error(
          "Usage:\n" +
          "  tps flair install [--flair-dir ~/ops/flair] [--dev]\n" +
          "  tps flair uninstall\n" +
          "  tps flair start|stop|restart\n" +
          "  tps flair status\n" +
          "  tps flair logs\n" +
          "  tps flair health [--agent <id>] [--flair-url <url>] [--verbose]\n" +
          "  tps flair sync [--once] [--interval <seconds>] [--dry-run]\n" +
          "  tps flair set-hub <url> [--auth-mode admin-pass-file --auth-path <path>] [--port <n>]\n" +
          "  tps flair clear-hub\n" +
          "  tps flair show [--json]\n" +
          "  tps flair probe [--json]"
        );
        process.exit(1);
      }
      if (action === "health") {
        const { runFlairHealth } = await import("../src/commands/flair-health.js");
        await runFlairHealth({
          agentId: (cli.flags.agent as string | undefined) ?? (cli.flags.id as string | undefined),
          flairUrl: cli.flags["flair-url"] as string | undefined,
          flairKeyPath: cli.flags["flair-key"] as string | undefined,
          verbose: Boolean(cli.flags.verbose),
        });
        break;
      }
      if (action === "sync") {
        const { runFlairSync } = await import("../src/commands/flair-sync.js");
        const hasInterval = process.argv.includes("--interval");
        const intervalVal = hasInterval ? (cli.flags.interval ? Number(cli.flags.interval) : 300) : undefined;
        await runFlairSync({
          once: !hasInterval || process.argv.includes("--once"),
          interval: intervalVal,
          dryRun: Boolean(cli.flags.dryRun),
          verbose: Boolean(cli.flags.verbose),
        });
        break;
      }
      const { flairCommand } = await import("../src/commands/flair.js");
      await flairCommand(action, {
        flairDir: process.argv.includes("--flair-dir")
          ? process.argv[process.argv.indexOf("--flair-dir") + 1]
          : undefined,
        dev: process.argv.includes("--dev"),
        // set-hub: first positional after action is the URL.
        hub: action === "set-hub" ? rest[1] : undefined,
        authMode: process.argv.includes("--auth-mode")
          ? process.argv[process.argv.indexOf("--auth-mode") + 1]
          : undefined,
        authPath: process.argv.includes("--auth-path")
          ? process.argv[process.argv.indexOf("--auth-path") + 1]
          : undefined,
        port: typeof cli.flags.port === "number" ? Number(cli.flags.port) : undefined,
        json: Boolean(cli.flags.json),
      });
      break;
    }

    case "tui":
    case "ui": {
      const tuiAgentId = requireLocalAgentId("TUI agent id", cli.flags.agent ?? cli.flags.id ?? rest[0]);
      const { TuiApp } = await import("../src/commands/tui.js");
      const { render } = await import("ink");
      const React = (await import("react")).default;
      const { join: tuiJoin } = await import("node:path");
      const { homedir: tuiHomedir } = await import("node:os");
      const tuiMailDir = (cli.flags["mail-dir"] as string | undefined) ?? tuiJoin(tuiHomedir(), ".tps", "mail");
      const tuiRepoRaw = (cli.flags.repo as string | undefined) ?? "tpsdev-ai/cli";
      const tuiRepo = /^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(tuiRepoRaw) ? tuiRepoRaw : "tpsdev-ai/cli";
      if (tuiRepo !== tuiRepoRaw) console.warn(`[tui] Invalid --repo value ignored: ${tuiRepoRaw}`);
      render(React.createElement(TuiApp, { mailDir: tuiMailDir, agentId: tuiAgentId, repo: tuiRepo }));
      break;
    }

    case "pulse": {
      const { runPulse } = await import("../src/commands/pulse.js");
      await runPulse({
        action: (rest[0] as "start" | "status" | "list" | undefined) ?? "start",
        dryRun: Boolean(cli.flags["dry-run"]),
        interval: cli.flags.interval ? Number(cli.flags.interval) : undefined,
        json: Boolean(cli.flags.json),
        repo: cli.flags.repo as string | undefined,
      });
      break;
    }

    default:
      cli.showHelp();
  }
}

main()
  .then(() => {
    // Exit with the status the command set (cli#740). A command reports a
    // failure by setting process.exitCode and returning; exiting 0 here would
    // replace it, so scripts and CI would read success.
    process.exit(typeof process.exitCode === "number" ? process.exitCode : 0);
  })
  .catch((err) => {
    // A command that already printed its failures marks the error so its
    // lines are not repeated here.
    if (err?.reported !== true) {
      console.error(err?.name === "WorktreeLifecycleError" ? `${err.name}: ${err.message}` : err?.message || err);
    }
    process.exit(1);
  });
