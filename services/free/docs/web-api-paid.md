# dl.new paid launch: the web API (contract)

Status: draft for the 1 Dec 2026 launch. Part A (accounts, Stripe, keys, cli-login, usage
read-out) implements this file; part B (plan limits, metering, fallback, warnings, GPT-6 bonus,
free cutoff) fills the fields marked **[B]**. Open questions are at the end; add yours there.

## Basics

- **Base URL**: the free service, `SERVICE = https://free.directionallylocal.com` (the dl.new
  pages already call it directly). Every path below is relative to it.
- **CORS**: `/web/*` answers only `https://dl.new` and `https://api.dl.new` (WEB_SIGNUP_URL's and
  WEB_API_URL's origins). Methods `GET, POST, PUT, DELETE, OPTIONS`; headers `authorization,
  content-type`. A request with another `Origin` is 403 `forbidden_origin`.
- **JSON** in and out. Every response is `cache-control: no-store`.
- **Errors**: `{"error": {"code": "<code>", "message": "<one sentence for the person>", ...extra}}`
  with the HTTP status. The page shows `message` as is. `429 rate_limited` always carries
  `retryAfter` (seconds) and a `retry-after` header.
- **Web session** (the "web token"): a bearer JWT (`Authorization: Bearer <token>`), returned by
  every sign-in endpoint below. It lives **7 days** (`expiresIn` seconds in the response); the page
  keeps it in `localStorage` and sends it on every `/web/*` call that needs an account. 401
  `invalid_token` means "sign in again" (expired, signed out, or the account was blocked).
  Old GitHub web sessions (1 hour, from `/web/session`) keep working on the old endpoints.
  Every sign-in response also sets the `__Host-dl_session` cookie (the same JWT; `Path=/;
  Max-Age=604800; HttpOnly; Secure; SameSite=Lax`; the legacy `/web/session` uses its 1 hour).
  During the compat window the JSON body still carries `token` and `expiresIn`, and `/web/*`
  accepts either `Authorization: Bearer <token>` or the cookie — the cookie is read only when the
  request has an `Origin` of dl.new or `WEB_API_URL` (a missing or foreign Origin ignores it).
  Sign-out and revoking every session (without `keepCurrent`) clear the cookie.
- **Ids**: `accountId` is `acct_<base36>`, opaque to the page. Accounts made before the paid
  launch keep working; their GitHub sign-in is now one *identity* of the account.
- **Times** are ISO 8601 UTC strings. **Money** is USD with cents (`7`, `20`, `60`).
- **Plans**: `"lite" | "starter" | "plus" | "max"` (plus the Fast line). A plan id never changes meaning; prices live in Stripe.

## 1. Plans and checkout (no account yet)

### GET /web/plans

No auth. What the plan cards show.

```json
{
  "plans": [
    {
      "id": "starter", "name": "dl.new Starter", "priceUsd": 7, "interval": "month",
      "description": "62M DeepSeek, or 100M Hy4, or 20M GLM a week (95.5% caching applied). Weekly budget resets Mon 00:00 UTC.",
      "models": [
        {"id": "deepseek/deepseek-v4.1-flash-1214", "name": "DeepSeek V4.1 Flash 1214",
         "tokensPerWeek": 62000000, "approx": "~62M", "countedTokensPerWeek": 3974200,
         "text": "DeepSeek V4.1 Flash: up to 62M a week from the shared budget (95.5% caching applied)"}
      ]
    },
    {"id": "plus", "name": "dl.new Plus", "priceUsd": 20, "interval": "month", "models": [ ... ]},
    {"id": "max",  "name": "dl.new Max",  "priceUsd": 60, "interval": "month", "models": [ ... ]}
  ],
  "caching": {"assumedCachedShare": 0.955, "label": "(95.5% caching applied)",
              "cachedTokenWeight": 0.02, "realToCounted": 0.0641},
  "resets": "Mon 00:00 UTC",
  "promo": {"active": true, "percentOff": 50, "label": "first month, ends Mon 30 Nov",
            "endsAt": "2026-12-01T00:00:00.000Z"},
  "gpt6Bonus": {"enabled": false, "label": "launch bonus, through 31 Jan 2027",
                "line": "$2/week of GPT-6.1 Sol usage in dl", "weeklyUsd": 2, "fullyClaimed": false,
                "fullyClaimedText": "GPT-6 launch bonus: fully claimed", "endsAt": "2027-02-01T00:00:00.000Z"},
  "signIn": {"google": true},
  "available": true,
  "speed": {"basis": "routing-floor", "min": {"free": 60, "paid": 200},
            "target": {"paid": 300}, "ultraTargetTps": 1200}
}
```

- `signIn.google`: "Continue with Google" is on (§ 2, Google); the pages hide its button when false.
- `referralMonths.available`: whether paid referral free months are enabled (`referralMonthsMax > 0`). Pages show the invite-offer picker only when true; missing means unavailable (older service). This is availability, not an individual buyer's reward eligibility.
- `speed` (ENG-940): the **speed floors** shown on `/pricing`, read from the live tiered-routing
  settings (`tierMinTokensPerSecond.free`, `tierMinTokensPerSecond.paid`,
  `tierTargetTokensPerSecond.paid`, `ultraTargetTps`; see `routing.tiered.rules` on
  `/admin/providers`): `min.free` and `min.paid` are the minimum tok/s the router keeps per plan
  tier, `target.paid` is the paid tier's target above its floor, `ultraTargetTps` is Ultra Fast's
  target. Never a measured median: speeds fluctuate and routing enforces a floor per plan.
  `basis: "routing-floor"` lets a cached copy be told apart from the earlier measured payload.
  Free and Paid are **both null** unless both are positive and Paid > Free; Paid's target is null
  with its floor; a missing Ultra Fast target is null. Nothing is exposed for internal accounts.
  The object is cached in memory for 10 minutes (a backwards clock invalidates it).
  `GET /v1/speed` returns it alone with `Cache-Control: public, max-age=600`;
  `/v1/plans` and `/web/plans` carry the same `speed` field but retain their HTTP cache policy.
  (`routing.tiered.observedSpeed` and `observedUltraFast` remain the admin-only measured medians.)

- `tokensPerWeek` is **real** tokens at the assumed caching mix (what the page shows, always with
  `caching.label`); `countedTokensPerWeek` is what is enforced. Both come from part B's
  `planCatalog()` (`plans.ts` `planLimits()`), so they follow the runtime settings
  `planTokens.<plan>.<model>` and the live `cachedTokenWeight`; prices and names are
  `plan-prices.ts`'s.
- `holidayBoost` (ENG-1012): present only while the `holidayBoost` runtime setting
  (`{startAt, endAt, multiplier}`, Unix ms, start inclusive, end exclusive) is active:
  `{"multiplier": 2, "endsAt": "<ISO>"}`. While active, every paid plan's `budget`, per-model
  `realTokensPerWeek` / `countedTokensPerWeek` and text lines are multiplied by `multiplier` (the
  same helper the meter and refusals use); Free and top-up packs are unchanged. It disappears
  outside the window and after `multiplier` returns to 1.
- `gpt6Bonus`: the launch bonus offer (`plan-usage.ts` `bonusOffer`); `fullyClaimed: true` → the
  card shows `fullyClaimedText`.
- `promo`: the launch offer (Black Friday 2026). `active: true` only while plan Checkouts get the
  coupon (runtime settings `promoCouponId`, `promoStartsAt` 2026-11-27T00:00:00Z inclusive,
  `promoEndsAt` 2026-12-01T00:00:00Z exclusive; missing or "none" means no end and
  `endsAt: null`, `promoPercentOff` 50, `promoLabel`); otherwise
  `{"active": false, "percentOff": null, "label": null, "endsAt": null}`. Each plan then has
  `promoPriceUsd` (3.5 / 10 / 30 at 50%; null when inactive): the first month's price. A page
  shows a discount only when `promo.active` is true. `GET /v1/plans` carries the same `promo`
  and, per plan, `priceUsd` and `promoPriceUsd`.
- No refund line: no page or email promises a refund (refunds are the owner's call, below).
- `available: false` while STRIPE_SECRET_KEY or a plan's price id is missing: show the cards but
  disable the button.

### POST /web/checkout/plan {plan, quantity?, seats?, campaign?, referralOffer?}

No auth needed. Starts Stripe Checkout for a plan. → `200 {"url": "https://checkout.stripe.com/...", "sessionId": "cs_...", "trial": false, "seats": 1}`; the page sets `location = url`.
Optionally `Authorization: Bearer <web token>` when the person is signed in: an account that had
a card trial gets no trial on this Checkout (`trial: false`). A missing or stale token is no
error (treated as signed out).

- Subscription mode, the plan's Stripe Price (STRIPE_PRICE_STARTER / _PLUS / _MAX), promotion
  codes off, Radar on (Stripe default), Stripe Tax as dl Pro has it.
- **Seats (ENG-745)**: `quantity` (a whole number 1..10000, default 1) is the subscription's seat
  count on one subscription; Starter, Plus and Max only (400 `seats_not_available` at quantity
  above 1 on Lite or the Fast line; 400 `invalid_quantity` for anything else). The Checkout line
  item carries `line_items[0][quantity]=N` and the session and subscription metadata carry
  `seats=N` when above 1. `seats: true` (boolean) marks the seats flow (the /teams page sends it
  with its stepper quantity); any `quantity` above 1 is a seats flow too. **Launch offer**: in the
  seats flow Max never gets the coupon (`plan === "max"` with `seats: true` or `quantity > 1`);
  Starter and Plus keep it at any N (Stripe discounts the whole first invoice). A plain Max
  Checkout (no flag, quantity 1, e.g. /pricing) keeps the offer. No card trial when `quantity` is
  above 1.
- **Signed-in account on the SAME plan**: when `Authorization: Bearer <web token>` names an
  account on that plan with `proState` `active` or `past_due` (not trialing), no Checkout is
  made; the existing subscription's quantity goes up by `quantity` seats, prorated
  (`always_invoice`, charged at once; the response's `amountDueUsd` is the charge from the
  expanded proration invoice), and the answer is `200 {"updated": true, "plan": "plus", "seats": 3,
  "seatsLabel": "3 × Plus", "amountDueUsd": ..., "url": null, "sessionId": null, "trial": false}`.
  402 `payment_failed` on a declined card (nothing changes).
- **Signed-in account on a DIFFERENT plan**: with a valid session and a current plan
  (`paidPlan` set) other than the one asked for, no Checkout is made and nothing is charged:
  `409 {"error": {"code": "different_plan", "message": "You're on Plus — change plans at
  dl.new/billing.", "plan": "plus"}}`. Only a same-plan bump or a signed-out buyer gets `url`.
- **Launch offer**: inside the `promo` window the session gets `discounts[0][coupon]=<promoCouponId>`
  (a Stripe coupon, duration "once": the first invoice only, renewals at full price) and
  `metadata[promo]`; `allow_promotion_codes` is left out then (Stripe takes one or the other),
  so no code can be typed either way. If Stripe refuses the coupon (not created, expired, used
  up), Checkout never fails: the session is created again without it, `promoCouponId` turns
  itself off (config change log, a warning, an alert to the owner, and `/web/plans` stops showing
  the offer), and the owner turns it back on with `POST /admin/config {"promoCouponId": "dlnew-bf-2026"}`.
  The completed session's discount (`total_details.amount_discount`, the coupon) is kept on the
  paid checkout (`promo` in the admin list) and drives the welcome email's offer line.
- **Invite-link checkout: one offer only (ENG-932)**: a referral visit (the invite link's
  `utm_source=invite` / `utm_medium=referral` first touch, or the flat `campaign`) chooses one of
  the two offers with the optional body field `referralOffer` (400 `invalid_request` for any
  other value). `"promo"` = the 50%-off launch-offer coupon on the session, no referral marker.
  `"month2"` (or omitted, as older pages send) = the referral path: no launch-offer coupon, and
  `metadata[referralPath]=month2` on both the Session and `subscription_data.metadata`. Exactly
  one applies: a referred buyer never gets both. When `referralMonthsMax <= 0`, invite visits
  always use normal promo eligibility (even with `"month2"` or no selection), and never receive a
  referral marker, including after a coupon refusal. If `"promo"` is asked for when no coupon is
  available on this Checkout (offer off, Fast or Lite plan, Max teams flow, account already
  paying, or Stripe refuses the coupon), the referral path is used. Non-referred buyers are
  unchanged: the promo coupon as above and no marker. The invitee's month-2-free credit (paid
  referral, ENG-695) is granted only to a subscription carrying `referralPath=month2` whose
  first paid invoice was not discounted; the inviter's free month follows the same path, and
  the runtime setting `referralInviterOnPromoPath` (default off) turns the inviter's month on
  for the 50%-off promo path too (the invitee still never gets month 2 free there).
- `success_url = https://dl.new/account?session_id={CHECKOUT_SESSION_ID}`,
  `cancel_url = https://dl.new/?plan=<plan>` (back to the plan step with the card selected).
- `campaign` (optional): the first-touch link tags, as `/v1/telemetry/web` takes them. They go on the Session and subscription metadata (`campaign`, `utm_source`, `utm_medium`, `utm_ref`) and count as the campaign's `checkout_started`; the webhook counts `trial_started` and `paid` (README, Link campaigns). Attribution only: nothing else about the Checkout changes.
- **Terms consent with the EU/UK withdrawal waiver** (runtime setting `checkoutTermsConsent`,
  default on): `consent_collection[terms_of_service]=required` and the checkbox text
  (`custom_text[terms_of_service_acceptance][message]`): "I want my dl.new plan to start right
  away and understand I lose my 14-day right to withdraw once it starts. [Terms](https://dl.new/terms)."
  Stripe requires a terms of service URL in the account's public details (Dashboard → Settings →
  Public details); without it Stripe refuses the session. Checkout never fails for that: the
  service starts it again without the consent and turns `checkoutTermsConsent` off (in the config
  change log, a warning in the logs, an alert to the owner that those buyers keep their 14-day
  withdrawal right, which refund eligibility honours); the owner turns it back on with
  `POST /admin/config {"checkoutTermsConsent": true}` once the URL is set. The time of the
  consent is kept on the paid checkout (`termsAcceptedAt` in the admin list).
- Errors: 400 `invalid_plan`; 400 `invalid_request` (`seats` not a boolean); 400
  `invalid_quantity`; 400 `seats_not_available`; 409 `different_plan` (signed-in account on
  another plan; no Checkout, no charge); 402 `payment_failed` (same-plan seat bump, card
  declined); 503 `billing_unavailable`; 502 `billing_error`; 429 `rate_limited` (20 an hour per
  network).
- **Card-testing block (ENG-1135)**: a signed-out Checkout whose email or `dl_vid` visitor id (from
  the cookie, only with a dl.new Origin) has 3 failed first payments in the last hour is refused
  for 24h: 429 `checkout_blocked`, `retryAfter` (seconds) and a `retry-after` header, no Stripe
  call. A failed first payment counts from Stripe's `payment_intent.payment_failed` event
  (description "Subscription creation") of the customer's plan Checkout; a renewal ("Subscription
  cycle") never does. When a key trips, the customer's open Checkout Session is expired too
  (`POST /v1/checkout/sessions/:id/expire`), so cards can't be retried inside the session. Signed-in
  accounts are never refused. `GET /admin/paid/checkout-blocklist` lists the blocked keys and how
  long each has left.

### GET /web/checkout/:sessionId

No auth: the Checkout Session id is the secret (it is in the success URL and the claim email).
What dl.new/account shows before the account step.

```json
{"sessionId": "cs_...", "status": "paid", "plan": "starter", "seats": 1, "emailHint": "a•••@gmail.com",
 "claimable": true, "claimBy": "2026-12-08T10:00:00.000Z"}
```

- `status`: `"paid"` (waiting for an account), `"claimed"` (already linked: sign in instead),
  `"unpaid"` (Checkout not finished: back to the plan step), `"expired"` (older than 7 days
  unclaimed: contact support; the admin list has it).
- Errors: 404 `checkout_not_found` (unknown, or not a dl.new plan checkout).

## 2. Sign-up and sign-in

An account is created **only** with a paid, unclaimed checkout (`sessionId`), except that a
GitHub account that already used the free tier is an account already. With `sessionId`, the
sign-in also **claims** the checkout: the Stripe customer and subscription are linked to the
account, the Stripe customer's email is set to the verified email, and the plan starts. Without
a `sessionId`, a verified sign-in (email code, GitHub or Google) whose email bought an
unclaimed, still claimable paid Checkout claims that Checkout onto the account (creating it if
needed); the email-code start sends the plain sign-in code email for such an address, not the
"pick a plan" welcome (ENG-675).

Every sign-in endpoint answers the same **session response**:

```json
{
  "token": "<web token>", "expiresIn": 604800,
  "account": { ...GET /web/account's body... },
  "created": true,
  "claimed": {"plan": "starter", "sessionId": "cs_..."}
}
```

`claimed` is null when nothing was claimed. For a card trial Checkout it also has `"trial":
"started"` (the free tokens are on), or `"trial": "repeat"`: the account had a card trial
already, so there are no free tokens and the plan starts now (the card is charged; the page
should say so). Errors common to all of them:

| status | code | when |
|---|---|---|
| 403 | `no_account` | no account for this email/GitHub/Google and no `sessionId`: "Pick a plan at dl.new first." After a verified sign-in it also carries `pending: {token, email, expiresIn: 3600}` (see below) |
| 404 | `checkout_not_found` | `sessionId` unknown or not a plan checkout |
| 409 | `checkout_claimed` | `sessionId` already linked to another account |
| 410 | `checkout_expired` | unclaimed for more than 7 days; its subscription is cancelled then (no refund: the owner's call, alerted with the admin refund command) |
| 402 | `checkout_unpaid` | Checkout not paid |
| 409 | `already_subscribed` | the account already has an active plan on a different tier; the new checkout stays unclaimed, its subscription is cancelled and its first payment refunded at once (the owner is alerted). A Checkout on the SAME plan merges instead: the existing subscription takes the bought seats (`seats` added, prorated), the second subscription is cancelled and its payment refunded, and `claimed` answers `{"plan", "sessionId", "seats", "merged": true}` |
| 403 | `blocked` | the account is blocked |

### Email (6-digit code)

**POST /web/auth/email/start {email, sessionId?}** → `200 {"sent": true, "resendAfter": 30, "expiresIn": 600}`

- Sends a 6-digit code to `email` (from the user-email sender, no unsubscribe header). One live
  code per address; a new send replaces it.
- Without `sessionId` (sign-in) the answer is the same whether the address has an account or
  not. An address with no account gets the code inside a short welcome (subject "Your dl.new
  sign-in code", with "To finish setting up, pick a plan: https://dl.new" and Starter's price,
  plus the card trial's tokens "(95.5% caching applied)" while card trials are open); entering it
  answers 403 `no_account` with `pending` (see the pending session below), like GitHub and Google.
  Sign-in codes have stricter limits, the same for every address: per address 3 an hour and 10 a
  day, per network 10 an hour (on top of the ones below).
- ENG-1138: an address that already has an account gets the plain code email instead of the
  "pick a plan" welcome (any email identity, Google identity label, recorded GitHub verified
  email, or contact email). The HTTP answer is the same either way.
- Errors: 400 `invalid_email`; 400 `email_disposable` (the vendored disposable-domain list or the
  admin blocklist); 429 `resend_too_soon` (`retryAfter`, under 30 s since the last code to this
  address); 429 `rate_limited` (per address: 5 an hour; per network: 20 an hour); 503
  `email_unavailable` (no email transport configured, or the day's `emailCodesDailyMax` used up).

**POST /web/auth/email/verify {email, code, sessionId?}** → the session response.

- Codes expire after 10 minutes and allow 5 wrong tries, then the code is dead.
- An address with no email identity that matches a Google identity's verified address, or a
  GitHub account's verified sign-up address, signs into that account and links the email identity
  to it (ENG-1138); the start sends the plain sign-in code email for such an address. An email
  identity already linked to another account is never moved. `people.email_norm` (the contact
  email) is never matched.
- Errors: 400 `invalid_code` (`attemptsLeft`); 400 `code_expired` (also after 5 wrong tries:
  ask for a new code); plus the common ones.

### GitHub (verified primary email)

**GET /web/auth/github?return=<page>&state=<random>** (a browser navigation, not fetch)

- `return`: `https://dl.new/account`, `https://dl.new/signin` or `https://dl.new/cli-login`
  (exact match; anything else is a 400 page). `state`: the page's own random value, 16–128 of
  `[A-Za-z0-9_-]`, kept in `sessionStorage`.
- Redirects to GitHub with scope `user:email`. On return the service reads the **primary,
  verified** email (`/user/emails`); without one the page gets `#error=github_no_verified_email`.
- Ends with `303 <return>#signin=<one-time code>` (or `#error=<code>`; codes: `github_cancelled`,
  `github_failed`, `github_no_verified_email`, `expired`).

**POST /web/auth/github/session {code, state, sessionId?}** → the session response.

- `code` from the fragment, `state` the page's. The one-time code lives 5 minutes.
- An existing free-tier GitHub account signs straight in (its identity is linked on first use).
- A GitHub identity with no account whose **primary verified email** matches an email-code
  identity, a Google identity's verified address, or a GitHub account made with that verified
  email signs into that account and links the GitHub identity to it (ENG-1138), before the Free
  plan or new-user flow. A GitHub account made records that verified sign-up email once
  (`people.github_verified_email_norm`, never changed by a contact-email edit); an account from
  before it was recorded records it at its next GitHub sign-in. `people.email_norm` is never
  matched (it is not verified), and an identity already linked to another account is never moved.
- Errors: 400 `invalid_grant`; plus the common ones.

### Google (OpenID Connect)

Off unless the service has `GOOGLE_CLIENT_ID` and the secret `GOOGLE_CLIENT_SECRET`: then every
endpoint below is a 404, and `GET /web/plans` says `"signIn": {"google": false}` (the pages show
"Continue with Google" only when it's `true`).

**GET /web/auth/google?return=<page>&state=<random>** (a browser navigation, not fetch)

- `return`: `https://dl.new/account`, `https://dl.new/signin` or `https://dl.new/cli-login` (exact
  match; **not** `/trial`: the no-card trial stays GitHub-only, its anti-farm checks read GitHub).
  `state` as for GitHub.
- Redirects to Google (authorization code flow, `scope=openid email profile`, PKCE `S256`, its own
  `state` and `nonce`, `prompt=select_account`); the redirect URI is
  `<PUBLIC_URL>/web/auth/google/callback` (`https://free.directionallylocal.com/web/auth/google/callback`).
- The callback exchanges the code with the PKCE verifier and checks the ID token: RS256 signature
  against Google's JWKS, `iss` (`https://accounts.google.com`), `aud` = the client id, `exp`,
  `nonce`, and `email_verified: true`.
- Ends with `303 <return>#signin=<one-time code>` (or `#error=<code>`; codes: `google_cancelled`,
  `google_failed`, `google_no_verified_email`, `expired`, `rate_limited`).

**POST /web/auth/google/session {code, state, sessionId?}** → the session response.

- The identity is `google:<sub>` (stable per Google account; the name from `profile` is not kept), shown on `/web/account` as
  `{"kind": "google", "email": "<the Google email at link time>"}`. A new account's contact email
  is the verified Google email.
- The account: the Google identity's; else the account that already holds the **same verified
  address** (an email-code identity, a GitHub account's verified sign-up address, or another
  Google identity's address; the Google identity is linked to it now); else a new account, only
  with a paid unclaimed `sessionId` (card trials included), as for email and GitHub.
- Errors: 400 `invalid_grant`; plus the common ones.

### POST /web/auth/pending/session {token, sessionId} → the session response

A verified sign-in (GitHub, Google, or an email code) with no account and no `sessionId` answers
403 `no_account` with `pending.token`: a signed token (typ `pending`, one hour) holding that
verified identity, never a web session. dl.new keeps it in the tab, sends the person to pick a
plan, and after Checkout (`/account?session_id=`) posts it here with the Checkout id instead of
asking them to sign in again. It then works exactly like that provider's session call with that
`sessionId`: a new account with that identity, the payment claimed.

After a GitHub or Google sign-in with no account, the verified address also gets one welcome
email ("Welcome to dl.new", pick a plan at https://dl.new, Starter's price and the card trial line):
at most once per address per 7 days and 10 per network an hour, from the transactional budget.
It is not sent when the address already has an account (its contact email, or any verified
identity or recorded GitHub verified email), so a person signing in with a method their account
does not know yet gets no "pick a plan" welcome (ENG-1138). The HTTP answer never says whether it went.

- Errors: 400 `invalid_grant` (bad, tampered or expired token; sign in again); 400
  `checkout_required` (no `sessionId`: the token alone signs no one in); plus the common ones.

### POST /web/checkout/claim {sessionId} (web token)

For someone already signed in who paid again (e.g. after cancelling): claims onto the signed-in
account. → `200 {"claimed": {"plan": "plus", "sessionId": "cs_..."}, "account": {...}}`.
Errors: the common ones.

### POST /web/signout (web token) → `200 {"signedOut": true}`

Ends this web session at once (the token stops working).

## 3. The account

### GET /web/account (web token)

```json
{
  "accountId": "acct_2fq0x9",
  "email": "ana@example.com",
  "identities": [{"kind": "github", "login": "ana"}, {"kind": "email", "email": "ana@example.com"}, {"kind": "google", "email": "ana@gmail.com"}],
  "plan": {
    "id": "starter", "name": "dl.new Starter", "priceUsd": 7,
    "seats": 1, "seatsLabel": "1 × Starter", "totalPriceUsd": 7,
    "status": "active",
    "periodEnd": "2026-12-31T10:00:00.000Z", "cancelAtPeriodEnd": false,
    "paymentFailed": false
  },
  "legacy": null,
  "settings": {"fallback": true},
  "limits": [{"model": "deepseek/deepseek-v4.1-flash-1214", "name": "DeepSeek V4.1 Flash 1214",
              "tokensPerWeek": 62000000, "countedTokensPerWeek": 3974200, "countedUsed": 1254000,
              "realUsed": 19600000, "usedAtPlanMix": 19564000, "cachingShare": 0.957, "percent": 31,
              "resetsAt": "2026-12-07T00:00:00.000Z", "state": "ok"}],
  "budget": {"usedUnits": 1254000, "limitUnits": 4273333, "usedShare": 0.293, "spent": 19563183},
  "gpt6Bonus": null,
  "upgrade": [{"plan": "plus", "priceUsd": 20}, {"plan": "max", "priceUsd": 60}]
}
```

- `plan` is null without a subscription. `status`: `"active"`, `"past_due"` (a renewal failed;
  Stripe retries per its dunning settings and the plan keeps working meanwhile), `"canceled"`.
- `plan.seats` is the subscription's seat quantity (Stripe item quantity, at least 1); `plan.seatsLabel`
  is `"N × <plan>"` ("2 × Plus"); `plan.totalPriceUsd` is `priceUsd × seats`. Every allowance in
  `limits[]` (real and counted), the shared budget, each model's cap and the Kimi allowance are
  multiplied by `seats`, and `description` shows the multiplied numbers. The same `seats` and
  `seatsLabel` are in `GET /web/me`. `GET /web/billing` is an alias of `GET /web/account`.
- `legacy`: for accounts from before the paid launch: `{"plan": "free" | "pro"}` (dl Pro's
  subscribers). Part B decides what they get after 8 Dec.
- `limits`: one entry per model of the plan, the bar data (part B's `planLimitsView`), or null
  without a plan: `[{"model", "name", "tokensPerWeek", "countedTokensPerWeek", "countedUsed",
  "realUsed", "usedAtPlanMix", "cachingShare", "percent", "resetsAt", "state": "ok" | "warning" |
  "used_up"}]`. `usedAtPlanMix` is the bar in real tokens at the plan mix ("19.6M of ~62M"). The limits come from `capacityLimits(state, config, state.extra)` across every grant (ENG-985), so an account whose active plan is none or Fast but still holds a kept Standard grant (mid-week switch) gets that grant's bars too. ENG-1119: the DeepSeek entry always carries the plan's normal limit (never dropped). While the test serves the account uncapped (`deepseekCapState.state === "uncapped"`) the DeepSeek bar reads the week's real tokens used: `usedAtPlanMix` is the real tokens used, `countedUsed` those real tokens restated at the plan mix, and `percent`/`state` follow; no `costGuard`. Once capped (guard latched, test inactive/tripped/ended) the bar is the enforced counted meter: `countedUsed` is the week's counted DeepSeek usage less the exempt uncapped usage, `usedAtPlanMix` restates that at the plan mix, `percent`/`state` follow, `realUsed` is the raw real tokens used this week (a label only), and `costGuard` is present.
- `budget`: the shared weekly budget (ENG-444, `planBudgetView`), or null when there is none to show (no active paid plan, a trial or trialing plan, the shared budget off, or a Fast-only plan): `{"usedUnits", "limitUnits", "usedShare", "spent"}`. `usedUnits` is this week's use in whole budget units (`planBudgetUsed`: the drawn budget_usage units at the requested model's rate, else the counted tokens per budget model at their rates), `limitUnits` the plan's counted budget (`planBudgetMeter`, across seats and extra copies), `usedShare` is `usedUnits / limitUnits` capped at 1, and `spent` is those used units as real tokens at the plan mix (`round(usedUnits / countedFactor)`). /usage displays these instead of recomputing the budget from `limits`. ENG-1119: while the test serves the account uncapped (`deepseekCapState.state === "uncapped"`) `usedUnits` is the week's real DeepSeek tokens at the plan mix (`costTokensUsed x countedFactor`) plus any Hy4/GLM counted use at their rates, so the budget bar reads real tokens used too. Once capped (guard latched, test inactive/tripped/ended) `usedUnits` is the drawn budget units less the exempt uncapped units.
- `gpt6Bonus`: `{"usdPerWeek": 2, "usedUsd": 0.8, "leftUsd": 1.2, "resetsAt",
  "until": "2027-01-31", "label": "launch bonus, through 31 Jan 2027", "line"}` (part B's
  `bonusAccountView`) or null: the bonus is off, or the account doesn't hold it.
- The plan the account's requests are held to is this one: part B's `AccountObject.planState()`
  reads `paidPlan()` (billing's tier, from the webhooks and the claim). A dl Pro subscription
  from before the launch (no tier) is held to Starter's limits (open question 4).
- No refund fields: the page offers no refund. Cancelling is Stripe's Customer Portal (`POST
  /web/billing/portal`, cancel at period end).

### POST /web/account/email {email} (web token) → `200 {"sent": true, "resendAfter": 30, "expiresIn": 600}`

Starts a contact-email change: a code goes to the **new** address. Same checks and errors as
`/web/auth/email/start`, plus 409 `email_in_use` (another account signs in with it).

### POST /web/account/email/verify {email, code} (web token) → `200 {"email": "new@example.com"}`

Sets the contact email, moves the account's email sign-in to it, and updates the Stripe
customer's email. Errors as `/web/auth/email/verify`.

### GET /web/settings, PUT /web/settings {fallback} (web token)

`{"fallback": true}`: at a model's weekly limit, requests move to DeepSeek V4.1 Flash while it
has allowance (default on), with the notice at the start of the answer and in `x-dl-notice`, and
`x-dl-fallback: <the model that answered>` (as for a provider failover). `false`: a clear limit
error instead. One store: meta `plan_fallback` on the account, which `settings()`, part B's `planState()` and
`POST /v1/plan/fallback` all read and write.

## 4. API keys (`dl_sk_`)

Keys belong to the account (not to a GitHub id): `dl_sk_<account>_<id>_<secret>`. Only the
secret's SHA-256 is stored, so **the secret exists once, in the create response** ("reveal once");
the page keeps it in memory/`sessionStorage` for Reveal/Copy and shows `dl_sk_…<last4>` after.
Old `dlk_` keys keep working unchanged.

- **GET /web/api-keys** → `{"keys": [{"id", "name", "kind": "tool", "format": "dl_sk", "hint": "dl_sk_…a1b2", "createdAt", "lastUsedAt", "lastTool", "weeklyLimit", "weeklyUsed"}], "max": 10}`
  (`max`: 10 with a plan, the free tier's tool key limit otherwise; older `dlk_` tool keys are listed too, `format: "dlk"`, `hint: "dlk_…"`).
  (`lastTool`: a short tool name from the User-Agent, e.g. `"claude-code"`, `"opencode"`, `"cline"`; null when unused).
  (`weeklyLimit`: the key's weekly real-token limit — prompt + completion, the same numbers as dl.new/pricing — or `null` when unset; `weeklyUsed`: real tokens this key used this week, 0 when none).
- **POST /web/api-keys {name?, weeklyLimit?}** → `201 {"id", "name", "kind", "format", "key": "dl_sk_...", "hint", "createdAt", "lastUsedAt": null, "lastTool": null, "weeklyLimit", "weeklyUsed": 0}`.
  `name` defaults to `"key N"`. `weeklyLimit` is an optional positive whole number of real tokens, or `null` for no limit.
  Errors: 409 `key_limit_reached` (`max`), 409 `key_name_taken`,
  400 `invalid_name`, 400 `invalid_request` (bad `weeklyLimit`), 403 `suspended` / `blocked`.
- **PUT /web/api-keys/:id {weeklyLimit}** → `200 {"id", "name", "kind", "format", "hint", "createdAt", "lastUsedAt", "lastTool", "weeklyLimit", "weeklyUsed"}`.
  Sets or clears (`null`) one key's weekly real-token limit; `weeklyLimit` must be present and be a positive
  whole number or `null` (else 400 `invalid_request`). 404 `key_not_found` when the id is not a tool key on this account.
- **DELETE /web/api-keys/:id** → `{"id", "revoked": true}`; 404 `key_not_found`. Revoked keys
  stop at once.

A key over its `weeklyLimit` is refused with **402 `key_limit`** (`{"error": {"code": "key_limit", "message", "details": {"reason": "key_limit", "keyId", "limit", "used", "resetsAt", "retryAfterSeconds"}}}`, plus `retry-after` and the quota headers). Only that key is refused: other keys on the account keep working. The limit resets with the account week, Monday 00:00 UTC.

A `dl_sk_` key is the bearer (or `x-api-key`) on `https://api.dl.new/v1/chat/completions`,
`/v1/models`, `/v1/me` and `/anthropic/v1/messages`, served like a tool key (not `/v1/events`).
While the account has a plan it works even with the free tier's `toolKeys` switch off. What it
may use is the account's plan **[B]**. A bad or revoked key is 401 `invalid_key`.

### Management keys (`dl_mk_`) and the MCP endpoint (ENG-970)

A management key lets an agent or script manage this account's API keys programmatically. It has
the shape `dl_mk_<account>_<id>_<secret>`, is shown once at creation, stored hashed, revocable,
and has a last-used timestamp. At most 2 per account. It can **only** manage this account's API
keys (create/list/revoke/update weekly limit); it never serves inference: on `/v1/*` and
`/anthropic/*` it is refused like an unknown key (401 `invalid_key`). Serving keys (`dl_sk_`)
cannot manage keys. Eligibility matches creating a `dl_sk_` key: paid accounts always; non-paid
only while the `toolKeys` setting is on and the account passes the tool-key checks.

- **GET /web/management-keys** (web token) → `{"keys": [{"id", "name", "kind": "management", "format": "dl_mk", "hint": "dl_mk_…a1b2", "createdAt", "lastUsedAt", "lastTool", "weeklyLimit"}], "max": 2}`. Never returns a secret.
- **POST /web/management-keys {name?}** (web token) → `201 {"id", "name", "kind": "management", "format": "dl_mk", "key": "dl_mk_...", "hint", "createdAt", "lastUsedAt": null, "lastTool": null, "weeklyLimit": null}`. `name` defaults to `"management key N"`. Errors: 409 `key_limit_reached`, 409 `key_name_taken`, 400 `invalid_request`, 403 `suspended` / `blocked` / `tool_keys_off` / `tool_keys_unavailable`.
- **DELETE /web/management-keys/:id** (web token) → `{"id", "revoked": true}`; 404 `key_not_found`.

**POST https://api.dl.new/mcp** is a stateless Streamable HTTP JSON-RPC 2.0 endpoint with
`Authorization: Bearer <management key>`. POST only (GET/DELETE → 405 with `Allow: POST`).
Notifications (no `id`, e.g. `notifications/initialized`) get HTTP 202 with an empty body.
Methods: `initialize`, `ping`, `tools/list`, `tools/call`. Tools:

- `create_key {name, weeklyLimit?}` → `{id, name, key, weeklyLimit, createdAt}`; `key` (`dl_sk_...`) is shown only in this response. Same checks and limits as `POST /web/api-keys`.
- `list_keys {}` → array of this account's API keys (kind `"tool"`): `{id, name, kind, weeklyLimit, weeklyUsed, lastUsedAt, createdAt}`. Never returns a secret.
- `revoke_key {id}` → `{id, revoked: true}`, or tool error `key_not_found`.
- `update_key_limit {id, weeklyLimit|null}` → the same key row shape as `list_keys`; `null` clears the limit.

`weeklyLimit` is in real tokens with the same semantics as `/web/api-keys`: over the limit that
key alone gets 402 `key_limit`; it resets Monday 00:00 UTC. Tool-level failures return
`isError: true` with `structuredContent: {"error": {"code", "message"}}`.

Example:

```json
{"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": "create_key", "arguments": {"name": "client-1", "weeklyLimit": 1000}}}
```

## 5. Billing

- **POST /web/billing/portal** (web token) → `{"url"}`: Stripe's Customer Portal, returning to
  `https://dl.new/billing`. 404 `no_billing_account`. Cancelling there cancels the single
  subscription (all its seats).
- **POST /web/billing/seats {seats: <new total>} | {delta: <+n|-n>}** (web token, ENG-745) →
  `200 {"status": "updated", "plan": "plus", "seats": 3, "seatsLabel": "3 × Plus", "amountDueUsd": 0}`.
  Sets the subscription's Stripe item quantity, prorated (`proration_behavior=always_invoice`:
  added seats are invoiced now at the remainder of the period and `amountDueUsd` carries that
  charge; removed seats credit the unused days as a customer-balance credit, returned as
  `creditUsd` when the proration invoice is negative; `payment_behavior=error_if_incomplete`).
  Starter, Plus and Max only; at least 1 seat and at most 10000; the same count answers
  `status: "unchanged"` with no Stripe call. Errors: 404 `no_subscription`; 400
  `seats_not_available`; 400 `invalid_request` (neither or both of `seats`/`delta`); 400
  `invalid_quantity`; 402 `payment_failed`; 502 `billing_error`.
- **POST /web/billing/upgrade {plan}** (web token) → `200 {"plan": "plus", "status": "upgraded", "amountDueUsd": 13.0}`.
  Moves the subscription to the higher plan now, prorated, invoiced at once
  (`proration_behavior=always_invoice`, `payment_behavior=error_if_incomplete`). The plan only
  raises when the upgrade invoice actually collected money for the new price and shows a positive
  line for it (ENG-1130); a $0 invoice (e.g. older pending proration credits netting the charge to
  nothing, or a full discount/credit) returns 402 `upgrade_pending` and the upgrade stays pending
  until a paid invoice confirms it. The page reloads
  `/web/account` (the webhook confirms within seconds). Errors: 404 `no_subscription`; 400
  `not_an_upgrade` (same or lower plan: use the portal); 402 `payment_failed` (card declined;
  nothing changed); 402 `upgrade_pending` (payment not confirmed yet; the plan switches once a
  paid invoice confirms it); 503/502 as above.
- **POST /web/billing/refund-request {reason?}** (web token) → `200 {"requested": true, "eligible": true, "notEligible": null, "deadline"}`.
  No page links to it any more (no public refund promise); kept so a request from an old page
  still reaches the owner. Records the request and alerts the owner. Eligible: within 24 hours of the first payment
  (`refundWindowHours`) **and** no plan model at 100% of its weekly limit this week; the owner
  then refunds it (admin endpoint below). Otherwise `eligible: false` (still recorded) and
  `notEligible` says why: `"refund_not_eligible: weekly limit reached"` (with `limitsReached`,
  the models' names), `"refund_not_eligible: refund window passed"` or
  `"refund_not_eligible: already refunded"`. 404 `no_subscription`. A Checkout without the
  terms consent (`termsAcceptedAt` null: `checkoutTermsConsent` was off, or the Checkout predates
  it) carries no EU/UK withdrawal waiver: it is eligible for 14 days from the Checkout whatever
  the refund window and the weekly limits say, and `deadline` is the later of the two.
- `dl.new/upgrade` (the link in limit errors) is a page: signed in, it calls `/web/billing/upgrade`
  with the next plan after a confirm; signed out, it goes to sign-in first.
- **Top-up packs (ENG-366)**: a paid plan's 402 now carries the pack line in its `message`
  ("Need more now? $20 of DeepSeek, 1B tokens (95.5% caching applied), good until 8 Mar:
  https://dl.new/usage?buy=ds-1b"), `details.topup` (`{url, pack, usd, realTokens, goodUntil}`),
  and sends the `plan_cap` email once a week (its copy is in user-emails.ts). Only a paid plan,
  never a free plan or a trial, and only for a refusal a DeepSeek pack can fix: the shared budget
  spent, or DeepSeek's own meter full. No prices changed.

## 6. cli-login (`dl claude` signs in with the browser)

Device-code style; the CLI never sees a password or pastes a key.

1. **POST /v1/cli-login/start {tool?, deviceName?, installId?}** (no auth, from the CLI) →
   `{"loginId": "<secret>", "userCode": "WXYZ-2345", "verificationUri": "https://dl.new/cli-login?code=WXYZ-2345", "interval": 2, "expiresIn": 600}`.
   `tool`: `"claude-code"` (default), `"opencode"`, `"cursor"`…; `deviceName`: the host name,
   ≤ 64 chars. The CLI opens `verificationUri` and polls. `installId` (optional, ENG-889): the
   install script's random id (32 lowercase hex), kept on the login and written with the account
   onto its `cli_started` funnel row and the install's `install_finished` rows at approval; a
   malformed one is ignored.
2. **GET /web/cli-login/:userCode** (web token) → `{"userCode", "tool", "deviceName", "createdAt", "expiresAt", "status": "pending" | "approved" | "denied" | "expired"}`.
   The page shows "Sign in dl claude on <deviceName>?" with Approve / Deny. Signed out, the page
   signs in first (GitHub `return=https://dl.new/cli-login` keeps `?code=` in `sessionStorage`).
3. **POST /web/cli-login/:userCode/approve** or **/deny** (web token) → `{"status": "approved"}`.
   An account made on dl.new needs an active plan to approve (403 `no_plan`, with the plan page's
   URL). Accounts from before the launch may approve; what their key may use is part B's cutoff.
4. **POST /v1/cli-login/poll {loginId}** (CLI), every `interval` seconds →
   - `428 {"error": {"code": "authorization_pending"}}` while waiting,
   - `429 slow_down` when polled faster than the interval,
   - `403 access_denied` after Deny, `410 expired_token` after 10 minutes,
   - `200 {"key": "dl_sk_...", "keyId", "accountId", "plan": "starter", "baseUrl": "https://api.dl.new", "anthropicBaseUrl": "https://api.dl.new/anthropic", "login": "octocat", "email": "o@example.com"}` once
     (`login`: the account's GitHub login, null without one; `email` null when unknown: dl's welcome line).
   The key is a normal `dl_sk_` key named `"dl claude on <deviceName>"`, listed and revocable
   on dl.new/keys. The poll that returns it consumes the login (a second poll is `410`).

## 7. Usage

### GET /web/usage?week=<YYYY-MM-DD Monday> (web token; default this week)

```json
{
  "week": {"start": "2026-11-30T00:00:00.000Z", "resetsAt": "2026-12-07T00:00:00.000Z"},
  "totals": {"requests": 412, "realTokens": 19600000, "countedTokens": 1254000,
             "cachedInput": 18700000, "cachedCountedAs": 374000,
             "freshInput": 760000, "output": 140000, "cachingShare": 0.957,
             "realToCounted": 0.064, "failovers": 3},
  "models": [{"model": "deepseek/deepseek-v4.1-flash-1214", "name": "DeepSeek V4.1 Flash 1214",
              "requests": 400, "cachedInput": 0, "freshInput": 0, "output": 0,
              "realTokens": 0, "countedTokens": 0, "cachingShare": 0.957,
              "limit": null}],
  "days": [{"day": "2026-11-30", "countedTokens": 210000, "realTokens": 3300000}],
  "tools": [{"tool": "claude-code", "requests": 300, "countedTokens": 900000, "realTokens": 14000000}],
  "plan": "starter", "plansEnforced": true,
  "budget": {"usedUnits": 1254000, "limitUnits": 4273333, "left": 47103479, "sharePct": 29.3, "usedShare": 0.2934, "spent": 19563183},
  "gpt6Bonus": null,
  "cachedTokenWeight": 0.02
}
```

- Counted = cached × `cachedTokenWeight` + fresh input + output (the live config's weight;
  0.02 today). `realToCounted` = counted / real.
- `failovers`: requests a backup provider or a fallback model served (part B's meters: plan
  fallback Kimi → DeepSeek, bonus used up → DeepSeek, provider failover).
- `models[]`: the plan's models (always listed, with their bar) and any other model used that
  week. `models[].limit`: the same object as `/web/account` `limits[]` (this week only), or null.
  ENG-1119: the DeepSeek row always keeps its limit (never dropped). While the test serves the
  account uncapped (`deepseekCapState.state === "uncapped"`) the bar reads the week's real tokens
  used (`usedAtPlanMix` = real tokens, `countedUsed` those tokens at the plan mix, no `costGuard`).
  Once capped (guard latched, test inactive/tripped/ended) the bar is the enforced counted meter:
  `countedUsed` = the week's counted DeepSeek usage less the exempt uncapped usage,
  `usedAtPlanMix` restates that at the plan mix, `realUsed` is the raw real tokens used this week
  (a label only), and `costGuard` is present.
- `budget`: the shared weekly budget for this week only (this week's request): `{usedUnits, limitUnits, left, sharePct, usedShare, spent}` (ENG-882, `planBudgetUsageView`). `usedUnits` and `limitUnits` are whole budget units; `spent = round(usedUnits / countedFactor)` and `left = round(max(0, limitUnits - usedUnits) / countedFactor)` are real tokens at the plan mix (the same currency, so the CLI prints `left` directly); `usedShare` is 0..1 and `sharePct = min(100, floor(1000 * usedShare) / 10)`. Null on a past week or when there is none to show: no paid plan, a one-model plan (Lite or Fast-only), trial/trialing, shared budget off or stacked (ENG-1119: while the test serves the account uncapped it reads the real tokens used; once capped it is the drawn budget units less the exempt uncapped units).
- `gpt6Bonus`: this week's bonus `{usdPerWeek, usedUsd, leftUsd, label, line}` while the account
  holds it, else null.
- `budgetRates` (ENG-985, on `GET /v1/usage`, whose payload is `planUsageView`): what each
  shared-budget model counts at in the weekly budget, keyed by model id, as the catalogue's
  `budget.rates` write them (`{"deepseek/deepseek-v4.1-flash-1214": "1x", "tencent/hy4-flash":
  "0.667x", "z-ai/glm-5.3-flash": "3.33x"}`); only the budget models the account's Standard
  grants include: `{}` for a Fast-only account, Free, or anything without Standard capacity.
  Kimi never counts in the budget (ENG-310).
- `costGuard` (ENG-993, on `GET /v1/usage`, whose payload is `planUsageView`): this week's weekly
  real-token guard (ENG-317) on the account's active standard plan, or null when no guard applies
  (Free, Fast, team, or while the test serves the account uncapped): `{"plan": "plus", "limitRealTokens": 343000000,
  "usedRealTokens": 214000000, "cacheShare": 0.957, "mode": "enforce", "binds": false}`. The cap
  is real DeepSeek tokens a week; `usedRealTokens` is this week's count (the guard's number);
  `cacheShare` is cached prompt ÷ prompt over the week (0..1, null with no prompt tokens); `binds`
  is true once real tokens reach the cap (the week is refused then, 402 `plan_limit`
  `reason: "cost"`). Each DeepSeek row of `models[]` carries the same guard as `costGuard`
  (`{limitRealTokens, usedRealTokens, cacheShare, mode, binds}`), the same fields as the
  dashboard bar's `/web/account` `limits[].costGuard` plus `cacheShare`.
- `tools[].tool`: `"autopilot"`, `"claude-code"`, `"opencode"`, `"pi"`, or the tool key's tool
  (`"cursor"`, `"cline"`…), `"other"` when unknown.
- Read from the account's per-model meters (part B's `planUsageFor`, `plan-meter.ts`), which keep
  this week and the four before it: older weeks answer 400 `week_unavailable`; `?week=` must be
  a Monday (400 `invalid_week`). The request log feeds only `/web/usage/live`. `days[]` has no
  request count (the meters count requests per model and per tool, not per day).
