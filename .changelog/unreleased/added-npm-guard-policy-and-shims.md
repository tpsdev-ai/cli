- **Adds an npm/npx guard policy and shims, not yet wired into any CI job.** The
  policy allows only job-keyed argv shapes read from the current callers, plus
  the global `--version` and `-v` probes in any job; npx and every install shape
  it does not name are refused before spawning the recorded npm or starting an
  installation. Refusal text replaces npm credential values with `[REDACTED]`:
  `--otp` and `--password`, in npm's accepted spellings (one or two leading
  dashes and unambiguous prefixes), in both the `=` and separate-argument
  forms, and the credential keys (`_authToken`, `_auth`, `_password`) with or
  without a registry scope prefix. The key match has no left anchor, so an
  argument merely ending in a key also has its following argument redacted
  (fail-closed). A bare secret given as a positional argument is not recognised.
