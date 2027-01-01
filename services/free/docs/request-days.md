# Daily request counts

`GET /v1/admin/analytics/request-days?account=acct_x&from=2026-12-21&to=2027-01-01`

Alternatively use `subscription=sub_example` instead of `account` to resolve a single claimed account from the indexed local checkout table. Unmapped selectors return 404; multiple distinct claimed accounts return 409. Exactly one selector and both dates are required; duplicate or extra parameters are rejected. No SQL input is accepted.

This is a read-only indexed `person_daily_person(github_id, day)` query for **one account per request**, merging the same day across admin flags. The half-open UTC range includes `from` and excludes `to`: at most 31 completed calendar days, within the preceding 35 UTC days. `to` may be today's UTC midnight, never later. The 35-day lookback is an operational query bound, not a claim that retained `person_daily` rows expire then.

Use the normal admin browser session. Existing authentication, read authorization and rate limiting still apply. Operators must leave **at least 1 second between admin calls**, including across accounts; do not parallelize. Leave the report switch on (`adminReportsOff: true`): this small endpoint does not exempt or enable any heavy report.

`coverage: "observed_rows_only"` means missing rows are **unknown**, represented by `requests: null`, not zero. An observed zero stays zero. Absence of `person_daily` rows is not proof of inactivity. `knownRequests` sums observed rows only; when `unknownDays` is nonzero, do not claim a complete total.

No raw request-log/finance reads, account-object fanout, billing reconstruction, mutations, PostHog writes/enqueues, or external subscription lookups. The response contains only the account ID, date bounds, fetch time, daily counts and coverage.
