// The npm guard's refusal text (cli#948 design v2 item 7): fixed wording, the
// redacted command, and arguments sanitized byte by byte.

export const SUPPORTED_INSTALL_PATH = "scripts/npm-ci-tracked-lock.sh";

const CREDENTIAL_FLAGS = ["otp", "password", "_auth", "_authToken", "_password"];

// One or two leading dashes, then the flag name before any `=`.
function credentialFlag(arg) {
  const match = /^(--?)([^=]*)(?:=|$)/.exec(arg);
  if (!match) return false;
  const name = match[2];
  return name.length >= 2 && CREDENTIAL_FLAGS.some((flag) => flag.startsWith(name));
}

// Drop everything up to the last `@` of every URL authority in an argument
// (whitespace and control bytes included). A flag carrying one or two leading
// dashes whose name is a prefix of at least two characters of `otp`,
// `password`, `_auth`, `_authToken` or `_password` is a credential flag: npm
// accepts one or two dashes and unambiguous prefixes of those names. With `=`
// the flag's value becomes `[REDACTED]`; in the separate form the next
// argument becomes `[REDACTED]` (a credential flag as the last argument
// consumes nothing). A short ambiguous prefix is over-redacted on purpose:
// the direction is fail-closed and this text is refusal diagnostics only. An
// npm credential key (`_authToken`, `_auth` or `_password`, with or without a
// scope prefix such as `//registry.npmjs.org/:`) is matched with no left
// anchor at the end of the argument or immediately before `=`: everything
// after `=` becomes `[REDACTED]`; when the key ends the argument, the next
// argument becomes `[REDACTED]`, so a word merely ending in a key also loses
// its neighbour (fail-closed). A bare secret given as a positional argument
// cannot be recognised, so this text is not a safe echo of arbitrary secrets.
export function redactArgs(argv) {
  const redacted = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i]);
    if (credentialFlag(arg)) {
      const equals = arg.indexOf("=");
      if (equals !== -1) {
        redacted.push(`${arg.slice(0, equals + 1)}[REDACTED]`);
        continue;
      }
      redacted.push(arg);
      if (i + 1 < argv.length) {
        redacted.push("[REDACTED]");
        i += 1;
      }
      continue;
    }
    let cleaned = arg.replace(
      /([A-Za-z][A-Za-z0-9+.-]*:\/\/)(?:(?![A-Za-z][A-Za-z0-9+.-]*:\/\/)[^/?#])*/g,
      (match, scheme) => {
        const at = match.lastIndexOf("@");
        return at === -1 ? match : scheme + match.slice(at + 1);
      },
    );
    const key = /(_authToken|_auth|_password)(=|$)/.exec(cleaned);
    if (key) {
      const keyEnd = key.index + key[1].length;
      if (key[2] === "=") {
        cleaned = `${cleaned.slice(0, keyEnd + 1)}[REDACTED]`;
      } else {
        redacted.push(cleaned);
        if (i + 1 < argv.length) {
          redacted.push("[REDACTED]");
          i += 1;
        }
        continue;
      }
    }
    redacted.push(cleaned);
  }
  return redacted;
}

// Printable ASCII only: every C0 byte, every C1 byte and the high bytes of a
// multi-byte character are dropped. `::` at the start of a line would be a
// workflow command, so it is neutralized.
export function sanitizeText(value) {
  const bytes = Buffer.from(String(value), "utf8");
  let out = "";
  for (const byte of bytes) {
    if (byte >= 0x20 && byte <= 0x7e) out += String.fromCharCode(byte);
  }
  return out.replace(/^::/gm, ": :");
}

export function formatRefusal({ tool, argv, job, action, reason }) {
  const command = [tool ?? "npm", ...redactArgs(argv ?? [])].map(sanitizeText).join(" ");
  const lines = [
    "npm-guard: command refused",
    "",
    `  GITHUB_JOB: ${sanitizeText(job || "(unset)")}`,
    `  GITHUB_ACTION: ${sanitizeText(action || "(unset)")}`,
    `  command: ${command}`,
    `  reason: ${sanitizeText(reason || "(unset)")}`,
    "",
    "  installation not started: the real npm was not invoked.",
    `  Supported path for installs: ${SUPPORTED_INSTALL_PATH}`,
    "",
  ];
  return lines.join("\n");
}
