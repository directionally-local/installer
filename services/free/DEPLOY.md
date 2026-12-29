# Deploying services/free

Owner: platform/reliability. Deploy workflow: `.github/workflows/deploy-free.yml`.
Merge is the approval; production has no required-reviewer click. Never run a
hand `wrangler deploy` for this service. Emergency rollback is the exception.

## Deploy through CI

1. Review the exact SHA, CI results and Durable Object compatibility. Check the
   currently deployed version, not just the diff against main: production may
   have been rolled back. Record the known-good version and its rollback command.
2. Normal changes use staging → smoke → production 5% for 10 minutes → 100% →
   smoke. Automatic runs follow successful main CI when `FREE_CI_DEPLOY=true`.
   Keep that switch off until the canary workflow is merged and staging proofs
   are linked; the older workflow's production job is not a canary.
3. To exercise the canary on staging only:
   ```sh
   gh workflow run deploy-free.yml --repo directionally-local/installer --ref main \
     -f staging_only=true -f staging_canary=true
   ```
   Track the returned run in Actions; confirm its checkout SHA and that production
   was skipped. The staging Worker has isolated bindings and Stripe test mode.
   A sanitized runtime-settings seed must be less than 15 minutes old before
   staging smoke. No production credentials or user data belong in staging.
4. **DO changes need an explicit path decision.** Wrangler `migrations` changes
   select the full path automatically. Row migrations, changed method contracts
   and incompatibility with the *live* version may not change that array: use
   `full_deploy=true` on dispatch, or the `Deploy: full` commit trailer on the
   actual merged commit. Do not accidentally queue an automatic split first.
   For a main production dispatch (only after the rollout switch is enabled):
   ```sh
   gh workflow run deploy-free.yml --repo directionally-local/installer --ref main \
     -f staging_canary=true -f full_deploy=true
   ```
   This selects staging then production at 100%, with a 5-minute forced-probe
   gate and rollback, **not** a 5% canary. Confirm this behavior on staging first.
   ENG-1207: the full path ships the new version with `wrangler deploy` (which
   applies a pending Durable Object migration — Cloudflare refuses `wrangler
   versions upload` while one is pending), then keeps the same forced-probe gate,
   rollback (`wrangler versions deploy <old>@100%`) and #product-eng posts.
   ENG-807 rewrites DO rows: it must take this no-split path even though its
   wrangler migrations array is unchanged. Record it as an exception to the
   original ENG-801 5% acceptance, never claim a split occurred.

## What gates promotion

- Worker-secret preflight; staging settings-seed freshness and smoke.
- A plain staging deploy records the live version in `$RUNNER_TEMP/staging-rollback.json`
  before deploying; if the staging job fails, the cleanup step rolls staging back to that
  version automatically (ENG-999).
- Every 30 seconds, requests pinned to the candidate using
  `Cloudflare-Workers-Version-Overrides`: Worker `/health`, `/v1/plans`, a
  1-token completion on each listed model id, and an Anthropic-route request.
  Fast models need a separately capped Fast smoke key. Website health is not
  router health. Probe responses with fallback fail the chat check.
- The forced probes also check GET /v1/plans `freePlan.available` and a 1-token
  completion on the Free probe key (SMOKE_FREE_API_KEY); staging fails on either,
  prod treats `available=false` or a missing key as a warning because the Free
  weekly pool can be full (ENG-982).
- On the split path, Cloudflare per-version exceptions and HTTP 5xx are polled
  every 2 minutes. Candidate exceptions with zero baseline exceptions fail at
  any volume. Exception/5xx rates compare only when both versions have at least
  200 requests, excluding healthy candidate probes. Counts and skipped rate
  comparisons must remain visible; low traffic is not statistical proof.
- The reviewed implementation fails after 2 consecutive failures of a probe or
  analytics poll, and fails if no analytics poll succeeded. Its full path uses
  forced probes, not old/new traffic-rate comparison. This is weaker than a
  split: independently watch candidate exceptions and real traffic during a
  no-split rollout. Do not label probe-only results an analytics gate.
- Failure must restore the recorded old version to 100%, exit nonzero and post
  the failed check, version ids and run link to #product-eng. Verify the
  deployment after rollback; a notification or issued command alone is not proof.

## After changing a Worker secret

Worker secret writes take effect immediately and do not go through the canary. After any `wrangler secret put` or delete, run `npm run check:free-deploy` and `npm run smoke:free` with the authorized environment, and check the Worker log for `config:` lines: an invalid setting is logged there, never a failed request (ENG-383). A provider status env var that is not "on" or "paused" pauses that provider and logs `NAME must be "on" or "paused" (got ...); pausing that provider.` Do not call a secret change done without these checks.

## Emergency rollback