- ENG-689: `totals`, `days` and `tools` (and the display usage fields on `models[]`) also include
  requests paid from a bonus grant or top-up pack, recorded in separate display-only meters
  (`topup_usage*`). `countedUsed`/`models[].limit`, the Free plan bar and all caps read only the
  plan meter.

### GET /v1/usage (API key, server key or tool key)

The caller's plan usage this week: the same `planUsageView` payload as `/web/usage` for the
current week (no `?week=`).

- `budget`: the shared weekly budget `{usedUnits, limitUnits, left, sharePct, usedShare, spent}`
  (ENG-882, `planBudgetUsageView`), or null under the same guards as /web/account (no paid plan,
  Lite/Fast-only one-model plan, trial/trialing, shared budget off/stacked; ENG-1119: while the
  test serves the account uncapped it reads the real tokens used; once capped it is the drawn
  budget units less the exempt uncapped units).
  `left` and `spent` are real tokens at the plan mix; `usedUnits` and `limitUnits` are budget units.

### GET /web/usage/live?after=<id> (web token): the connect page's live box

Polling, every 2 seconds (no SSE: one cheap Directory read; works through every proxy).

```json
{"connected": true, "firstRequestAt": "2026-12-01T10:02:11.000Z", "cursor": 1842,
 "requests": [{"id": 1842, "at": "...", "model": "deepseek/deepseek-v4.1-flash-1214",
               "tool": "claude-code", "cachedInput": 18204, "freshInput": 312, "output": 96,
               "countedTokens": 772, "latencyMs": 1830, "status": "ok", "fallback": null}],
 "line": "The 2nd request reused cached context, so 18,204 tokens counted as 364."}
```

