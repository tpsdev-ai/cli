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

- plugins/openclaw-github-review/package-lock.json @hono/node-server@2.1.1 GHSA-rmxm-3fg6-px4f,GHSA-jpvv-r467-5p4w,GHSA-qv5m-9pm6-hqp3 | expires:2026-12-31 | reason: in-range fix to >=2.1.6 lands in slice B
- plugins/openclaw-github-review/package-lock.json @modelcontextprotocol/sdk@1.30.0 GHSA-22jm-h49p-29qw,GHSA-46jr-4wx8-v453,GHSA-rvq5-wwqv-78pq,GHSA-f897-62hf-6gxq,GHSA-6prh-2h8m-c8cw,GHSA-6qxp-vccf-f47h | expires:2026-12-31 | reason: override to 1.32.2 lands in slice B (openclaw 2026.8.1 pins it exactly)
- plugins/openclaw-github-review/package-lock.json body-parser@2.3.0 GHSA-27r3-jxmh-p828 | expires:2026-12-31 | reason: in-range fix to 2.4.0 lands in slice B
- plugins/openclaw-github-review/package-lock.json fast-uri@3.1.8 GHSA-w74x-v6f9-j3xg,GHSA-xhq7-xmqj-769h,GHSA-wjr9-j795-jxcr,GHSA-333x-w4r6-6crp | expires:2026-12-31 | reason: in-range fix to 3.1.9 lands in slice B
- plugins/openclaw-github-review/package-lock.json hono@4.13.10 GHSA-5r4p-p66f-jhc7,GHSA-4m76-xfj5-7975,GHSA-h7mg-cq63-vhpq,GHSA-46wx-v44x-9hh2,GHSA-4h7h-rv7c-7m2v,GHSA-3gg2-335m-rxc6 | expires:2026-12-31 | reason: hono raised to 4.13.16 (new override) in slice B
- plugins/openclaw-github-review/package-lock.json ip-address@10.7.2 GHSA-rxp7-6hxx-x8q5 | expires:2026-12-31 | reason: in-range fix to >=10.7.4 lands in slice B
- plugins/openclaw-github-review/package-lock.json minimatch@10.2.6 GHSA-g3hv-75wg-m249,GHSA-c859-jr93-m5j4 | expires:2026-12-31 | reason: the fix needs an openclaw major upgrade (2026.12.1), which is outside slice B
- plugins/openclaw-github-review/package-lock.json qs@6.16.0 GHSA-6pq8-jhm2-2vcw | expires:2026-12-31 | reason: in-range fix to >=6.16.1 lands in slice B
- plugins/openclaw-github-review/package-lock.json tar@7.5.22 GHSA-25mm-r35j-6hgm,GHSA-mhqm-9wj8-w7r4,GHSA-jmj2-9c5q-vw73,GHSA-hqgx-p3r3-2cfg,GHSA-gvrf-jx37-rjv5,GHSA-6wwr-g865-f46r,GHSA-4pf9-5fpx-xmr6,GHSA-3wwj-8j6r-q339,GHSA-98v3-7xjr-fg83,GHSA-wpwg-r92p-fjjh,GHSA-rgjp-p5j7-w36x,GHSA-qv2w-fc3h-pm27,GHSA-p96f-8xj2-g85p,GHSA-mpg7-vg3p-wc3m,GHSA-ffhw-4r4q-5cwv,GHSA-7c32-79xj-j3jp,GHSA-72fp-85cc-g945,GHSA-ph3c-p786-j4rp,GHSA-xm6h-2993-3ch9,GHSA-9hmx-4f52-v64x,GHSA-9239-v992-p74f | expires:2026-12-31 | reason: the fix needs an openclaw major upgrade (2026.12.1), which is outside slice B; GHSA-9239-v992-p74f is fixed only in tar 8.0.0, which waits for the same openclaw upgrade
- plugins/openclaw-github-review/package-lock.json undici@8.10.0 GHSA-3wwx-pv8p-q78v,GHSA-pmjh-fq2x-6v4x,GHSA-r53p-7pc4-xj5r,GHSA-rfgv-xxqx-mfg5,GHSA-3xpg-4rpp-hhhm,GHSA-2jfj-6hjv-fm6j,GHSA-2gqq-gqf2-x968,GHSA-w293-vg96-wgc3,GHSA-8436-99hf-9mmv,GHSA-vp8m-p9jh-q5pm,GHSA-rx4f-c7p8-82vq,GHSA-4qv8-2p9j-2685,GHSA-f72v-6w45-q472,GHSA-xjj6-f33q-929c,GHSA-4w7w-5xrc-9h26,GHSA-2m5v-pch6-74hx,GHSA-qrxm-fqhp-jwvm,GHSA-9fm3-97px-rjf6,GHSA-55wc-3pg8-jfw6 | expires:2026-12-31 | reason: override to 8.12.3 lands in slice B (openclaw 2026.8.1 pins it exactly)
- plugins/openclaw-github-review/package-lock.json ws@8.21.3 GHSA-37g9-w4hg-h9qr | expires:2026-12-31 | reason: override to 8.23.0 lands in slice B
- plugins/openclaw-github-review/package-lock.json zod@4.4.3 GHSA-mrhx-c7xc-m3w5 | expires:2026-12-31 | reason: override to 4.6.7 lands in slice B (openclaw 2026.8.1 pins it exactly)
- plugins/openclaw-tps-mail/package-lock.json @modelcontextprotocol/sdk@1.30.0 GHSA-22jm-h49p-29qw,GHSA-46jr-4wx8-v453,GHSA-rvq5-wwqv-78pq,GHSA-f897-62hf-6gxq,GHSA-6prh-2h8m-c8cw,GHSA-6qxp-vccf-f47h | expires:2026-12-31 | reason: override to 1.32.2 lands in slice B (openclaw 2026.8.1 pins it exactly)
- plugins/openclaw-tps-mail/package-lock.json hono@4.13.10 GHSA-5r4p-p66f-jhc7,GHSA-4m76-xfj5-7975,GHSA-h7mg-cq63-vhpq,GHSA-46wx-v44x-9hh2,GHSA-4h7h-rv7c-7m2v,GHSA-3gg2-335m-rxc6 | expires:2026-12-31 | reason: the existing hono override is raised to 4.13.16 in slice B
- plugins/openclaw-tps-mail/package-lock.json minimatch@10.2.6 GHSA-g3hv-75wg-m249,GHSA-c859-jr93-m5j4 | expires:2026-12-31 | reason: the fix needs an openclaw major upgrade (2026.12.1), which is outside slice B
- plugins/openclaw-tps-mail/package-lock.json tar@7.5.22 GHSA-25mm-r35j-6hgm,GHSA-mhqm-9wj8-w7r4,GHSA-jmj2-9c5q-vw73,GHSA-hqgx-p3r3-2cfg,GHSA-gvrf-jx37-rjv5,GHSA-6wwr-g865-f46r,GHSA-4pf9-5fpx-xmr6,GHSA-3wwj-8j6r-q339,GHSA-98v3-7xjr-fg83,GHSA-wpwg-r92p-fjjh,GHSA-rgjp-p5j7-w36x,GHSA-qv2w-fc3h-pm27,GHSA-p96f-8xj2-g85p,GHSA-mpg7-vg3p-wc3m,GHSA-ffhw-4r4q-5cwv,GHSA-7c32-79xj-j3jp,GHSA-72fp-85cc-g945,GHSA-ph3c-p786-j4rp,GHSA-xm6h-2993-3ch9,GHSA-9hmx-4f52-v64x,GHSA-9239-v992-p74f | expires:2026-12-31 | reason: the fix needs an openclaw major upgrade (2026.12.1), which is outside slice B; GHSA-9239-v992-p74f is fixed only in tar 8.0.0, which waits for the same openclaw upgrade
- plugins/openclaw-tps-mail/package-lock.json undici@8.10.0 GHSA-3wwx-pv8p-q78v,GHSA-pmjh-fq2x-6v4x,GHSA-r53p-7pc4-xj5r,GHSA-rfgv-xxqx-mfg5,GHSA-3xpg-4rpp-hhhm,GHSA-2jfj-6hjv-fm6j,GHSA-2gqq-gqf2-x968,GHSA-w293-vg96-wgc3,GHSA-8436-99hf-9mmv,GHSA-vp8m-p9jh-q5pm,GHSA-rx4f-c7p8-82vq,GHSA-4qv8-2p9j-2685,GHSA-f72v-6w45-q472,GHSA-xjj6-f33q-929c,GHSA-4w7w-5xrc-9h26,GHSA-2m5v-pch6-74hx,GHSA-qrxm-fqhp-jwvm,GHSA-9fm3-97px-rjf6,GHSA-55wc-3pg8-jfw6 | expires:2026-12-31 | reason: override to 8.12.3 lands in slice B (openclaw 2026.8.1 pins it exactly)
- plugins/openclaw-tps-mail/package-lock.json ws@8.21.3 GHSA-37g9-w4hg-h9qr | expires:2026-12-31 | reason: override to 8.23.0 lands in slice B
- plugins/openclaw-tps-mail/package-lock.json zod@4.4.3 GHSA-mrhx-c7xc-m3w5 | expires:2026-12-31 | reason: override to 4.6.7 lands in slice B (openclaw 2026.8.1 pins it exactly)
- test/fixtures/heartbeat-openclaw/package-lock.json minimatch@10.2.6 GHSA-g3hv-75wg-m249,GHSA-c859-jr93-m5j4 | expires:2026-12-31 | reason: the fix needs minimatch 11, a new major outside this slice
- test/fixtures/heartbeat-openclaw/package-lock.json tar@7.5.22 GHSA-25mm-r35j-6hgm,GHSA-mhqm-9wj8-w7r4,GHSA-jmj2-9c5q-vw73,GHSA-hqgx-p3r3-2cfg,GHSA-gvrf-jx37-rjv5,GHSA-6wwr-g865-f46r,GHSA-4pf9-5fpx-xmr6,GHSA-3wwj-8j6r-q339,GHSA-98v3-7xjr-fg83,GHSA-wpwg-r92p-fjjh,GHSA-rgjp-p5j7-w36x,GHSA-qv2w-fc3h-pm27,GHSA-p96f-8xj2-g85p,GHSA-mpg7-vg3p-wc3m,GHSA-ffhw-4r4q-5cwv,GHSA-7c32-79xj-j3jp,GHSA-72fp-85cc-g945,GHSA-ph3c-p786-j4rp,GHSA-xm6h-2993-3ch9,GHSA-9hmx-4f52-v64x,GHSA-9239-v992-p74f | expires:2026-12-31 | reason: the fix needs tar 8.0.2, a new major outside this slice; GHSA-9239-v992-p74f is fixed only in tar 8
