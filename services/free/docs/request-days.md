# Daily request attempts

`GET /v1/admin/analytics/request-days?account=acct_x&from=2026-12-21&to=2027-01-01`

Alternatively use `subscription=sub_example` instead of `account` to resolve a single claimed account from the indexed local checkout table. Unmapped selectors return 404; multiple distinct claimed accounts return 409. An unresolved selector is unknown to the operator, never a zero count. Exactly one selector and both dates are required; duplicate or extra parameters are rejected. No SQL input is accepted.

This uses a read-only indexed `person_daily_person(github_id, day)` range query for **one account per request**, merging the same day across admin flags, plus one global `SELECT MIN(day) AS day FROM person_daily` lookup using the day-first primary key. Counts are **request attempts**, including retries and failovers, not distinct user prompts; the response labels them with `definition: "request_attempts"`. The half-open UTC range includes `from` and excludes `to`: at most 31 completed calendar days, within the preceding 35 UTC days. `to` may be today's UTC midnight, never later. The 35-day lookback is an operational query bound, not a claim that retained `person_daily` rows expire then.

Use the normal admin browser session. Existing authentication, read authorization and rate limiting still apply. Operators must leave **at least 1 second between admin calls**, including across accounts; do not parallelize. Leave the report switch on (`adminReportsOff: true`): this small endpoint does not exempt or enable any heavy report.

`coverage: "retained_daily_rollup"` reflects that `person_daily` is transactionally upserted with requests, was backfilled from raw requests, and is never pruned. `coverageFrom` is the global earliest retained rollup day (`YYYY-MM-DD`), or `null` when the entire table is empty. `admittedAt` is the account's `people.admitted_at` as an ISO UTC timestamp.

For each completed UTC date:

- An actual row returns its count (including an explicit zero) with `status: "observed"`. Admission timestamps may be later than real observed activity: observed evidence always wins.
- An absent row is `requests: null`, `status: "unknown"` when coverage is unavailable or the date precedes `coverageFrom`.
- On or after `coverageFrom`, retained rollup absence proves zero request attempts. An absent date before the UTC calendar day of `admittedAt` is `requests: 0`, `status: "before_account"`; other covered absent dates are `requests: 0`, `status: "observed"`. Admission partway through a UTC day does not make that day `before_account`.

`knownRequests` sums all known request-attempt counts, including proven zeros; `unknownDays` counts only actual unknowns. When `unknownDays` is nonzero, do not claim a complete total. A failed lookup or source read is an error, never evidence of zero.

No raw request-log/finance reads, account-object fanout, billing reconstruction, mutations, PostHog writes/enqueues, or external subscription lookups. The response contains only the account ID, date bounds, fetch time, request-attempt definition, admission timestamp, daily counts and rollup coverage; no identity/contact details or raw request contents.