- `requests`: newest first, at most 5, only ids greater than `after` (omit it on the first call).
  Pass the returned `cursor` as `after` next time. `connected` is false until the first request.
- `line`: the caching sentence for the box, from the first request with cached input, else null.
- Stop polling once connected and the page shows enough (or after 10 minutes).

## 8. Admin (admin bearer, as the other /admin endpoints)

- **GET /admin/paid/checkouts?status=unclaimed|claimed|all** → `{"checkouts": [{"sessionId", "plan", "email", "customerId", "subscriptionId", "amountCents", "paidAt", "claimedBy": "acct_…" | null, "claimedAt", "claimEmailSentAt", "claimEmailFailedAt", "termsAcceptedAt", "expired"}]}`. `termsAcceptedAt`: when the customer accepted the terms with the withdrawal waiver at Checkout; null without that consent. `claimEmailSentAt` is when the claim email was last accepted by the provider (or attempted while a send is in flight); `claimEmailFailedAt` is when the last attempt failed and a later one has not succeeded (ENG-675).
- **POST /admin/paid/refund {accountId | sessionId}** → refunds the first payment in full and
  cancels the subscription now. `{"refunded": true, "amountCents", "refundId", "subscriptionCanceled": true}`.
  409 `refund_window_passed` more than `refundWindowHours` (24) after the first payment; 409
  `refund_not_eligible` (`reason: "weekly limit reached"`, `limitsReached`) once a plan model's
  weekly limit is reached this week. `{"force": true}` refunds anyway in both cases. Neither
  applies within 14 days of a Checkout without the terms consent (the withdrawal right, as
  above). 404 `no_subscription`; 409 `already_refunded`.