Use the exact known-good version and command printed at the top of the canary
run (or the recorded `currentVersionId` in that run's canary state). Post the
rollback and reason to #product-eng immediately. The allowed mechanisms are
`wrangler rollback` or `wrangler versions deploy` of that single known-good
version at 100%; never a hand split or new-code deploy.

Verify the deployment is actually old@100%, `/v1/plans`, completions on both
the canonical DeepSeek id and hidden 1017 alias, the Anthropic route, and real
exception/5xx outcomes. Run `npm run check:free-deploy` and `npm run smoke:free`
with the authorized environment; never print credentials. Keep the failed run
and rollback output as evidence.

**Worker rollback does not reverse SQLite writes.** Before ENG-807 or any data
migration, prove the old code can still read/write migrated data, or have an
explicitly reviewed recovery plan. Compare meter/grant totals without exposing
account data in run logs. Never delete or rename a DO class without approval.

**ENG-807: fix-forward only for meter/grant correctness.** The isolated
upgrade/downgrade proof against the previous production source (`56fc2650`
plus its deployed timeout settings) shows that old code hides 1214 usage and
cannot spend 1214-scoped grants; the rows remain physically intact. A rollback
is reserved for a hard outage (1101s/5xx), not routine recovery from a smaller
regression. Before re-promoting, verify that the candidate also merges any
1017 rows written during rollback, even when the v2 marker already exists,
and that totals and grant spendability recover. Re-run this proof on the
exact candidate head. This is isolated SQLite evidence, not a completed
Cloudflare staging downgrade check; that deployed check remains a release gate.

## Customer API hostnames (Cloudflare for SaaS, ENG-1171)

A paying customer's own hostname (`dl-api.senna.works` for Kevin Lee) is a Cloudflare for SaaS custom hostname in the `dl.new` zone. Setup, all via the Cloudflare API (never `wrangler versions deploy`, which does not create routes — ENG-977):
1. Fallback origin `fallback.dl.new` (proxied originless `AAAA 100::` on dl.new), set with `PUT /zones/<z>/custom_hostnames/fallback_origin`; wait for status `active`.
2. `POST /zones/<z>/custom_hostnames {"hostname":"<host>","ssl":{"method":"http","type":"dv"}}`. The response carries `ownership_verification` (TXT `_cf-custom-hostname.<host>`), and the customer adds `CNAME <sub> -> fallback.dl.new`. Their zone is on Cloudflare too (O2O), so the CNAME is proxied. `custom_metadata` is not entitled on our plan (CF error 1413): send only hostname + ssl.
3. Workers routes on zone dl.new to `directionallylocal-free`: `<host>/v1/*`, `<host>/anthropic/*`, `<host>/*` (the Worker 404s every path but `/v1/*` and `/anthropic/*` on a custom host). All four customer-host routes are declared in `wrangler.cloudflare.jsonc` so the canary's post-promote route sync keeps them.
4. **O2O needs a route on the CNAME target.** When the customer's CNAME is proxied, Workers routes match the target (`fallback.dl.new/*`), not the customer hostname; without that route the host 522s. A DNS-only (grey) CNAME needs the opposite: only the `<host>/...` routes match. `fallback.dl.new/*` is declared in `wrangler.cloudflare.jsonc` for this reason; if the fallback target ever changes, update that route in the same change: the sync creates missing routes but never deletes the old one.
5. `POST /admin/config {"customApiHosts": ["<host>"]}` (prod-only override; the staging seed strips `customApiHosts`). Until this is set, non-API paths on the host can reach normal routes.
6. Extend the ENG-1154 skip-bic WAF rule (`eng1154_api_skip_bic`) to the host and to the fallback target: Browser Integrity Check is zone-wide and 403s `Python-urllib` clients. The rule matches `http.host`, and for a proxied O2O CNAME the request host at the edge is the target, so the rule's expression must include the hostnames the edge sees.
7. Verify the accept: `GET https://<host>/v1/models` with the customer's key = 200 and the same body as api.dl.new; streamed chat; `/`, `/admin`, `/web/*`, `/mcp`, `/device`, `/health` = 404; TLS cert SAN is the host; usage on their account; api.dl.new unchanged. After any services/free deploy, check the host still answers and the routes are listed in `GET /zones/<z>/workers/routes`.

## Evidence required to close ENG-801 / ENG-827

Link (1) the real deployment run with SHA, selected split/full path, version ids
and gate numbers, (2) a deliberately throwing staging build's automatic
rollback plus Slack post, (3) monitor forced-failure page after 2 runs and
recovery, and (4) a safe guard test showing hand deploy refused but emergency
rollback permitted. Attach this runbook's merged PR. Do not turn planned runs,
unit simulations or ticket status into claims of a live deployment.

Before first use, resolve the #941 second-review blockers: unknown deployment
status must abort rather than bootstrap; interrupted full/promoted runs must
restore the old version as well as interrupted splits. Do not ship ENG-807
through an unverified rollback path.
