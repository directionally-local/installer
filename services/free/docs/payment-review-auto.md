# Payment-review automation (ENG-1256)

`paymentReviewAuto` is a runtime setting with values `off`, `shadow`, and `on`.
Its environment fallback is `PAYMENT_REVIEW_AUTO`; the default is **shadow**.
Invalid values are rejected. No Durable Object method or migration is added.

## Decision tree

Only existing payment-review holds are candidates. Stripe evidence is checked in order:

1. Early fraud warning or dispute on the held charge or its customer: hold.
2. Existing checkout blocklist entry for the customer/card fingerprint, or at least 2 distinct failed PaymentIntents for either identity in the last 24 hours: hold.
3. CVC check other than `pass`, including missing: hold.
4. Risk score at least 75: hold. Missing, non-finite, or out-of-range scores also hold.
5. Otherwise, release is eligible only for supported `country_mismatch`/`elevated` signals, complete clean history, a paid/captured/unrefunded charge, an active matching subscription, and a matching paid invoice.

Failure history uses `payment_intent.payment_failed` **event timestamps**, not PaymentIntent creation timestamps. Multiple failure events for the same PaymentIntent count once per identity. This includes recent failures on old intents and failures followed by a successful retry.

Unreadable, malformed, incomplete or truncated evidence never counts as clean history. Such outcomes remain held with a diagnostic in the log/alert and can still be reviewed manually. Stripe access must permit reading charges, early fraud warnings, disputes, events, payment methods, subscriptions and invoices; permission errors fail closed rather than being skipped.

## Modes and scheduling

- `off`: no automatic evaluation or additional Stripe reads; existing hold handling remains.
- `shadow`: logs and alerts `would release`/`would hold` with the rule and reason. Does not change holds, plans or activation state.
- `on`: fresh evidence is checked again before invoking the same `releaseReviewHold` routine as `POST /admin/payment-review/release`. An unclaimed/unbound payment waits for a later claim before release.

The existing 10-minute cron tick runs a rotating batch of at most 5 candidates. Each evidence evaluation is limited to 3 pages per list, 40 Stripe reads and a 15-second Stripe-read budget; each Stripe read, including response JSON parsing, is bounded to at most 5 seconds. Exceeding any bound holds the payment for manual review.

A new hold includes its evaluation in the existing payment-review alert. Identical delivered observations are deduplicated for 24 hours; changed reasons or release outcomes are distinct. Failed deliveries retry, including notifications for a release that already completed. Held alerts retain the subscription-specific manual release command. No refund, cancellation or account-block action is added.

## Rollout

Ship the code with the shadow default through the normal reviewed canary process. Compare shadow decisions against manual review for about 3 days before considering `paymentReviewAuto: "on"`. Keep that switch separate from the code deployment. Use `off` to stop automation without changing existing holds.

Tests: `npx tsx --test services/free/test/payment-review-auto.test.ts services/free/test/payment-review.test.ts services/free/test/runtime-config.test.ts`. Fixtures use synthetic IDs and the source attributes specified in ENG-1256, not raw customer records. The full installer test command belongs in CI/throwaway environments because its install-script tests are unsafe on an agent host.