- **GET /admin/paid/refund-requests** → `{"requests": [{"accountId", "email", "reason", "at", "eligible", "notEligible", "refundedAt"}]}`; `notEligible` as the refund request answered it.
- **GET /admin/account?id=acct_…** → `{"accountId", "usage", "requests": [{"at", "harness", "model", "upstream", "status", "upstreamOutcome", "upstreamStatus", "failover", "countedTokens"}]}`. Read-only, admins only; `usage` is the same planUsageView payload dl.new/usage shows, and `requests` is the account's last 50 requests (metadata only, never content or prompts). Keyed by `acct_` id, so it works for card-only accounts (ENG-340).
- **GET /admin/low-cache/report?week=<ISO date>** → how the `c1_low_cache` emails of one week (default this week) did; read-only, writes nothing. `{"week", "sends", "accounts": [{"githubId", "sentAt", "beforeShare", "after10Share", "after20Share", "weekShareAtSend", "weekEndShare", "improved", "endedBelow90", "endedBelow80"}], "summary": {"sends", "improvedAtLeast10Pct", "endedBelow90", "endedBelow80", "noRequestsAfter"}}`. Shares are cached/prompt tokens over the 10 requests before the send, the first 10 and first 20 after it, the week to the send and the week to its end (`null` with no prompt tokens). `improved` = after10Share − beforeShare ≥ 0.10; `endedBelow90`/`endedBelow80` = weekEndShare < 0.90 / < 0.80; `noRequestsAfter` = no requests after the send.

