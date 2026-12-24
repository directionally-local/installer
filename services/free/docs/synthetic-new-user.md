# Synthetic new user (ENG-981)

Status: implemented. The script is `services/free/scripts/synthetic-new-user.mjs`; its tests are
`services/free/test/synthetic-new-user.test.ts`.

## What it is and why

The synthetic new-user check walks the real Free-plan new-user journey on dl.new:

1. `GET /web/plans` (no auth) and read `freePlan.available` (and `capacityFull`).
2. When the Free pool is available: the monitor reuses one test account per UTC day
   (`synthetic-<base36 day>-daily@<domain>`). The first run of a UTC day signs up that fresh
   account, so new-account creation is still checked daily; later runs sign in to the same
   account. Each run does admin `POST /admin/e2e/login-code` for that address,
   `POST /web/auth/email/verify` with the `Origin` header, `POST /web/api-keys` for a
   `dl_sk_` tool key, then a 1-token `POST /v1/chat/completions` on
   `deepseek/deepseek-v4.1-flash-1214`. After the chat request the key is revoked
   (`DELETE /web/api-keys/{keyId}`, best effort) so no live key is left behind and repeated
   existing-account runs cannot fill the account's key slots. After the chat succeeds, the
   account is flagged internal via `POST /admin/people/{accountId}/internal` (best effort)
   with the day-stable name `synthetic-new-user-<base36 day>`, so it is excluded from stats,
   funnel and people counts.
3. When the Free weekly pool is full (`freePlan.available === false`): per ENG-990/ENG-983 a
   brand-new sign-up must be refused at sign-in before any account or key exists. This branch
   still uses a fresh random address per run (`synthetic-<base36 timestamp>-<6 hex>@<domain>`)
   because the refusal happens before any account exists and a never-seen address is required
   to observe it. The script performs the login-code and verify steps and expects
   `POST /web/auth/email/verify` to answer `403` with
   `error.code === "free_plan_unavailable"` and `error.reason === "capacity_full"`. That is a
   healthy run (`pool_full`); it never calls `/web/api-keys` or `/v1/chat/completions` for
   the fresh account. Any other status or body (for example a 200 that creates an account)
   fails the run.
4. Optional existing-account check (`--existing-email` / `SYNTHETIC_EXISTING_EMAIL`): on every
   run, whether the pool is full or not, an existing throwaway Free account signs in, creates one
   key and makes the same tiny chat request. It must answer 200 (never `402 free_capacity_full`
   while under its own weekly cap). It is never flagged internal.

This catches capacity, admission, key, auth and routing refusals within 15 minutes instead of
waiting for a user report. Admin calls (`POST /admin/session`, `POST /admin/e2e/login-code`,
`POST /admin/people/{id}/internal`) retry HTTP 429 `rate_limited` responses with backoff
(honouring `Retry-After`) within a 90-second budget before the run is declared failed.

## Scheduling, state and alerting

A systemd timer on dl-test runs the script every 15 minutes. The monitor reuses one test
account per UTC day (`synthetic-<base36 day>-daily@<domain>`): the first run of a UTC day
creates that fresh account (the daily new-account signup check), and later runs sign in to the
same account and flag it internal with the day-stable name
`synthetic-new-user-<base36 day>`. The `pool_full` branch still uses a fresh random address
per run because the refusal happens before any account exists. Each run:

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
  existingAccount?}`. Parent directories are created if missing.
- Writes the state file atomically (temp file in the same directory + rename, mode 0600).

The script never prints or logs the admin credential, sign-in code, web session token, tool key,
email addresses or webhook URL. Details are truncated and redact `dl_sk_` keys and bearer
values.

## Configuration to enable it

- An allowlisted throwaway identity domain in the live config: `pilotSignup`, `pilotEmails`
  and `e2eAllowlist` via `POST /admin/config`. The default email domain is
  `synthetic.dl.new` (`--email-domain` / `SYNTHETIC_EMAIL_DOMAIN`). The reusable daily
  address looks like `synthetic-<base36 day>-daily@<domain>`; the `pool_full` branch uses a
  fresh random address `synthetic-<base36 timestamp>-<6 hex>@<domain>` per run. Neither ever
  uses a `+` tag.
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
- Optional: `SYNTHETIC_EXISTING_EMAIL` / `--existing-email` for the existing-account check.
- Optional: `SYNTHETIC_API_BASE`, `SYNTHETIC_SITE_URL`, `SYNTHETIC_TIMEOUT_MS` (default
  30000 ms). Defaults are `https://free.directionallylocal.com` (production serves `/web/*` and `/admin/*` on the free host; `api.dl.new` only proxies `/v1/*` and `/anthropic/*`) and `https://dl.new`.

## Running by hand

```sh
node services/free/scripts/synthetic-new-user.mjs --dry-run
```

`--dry-run` prints the target URLs, email domain, state/log paths and whether the webhook,
existing email and admin credential are configured (never their values), makes no network calls
and writes no files. Add `--json` to a real run for one JSON summary line:
`{ok, detail, status, poolFull, alerted, durationMs}`.

Exit codes: 0 run OK (including the expected `pool_full` branch), 1 check failed or
config/credential error, 2 bad arguments.

## Testing the alert path against staging

Staging already has `@staging.dl.new` allowlisted. Point the script at staging with
`--api-base` / `--site-url` and `--email-domain=staging.dl.new`. With a pool-full override the
script should stay OK via the `pool_full` branch and must not post a fake alert to a real
channel: point the webhook at a scratch/test hook or leave it unset in tests. Use temp
`--state-file` and `--log-file` paths so staging runs do not touch the dl-test state.
