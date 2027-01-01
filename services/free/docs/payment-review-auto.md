# Payment-review automation (ENG-1256)

`paymentReviewAuto` is a runtime setting with values `off`, `shadow`, and `on`.
Its environment fallback is `PAYMENT_REVIEW_AUTO`; the default is **shadow**.
Invalid values are rejected. No Durable Object method or migration is added.

## Decision tree

Only existing payment-review holds are candidates. Stripe evidence is checked in order:

1. Early fraud warning or dispute on the held charge (`charge=` filter on both lists): hold.
2. Existing checkout blocklist entry for the customer/card fingerprint, at least 2 distinct failed PaymentIntents for the customer or the card fingerprint in the last 24 hours, or at least 2 distinct failed card fingerprints for the customer in the last 24 hours (card cycling on one PaymentIntent): hold.
3. CVC check other than `pass`, including missing: hold.
4. Risk score at least 75: hold. Missing, non-finite, or out-of-range scores also hold.
5. Otherwise, release is eligible only for supported `country_mismatch`/`elevated` signals, complete clean history, a paid/captured/unrefunded charge, an active matching subscription, and a matching paid invoice.

Rule 1 and the PaymentIntent history are read per payment: the early-fraud-warning and dispute lists are filtered by `charge=`, and the 24h failure scan only judges events attributable to this customer (its failures still fail closed when unreadable) or carrying this card's fingerprint. A failure for another customer or another card is skipped without a Stripe read; it never turns a verdict into a hold. A card-testing wave therefore neither skews nor exhausts the evaluation.

Failure history uses `payment_intent.payment_failed` **event timestamps**, not PaymentIntent creation timestamps. Multiple failure events for the same PaymentIntent count once per identity; different card fingerprints on that same PaymentIntent count separately for the customer (card cycling). This includes recent failures on old intents and failures followed by a successful retry.

Malformed or truncated evidence (missing/repeated ids, non-integer event times, missing payment-method or card fingerprint on this customer's failure) never counts as clean history; such outcomes remain held with a fixed diagnostic in the log/alert and can still be reviewed manually. Unreadable Stripe evidence (errors, timeouts, exhausted bounds) also holds. A Stripe HTTP failure is reported with its status (e.g. `lookup failed: Stripe HTTP 403`) and a timeout as `lookup timed out`; Stripe response bodies and messages are never included. Stripe access must permit reading charges, early fraud warnings, disputes, events, payment methods, subscriptions and invoices; permission errors fail closed rather than being skipped.

## Modes and scheduling

The evaluation runs **only in the existing 10-minute cron tick**, a rotating batch of at most 5 candidates; the webhook and claim paths never evaluate (the customer never waits on Stripe reads beyond the hold decision itself).

- `off`: no automatic evaluation or additional Stripe reads; existing hold handling remains.
- `shadow`: logs one verdict `would release`/`would hold` with the rule and reason per held payment, posted once to #product-eng with **no mention** and never repeated. Does not change holds, plans or activation state.
- `on`: fresh evidence is checked again before invoking the same `releaseReviewHold` routine as `POST /admin/payment-review/release`. One alert per payment (the held verdict once; or the release outcome, retried until sent if delivery failed). An unclaimed/unbound payment waits for a later claim before release.

Each evidence evaluation is limited to 3 pages per list, 40 Stripe reads and a 15-second Stripe-read budget; each Stripe read, including response JSON parsing, is bounded to at most 5 seconds. Exceeding any bound holds the payment for manual review. The sweep claim is taken at most once per 10-minute window, and only when the mode is not `off`.

In `shadow` a verdict is recorded only after Slack confirms delivery, so a failed post retries on the next sweep; once delivered, that payment is not evaluated or posted again (no 24h re-alert, even if the evidence changes). In `on` the outcome alert (held or released) is the payment's one alert, and a release that completed without its outcome alert delivered is retried without repeating activation. Manual alerts (`PAYMENT HELD`, lookup failed) keep their existing mentions and the subscription-specific manual release command. No refund, cancellation or account-block action is added.

## Rollout

Ship the code with the shadow default through the normal reviewed canary process. Compare shadow decisions against manual review for about 3 days before considering `paymentReviewAuto: "on"`. Keep that switch separate from the code deployment. Use `off` to stop automation without changing existing holds.

Tests: `npx tsx --test services/free/test/payment-review-auto.test.ts services/free/test/payment-review.test.ts services/free/test/runtime-config.test.ts`. Fixtures use synthetic IDs and the source attributes specified in ENG-1256, not raw customer records. The full installer test command belongs in CI/throwaway environments because its install-script tests are unsafe on an agent host.