## 9. Stripe webhooks (POST /v1/billing/webhook, existing endpoint)

| event | what happens |
|---|---|
| `checkout.session.completed` (metadata `product=plan`) | stores the paid session (unclaimed unless an account already claimed it), sends the "Finish setting up dl.new" email to the Checkout email with `https://dl.new/account?session_id=…` (works 7 days). The email goes through the user-email transport (Resend when `RESEND_API_KEY` is set, else the `USER_EMAIL` binding); a failed send is recorded and retried by the 10-minute claim-email backfill (`claim-backfill.ts`), at most once a day while the Checkout is unclaimed and inside its 7-day claim window (ENG-675) |
| `invoice.paid` | plan active until the invoice period's end; records the payment (first one starts the 24-hour refund window). Money taken on a subscription whose Checkout is unclaimed past its 7 days (a renewal, or a card trial's first charge): refunded and the subscription cancelled (outcome `plan_orphan_canceled`, the owner alerted) |
| `invoice.payment_failed` | `paymentFailed: true`, status `past_due`; the plan keeps working while Stripe retries (Stripe's dunning) |
| `customer.subscription.updated` | plan id from the subscription item's price; status; cancel at period end |
| `customer.subscription.deleted` | plan ends (status `canceled`): the keys stay but requests get part B's "no plan" error |
| `customer.subscription.trial_will_end` | **new (trials)**: a trialing subscription eligible for the launch offer gets the coupon before its first real charge |

Unclaimed sessions get plan changes recorded on the session row and applied when claimed.

## 10. Free trials (trials.ts, trial-web.ts)

Sizes are **real tokens with 95.5% caching applied** (as the plan cards), enforced in counted
tokens with the plans' factor: 20M real = **1,282,000 counted**, 10M = **641,000** (at
`cachedTokenWeight` 0.02). Both trials serve **DeepSeek V4.1 Flash only**; any other model
falls back to it with a notice (`[dl.new] Kimi K3.1 starts when your plan starts. Now using
DeepSeek V4.1 Flash.` on a card trial whose plan has the model; `… isn't in the free trial.`
otherwise; `x-dl-fallback` names DeepSeek, as for any request another model answered). Trial usage is shown in the week's usage but never counts against the plan's weekly
limits (`model_usage.trial_counted`).

