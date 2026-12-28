# Synthetic new user (ENG-981)

Status: implemented. The script is `services/free/scripts/synthetic-new-user.mjs`; its tests are
`services/free/test/synthetic-new-user.test.ts`.

## What it is and why

The synthetic new-user check walks the real Free-plan new-user journey on dl.new:

1. `GET /web/plans` (no auth) and read `freePlan.available` (and `capacityFull`).
2. When the Free pool is available: admin `POST /admin/e2e/login-code`,
   `POST /web/auth/email/verify` with the `Origin` header, `POST /web/api-keys` for a
   `dl_sk_` tool key, then a 1-token `POST /v1/chat/completions` on
   `deepseek/deepseek-v4.1-flash-1214`. After the chat request the key is revoked
   (`DELETE /web/api-keys/{keyId}`, best effort) so no live key is left behind and repeated
   runs cannot fill the account's key slots. The run reuses one test account
   (`SYNTHETIC_EXISTING_EMAIL`, falling back to `synthetic-reuse@<email-domain>`) instead of
   creating a fresh `synthetic-…@synthetic.dl.new` account every run, so it leaves no new
   accounts behind on live.
3. When the Free weekly pool is full (`freePlan.available === false`): per ENG-990/ENG-983 a
   brand-new sign-up must be refused at sign-in before any account or key exists. The script
   performs the login-code and verify steps and expects `POST /web/auth/email/verify` to answer
   `403` with `error.code === "free_plan_unavailable"` and `error.reason === "capacity_full"`.
   That is a healthy run (`pool_full`); it never calls `/web/api-keys` or
   `/v1/chat/completions` for the fresh account. Any other status or body (for example a 200
   that creates an account) fails the run.
4. Existing-account check (`--existing-email` / `SYNTHETIC_EXISTING_EMAIL`): this is the single
   reusable test account. The pool-available branch in step 2 uses it directly. On a pool-full
   run it also signs in, creates one key and makes the same tiny chat request. It must answer
   200 (never `402 free_capacity_full` while under its own weekly cap). It is never flagged
   internal.

This catches capacity, admission, key, auth and routing refusals within 15 minutes instead of
waiting for a user report. Admin calls (`POST /admin/session`, `POST /admin/e2e/login-code`)
retry HTTP 429 `rate_limited` responses with backoff (honouring `Retry-After`) within a
90-second budget before the run is declared failed.

ENG-1172: the key step is safe to repeat. Key names are unique per account, so if a previous
run's `DELETE /web/api-keys/{id}` failed and left a `synthetic-new-user` key behind, the next
`POST /web/api-keys` answers `409 key_name_taken`. The script then lists the account's keys
(`GET /web/api-keys`), deletes every key whose name is exactly `synthetic-new-user`, and retries
the create once; a failure in the list or delete returns a failure detail without throwing. The
key created by the run is revoked in a `finally` block around the chat request, so it is
attempted even if the chat step throws. The chat `POST /v1/chat/completions` is retried once
when it answers HTTP 5xx (not 4xx, not 200); a second 5xx fails the run with that response's
detail.

## Scheduling, state and alerting

A systemd timer on dl-test runs the script every 15 minutes. Each run:

- Reads the state file (`--state-file` / `SYNTHETIC_STATE_FILE`, default
  `/var/lib/dl-synthetic-new-user/state.json`): `{status: "green"|"red", since, lastRunAt,
  lastOkAt?, lastFailureAt?, lastAlertAt?, consecutiveFailures}`. A missing file means green.
- Posts to the #dl-feedback Slack incoming webhook only on a transition:
  - green -> red: one `synthetic-new-user FAIL: <detail> (at <ISO UTC>)` alert.
  - red -> red: no post (one alert per trip, not per run); `consecutiveFailures` increments.
  - red -> green: one `synthetic-new-user OK again: <detail> (recovered <ISO UTC>)` recovery.
  - green -> green: no post.
- If the Slack post itself fails (network or non-2xx), the previous status is left in the state
  file so the next run retries the transition post; a warning goes to stderr and the exit code
  still reflects the check (1 on a failed check, 0 on a good one).
- If no webhook is configured, posting is skipped, state is still updated, and a warning is
  logged to stderr the first time.
