# Bounded account token totals (top N)

`GET /v1/admin/analytics/account-tokens?since=1798416000000&until=1798806896000&limit=5`

Real tokens (prompt + completion) per account over whole UTC days from `person_daily`, plus the top N accounts with internal flags. Built for the weekly provider/account breakdown while `adminReportsOff` is on (ENG-1277). Deliberately not in `HEAVY_ADMIN_REPORT_READS`: it does not enable or exempt any heavy report.

Parameters: `since` and `until` integer epoch ms, plus optional `limit` (default 5, max 50). No other or duplicate parameter is accepted; no SQL input.

- `since` must sit on a UTC day boundary (`since % 86400000 == 0`). `since < until <= now`.
- `until` at a UTC day boundary is half-open: the window is `[since, until)`, so a completed day is included only before its next midnight. `until` may fall inside a UTC day only when that day is today's in-progress UTC day (`toDate` is today): today's rows are read as of the request. A historical sub-day cutoff is refused with 400 `invalid_request` because `person_daily` is daily; the read never claims sub-day precision.
- At most 7 whole UTC days per request.
- Source-row cap: 100,000 `person_daily` rows in the window. A bounded count stops at cap + 1 and answers 413 `window_too_large` before any aggregate runs; narrow the window.

Read path: one small Directory RPC (`accountTokenTotals`, SELECT only), aggregates in SQL over the day-leading `person_daily` primary key, no raw request log, no account-object fanout, no writes or enqueue. Existing admin session, authorization and rate limiting apply (leave at least 1 second between admin calls).

## Response

- `source: "person_daily"`, `basis: "retained_daily_rollup"`, `granularity: "utc_day"`, `definition: "real_tokens_prompt_plus_completion"`, `since`/`until` (echo), `sinceIso`/`untilIso`, `fetchedAt`, `fromDate`, `toDate` (inclusive last UTC day), `days`, `rowCap`, `windowRows`, `topLimit`.
- `totals.allRows`: every `person_daily` row in the window (both `is_admin` variants, internal, synthetic and blocked accounts included). `realTokens = promptTokens + completionTokens`.
- `totals.nonAdmin`: `is_admin = 0` rows only, the rows `rollupUsageSummary` sums for the stats feed (internal and synthetic still included). Compare this with the feed's rollup total at the feed's own generation time: the feed is an hourly snapshot and this read is live, so today's partial day can be slightly higher. The two totals are reported separately and never forced to equal each other.
- `top[]`: accounts ranked by `realTokens` over every row in the window (ties by github_id ascending), `shareOfAllRealTokens` rounded to 4 decimals. `login` is `people.login` (`null` when no people row), no emails.
- `labels` on each top account: `admin` (in `ADMIN_GITHUB_IDS`, `people.admitted_via = 'admin'`, or any `is_admin = 1` row in the window), `blocked`, `internal_service` (`internal_accounts`), `synthetic` (login ends with `@synthetic.dl.new`), `unlisted` (no `people` row). Sorted alphabetically.

Example: 28 Dec 00:00 UTC to now (`until` = current epoch ms), `limit=5` covers 28 Dec through today.
