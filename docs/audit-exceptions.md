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

- plugins/openclaw-github-review/package-lock.json minimatch@10.2.6 GHSA-g3hv-75wg-m249,GHSA-c859-jr93-m5j4 | expires:2027-03-31 | reason: GHSA-g3hv-75wg-m249 is fixed in minimatch 11.0.1 and GHSA-c859-jr93-m5j4 in 11.0.8, with no fix released on minimatch 10; openclaw 2026.8.1 through 2026.12.16 pin minimatch 10.2.6 as an exact version; the plugin's openclaw imports are type imports (src/index.ts:21, src/probe.ts:14); the locked openclaw 2026.8.1 gives minimatch globs from its configuration and installed package manifests (dist/policy-CKQ1iz-u.js:87, dist/sessions-DI996Ow5.js:3100, dist/workspace-B5FP2og5.js:838; dist/sessions-DI996Ow5.js:2377 is an export with no caller in the package), and tests file-transfer request paths (dist/policy-CKQ1iz-u.js:174, :199) and file paths from directory walks against them
- plugins/openclaw-github-review/package-lock.json tar@7.5.22 GHSA-25mm-r35j-6hgm,GHSA-mhqm-9wj8-w7r4,GHSA-jmj2-9c5q-vw73,GHSA-hqgx-p3r3-2cfg,GHSA-gvrf-jx37-rjv5,GHSA-6wwr-g865-f46r,GHSA-4pf9-5fpx-xmr6,GHSA-3wwj-8j6r-q339,GHSA-98v3-7xjr-fg83,GHSA-wpwg-r92p-fjjh,GHSA-rgjp-p5j7-w36x,GHSA-qv2w-fc3h-pm27,GHSA-p96f-8xj2-g85p,GHSA-mpg7-vg3p-wc3m,GHSA-ffhw-4r4q-5cwv,GHSA-7c32-79xj-j3jp,GHSA-72fp-85cc-g945,GHSA-ph3c-p786-j4rp,GHSA-xm6h-2993-3ch9,GHSA-9hmx-4f52-v64x,GHSA-9239-v992-p74f,GHSA-5qxq-cgm8-6j7r,GHSA-343g-5v7x-x325 | expires:2027-03-31 | reason: 22 of these are fixed in tar 8.0.0 or later (GHSA-7c32-79xj-j3jp in 8.0.2), with no fix released on tar 7, and GHSA-ph3c-p786-j4rp is fixed in tar 7.5.24; openclaw 2026.8.1 pins tar 7.5.22 as an exact version, and openclaw 2026.12.1 through 2026.12.16 declare no direct tar dependency; this package pins openclaw 2026.8.1 (package.json:54), the release its gateway lane verifies (test/registration.test.ts:139-148); the plugin's openclaw imports are type imports (src/index.ts:21, src/probe.ts:14), and at runtime openclaw comes from the host gateway as a peer (package.json:46-47); moving the verified release to openclaw 2026.12.10 or later is an upgrade of the deployed gateways, decided outside this repository
- plugins/openclaw-tps-mail/package-lock.json minimatch@10.2.6 GHSA-g3hv-75wg-m249,GHSA-c859-jr93-m5j4 | expires:2027-03-31 | reason: GHSA-g3hv-75wg-m249 is fixed in minimatch 11.0.1 and GHSA-c859-jr93-m5j4 in 11.0.8, with no fix released on minimatch 10; openclaw 2026.8.1 through 2026.12.16 pin minimatch 10.2.6 as an exact version; the plugin's openclaw imports are type imports (src/index.ts:96, 99 and 100-104); the locked openclaw 2026.8.1 gives minimatch globs from its configuration and installed package manifests (dist/policy-CKQ1iz-u.js:87, dist/sessions-DI996Ow5.js:3100, dist/workspace-B5FP2og5.js:838; dist/sessions-DI996Ow5.js:2377 is an export with no caller in the package), and tests file-transfer request paths (dist/policy-CKQ1iz-u.js:174, :199) and file paths from directory walks against them
- plugins/openclaw-tps-mail/package-lock.json tar@7.5.22 GHSA-25mm-r35j-6hgm,GHSA-mhqm-9wj8-w7r4,GHSA-jmj2-9c5q-vw73,GHSA-hqgx-p3r3-2cfg,GHSA-gvrf-jx37-rjv5,GHSA-6wwr-g865-f46r,GHSA-4pf9-5fpx-xmr6,GHSA-3wwj-8j6r-q339,GHSA-98v3-7xjr-fg83,GHSA-wpwg-r92p-fjjh,GHSA-rgjp-p5j7-w36x,GHSA-qv2w-fc3h-pm27,GHSA-p96f-8xj2-g85p,GHSA-mpg7-vg3p-wc3m,GHSA-ffhw-4r4q-5cwv,GHSA-7c32-79xj-j3jp,GHSA-72fp-85cc-g945,GHSA-ph3c-p786-j4rp,GHSA-xm6h-2993-3ch9,GHSA-9hmx-4f52-v64x,GHSA-9239-v992-p74f,GHSA-5qxq-cgm8-6j7r,GHSA-343g-5v7x-x325 | expires:2027-03-31 | reason: 22 of these are fixed in tar 8.0.0 or later (GHSA-7c32-79xj-j3jp in 8.0.2), with no fix released on tar 7, and GHSA-ph3c-p786-j4rp is fixed in tar 7.5.24; openclaw 2026.8.1 pins tar 7.5.22 as an exact version, and openclaw 2026.12.1 through 2026.12.16 declare no direct tar dependency; this package pins openclaw 2026.8.1 (package.json:63), the release its real-gateway lane verifies (test/real-gateway.test.ts:163); the plugin's openclaw imports are type imports (src/index.ts:96, 99 and 100-104), and at runtime openclaw comes from the host gateway as a peer (package.json:51-52; test/host-version.test.ts:201-210); moving the verified release to openclaw 2026.12.10 or later is an upgrade of the deployed gateways, decided outside this repository
- test/fixtures/heartbeat-openclaw/package-lock.json minimatch@10.2.6 GHSA-g3hv-75wg-m249,GHSA-c859-jr93-m5j4 | expires:2027-03-31 | reason: GHSA-g3hv-75wg-m249 is fixed in minimatch 11.0.1 and GHSA-c859-jr93-m5j4 in 11.0.8, with no fix released on minimatch 10; openclaw 2026.8.1 through 2026.12.16 pin minimatch 10.2.6 as an exact version; this lockfile installs openclaw 2026.8.1 for the heartbeat lane, which starts its gateway on a config the lane writes (scripts/heartbeat-real-openclaw-lane.mjs:225); that openclaw gives minimatch globs from its configuration and installed package manifests (dist/policy-CKQ1iz-u.js:87, dist/sessions-DI996Ow5.js:3100, dist/workspace-B5FP2og5.js:838; dist/sessions-DI996Ow5.js:2377 is an export with no caller in the package), and tests file-transfer request paths (dist/policy-CKQ1iz-u.js:174, :199) and file paths from directory walks against them
- test/fixtures/heartbeat-openclaw/package-lock.json tar@7.5.22 GHSA-25mm-r35j-6hgm,GHSA-mhqm-9wj8-w7r4,GHSA-jmj2-9c5q-vw73,GHSA-hqgx-p3r3-2cfg,GHSA-gvrf-jx37-rjv5,GHSA-6wwr-g865-f46r,GHSA-4pf9-5fpx-xmr6,GHSA-3wwj-8j6r-q339,GHSA-98v3-7xjr-fg83,GHSA-wpwg-r92p-fjjh,GHSA-rgjp-p5j7-w36x,GHSA-qv2w-fc3h-pm27,GHSA-p96f-8xj2-g85p,GHSA-mpg7-vg3p-wc3m,GHSA-ffhw-4r4q-5cwv,GHSA-7c32-79xj-j3jp,GHSA-72fp-85cc-g945,GHSA-ph3c-p786-j4rp,GHSA-xm6h-2993-3ch9,GHSA-9hmx-4f52-v64x,GHSA-9239-v992-p74f,GHSA-5qxq-cgm8-6j7r,GHSA-343g-5v7x-x325 | expires:2027-03-31 | reason: 22 of these are fixed in tar 8.0.0 or later (GHSA-7c32-79xj-j3jp in 8.0.2), with no fix released on tar 7, and GHSA-ph3c-p786-j4rp is fixed in tar 7.5.24; openclaw 2026.8.1 pins tar 7.5.22 as an exact version, and openclaw 2026.12.1 through 2026.12.16 declare no direct tar dependency; this lockfile pins openclaw 2026.8.1 (package.json:1), the release the heartbeat lane runs its gateway on (scripts/heartbeat-real-openclaw-lane.mjs:33, checked by packages/cli/test/heartbeat-real-openclaw-lane.test.ts:34-43); it is not a plugin: it models the gateway that tps heartbeat probes, and the lane installs it into a throwaway prefix (.github/workflows/test.yml:314); moving the verified release to openclaw 2026.12.10 or later is an upgrade of the deployed gateways, decided outside this repository