- Appends one JSON line per run to the log file (`--log-file` / `SYNTHETIC_LOG_FILE`, default
  `/var/lib/dl-synthetic-new-user/runs.jsonl`): `{at, ok, detail, durationMs, poolFull?,
  existingAccount?, cleanup?}`. Parent directories are created if missing.
- Writes the state file atomically (temp file in the same directory + rename, mode 0600).

## ENG-1115: synthetic account cleanup

Each run also deletes the monitor's own throwaway `@synthetic.dl.new` accounts older than 3 days
via `POST /admin/synthetic-accounts/cleanup` (server-side delete through the admin delete path,
narrowly allowed only for accounts flagged internal with a `synthetic-new-user-` name or unflagged
`@synthetic.dl.new` accounts with no other identity). The existing-account address
(`SYNTHETIC_EXISTING_EMAIL`) is kept. Cleanup runs after every check, is best effort (a failure
only logs a warning and never changes the check result, alert, exit code or state), and loops
while `remaining > 0` up to a small call cap. `runs.jsonl` gains an optional `cleanup` field
(`{skipped, eligible, deleted, failed}`), and `--json` gains `cleanup`.

The script never prints or logs the admin credential, sign-in code, web session token, tool key,
email addresses or webhook URL. Details are truncated and redact `dl_sk_` keys and bearer
values.

## Configuration to enable it

- An allowlisted throwaway identity domain in the live config: `pilotSignup`, `pilotEmails`
  and `e2eAllowlist` via `POST /admin/config`. The default email domain is
  `synthetic.dl.new` (`--email-domain` / `SYNTHETIC_EMAIL_DOMAIN`); fresh emails look like
  `synthetic-<base36 timestamp>-<6 hex>@<domain>` and never use a `+` tag.
- An admin credential: `SYNTHETIC_ADMIN_TOKEN` or `SYNTHETIC_ADMIN_TOKEN_FILE` (falling back
  to `SMOKE_ADMIN_TOKEN` / `SMOKE_ADMIN_TOKEN_FILE`), or
  `SYNTHETIC_ADMIN_SESSION_FILE` pointing at the shared admin session file that `adm.py` keeps
  fresh (`{access_token, expires_at}`), or
  `SYNTHETIC_ADMIN_REFRESH_TOKEN` / `SYNTHETIC_ADMIN_REFRESH_TOKEN_FILE` exchanged at
  `POST /admin/session`. ENG-1100: on dl-test prefer the shared session file; a monitor must not
  hold its own copy of the rotating admin refresh token.
- A Slack incoming webhook URL in `SYNTHETIC_SLACK_WEBHOOK_URL` or a file named by
  `SYNTHETIC_SLACK_WEBHOOK_FILE` / `--webhook-file` (file mode is ignored).
- State and log directories under `/var/lib/dl-synthetic-new-user` (created on demand).
- Optional: `SYNTHETIC_EXISTING_EMAIL` / `--existing-email`: the one reusable test account
  (defaults to `synthetic-reuse@<email-domain>` when unset).
- Optional: `SYNTHETIC_API_BASE`, `SYNTHETIC_SITE_URL`, `SYNTHETIC_TIMEOUT_MS` (default
  30000 ms). Defaults are `https://free.directionallylocal.com` (production serves `/web/*` and `/admin/*` on the free host; `api.dl.new` only proxies `/v1/*` and `/anthropic/*`) and `https://dl.new`.

## Running by hand

```sh
node services/free/scripts/synthetic-new-user.mjs --dry-run
```

`--dry-run` prints the target URLs, email domain, state/log paths and whether the webhook,
existing email and admin credential are configured (never their values), makes no network calls
and writes no files. Add `--json` to a real run for one JSON summary line:
`{ok, detail, status, poolFull, alerted, durationMs, cleanup}`.

Exit codes: 0 run OK (including the expected `pool_full` branch), 1 check failed or
config/credential error, 2 bad arguments.

## Testing the alert path against staging

Staging already has `@staging.dl.new` allowlisted. Point the script at staging with
`--api-base` / `--site-url` and `--email-domain=staging.dl.new`. With a pool-full override the
script should stay OK via the `pool_full` branch and must not post a fake alert to a real
channel: point the webhook at a scratch/test hook or leave it unset in tests. Use temp
`--state-file` and `--log-file` paths so staging runs do not touch the dl-test state.
