# stats Worker (ENG-406)

Serves the stats feed snapshot at `https://api.dl.new/stats.json` from Cloudflare KV instead of a git file.

## Routes

| Route | Method | Auth | KV base key | Content-Type |
| --- | --- | --- | --- | --- |
| `/stats.json` | GET | `STATS_READ_KEY` | `latest` | `application/json; charset=utf-8` |
| `/stats.json` | PUT | `STATS_WRITE_KEY` | `latest` | — |
| `/stats.md` | GET/PUT | read/write key | `latest-md` | `text/markdown; charset=utf-8` |
| `/stats/users.csv` | GET/PUT | read/write key | `latest-users-csv` | `text/csv; charset=utf-8` |
| `/stats/alert` | POST | `STATS_WRITE_KEY` | — | — |

Auth is `Authorization: Bearer <token>`. The read key never authorizes writes and the write key never authorizes reads. If the required secret is not configured the Worker fails closed with `503 {"error":"not-configured"}`.

GET returns the stored bytes with `cache-control: no-store` and `x-generated-at`. A missing feed is `503 {"error":"no-feed"}`; a feed older than 6 hours (or with a missing/invalid `generatedAt`) is `503 {"error":"stale"}` with `x-feed-stale: 1` and no old data.

A **partial snapshot** is never served, however fresh its `generatedAt`. When the snapshot job runs with `adminReportsOff` on it publishes a fresh timestamp but skips the heavy reads (`usage: null`) and records them in a top-level `reportsOffSkipped` array. If `/stats.json` has a non-empty `reportsOffSkipped` array, GET returns the same `503 {"error":"stale"}` response with `x-feed-stale: 1`, `x-generated-at`, `cache-control: no-store` and an extra `x-feed-partial: 1`; the body is not served. An empty array, an absent field, or a non-array value is a normal snapshot and is served as `200`. `/stats.md` and `/stats/users.csv` are unaffected.

PUT `/stats.json` requires a JSON object with a string `generatedAt`; `/stats.md` and `/stats/users.csv` require the `x-generated-at` header. Bodies over 2 MiB are rejected with `413`. Each write stores the base key with no expiry and a history copy at `<base>:<YYYY-MM-DDTHH>` with a 30-day TTL.

## KV keys

- `latest`, `latest-md`, `latest-users-csv` — current snapshots, metadata `{ generatedAt }`.
- `latest:<hour>`, `latest-md:<hour>`, `latest-users-csv:<hour>` — hourly history, 30-day TTL.
- `alert:last` — epoch ms of the last alert email, 2-hour TTL.

## Alerts

`POST /stats/alert` (write key) sends one plain-text email to `ALERT_EMAIL_TO` from `ALERT_EMAIL_FROM` (default `alerts@dl.new`) through the `ALERT_EMAIL` `send_email` binding, at most once per hour. The hourly cron (`17 * * * *`) checks `latest` and alerts when the snapshot is missing, has no valid `generatedAt`, is older than 6 hours, or is fresh but partial (`reportsOffSkipped` non-empty, e.g. `stats feed partial: generatedAt <raw> (reportsOffSkipped: <n> reads skipped)`). All alerts share the same one-per-hour rate limit.

## Deploy config

`wrangler.cloudflare.jsonc` binds `STATS_KV` (namespace created 17 Dec 2026, id in the config), `ALERT_EMAIL`, and the route `api.dl.new/stats*`. Set `STATS_READ_KEY`, `STATS_WRITE_KEY`, and `ALERT_EMAIL_TO` as Worker secrets/vars.

## Tests

```sh
npx tsx --test services/stats/test/stats.test.ts
```
