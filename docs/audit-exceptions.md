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

cross-spawn's entries expire 2026-12-14: fixed 7.1.1 clears the release-age gate
on 2026-12-05, so slice B must land first. If it has not, the Dependency Audit
job goes red; a red required check blocks every PR, and re-dating is a reviewed
change. A withdrawn advisory makes its entry unused (exit 2): a fail-closed false
red.

## Exceptions

- plugins/openclaw-github-review/package-lock.json @hono/node-server@2.1.1 GHSA-rmxm-3fg6-px4f,GHSA-jpvv-r467-5p4w,GHSA-qv5m-9pm6-hqp3 | expires:2026-12-31 | reason: in-range fix to >=2.1.6 lands in slice B
- plugins/openclaw-github-review/package-lock.json @modelcontextprotocol/sdk@1.30.0 GHSA-22jm-h49p-29qw,GHSA-46jr-4wx8-v453,GHSA-rvq5-wwqv-78pq,GHSA-f897-62hf-6gxq,GHSA-6prh-2h8m-c8cw,GHSA-6qxp-vccf-f47h | expires:2026-12-31 | reason: override to 1.32.2 lands in slice B (openclaw 2026.8.1 pins it exactly)
- plugins/openclaw-github-review/package-lock.json body-parser@2.3.0 GHSA-27r3-jxmh-p828 | expires:2026-12-31 | reason: in-range fix to 2.4.0 lands in slice B
- plugins/openclaw-github-review/package-lock.json cross-spawn@7.0.6 GHSA-ghv9-86vm-4v8m,GHSA-m6qr-m48x-3xhh,GHSA-w3gc-668g-rf8f | expires:2026-12-14 | reason: fixed in 7.1.1 (all three advisories; 7.1.0 fixes only the first two), which clears the 7-day release-age gate on 2026-12-05; slice B must land before this expiry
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
- plugins/openclaw-tps-mail/package-lock.json cross-spawn@7.0.6 GHSA-ghv9-86vm-4v8m,GHSA-m6qr-m48x-3xhh,GHSA-w3gc-668g-rf8f | expires:2026-12-14 | reason: fixed in 7.1.1 (all three advisories; 7.1.0 fixes only the first two), which clears the 7-day release-age gate on 2026-12-05; slice B must land before this expiry
- plugins/openclaw-tps-mail/package-lock.json hono@4.13.10 GHSA-5r4p-p66f-jhc7,GHSA-4m76-xfj5-7975,GHSA-h7mg-cq63-vhpq,GHSA-46wx-v44x-9hh2,GHSA-4h7h-rv7c-7m2v,GHSA-3gg2-335m-rxc6 | expires:2026-12-31 | reason: the existing hono override is raised to 4.13.16 in slice B
- plugins/openclaw-tps-mail/package-lock.json minimatch@10.2.6 GHSA-g3hv-75wg-m249,GHSA-c859-jr93-m5j4 | expires:2026-12-31 | reason: the fix needs an openclaw major upgrade (2026.12.1), which is outside slice B
- plugins/openclaw-tps-mail/package-lock.json tar@7.5.22 GHSA-25mm-r35j-6hgm,GHSA-mhqm-9wj8-w7r4,GHSA-jmj2-9c5q-vw73,GHSA-hqgx-p3r3-2cfg,GHSA-gvrf-jx37-rjv5,GHSA-6wwr-g865-f46r,GHSA-4pf9-5fpx-xmr6,GHSA-3wwj-8j6r-q339,GHSA-98v3-7xjr-fg83,GHSA-wpwg-r92p-fjjh,GHSA-rgjp-p5j7-w36x,GHSA-qv2w-fc3h-pm27,GHSA-p96f-8xj2-g85p,GHSA-mpg7-vg3p-wc3m,GHSA-ffhw-4r4q-5cwv,GHSA-7c32-79xj-j3jp,GHSA-72fp-85cc-g945,GHSA-ph3c-p786-j4rp,GHSA-xm6h-2993-3ch9,GHSA-9hmx-4f52-v64x,GHSA-9239-v992-p74f | expires:2026-12-31 | reason: the fix needs an openclaw major upgrade (2026.12.1), which is outside slice B; GHSA-9239-v992-p74f is fixed only in tar 8.0.0, which waits for the same openclaw upgrade
- plugins/openclaw-tps-mail/package-lock.json undici@8.10.0 GHSA-3wwx-pv8p-q78v,GHSA-pmjh-fq2x-6v4x,GHSA-r53p-7pc4-xj5r,GHSA-rfgv-xxqx-mfg5,GHSA-3xpg-4rpp-hhhm,GHSA-2jfj-6hjv-fm6j,GHSA-2gqq-gqf2-x968,GHSA-w293-vg96-wgc3,GHSA-8436-99hf-9mmv,GHSA-vp8m-p9jh-q5pm,GHSA-rx4f-c7p8-82vq,GHSA-4qv8-2p9j-2685,GHSA-f72v-6w45-q472,GHSA-xjj6-f33q-929c,GHSA-4w7w-5xrc-9h26,GHSA-2m5v-pch6-74hx,GHSA-qrxm-fqhp-jwvm,GHSA-9fm3-97px-rjf6,GHSA-55wc-3pg8-jfw6 | expires:2026-12-31 | reason: override to 8.12.3 lands in slice B (openclaw 2026.8.1 pins it exactly)
- plugins/openclaw-tps-mail/package-lock.json ws@8.21.3 GHSA-37g9-w4hg-h9qr | expires:2026-12-31 | reason: override to 8.23.0 lands in slice B
- plugins/openclaw-tps-mail/package-lock.json zod@4.4.3 GHSA-mrhx-c7xc-m3w5 | expires:2026-12-31 | reason: override to 4.6.7 lands in slice B (openclaw 2026.8.1 pins it exactly)
- test/fixtures/heartbeat-openclaw/package-lock.json @hono/node-server@1.19.17 GHSA-rmxm-3fg6-px4f,GHSA-jpvv-r467-5p4w | expires:2026-12-31 | reason: fixture pins openclaw 2026.5.7 on purpose (scripts/heartbeat-real-openclaw-lane.mjs); slice B moves this copy to 1.19.19 only partly
- test/fixtures/heartbeat-openclaw/package-lock.json @mariozechner/pi-coding-agent@0.73.0 GHSA-jfgx-wxx8-mp94,GHSA-r95r-rj6r-c39x,GHSA-7v5m-pr3q-6453 | expires:2026-12-31 | reason: fixture pins openclaw 2026.5.7 on purpose (scripts/heartbeat-real-openclaw-lane.mjs); the fix needs a newer openclaw
- test/fixtures/heartbeat-openclaw/package-lock.json @modelcontextprotocol/sdk@1.29.0 GHSA-22jm-h49p-29qw,GHSA-46jr-4wx8-v453,GHSA-rvq5-wwqv-78pq,GHSA-f897-62hf-6gxq,GHSA-6prh-2h8m-c8cw,GHSA-6qxp-vccf-f47h | expires:2026-12-31 | reason: fixture pins openclaw 2026.5.7 on purpose (scripts/heartbeat-real-openclaw-lane.mjs); no overrides are added there
- test/fixtures/heartbeat-openclaw/package-lock.json basic-ftp@5.3.1 GHSA-c475-qrg2-pj4r,GHSA-5pm8-86m8-9m6r,GHSA-r4jh-29pc-gfqr | expires:2026-12-31 | reason: fixture pins openclaw 2026.5.7 on purpose (scripts/heartbeat-real-openclaw-lane.mjs); the fix needs a newer openclaw
- test/fixtures/heartbeat-openclaw/package-lock.json cross-spawn@7.0.6 GHSA-ghv9-86vm-4v8m,GHSA-m6qr-m48x-3xhh,GHSA-w3gc-668g-rf8f | expires:2026-12-14 | reason: fixed in 7.1.1 (all three advisories; 7.1.0 fixes only the first two), which clears the 7-day release-age gate on 2026-12-05; slice B must land before this expiry
- test/fixtures/heartbeat-openclaw/package-lock.json extract-zip@2.0.1 GHSA-jmr9-qjv8-65gv,GHSA-7pqw-9j4j-h8q3 | expires:2026-12-31 | reason: fixture pins openclaw 2026.5.7 on purpose (scripts/heartbeat-real-openclaw-lane.mjs); the fix needs a newer openclaw
- test/fixtures/heartbeat-openclaw/package-lock.json glob@13.0.6 GHSA-3g3m-2fjr-6pw4,GHSA-qxr8-q827-836c,GHSA-c6wh-w8c3-cv3g | expires:2026-12-31 | reason: in-range fix to 13.0.7 lands in slice B (it only partly fixes the advisories; GHSA-c6wh-w8c3-cv3g is fixed only in the 14.x major, which waits for the openclaw upgrade)
- test/fixtures/heartbeat-openclaw/package-lock.json hono@4.13.14 GHSA-4m76-xfj5-7975,GHSA-h7mg-cq63-vhpq,GHSA-46wx-v44x-9hh2,GHSA-4h7h-rv7c-7m2v,GHSA-3gg2-335m-rxc6 | expires:2026-12-31 | reason: in-range fix to >=4.13.16 lands in slice B
- test/fixtures/heartbeat-openclaw/package-lock.json markdown-it@14.1.1 GHSA-6v5v-wf23-fmfq,GHSA-r7fv-28h4-cvq7,GHSA-vfgh-jcmw-g37q,GHSA-gfr2-rv44-r23c,GHSA-253c-mchw-3w2r | expires:2026-12-31 | reason: fixture pins openclaw 2026.5.7 on purpose (scripts/heartbeat-real-openclaw-lane.mjs); the fix needs a newer openclaw
- test/fixtures/heartbeat-openclaw/package-lock.json minimatch@10.2.5 GHSA-g3hv-75wg-m249,GHSA-c859-jr93-m5j4 | expires:2026-12-31 | reason: fixture pins openclaw 2026.5.7 on purpose (scripts/heartbeat-real-openclaw-lane.mjs); the fix needs a newer openclaw
- test/fixtures/heartbeat-openclaw/package-lock.json openclaw@2026.5.7 GHSA-rjxq-qqhf-8hwh,GHSA-f397-5vjw-v2c2,GHSA-q99w-vh6v-q3v7,GHSA-ccwh-wwpp-6wg5,GHSA-fcvx-5cxc-v5p8,GHSA-9v8j-9c9g-w66c,GHSA-gxg4-2rrr-jhc7,GHSA-cwpp-5962-q4f6,GHSA-w9hf-3pp7-pvxv,GHSA-v2ww-5rh7-2h5v,GHSA-9c3v-684m-579c,GHSA-2hfg-4fh4-qp7f,GHSA-qh2f-99mv-mrcf,GHSA-xww8-gqvh-92x9,GHSA-q7q8-3mgw-q67r,GHSA-hw9r-h9mr-4jff,GHSA-6fvr-66p3-3qj4,GHSA-chr9-m4q2-76hw,GHSA-v6r2-jh58-xx6w,GHSA-wv26-j37q-2g7p,GHSA-p2fh-f5fc-44hr,GHSA-8wg3-5mcm-fjq8,GHSA-qjpc-qf9m-xwmr,GHSA-3c6j-hq33-3jv4,GHSA-vxx3-6hc9-7cc3,GHSA-mgq6-vr84-7m2j,GHSA-j472-gf56-x589,GHSA-83w9-h5wv-j9xm,GHSA-mhq8-78pj-5j79,GHSA-rggc-m335-3wvj,GHSA-3x84-qq85-fj65 | expires:2026-12-31 | reason: fixture pins openclaw 2026.5.7 on purpose (scripts/heartbeat-real-openclaw-lane.mjs); not moved in slice B
- test/fixtures/heartbeat-openclaw/package-lock.json pdfjs-dist@5.7.284 GHSA-hq66-cqwq-w95j | expires:2026-12-31 | reason: fixture pins openclaw 2026.5.7 on purpose (scripts/heartbeat-real-openclaw-lane.mjs); the fix needs a newer openclaw
- test/fixtures/heartbeat-openclaw/package-lock.json tar@7.5.13 GHSA-vmf3-w455-68vh,GHSA-w8wr-v893-vjvp,GHSA-23hp-3jrh-7fpw,GHSA-8x88-c5mf-7j5w,GHSA-gvwx-54wh-qm9j,GHSA-r292-9mhp-454m,GHSA-mhqm-9wj8-w7r4,GHSA-jmj2-9c5q-vw73,GHSA-hqgx-p3r3-2cfg,GHSA-gvrf-jx37-rjv5,GHSA-4pf9-5fpx-xmr6,GHSA-3wwj-8j6r-q339,GHSA-wpwg-r92p-fjjh,GHSA-rgjp-p5j7-w36x,GHSA-qv2w-fc3h-pm27,GHSA-p96f-8xj2-g85p,GHSA-mpg7-vg3p-wc3m,GHSA-ffhw-4r4q-5cwv,GHSA-7c32-79xj-j3jp,GHSA-ph3c-p786-j4rp,GHSA-xm6h-2993-3ch9,GHSA-9hmx-4f52-v64x,GHSA-9239-v992-p74f | expires:2026-12-31 | reason: fixture pins openclaw 2026.5.7 on purpose (scripts/heartbeat-real-openclaw-lane.mjs); the fix needs a newer openclaw; GHSA-9239-v992-p74f is fixed only in tar 8.0.0, which waits for the same openclaw upgrade
- test/fixtures/heartbeat-openclaw/package-lock.json undici@8.2.0 GHSA-vmh5-mc38-953g,GHSA-p88m-4jfj-68fv,GHSA-g8m3-5g58-fq7m,GHSA-pr7r-676h-xcf6,GHSA-8xcm-r25x-g524,GHSA-4cwx-7wf7-3272,GHSA-m8rv-5g2x-5cg5,GHSA-jr45-8vmc-qm54,GHSA-v3r7-h72x-cjcm,GHSA-35p6-xmwp-9g52,GHSA-3wwx-pv8p-q78v,GHSA-pmjh-fq2x-6v4x,GHSA-r53p-7pc4-xj5r,GHSA-rfgv-xxqx-mfg5,GHSA-3xpg-4rpp-hhhm,GHSA-2jfj-6hjv-fm6j,GHSA-2gqq-gqf2-x968,GHSA-w293-vg96-wgc3,GHSA-8436-99hf-9mmv,GHSA-rx4f-c7p8-82vq,GHSA-38rv-x7px-6hhq,GHSA-4qv8-2p9j-2685,GHSA-f72v-6w45-q472,GHSA-xjj6-f33q-929c,GHSA-4w7w-5xrc-9h26,GHSA-2m5v-pch6-74hx,GHSA-qrxm-fqhp-jwvm,GHSA-9fm3-97px-rjf6,GHSA-55wc-3pg8-jfw6,GHSA-vxpw-j846-p89q | expires:2026-12-31 | reason: fixture pins openclaw 2026.5.7 on purpose (scripts/heartbeat-real-openclaw-lane.mjs); no overrides are added there
- test/fixtures/heartbeat-openclaw/package-lock.json uuid@9.0.1 GHSA-w5hq-g745-h8pq | expires:2026-12-31 | reason: an in-range fix exists but is outside slice B's targeted upgrades; tracked for a follow-up slice
- test/fixtures/heartbeat-openclaw/package-lock.json ws@8.22.0 GHSA-37g9-w4hg-h9qr | expires:2026-12-31 | reason: in-range fix to 8.23.0 lands in slice B