**`GET /web/plans` and `/v1/plans`** add:

```json
"trials": {
  "card":   {"enabled": true, "available": true, "fullyClaimed": false, "tokens": 20000000, "countedTokens": 1282000, "days": 30,
             "line": "First 20M tokens free (95.5% caching applied). Card required; your plan starts when you've used them or after 30 days.",
             "fullyClaimedText": "Free trial: fully claimed"},
  "noCard": {"enabled": true, "available": true, "fullyClaimed": false, "tokens": 10000000, "countedTokens": 641000,
             "line": "No card? Get 10M tokens free (95.5% caching applied). Sign in with GitHub.",
             "fullyClaimedText": "Free trial: fully claimed"},
  "label": "(95.5% caching applied)"
}
```

`enabled`: the setting; `available`: enabled and the budget has room for one more full trial;
`fullyClaimed`: enabled but no room (show `fullyClaimedText`).

**Card trial.** `POST /web/checkout/plan` answers `trial: true` while `trials.card.available`:
the Checkout has `subscription_data[trial_period_days]=30`,
`subscription_data[trial_settings][end_behavior][missing_payment_method]=cancel`,
`payment_method_collection=always`, metadata `trial=card` and, inside the launch offer's window,
`promo_eligible=<coupon>` (session and subscription). **No coupon on the Checkout**: it would be
spent on the $0 trial invoice. Instead, inside the window, the line above the button
(`custom_text[submit][message]`) names the offer with the plan's prices: "Launch offer: your
first paid month is 50% off ($3.50 instead of $7). It's applied when your free 20M tokens are
used or after 30 days." (the terms consent text stays as it is). The completed session has `payment_status: no_payment_required`;
`GET /web/checkout/:id` says `status: "paid", trial: true`. The claim starts the trial meter
(`/web/account` `plan.trialing: true`, `plan.trialEndsAt`, and `trial`). The plan starts:

