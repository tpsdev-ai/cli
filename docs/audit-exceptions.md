# Dependency audit exceptions

`scripts/audit-lockfiles.mjs` audits every tracked lockfile it supports:
`bun.lock` with `bun audit`, and `package-lock.json` with
`npm audit --package-lock-only`. A tracked file that the gate's
`isLockfileName` recognizes as a kind other than those two — `bun.lockb`,
`yarn.lock`, `pnpm-lock.yaml`, `npm-shrinkwrap.json`, `deno.lock`, any name
ending `.lock` or `.lockb`, and any `lock.json`/`lock.yaml`/`lock.yml` name or
`-lock.json`/`-lock.yaml`/`-lock.yml`/`.lock.json`/`.lock.yaml`/`.lock.yml`
suffix — is refused, never skipped.

Add one line per exception under `## Exceptions`, in this exact shape:

```
- <lockfile> <name>@<version> GHSA-a,GHSA-b | expires:YYYY-MM-DD | reason: why this waits
```

- `<lockfile>` is the tracked path, so an entry covers that lockfile only.
- `name@version` must match a copy in that lockfile (a scoped name keeps its
  `@scope/`, so `@scope/pkg@1.2.3`). One entry covers every node of that exact
  version in that lockfile, and no other version.
- every GHSA listed must currently be reported against that copy. An entry
  whose GHSA is no longer reported is unused and the gate exits 2.
- `expires` is a real calendar date, `YYYY-MM-DD`, inclusive through the end of
  that day, UTC. It is a deadline to remove the exception.
- `reason` says why the copy waits; an empty reason is refused.

A duplicate `<lockfile> <name>@<version>` line and a repeated GHSA token in one
line are refused. A GHSA reported against a copy but not listed exits 1, but a
refusal or an unused entry (exit 2) takes precedence: a refusal stops the run
immediately, and when a run has both uncovered advisories and unused entries,
the gate reports both and exits 2.

Every non-blank line under the heading must be an entry. The set below is what
the gate reported on the head that added it; it is not a claim about later heads.

## Exceptions

- plugins/openclaw-github-review/package-lock.json minimatch@10.2.6 GHSA-g3hv-75wg-m249,GHSA-c859-jr93-m5j4 | expires:2026-12-31 | reason: the fix needs an openclaw major upgrade (2026.12.1), which is outside slice B
- plugins/openclaw-github-review/package-lock.json tar@7.5.22 GHSA-25mm-r35j-6hgm,GHSA-mhqm-9wj8-w7r4,GHSA-jmj2-9c5q-vw73,GHSA-hqgx-p3r3-2cfg,GHSA-gvrf-jx37-rjv5,GHSA-6wwr-g865-f46r,GHSA-4pf9-5fpx-xmr6,GHSA-3wwj-8j6r-q339,GHSA-98v3-7xjr-fg83,GHSA-wpwg-r92p-fjjh,GHSA-rgjp-p5j7-w36x,GHSA-qv2w-fc3h-pm27,GHSA-p96f-8xj2-g85p,GHSA-mpg7-vg3p-wc3m,GHSA-ffhw-4r4q-5cwv,GHSA-7c32-79xj-j3jp,GHSA-72fp-85cc-g945,GHSA-ph3c-p786-j4rp,GHSA-xm6h-2993-3ch9,GHSA-9hmx-4f52-v64x,GHSA-9239-v992-p74f,GHSA-5qxq-cgm8-6j7r,GHSA-343g-5v7x-x325 | expires:2026-12-31 | reason: the fix needs an openclaw major upgrade (2026.12.1), which is outside slice B; GHSA-9239-v992-p74f is fixed only in tar 8.0.0, which waits for the same openclaw upgrade; GHSA-5qxq-cgm8-6j7r and GHSA-343g-5v7x-x325 are also fixed only in tar 8, and tar 8's extract no longer returns the stream that openclaw 2026.8.1 pipes archives into, so an override would break openclaw's archive extraction
- plugins/openclaw-tps-mail/package-lock.json minimatch@10.2.6 GHSA-g3hv-75wg-m249,GHSA-c859-jr93-m5j4 | expires:2026-12-31 | reason: the fix needs an openclaw major upgrade (2026.12.1), which is outside slice B
- plugins/openclaw-tps-mail/package-lock.json tar@7.5.22 GHSA-25mm-r35j-6hgm,GHSA-mhqm-9wj8-w7r4,GHSA-jmj2-9c5q-vw73,GHSA-hqgx-p3r3-2cfg,GHSA-gvrf-jx37-rjv5,GHSA-6wwr-g865-f46r,GHSA-4pf9-5fpx-xmr6,GHSA-3wwj-8j6r-q339,GHSA-98v3-7xjr-fg83,GHSA-wpwg-r92p-fjjh,GHSA-rgjp-p5j7-w36x,GHSA-qv2w-fc3h-pm27,GHSA-p96f-8xj2-g85p,GHSA-mpg7-vg3p-wc3m,GHSA-ffhw-4r4q-5cwv,GHSA-7c32-79xj-j3jp,GHSA-72fp-85cc-g945,GHSA-ph3c-p786-j4rp,GHSA-xm6h-2993-3ch9,GHSA-9hmx-4f52-v64x,GHSA-9239-v992-p74f,GHSA-5qxq-cgm8-6j7r,GHSA-343g-5v7x-x325 | expires:2026-12-31 | reason: the fix needs an openclaw major upgrade (2026.12.1), which is outside slice B; GHSA-9239-v992-p74f is fixed only in tar 8.0.0, which waits for the same openclaw upgrade; GHSA-5qxq-cgm8-6j7r and GHSA-343g-5v7x-x325 are also fixed only in tar 8, and tar 8's extract no longer returns the stream that openclaw 2026.8.1 pipes archives into, so an override would break openclaw's archive extraction
- test/fixtures/heartbeat-openclaw/package-lock.json minimatch@10.2.6 GHSA-g3hv-75wg-m249,GHSA-c859-jr93-m5j4 | expires:2026-12-31 | reason: the fix needs minimatch 11, a new major outside this slice
- test/fixtures/heartbeat-openclaw/package-lock.json tar@7.5.22 GHSA-25mm-r35j-6hgm,GHSA-mhqm-9wj8-w7r4,GHSA-jmj2-9c5q-vw73,GHSA-hqgx-p3r3-2cfg,GHSA-gvrf-jx37-rjv5,GHSA-6wwr-g865-f46r,GHSA-4pf9-5fpx-xmr6,GHSA-3wwj-8j6r-q339,GHSA-98v3-7xjr-fg83,GHSA-wpwg-r92p-fjjh,GHSA-rgjp-p5j7-w36x,GHSA-qv2w-fc3h-pm27,GHSA-p96f-8xj2-g85p,GHSA-mpg7-vg3p-wc3m,GHSA-ffhw-4r4q-5cwv,GHSA-7c32-79xj-j3jp,GHSA-72fp-85cc-g945,GHSA-ph3c-p786-j4rp,GHSA-xm6h-2993-3ch9,GHSA-9hmx-4f52-v64x,GHSA-9239-v992-p74f,GHSA-5qxq-cgm8-6j7r,GHSA-343g-5v7x-x325 | expires:2026-12-31 | reason: the fix needs tar 8.0.2, a new major outside this slice; GHSA-9239-v992-p74f is fixed only in tar 8; GHSA-5qxq-cgm8-6j7r and GHSA-343g-5v7x-x325 are also fixed only in tar 8, and tar 8's extract no longer returns the stream that openclaw 2026.8.1 pipes archives into, so an override would break openclaw's archive extraction