- when the trial's counted tokens are used: the service calls `POST /v1/subscriptions/:id`
  `trial_end=now`, `proration_behavior=none`, `payment_behavior=error_if_incomplete` and, when
  eligible, `discounts[0][coupon]` (the first real charge gets the 50%); a declined card is
  `402 trial_payment_failed` ("…Update your card at dl.new/billing…") and Stripe isn't asked
  again for 10 minutes; while Stripe is answering, `503 trial_converting` (retry-after 30);
- or by Stripe after 30 days; `customer.subscription.trial_will_end` (3 days before) puts the
  eligible coupon on the subscription first.

Either way `trial_converted` is emailed once ("your plan started: dl.new Plus, $20/mo. first month
50% off."), the GPT-6 launch bonus is granted, and Kimi/plan limits apply from then. One card
trial per account: a signed-in Checkout (`Authorization`) from an account that had one gets no
trial; a signed-out one can't be told apart, so its claim gets 0 trial tokens and its plan starts
at once (the claim answers `trial: "repeat"`, and `trial_converted` says the account already had
its free trial). If Stripe fails to end that trial, the owner is alerted and the account's next
request tries again. The "Finish setting up dl.new" email for an unclaimed trial Checkout
promises the free tokens only on a first trial and says a repeat's plan starts at setup. A trial whose first real charge never succeeded never gets the plan while past
due.

**No-card trial.** The page sends the browser to `GET /web/auth/github?return=https://dl.new/trial&state=…`
(the callback reads the free tier's checks with the GitHub token), then
`POST /web/auth/github/session {code, state, trial: true}` → the session response plus
`trialStarted: true` for a new account. Refusals: `403 trial_unavailable` with `reason`:
`not_eligible` (below the free tier's bar, creation batch, network or domain sign-up limit,
disposable or blocked email), `used` (this GitHub account or verified email had one, or the
email belongs to another account), `fully_claimed`, `off`. A GitHub account that already has an
account (including a free-tier account from before the launch) just signs in: no trial, legacy
accounts keep their grace until `freeEndsAt`. Used up: `402 trial_used_up` "Your 10M free tokens
are used up. Pick a plan at dl.new to keep going." Buying a plan ends it.

**`trial` on `/web/account` and `/web/usage`** (null without one to show):

```json
{"kind": "card" | "no_card", "status": "active" | "used_up" | "ended", "plan": "plus" | null,
 "tokens": 20000000, "usedAtMix": 4100000, "leftAtMix": 15900000,
 "countedLimit": 1282000, "countedUsed": 262000, "countedLeft": 1020000, "percent": 20, "state": "ok" | "warning" | "used_up",
 "realUsed": 4250000, "cachedInput": 4050000, "freshInput": 170000, "output": 30000, "cachingShare": 0.96,
 "startedAt": "…", "endsAt": "…" | null, "daysLeft": 27 | null, "line": "Free trial: ~4.1M of 20M tokens used (95.5% caching applied). …"}
```

The bar is `usedAtMix` of `tokens` (counted used converted at the plan mix); `realUsed` is what
was actually sent and received.

**Notices and emails.** 80%: once per trial in the tool (`[dl.new] Free trial: 81% used (~16.2M of
20M at 95.5% caching). Your Starter plan starts at 20M, ~3.8M left.`) and, card trials only,
`trial_card_80`. Welcome: `welcome_trial_card` (when charging starts) or `welcome_trial_nocard`.
All four are transactional (the email budget's reserve) and exempt from one-a-day.

**Budgets** (runtime settings): `trialBudgetUsd` (300) for card trials, `noCardTrialBudgetUsd`
(200) for no-card trials: what trials actually cost (OpenRouter cash, else the provider's
credit) plus the rest of every active trial (card: not ended and before day 30; no-card: used or
started in the last 30 days) at `trialUsdPerMillionCounted` (0.30 until trials have used 20M
counted, then their measured rate). Full: new sign-ups don't get that trial. `GET /admin/paid/trials`
shows both budgets and the latest trials; `GET /admin/paid/checkouts` shows `trial`.

Settings: `cardTrial` (true), `cardTrialTokens` (20000000), `cardTrialDays` (30, 1 to 90),
`trialBudgetUsd` (300), `noCardTrial` (true), `noCardTrialTokens` (10000000),
`noCardTrialBudgetUsd` (200), `trialUsdPerMillionCounted` (0.3). Env: `CARD_TRIAL`,
`CARD_TRIAL_TOKENS`, `CARD_TRIAL_DAYS`, `TRIAL_BUDGET_USD`, `NO_CARD_TRIAL`,
`NO_CARD_TRIAL_TOKENS`, `NO_CARD_TRIAL_BUDGET_USD`, `TRIAL_USD_PER_MILLION_COUNTED`.

## 11. Teams (ENG-189)

A team is one owner, a tier (`team`, `team_plus`, `team_max`) and a seat count. An invite is for
one email address and reserves one seat: it never makes an account, never links one automatically
and never touches billing. Accepting it links it to an account that already signs in with that
address, and that account's own seat gets the team tier. Only the SHA-256 of the emailed token is
stored; the token appears only in the link. An invite link works 7 days.

### GET /web/team (web token)

The owner's team. 404 `no_team` when the caller is on no team; 403 `not_owner` when the caller
is a member but not the owner.

```json
{"team": {"id": "…", "tier": "team", "tierName": "Team", "seats": 3, "mrrUsd": 300,
          "members": [{"account": 100, "login": "alice", "role": "owner", "seat": 1}],
          "invites": [{"id": "…", "email": "a@example.com", "createdAt": "…", "expiresAt": "…"}]}}
```

`invites` are the open ones (not accepted, not revoked, not expired), newest first. The full
address is shown to the owner only.

### POST /web/team/invites {email} (web token) → `201 {"invite": {"id", "email", "createdAt", "expiresAt"}}`

Owner only. Checks the address as `/web/auth/email/start` does: 400 `invalid_email`, 400
`email_disposable`. 409 `already_member` when the address already belongs to an open member.
409 `seats_full` when open members plus open invites already fill the seats. 503
`email_unavailable` when the email cannot go out (the invite is revoked again). Rate limited per
account (20 an hour).

### POST /web/team/invites/:id/revoke (web token) → `{"revoked": true, "id"}`

Owner only; 404 `invite_not_found` when the invite is not open.

### GET /web/team/invite/:token (no session)

The public invite page's line: `{"tier": "team", "tierName": "Team", "email": "j***@example.com"}`.
The address is masked (first character, `***`, then `@domain`). 404 `invite_gone` when the token
is not an open invite. Nothing else is returned: no team id, no seat count.

### POST /web/team/join {token} (web token) → `{"joined": true, "team": {"id", "tier", "tierName", "seats"}, "member": {"seat"}, "ownPlan": {"active", "tier", "message"}}`

Takes the invite's seat for the signed-in account. The account must resolve from the invite's
address (`resolveIdentity("email", …)`); otherwise 403 `wrong_email` ("This invite is for
`j***@example.com`. Sign in with that address to join."). 404 `invite_gone` when the token is not
an open invite; 409 `already_in_team` ("You're already on a team."); 409 `seats_full` ("This team
has no free seat now."). Rate limited per account (60 an hour).

The Directory write comes first, then `AccountObject.setTeamSeat` sets the account's tier. No
Stripe call, no subscription change and no meter write: `ownPlan` says what the account's own
plan does (`active` when it has a subscription; `message` names the plan and the team tier's
allowance).

## For part B (how to read the account)

- **An account made on dl.new (number ≥ 2^50) with no active plan must get nothing.** Today such
  an account falls back to the free tier's rules (and, admitted after `trialCutoff`, the trial):
  the free cutoff should refuse it with "dl.new is paid now. Pick a plan at dl.new to keep going."
- People rows of dl.new accounts: `admitted_via = 'paid'`, `level = 'full'`, `level_reason` NULL,
  `login = acct_…`, the verified email with `email_updates = 0`. The free tier's lifecycle emails
  (welcome, "didn't start", weekly reset, win-back) should skip `admitted_via = 'paid'`.

- The account number is what `githubId` holds everywhere in the service today (`Caller.githubId`,
  `requests.github_id`, `people.github_id`, the Account object). For accounts from before the
  launch it **is** the GitHub id; new accounts get numbers from 2^50 up (`accounts.ts`
  `isPaidAccountNumber`). No meter needs to change its key.
- `AccountObject.billing()` adds `tier: "lite" | "starter" | "plus" | "max" | null` (null: legacy dl Pro or
  none) and `paymentFailed`. `AccountObject.paidPlan(now)` → the tier while the subscription
  is active or past due (within its period plus grace), else null.
- `AccountObject.settings()` → `{fallback: boolean}`.
- `plan` (`"free" | "pro"`) keeps its meaning for the old code: any active subscription, tier or
  legacy, is `"pro"` there until part B switches limits to tiers.
- Prices, names and Price ids: `plan-prices.ts` (part A). Limits: part B's `plans.ts`; `/web/plans`,
  Checkout's descriptions and the claim email switch to `planLimits()` once both are merged.
- Fallback: `AccountObject.settings()` / `setSettings({fallback})` use meta `plan_fallback`, the
  key part B's `setPlanFallback` writes.

## Open questions

1. **Tax**: dl Pro used Stripe Tax with exclusive prices (tax added on top where it applies).
   Keep that for $7/$20/$60, or make the prices tax-inclusive? (Code follows the Price's
   `tax_behavior`; the PR body lists `exclusive`.)
2. **Sign-in leak**: resolved. `/web/auth/email/start` without `sessionId` answers the same for
   every address; only entering the code (proof of the inbox) says `no_account`.
3. **Legacy free accounts on cli-login** before 8 Dec **[B]**.
4. **Existing dl Pro subscribers** (`tier: null`): map to Starter limits? **[B]/owner**. Today a dl
   Pro subscriber who buys a plan gets 409 `already_subscribed` (two subscriptions would both
   bill); they'd cancel Pro first, or we move them over by hand.
5. **Email identity for legacy GitHub accounts**: a free GitHub user who later picks "Use email"
   with the same address gets a new, separate account (emails were never verified before). OK?
6. **Max plan cost** (spec note): 450M DeepSeek alone may exceed $30/month at list. Owner. **[B]**

## After both parts (the wiring PR)

- **Plan identity**: `AccountObject.planState()` takes the tier from `paidPlan()` (billing's
  tier), else part B's meta `plan_tier`, else Starter for a paying account without one (legacy
  dl Pro). A dl.new account (number from 2^50) with no active plan gets 402 `plan_required` on
  every request, before and after `freeEndsAt`.
- **GPT-6 launch bonus**: no wait after the first payment (`gpt6BonusDelayHours` 0). It is
  granted at the claim when it is on and a new subscriber fits the projection, so the welcome
  email can name it. A request the plan serves from the bonus skips the GPT-6 trust gate (paid =
  trusted for the bonus only); every other bonus condition stays (Autopilot only, the pre-send
  guard on `enforce`, safety identifiers, $2/week, the output cap, the credit-based projection,
  the end on 31 Jan 2027, never on cash). GPT-6 outside the bonus still needs trust.
- **Welcome email** (`welcome_paid`, user-emails.ts): on claim, once per payment: where the key
  is (dl.new/connect), `curl -fsSL https://dl.new | sh` then `dl claude`, other tools' base URL and
  dl.new/keys, dl.new/signin, each plan model's weekly limit with "(95.5% caching applied)", and
  the bonus line when the account holds it. No refund line. When the payment had the launch
  offer, the first line adds "Your first month was 50% off. It renews at $20/mo." (the percent
  Stripe took off, the plan's full price). The claim email ("Finish setting up dl.new") says
  "first month 50% off, then $20/month" for such a payment; its link works 7 days.
- **Email budget** (email-budget.ts): settings `userEmailsDailyMax` (300), of it
  `userEmailsTransactionalReserve` (100) kept for transactional mail (claim, paid welcome,
  plan_80, access answers); bulk and lifecycle mail (welcome_*, didnt_start, week_80, gone_quiet,
  weekly_reset, plan_reset, broadcasts) stop at 200. Codes never count against the daily max and
  have their own ceiling `emailCodesDailyMax` (300); past it `/web/auth/email/start` answers 503
  `email_unavailable`. Conservative: the provider's real daily quota isn't known.
- **Lifecycle emails**: the free tier's kinds and broadcasts never go to dl.new accounts; paying
  accounts get `plan_80` per model, never `week_80`.
- **Monday email to paying accounts** (`plan_reset`): "Your ~62M tokens reset." (the plan's
  first model's limit), last week per plan model (real tokens, caching, the counted math against
  the counted limit), sessions, failovers, dl.new/usage and dl.new/billing. Same window and
  switches as `weekly_reset` (`weeklyResetEmail`, `userEmails`), and only once `freeEndsAt` has
  passed (the first one is Mon 14 Dec 2026).

## The Free plan (free-plan.ts; off by default)

One switch: `POST /admin/config {"freePlan": "on"}` (`"off"` turns it off again; default `"off"`).
Settings: `freePlanWeeklyRealTokens` (default 10M real tokens a week, 95.5% caching applied,
enforced as counted: cached x 0.02 + fresh + output), `freePlanWeeklyUsdCap` (default $150: the
weekly pool, reserved at issuance — ENG-984: every admitted Free account holds one seat each week,
priced at the worst eligible DeepSeek upstream at the plan mix, ~$0.1753 per 10M seat, so $150 is
855 seats; a cap below one seat is refused when the Free plan is on), `freePlanMinAccountAgeDays` (default 90) and `freePlanAllowlist` (GitHub logins or ids that skip the level/age check, so a refused real person can be let in by hand; the batch, network, email and domain checks still apply).

While on:

- `GET /web/plans` has `freePlan: {enabled, available, capacityFull, tokensPerWeek,
  countedTokensPerWeek, model, line, label, signIn: "github", upgrade: {url, line}}`. `line` is
  "Start free (no card) — 10M tokens/week (95.5% caching applied). Sign in with GitHub.". While
  off, `freePlan` is left out.
- `POST /web/auth/github/session` for a GitHub account with no dl.new account and no `sessionId`
  makes a Free account (the free tier's account checks plus the age minimum) and answers like a
  sign-in, with `created` and `freePlanStarted`. Refused: with `trial: true` (dl.new/trial) a 403
  `free_plan_unavailable` with `reason` ("not_eligible" | "used") and `plansUrl`; otherwise the
  usual 403 `no_account` with `pending`. Google and email sign-ins are unchanged.
- `/web/account` and `/web/usage` have `freePlan` (null when not on Free): `{plan: "free", state:
  "ok" | "warning" | "used_up" | "off", tokensPerWeek, usedAtMix, leftAtMix, countedLimit,
  countedUsed, percent, label, weekStart, resetsAt, line, upgrade: {url, line}}`.
- Requests: DeepSeek V4.1 Flash only (other models fall back with "X isn't on the Free plan."), the
  80% notice and `free_80` email once a week, 402 `free_plan_limit` at the cap (and `free_100` once
  a week). An existing Free account is never refused for pool reasons (no 402 `free_capacity_full`
  in the request path): the pool is reserved at issuance, and a new Free sign-in is refused with
  403 `free_plan_unavailable` (`reason: "capacity_full"`) when no seat fits, before any account or
  key exists. Every message names https://dl.new and
  "Starter $7/mo, ~269M tokens/month (~62M/week) (95.5% caching applied)" (the Free plan's own line; the
  paid plans' lines are their allowances, e.g. "62M DeepSeek, or 100M Hy4, or 20M GLM a week (95.5%
  caching applied)").

While off, a Free account is refused like any account without a plan (402 `plan_required`).
