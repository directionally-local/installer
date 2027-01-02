/**
 * dl.new's paid launch, the service side (docs/web-api-paid.md is the contract): plan Checkout
 * before any account, sign-up and sign-in with email codes or GitHub (verified email), claiming a
 * paid Checkout onto an account, dl_sk_ API keys, billing (portal, prorated upgrade, refunds),
 * cli-login for `dl claude`, the usage read-outs and the plan webhooks.
 *
 * Routed from app.ts (`paidWebRoute`, `paidV1`, `paidAdmin`, `applyPlanEvent`); the helpers it
 * uses (Durable Object stubs, rate limits, the signing key) are app.ts's own.
 */

import type { FreeConfig } from "./config.js";
import { githubAuthorizeUrl, githubPrimaryEmail, githubSignInFromCode } from "../../shared/src/github.js";
import { signJwt, verifyJwt } from "../../shared/src/jwt.js";
import { randomToken, sha256Hex } from "../../shared/src/auth.js";
import { GOOGLE_CALLBACK_PATH, googleAuthorizeUrl, googleSignInFromCode, pkcePair } from "./google.js";
import type { Limit } from "../../shared/src/rate-limit.js";
import {
  account,
  alert,
  trialAccountCheck,
  auth,
  blockedError,
  bustRuntimeCache,
  CALLBACK_PATH,
  countRefusal,
  createKey,
  directory,
  GITHUB_CHECK_TIMEOUT_MS,
  GITHUB_USER_AGENT,
  ISSUER,
  keyView,
  grantLaunchBonus,
  limited,
  planKeysMax,
  planAccountFor,
  planCatalogFor,
  planUsageFor,
  publicSpeedFloors,
  rateLimited,
  readCookie,
  readJson,
  runtime,
  jwtVerifyKeys,
  signingKey,
  userEmail,
  userEmailVia,
  webOrigin,
  webOrigins,
  type Ctx,
} from "./app.js";
import { accountIdOf, emailHint, isPaidAccountNumber, keyHint, MANAGEMENT_KEY_PREFIX, parseAccountId, type IdentityKind } from "./accounts.js";
import { notifyNewPaidSub } from "./slack-support.js";
import { MAX_MANAGEMENT_KEYS, type BillingState, type ServerKeyView, type SubscriptionState } from "./account-object.js";
import { emailBlocked, emailDomain, isDisposableDomain, isSignupDisposableDomain, normalizeEmail, plausibleEmail } from "./email-guard.js";
import { apiError, json } from "./errors.js";
import { activePromoCoupon, promoPrice, CLAIM_DAYS, isPlanId, isPriceUpgrade, promoView, welcomePromoLine, isUpgrade, PLAN_IDS, PLANS, planBudgetLines, planDescription, planOfPrice, plansView, checkoutConsentMessage, REFUND_BLOCK_TEXT, refundBlock, refundWindowText, withdrawalDeadline, withdrawalOpen, WITHDRAWAL_DAYS, FAST_PLAN_IDS, FAST_PLAN_IDS_ON_SALE, STANDARD_PLAN_IDS, type PlanId } from "./plan-prices.js";
import { capacityLimits, countedFactor, countedLimit, isFastPlan, isLitePlan, isPlanOnSale, MAX_SEATS, parseSeatQuantity, planHasSeats, planLimits, planName, plansAfter, standardPlanOf, withSeats, type PlanSettingsConfig } from "./plans.js";
import { BONUS_LINE } from "./gpt6-bonus.js";
import { emailBudgetOf } from "./email-budget.js";
import { cancelSubscription, createCheckout } from "./stripe.js";
import { bonusRows, packById, packCanBuyNow, packEligibility, packRefusalMessage, packSellsTo, packWeekLimitMessage, packWeekOpensAt, packsPerWeek } from "./topup-pack.js";
import { claimable, type CheckoutPromo, type PaidCheckoutRow, type UsageRow } from "./paid-store.js";
import { RECONCILE_SINCE_MS, reconcilePayments, stripePaidCheckout, type StripePaidCheckout } from "./paid-reconcile.js";
import { CLI_LOGIN_INTERVAL_S, EMAIL_CODE_RESEND_MS, EMAIL_CODE_TTL_MS } from "./paid-auth.js";
import { normalizeUserCode } from "./codes.js";
import { normalizeReferralCode, referralLink } from "./referrals.js";
import { DEEPSEEK_MODEL, ULTRAFAST_MODEL } from "./models.js";
import { capacityFull, freeCapacityFullMessage, freePlanOffer, freePlanOn, freePlanView, REFERRAL_REWARD_DAYS, referralInviteLine, referralRewardOn } from "./free-plan.js";
import { endNoCardTrialForPlan, freePlanSignIn, noCardTrialSignIn, parseTrialCheck, startCardTrialOnClaim, trialFromInvoice, trialFromSubscription, trialWillEnd } from "./trial-web.js";
import { trialCountedLimit, trialsOffer, trialView } from "./trials.js";
import { renewalPaidEmail, renewalPaymentFailedEmail } from "./renewal-emails.js";
import { CHECKOUT_SESSION_ID, cancelsAtPeriodEnd, checkoutPromo, createPlanCheckout, creditCustomerBalance, githubIdFrom, invoiceAmount, invoicePaidCents, invoicePositivePrices, isTrialCheckout, promoEligible, subscriptionQuantity, subscriptionTrial, updateSubscriptionQuantity, isCouponRefusal, idOf, invoicePayment, invoiceChargedPrices, invoiceDiscountPercent, invoicePeriodEnd, invoicePrices, invoiceSubscription, isTermsConsentRefusal, periodEnd, planState, StripeError, stripeRequest, subscriptionPrice, termsAccepted, type StripeEvent } from "./stripe.js";
import { inviteeFreeMonth, inviterSkip, referralPathChosen, referralVisit, REFERRAL_PATH_MARKER } from "./referral-months.js";
import { cleanInstallId, cleanVisitorId, type FunnelEventInput } from "./funnel-events.js";
import { sendCapture } from "./funnel-posthog.js";
import { buildStripeIdentify } from "./stripe-analytics.js";
import { sendPlainEmail, userEmailSender } from "./user-email-send.js";
import { blocklistView, CHECKOUT_BLOCK_MS, CHECKOUT_FAIL_LIMIT, CHECKOUT_FAIL_WINDOW_MS, checkoutFailKeys, cleanBlockEmail } from "./checkout-blocklist.js";
import { CHECKOUT_SESSIONS_PER_ACCOUNT_DAY, CHECKOUT_SESSIONS_PER_NETWORK_HOUR, checkoutSessionKeys, domainBlocked } from "./checkout-guards.js";
import { cancelPlanLine } from "./user-emails.js";
import { campaignFromMetadata, campaignMetadata, parseCampaign, parseTouch, touchFromCampaign, touchFromFlat, type Touch } from "./web-signup.js";
import { newAddressCodeEmail, noAccountWelcomeEmail, type NoAccountOffer } from "./no-account-emails.js";
import { DAY_MS, weekEnd, weekStart, WEEK_MS } from "./week.js";
import { DEFAULT_CLAIM_GRANT_MS } from "./personal-notice.js";
import { trySettingsOf } from "./try-key.js";
import { sendGrowthRefundNotice } from "./growth-payments.js";

const HOUR_MS = 3_600_000;
import { METER_KEEP_DAYS } from "./plan-meter.js";
import { planBudgetView, planExtraView } from "./plan-usage.js";
import { deepseekCapStateView, deepseekTestEffective } from "./deepseek-test.js";
import { stopLossState } from "./stop-loss-state.js";
import { checkoutReviewable, isFirstPlanPayment, isReviewHeld, paymentReviewAdmin, releaseReviewHold, reviewCheckout, reviewFirstPlanPayment, timedFetch, type ReviewResult } from "./payment-review.js";
import { policyOf } from "./queue.js";

/** A dl.new web session lives this long (the old GitHub one: an hour). */
export const PAID_WEB_SESSION_TTL_S = 7 * 86_400;
/** The dl.new web session cookie: HttpOnly, Secure, SameSite=Lax; its value is the web session JWT. */
export const SESSION_COOKIE = "__Host-dl_session";
/** Set-Cookie value for a web session (the JWT, for maxAge seconds). */
export function sessionCookie(token: string, maxAge: number): string {
  return `${SESSION_COOKIE}=${token}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;
}
/** Set-Cookie value that clears the web session cookie. */
export const CLEAR_SESSION_COOKIE = `${SESSION_COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`;
const ACCOUNT_OAUTH_COOKIE = "__Host-dl_account_oauth";
/** The pages a dl.new GitHub sign-in may return to (paths on WEB_SIGNUP_URL's origin). */
export const GITHUB_RETURN_PATHS = ["/account", "/signin", "/cli-login", "/trial", "/pilot"] as const;
/** The pages "Continue with Google" may return to: GitHub's but /trial (the no-card trial stays GitHub-only: its anti-farm checks read GitHub). */
export const GOOGLE_RETURN_PATHS = ["/account", "/signin", "/cli-login", "/pilot"] as const;
const GOOGLE_OAUTH_COOKIE = "__Host-dl_google_oauth";
const PAGE_STATE = /^[A-Za-z0-9_-]{16,128}$/;
const HANDOFF_CODE = /^[A-Za-z0-9_-]{22,64}$/;
/** ENG-1065: the page's S256 PKCE challenge (base64url of a SHA-256 digest: 43 chars). */
const PKCE_CHALLENGE = /^[A-Za-z0-9_-]{43}$/;
/** ENG-1065: RFC 7636 code_verifier: base64url, 43-128 chars. */
const PKCE_VERIFIER = /^[A-Za-z0-9_-]{43,128}$/;

/**
 * ENG-1065: true since 28 Dec (ENG-1097): the site sends the S256 challenge on every start
 * (dlnew-website#512, live 23 Dec 20:03 SGT); a start without one is now refused. Rollout was:
 * server (compat) -> site -> this flip.
 */
export const WEB_PKCE_REQUIRED = true;

/**
 * ENG-1065: the page's PKCE binding from a start's query. No challenge -> compat mode (null),
 * unless WEB_PKCE_REQUIRED is on. A challenge requires code_challenge_method to be absent or
 * S256, and the challenge itself to be 43 base64url chars; anything else is a 400.
 */
function pagePkce(c: Ctx): { challenge: string | null } | Response {
  const challenge = c.url.searchParams.get("code_challenge");
  const method = c.url.searchParams.get("code_challenge_method");
  if (
    (method !== null && method !== "S256") ||
    (challenge !== null && !PKCE_CHALLENGE.test(challenge)) ||
    (challenge === null && WEB_PKCE_REQUIRED)
  ) {
    return new Response("This sign-in link isn't valid. Start again at dl.new.", { status: 400, headers: { "content-type": "text/plain; charset=utf-8" } });
  }
  return { challenge };
}

/** ENG-1065: the body's code_verifier, when it is a string (RFC 7636 shape); otherwise undefined. */
function bodyVerifier(body: Record<string, unknown>): string | undefined {
  return typeof body.code_verifier === "string" && PKCE_VERIFIER.test(body.code_verifier) ? body.code_verifier : undefined;
}
const LOGIN_ID = /^[A-Za-z0-9_-]{22,64}$/;
const DEVICE_NAME = /^[\x20-\x7e]{1,64}$/;
const TOOL = /^[a-z0-9][a-z0-9-]{0,31}$/;
const LIVE_ROWS = 5;

const PAID_LIMITS = {
  checkoutIp: { capacity: 20, perHour: 20 },
  // ENG-1135: at most 2 Checkout sessions per network per hour and 3 per signed-in account per day.
  checkoutNet: { capacity: CHECKOUT_SESSIONS_PER_NETWORK_HOUR, perHour: CHECKOUT_SESSIONS_PER_NETWORK_HOUR },
  checkoutAccount: { capacity: CHECKOUT_SESSIONS_PER_ACCOUNT_DAY, perHour: CHECKOUT_SESSIONS_PER_ACCOUNT_DAY / 24 },
  checkoutLookupIp: { capacity: 120, perHour: 600 },
  emailAddress: { capacity: 5, perHour: 5 },
  emailIp: { capacity: 20, perHour: 20 },
  // Sign-in codes without a payment (an account's, or a welcome code to an address with none):
  // the same for every address, so a limit never tells whether an account exists.
  signinAddress: { capacity: 3, perHour: 3 },
  signinAddressDay: { capacity: 10, perHour: 10 / 24 },
  signinIp: { capacity: 10, perHour: 10 },
  // The welcome after a GitHub/Google sign-in with no account: once per address a week, and few per network.
  welcomeAddress: { capacity: 1, perHour: 1 / 168 },
  welcomeIp: { capacity: 10, perHour: 10 },
  verifyIp: { capacity: 60, perHour: 60 },
  githubIp: { capacity: 30, perHour: 30 },
  googleIp: { capacity: 30, perHour: 30 },
  cliStartIp: { capacity: 20, perHour: 20 },
  cliPollIp: { capacity: 120, perHour: 3600 },
  // The connect page polls every 2 seconds (livePerson), on top of its other calls.
  accountPerson: { capacity: 300, perHour: 3600 },
  livePerson: { capacity: 60, perHour: 3600 },
} satisfies Record<string, Limit>;

const NO_ACCOUNT_MESSAGE = "There's no dl.new account for this yet. Pick a plan at dl.new first.";
/** How long a verified sign-in with no account is held (the `pending` token) while its person picks a plan and pays. */
export const PENDING_SIGNIN_TTL_S = 3600;
const PENDING_KINDS: readonly IdentityKind[] = ["github", "google", "email"];

// ─── Web sessions ───────────────────────────────────────────────────────────

/** A dl.new web session for an account: a "web" JWT with its own session id (sign-out ends it). */
async function issueWebSession(c: Ctx, accountNumber: number, login: string): Promise<{ token: string; expiresIn: number }> {
  const iat = Math.floor(c.now() / 1000);
  const sid = crypto.randomUUID();
  const token = await signJwt(
    { iss: ISSUER, typ: "web", sub: String(accountNumber), login, sid, iat, exp: iat + PAID_WEB_SESSION_TTL_S, jti: crypto.randomUUID() },
    await signingKey(c.config),
  );
  await account(c, accountNumber).recordWebSession(sid, c.now(), (iat + PAID_WEB_SESSION_TTL_S) * 1000);
  return { token, expiresIn: PAID_WEB_SESSION_TTL_S };
}

interface PaidCaller {
  account: number;
  login: string;
  sid: string | undefined;
  exp: number;
  email: string | null;
}

/** The account behind a web session (any: a dl.new one or an older GitHub one), or the 401/403. */
export async function paidCaller(c: Ctx): Promise<PaidCaller | Response> {
  const invalid = () => apiError(401, "invalid_token", "Your dl.new sign-in expired. Sign in again.");
  const authorization = c.request.headers.get("authorization");
  let token: string | undefined;
  if (authorization !== null) {
    const match = /^Bearer\s+(\S+)$/i.exec(authorization);
    if (!match) return invalid();
    token = match[1];
  } else {
    const origin = c.request.headers.get("origin");
    if (origin !== null && webOrigins(c).includes(origin)) token = readCookie(c.request, SESSION_COOKIE);
  }
  if (!token) return invalid();
  const claims = await verifyJwt(token, await jwtVerifyKeys(c.config), Math.floor(c.now() / 1000));
  if (!claims || claims.typ !== "web" || claims.iss !== ISSUER || typeof claims.login !== "string") return invalid();
  const accountNumber = Number(claims.sub);
  if (!Number.isSafeInteger(accountNumber) || accountNumber <= 0) return invalid();
  const sid = typeof claims.sid === "string" ? claims.sid : undefined;
  if (sid && !(await account(c, accountNumber).sessionAllowed(sid, Number(claims.iat)))) return invalid();
  const person = await directory(c).getPerson(accountNumber);
  if (!person) return invalid();
  if (person.status === "blocked") return blockedError();
  const retry = await limited(c, `paid:acct:${accountNumber}`, PAID_LIMITS.accountPerson);
  if (retry !== undefined) return rateLimited(retry);
  return { account: accountNumber, login: claims.login, sid, exp: Number(claims.exp), email: person.email ?? null };
}

// ─── Routing ────────────────────────────────────────────────────────────────

type Handler = (c: Ctx) => Promise<Response>;
export type PaidRoute = Partial<Record<"GET" | "POST" | "PUT" | "DELETE", Handler>>;

const ROUTES: Record<string, PaidRoute> = {
  "/web/plans": { GET: webPlans },
  "/web/checkout/plan": { POST: webCheckoutPlan },
  "/web/checkout/claim": { POST: webClaim },
  "/web/auth/email/start": { POST: (c) => emailStart(c) },
  "/web/auth/email/verify": { POST: emailVerify },
  "/web/auth/github/session": { POST: githubSession },
  "/web/auth/google/session": { POST: googleSession },
  "/web/auth/pending/session": { POST: pendingSession },
  "/web/signout": { POST: signOut },
  "/web/account/sessions/revoke": { POST: revokeSessionsEverywhere },
  "/web/account/keys/revoke-all": { POST: revokeAllKeys },
  "/web/account": { GET: webAccount },
  "/web/account/notice/claim": { POST: claimAccountNotice },
  "/web/account/email": { POST: contactEmailStart },
  "/web/account/email/verify": { POST: contactEmailVerify },
  "/web/account/heard-from": { POST: heardFrom },
  "/web/settings": { GET: getSettings, PUT: putSettings },
  "/web/api-keys": { GET: listApiKeys, POST: createApiKey },
  "/web/management-keys": { GET: listManagementKeys, POST: createManagementKey },
  "/web/billing": { GET: webAccount },
  "/web/billing/portal": { POST: billingPortal },
  "/web/topup/checkout": { POST: topupPackCheckout },
  "/web/billing/upgrade": { POST: billingUpgrade },
  "/web/billing/seats": { POST: billingSeats },
  "/web/billing/refund-request": { POST: refundRequest },
  "/web/usage": { GET: usage },
  "/web/usage/live": { GET: usageLive },
  "/web/invite/shown": { POST: inviteShownEvent },
};

/** A /web/* route of the paid launch, or undefined (app.ts then tries its own). */
export function paidWebRoute(path: string): PaidRoute | undefined {
  const checkout = /^\/web\/checkout\/(cs_[A-Za-z0-9_]{10,220})$/.exec(path);
  if (checkout) return { GET: (c) => checkoutStatus(c, checkout[1]!) };
  const key = /^\/web\/api-keys\/([a-z0-9]{12})$/.exec(path);
  if (key) return { DELETE: (c) => revokeApiKey(c, key[1]!), PUT: (c) => updateApiKey(c, key[1]!) };
  const managementKey = /^\/web\/management-keys\/([a-z0-9]{12})$/.exec(path);
  if (managementKey) return { DELETE: (c) => revokeManagementKey(c, managementKey[1]!) };
  const cli = /^\/web\/cli-login\/([A-Za-z0-9-]{8,9})(?:\/(approve|deny))?$/.exec(path);
  if (cli) return cli[2] ? { POST: (c) => cliDecide(c, cli[1]!, cli[2] === "approve") } : { GET: (c) => cliView(c, cli[1]!) };
  return ROUTES[path];
}

/** POST /v1/cli-login/start and /v1/cli-login/poll (the CLI; no CORS, no session). */
export function paidV1(c: Ctx, path: string, method: string): Promise<Response> | undefined {
  if (method === "POST" && path === "/v1/cli-login/start") return cliStart(c);
  if (method === "POST" && path === "/v1/cli-login/poll") return cliPoll(c);
  return undefined;
}

// ─── Plans and Checkout ─────────────────────────────────────────────────────

function planPrice(c: Ctx, plan: PlanId): string | undefined {
  return c.config.stripe.prices?.[plan];
}

function billingOn(c: Ctx): boolean {
  return c.config.stripe.secretKey !== undefined;
}

function billingUnavailable(): Response {
  return apiError(503, "billing_unavailable", "Paying isn't open yet. Try again soon.");
}

/** GET /web/plans: the plan cards (part B's per-model limits, from the runtime settings). */
async function webPlans(c: Ctx): Promise<Response> {
  const [catalog, { config }] = await Promise.all([planCatalogFor(c), runtime(c)]);
  const budgets = await directory(c).trialBudgets(config, c.now());
  // The free trials (trials.ts): `trials.card.available` puts the line on every card; `fullyClaimed` shows "Free trial: fully claimed".
  return json({
    ...plansView({
      catalog,
      // Standard Checkout must work on its own; a missing Fast price only disables the Fast cards.
      available: billingOn(c) && STANDARD_PLAN_IDS.every((plan) => planPrice(c, plan) !== undefined),
      fastAvailable: billingOn(c) && FAST_PLAN_IDS_ON_SALE.every((plan) => planPrice(c, plan) !== undefined),
      promo: promoView(config, c.now()),
    }),
    trials: trialsOffer(config, budgets),
    // ENG-932: pages must not offer a free month while the runtime switch is off.
    referralMonths: { available: config.referralMonthsMax > 0 },
    // dl.new's Free plan (free-plan.ts), only while its switch is on: the plan step's one no-card option.
    ...(freePlanOn(config) ? { freePlan: freePlanOffer(config, capacityFull((await directory(c).freePlanWeek(c.now())).usd, config)) } : {}),
    // Which optional sign-ins are on: the pages show "Continue with Google" only when `google` is true.
    signIn: { google: c.config.google !== undefined },
    // ENG-940: the typical tok/s per plan tier, from observed traffic (the same as GET /v1/speed).
    speed: await publicSpeedFloors(c, policyOf(config)),
  });
}

/** /web/usage `freePlan`: this week's Free meter for a Free account with no paid plan, else null. */
async function freePlanUsage(c: Ctx, accountNumber: number, thisWeek: boolean) {
  if (!thisWeek) return null;
  const [{ config }, bars] = await Promise.all([runtime(c), planAccountFor(c, accountNumber)]);
  if (!bars.state.freePlan || bars.state.tier !== "none") return null;
  return freePlanView({ on: freePlanOn(config), counted: bars.state.counted[DEEPSEEK_MODEL] ?? 0, config, meters: bars.meters, now: c.now() });
}

/** A plan's line ("DeepSeek V4.1 Flash ~62M/week (95.5% caching applied). ...") at the live settings. */
function planLine(plan: PlanId, config: PlanSettingsConfig & { cachedTokenWeight: number }, now: number = Date.now()): string {
  return planDescription(planLimits(plan, config, undefined, now));
}

/**
 * The account behind an optional web session on a request that doesn't need one (the plan
 * Checkout): undefined without a valid one. Never refuses: a stale token just counts as signed out.
 */
async function optionalAccount(c: Ctx): Promise<number | undefined> {
  const match = /^Bearer\s+(\S+)$/i.exec(c.request.headers.get("authorization") ?? "");
  if (!match) return undefined;
  const claims = await verifyJwt(match[1]!, await signingKey(c.config), Math.floor(c.now() / 1000));
  if (!claims || claims.typ !== "web" || claims.iss !== ISSUER) return undefined;
  const accountNumber = Number(claims.sub);
  if (!Number.isSafeInteger(accountNumber) || accountNumber <= 0) return undefined;
  if (typeof claims.sid === "string" && !(await account(c, accountNumber).sessionAllowed(claims.sid, Number(claims.iat)))) return undefined;
  return accountNumber;
}

/**
 * ENG-1135: the page's first-party visitor id (the dl_vid cookie, ENG-151), read only when the
 * request names a dl.new origin (the same guard the web session cookie uses). The site's checkout
 * call sends no visitor id in the body and fetches cross-origin without credentials, so the
 * cookie never reaches us otherwise.
 */
function visitorIdFromCookie(c: Ctx): string | undefined {
  const origin = c.request.headers.get("origin");
  if (origin === null || !webOrigins(c).includes(origin)) return undefined;
  return cleanVisitorId(readCookie(c.request, "dl_vid"));
}

/**
 * ENG-1135: the refusal for a signed-out Checkout whose email or visitor id is blocked after 3
 * failed payments in the last hour, or undefined when it isn't.
 */
async function checkoutBlock(c: Ctx, email: unknown, visitorId: string | null): Promise<Response | undefined> {
  const keys = checkoutFailKeys({ email: cleanBlockEmail(email), visitorId }).start;
  if (keys.length === 0) return undefined;
  const blocked = await directory(c).checkoutBlockedUntil(keys, c.now());
  if (!blocked) return undefined;
  const retryAfter = Math.max(1, Math.ceil(blocked.retryAfterMs / 1000));
  return apiError(
    429,
    "checkout_blocked",
    "Too many failed payments for this checkout. Try again later, or sign in to your dl.new account.",
    { retryAfter, retryable: true },
    { "retry-after": String(retryAfter) },
  );
}

/**
 * ENG-1135: checkout guards that don't depend on Stripe Radar only:
 *  - a throwaway email domain on the runtime list (`checkoutBlockedDomains`) is refused;
 *  - a network may open at most CHECKOUT_SESSIONS_PER_NETWORK_HOUR Checkout sessions an hour;
 *  - a signed-in account may open at most CHECKOUT_SESSIONS_PER_ACCOUNT_DAY a day.
 * Returns the refusal, or undefined when the Checkout may proceed.
 */
async function checkoutGuards(c: Ctx, config: FreeConfig, email: string | undefined, accountNumber: number | undefined): Promise<Response | undefined> {
  if (domainBlocked(email, config.checkoutBlockedDomains)) {
    return apiError(403, "checkout_domain_blocked", "This email domain can't be used to buy a plan. Use a different email, or contact support.", { retryable: false });
  }
  const keys = checkoutSessionKeys({ network: c.ipNet, account: accountNumber });
  const netRetry = await limited(c, keys.networkKey, PAID_LIMITS.checkoutNet);
  if (netRetry !== undefined) return rateLimited(netRetry);
  if (keys.accountKey !== undefined) {
    const acctRetry = await limited(c, keys.accountKey, PAID_LIMITS.checkoutAccount);
    if (acctRetry !== undefined) return rateLimited(acctRetry);
  }
  return undefined;
}

/**
 * POST /web/checkout/plan {plan, quantity?, campaign?} → {url, sessionId, trial, seats}: Stripe
 * Checkout, no account needed. With a web session (Authorization: Bearer), an account that had a
 * card trial gets none, and one already on an active paid plan gets no card trial and no launch
 * coupon (a trial and the launch offer are for a first subscription). ENG-753: a signed-in
 * account active on one plan can buy another plan: a normal Checkout on its existing Stripe
 * customer at list price, which becomes a second subscription at the claim. ENG-745:
 * `quantity` (1..MAX_SEATS, default 1) is the number of seats on one subscription; seats are sold
 * on Starter, Plus and Max. A signed-in account active on the SAME plan (not trialing) doesn't
 * get a second Checkout: that plan's subscription quantity goes up by `quantity` seats,
 * prorated, and the answer is `{updated: true, seats, …}` with no `url`. `campaign`: dl.new's
 * first-touch link campaign ({source, medium, campaign, ref}, web-signup.ts): its tags go on the
 * Checkout's metadata and it counts as `checkout_started`. Attribution only: the price, coupon
 * and trial are the same with or without it.
 */
async function webCheckoutPlan(c: Ctx): Promise<Response> {
  const retry = await limited(c, `paid:checkout:ip:${c.ipNet}`, PAID_LIMITS.checkoutIp);
  if (retry !== undefined) return rateLimited(retry);
  const body = (await readJson(c)) ?? {};
  if (!isPlanId(body.plan)) return apiError(400, "invalid_plan", 'Send {plan: "lite" | "starter" | "plus" | "max"}.');
  // fast20 is retired for new buyers (ENG-346): its existing subscribers keep their plan, but a
  // new Checkout for it is refused. The rest of the Fast line is sold.
  if (!isPlanOnSale(body.plan)) return apiError(400, "plan_retired", `${PLANS[body.plan].name} is no longer sold. Pick Ultra Fast $60, $129 or $500 at dl.new.`);
  // ENG-745: seats: quantity N on one subscription (default 1). Only Starter, Plus and Max.
  if (body.seats !== undefined && typeof body.seats !== "boolean") return apiError(400, "invalid_request", "Send seats as true or false.");
  // ENG-932: on an invite-link visit the buyer picks one offer: "promo" (50% off month 1) or
  // "month2" (month 2 free via the referral). Anything else is refused.
  if (body.referralOffer !== undefined && body.referralOffer !== "promo" && body.referralOffer !== "month2") return apiError(400, "invalid_request", 'Send referralOffer as "promo" or "month2".');
  const quantity = body.quantity === undefined || body.quantity === null ? 1 : parseSeatQuantity(body.quantity);
  if (quantity === undefined) return apiError(400, "invalid_quantity", `Send quantity as a whole number of teams from 1 to ${MAX_SEATS}.`);
  if (quantity > 1 && !planHasSeats(body.plan)) return apiError(400, "seats_not_available", `${PLANS[body.plan].name} doesn't have teams. Teams are for Starter, Plus and Max.`);
  // The seats flow: the /teams page sends `seats: true` with the stepper's quantity (and any
  // quantity above 1 is one too). Only Max skips the launch offer there; a plain Checkout (no
  // flag, quantity 1, e.g. /pricing) keeps it, Max included.
  const seatsFlow = quantity > 1 || body.seats === true;
  const price = planPrice(c, body.plan);
  if (!billingOn(c) || !price) return billingUnavailable();
  const site = webOrigin(c);
  const campaign = parseCampaign(body.campaign);
  // An older page's free-form string: kept as metadata as before, not counted.
  const legacyCampaign = !campaign && typeof body.campaign === "string" && /^[\x20-\x7e]{1,200}$/.test(body.campaign) ? body.campaign : undefined;
  // ENG-607: the page's first and last touch, as JSON in the Checkout's metadata (each well under
  // Stripe's 500-character limit). Only explicit touches: a campaign alone keeps the old metadata.
  const firstTouch = parseTouch(body.firstTouch, c.now());
  const lastTouch = parseTouch(body.lastTouch, c.now());
  // ENG-988: the page's first-party visitor id (dl_vid): carried on the Checkout's metadata so
  // the claim and the webhooks can join the payment to the visit and the account.
  // ENG-1135: the page's checkout call sends no visitor id and no cookies cross-origin, so when
  // the request comes from dl.new itself (Origin, like the session cookie) the dl_vid cookie is
  // read here; the block can then key on it even when a tester types no email.
  const visitorId = cleanVisitorId(body.visitorId) ?? visitorIdFromCookie(c) ?? null;
  const attribution = {
    ...(campaign ? campaignMetadata(campaign) : legacyCampaign ? { campaign: legacyCampaign } : {}),
    ...(firstTouch ? { first_touch: JSON.stringify(firstTouch) } : {}),
    ...(lastTouch ? { last_touch: JSON.stringify(lastTouch) } : {}),
    ...(visitorId ? { visitor_id: visitorId } : {}),
  };
  const hasAttribution = Object.keys(attribution).length > 0;
  const plan = body.plan;
  const { config } = await runtime(c);
  // ENG-932: a referral visit chooses ONE offer, never both. The promo path puts the launch
  // offer's coupon on the Checkout with no marker; the referral path carries no coupon and marks
  // the session and subscription metadata with referralPath=month2.
  const referral = referralVisit(firstTouch ?? campaign);
  const signedIn = await optionalAccount(c);
  let signedInCustomer: string | undefined;
  let signedInActive = false;
  if (signedIn !== undefined) {
    const signedInPerson = account(c, signedIn);
    const [signedInBilling, signedInPlan] = await Promise.all([signedInPerson.billing(), signedInPerson.plan(c.now())]);
    signedInCustomer = signedInBilling.customerId ?? undefined;
    signedInActive = signedInPlan === "pro";
    // ENG-745: on the same plan, that plan's existing subscription takes the seats, prorated,
    // with no new Checkout; only a signed-out buyer (or a same-plan trial) gets a Checkout `url`.
    if (planHasSeats(plan)) {
      const added = await addSeatsToSamePlan(c, signedIn, plan, quantity);
      if (added) return added;
    }
  }
  // ENG-1135: a signed-out buyer whose email or visitor id just failed to pay 3 times in the last
  // hour can't open a new Checkout for 24h (card testers rotate IPs, not Stripe customers).
  // Signed-in accounts are never refused here: an account paying on another plan (ENG-753) still
  // opens its second Checkout.
  if (signedIn === undefined) {
    const blocked = await checkoutBlock(c, body.email, visitorId);
    if (blocked !== undefined) return blocked;
  }
  // ENG-1135: checkout guards — a thrown-away email domain is refused, and the per-network and
  // per-account Checkout-session caps apply (at most 2 per network an hour, 3 per signed-in
  // account a day). The email checked is the typed one, or the signed-in account's own address.
  const guardEmail = cleanBlockEmail(body.email) ?? (signedIn !== undefined ? ((await directory(c).getPerson(signedIn))?.email ?? undefined) : undefined);
  const guardRefusal = await checkoutGuards(c, config, guardEmail, signedIn);
  if (guardRefusal !== undefined) return guardRefusal;
  // The launch offer: inside its window the coupon goes on the Checkout, no code to type — on the
  // Standard plans only. The Fast plans are never discounted: their route costs about 10% of the
  // price at full use, so 50% off loses money (Sina, 6 Dec). Lite is excluded too (ENG-454): $3 is
  // already the low price the offer exists to beat.
  // ENG-745: Max seats never get the 50% launch offer (guard the seats flow to skip promo when
  // plan=max); Starter and Plus keep it at any N (the whole first invoice). Fast and Lite never had it.
  // ENG-753: an account already paying for a plan gets list price on an additional subscription.
  const promoCoupon = isFastPlan(plan) || isLitePlan(plan) || (plan === "max" && seatsFlow) || signedInActive ? undefined : activePromoCoupon(config, c.now());
  const referralOffer = body.referralOffer === "promo" || body.referralOffer === "month2" ? body.referralOffer : undefined;
  const referralMonthsOn = config.referralMonthsMax > 0;
  const promoPath = !referral || !referralMonthsOn || (referralOffer === "promo" && promoCoupon !== undefined);
  let referralMarker = referral && !promoPath ? REFERRAL_PATH_MARKER : undefined;
  let coupon = promoPath ? promoCoupon : undefined;
  // A card trial (trials.ts) while its budget has room: $0 now, and the offer's coupon goes on the
  // Checkout too (shown there, kept for the first paid invoice) and is recorded as promo_eligible
  // so trial end re-applies it if it's gone. Seat purchases (quantity above 1) take no card trial:
  // a team trial is a later PR (ENG-745).
  // One card trial per account: a signed-in account that had one isn't offered another (a signed-out
  // one can't be told apart until the claim, which then starts the plan at once: startCardTrialOnClaim).
  // ENG-753: a card trial only exists on a first subscription, so an account already paying gets none.
  const hadTrial = signedIn !== undefined && (await directory(c).hadOtherCardTrial(signedIn, ""));
  const trialOn = quantity === 1 && !hadTrial && !signedInActive && (await directory(c).trialBudgets(config, c.now())).card.available;
  const trial = trialOn
    ? { days: config.cardTrialDays, ...(coupon ? { promoEligible: coupon, offerText: trialOfferText(PLANS[plan].priceUsd, config.promoPercentOff, config.cardTrialTokens, config.cardTrialDays) } : {}) }
    : undefined;
  // ENG-1135: the buyer's email, when they typed one, goes on the Checkout's metadata so a failed
  // payment can be blocked by it if Stripe made no customer for the session.
  const checkoutEmail = cleanBlockEmail(body.email) ?? null;
  const checkoutAttribution = checkoutEmail ? { ...attribution, checkout_email: checkoutEmail } : attribution;
  const create = (termsConsent: string | undefined, withCoupon: string | undefined) =>
    createPlanCheckout(c.fetch, {
      secretKey: c.config.stripe.secretKey!,
      plan,
      price,
      quantity,
      successUrl: `${site}/account?session_id={CHECKOUT_SESSION_ID}`,
      cancelUrl: `${site}/?plan=${plan}`,
      ...(Object.keys(checkoutAttribution).length > 0 ? { attribution: checkoutAttribution } : {}),
      ...(referralMarker ? { referralPath: referralMarker } : {}),
      ...(termsConsent ? { termsConsent } : {}),
      ...(withCoupon ? { coupon: withCoupon } : {}),
      ...(trial ? { trial } : {}),
      ...(signedInCustomer ? { customer: signedInCustomer } : {}),
      ...(visitorId ? { clientReferenceId: visitorId } : {}),
      idempotencyKey: crypto.randomUUID(),
    });
  const start = async (termsConsent: string | undefined) => {
    if (!coupon) return create(termsConsent, undefined);
    try {
      return await create(termsConsent, coupon);
    } catch (error) {
      if (!isCouponRefusal(error) || isTermsConsentRefusal(error)) throw error;
      // Stripe doesn't know the coupon (not created yet, expired, used up): never fail the checkout
      // for it. The offer turns off (so no page shows a discount Checkout won't apply), logged, and
      // the owner is told how to turn it back on.
      const refused = coupon;
      coupon = undefined;
      // ENG-932: a referral visit whose promo coupon Stripe refused falls back to the referral path.
      if (referral && referralMonthsOn) referralMarker = REFERRAL_PATH_MARKER;
      await promoRefused(c, refused, error);
      return create(termsConsent, undefined);
    }
  };
  try {
    let session: { id: string; url: string };
    if (!config.checkoutTermsConsent) session = await start(undefined);
    else {
      try {
        session = await start(checkoutConsentMessage(`${site}/terms`));
      } catch (error) {
        if (!isTermsConsentRefusal(error)) throw error;
        // No terms URL in the Stripe account's public details: never fail the checkout for it.
        // Consent collection turns off (the setting, logged) until the owner sets the URL and turns it back on.
        console.warn("paid: Stripe refused the terms consent at Checkout; checkoutTermsConsent turned off", error instanceof Error ? error.message : "");
        await directory(c).updateOverrides([{ key: "checkoutTermsConsent", value: false }], { githubId: 0, login: "auto: Stripe refused terms consent (set a terms URL in Stripe's public details)", now: c.now() });
        bustRuntimeCache(c);
        await alert(c, [{ subject: "dl.new: Checkout terms consent turned off", text: `Stripe refused the terms-of-service consent on the plan Checkout: ${error instanceof Error ? error.message : "error"}\nUntil it's back on, plan Checkouts carry no EU/UK withdrawal waiver: those buyers may withdraw for ${WITHDRAWAL_DAYS} days, and refund eligibility allows it whatever the refund window and weekly limits say.\nSet a terms URL in the Stripe Dashboard (Settings > Public details), then POST /admin/config {"checkoutTermsConsent": true}.` }]);
        session = await start(undefined);
      }
    }
    if (campaign) await countCampaign(c, () => directory(c).countCampaignStep(campaign, "checkout_started", Math.floor(c.now() / DAY_MS)));
    // The step that gives us abandoned checkouts too: one row per Session, by its id. An account
    // only when the buyer was signed in (most pick a plan before signing in).
    await recordFunnel(c, {
      id: `checkout:${session.id}`,
      at: c.now(),
      event: "checkout_started",
      ...(signedIn !== undefined ? { account: signedIn } : {}),
      ...(visitorId ? { visitor: visitorId } : {}),
      props: { plan, ...(quantity > 1 ? { seats: quantity } : {}), ...(coupon ? { promo: coupon } : {}) },
    });
    return json({ url: session.url, sessionId: session.id, trial: trial !== undefined, seats: quantity });
  } catch (error) {
    if (error instanceof StripeError) return apiError(502, "billing_error", "Stripe couldn't start the checkout. Try again in a minute.");
    throw error;
  }
}

/**
 * ENG-745/ENG-753: a signed-in account buying seats on the plan it already has (active or
 * past_due, not trialing) bumps that plan's subscription quantity by `quantity`, prorated and
 * invoiced now. The subscription row is found in the account's subscriptions, so another plan's
 * subscription is never touched. Returns the answer, or undefined when it can't bump (trialing,
 * or no active row on that plan: the normal Checkout path decides).
 */
async function addSeatsToSamePlan(c: Ctx, accountNumber: number, plan: PlanId, quantity: number): Promise<Response | undefined> {
  const person = account(c, accountNumber);
  const row = (await person.listSubscriptions()).find((sub) => sub.tier === plan && (sub.state === "active" || sub.state === "past_due") && !sub.trialing);
  if (row === undefined) return undefined;
  const newSeats = row.seats + quantity;
  if (newSeats > MAX_SEATS) return apiError(400, "invalid_quantity", `A subscription can carry at most ${MAX_SEATS} teams.`);
  try {
    const { amountDueUsd, creditUsd } = await updateSubscriptionQuantity(c.fetch, c.config.stripe.secretKey!, { subscriptionId: row.subscriptionId, quantity: newSeats, idempotencyKey: crypto.randomUUID() });
    await person.setSeats(newSeats, row.subscriptionId);
    return json({ url: null, sessionId: null, trial: false, updated: true, plan, seats: newSeats, seatsLabel: seatsLabel(newSeats, plan), amountDueUsd, ...(creditUsd !== null ? { creditUsd } : {}) });
  } catch (error) {
    if (error instanceof StripeError && (error.status === 402 || error.code === "card_declined")) return apiError(402, "payment_failed", "Your card was declined, so nothing changed. Update it in Manage billing and try again.");
    if (error instanceof StripeError) return apiError(502, "billing_error", "Stripe couldn't change your teams. Try again in a minute.");
    throw error;
  }
}

/** "2 × Plus": the seat count and the plan's short name, as /web/account and the pages show it. */
function seatsLabel(seats: number, plan: PlanId): string {
  return `${seats} × ${planName(plan)}`;
}

/** Counts a link campaign step (web-signup.ts); never fails the request or the webhook for it. */
async function countCampaign(c: Ctx, count: () => Promise<unknown>): Promise<void> {
  try {
    await count();
  } catch (error) {
    console.error("campaigns: count failed", error instanceof Error ? error.name : "error");
  }
}

/** Writes one funnel row (funnel-events.ts); never fails the request or the webhook for it. */
export async function recordFunnel(c: Ctx, input: FunnelEventInput): Promise<void> {
  try {
    await directory(c).funnelEvent(input);
  } catch (error) {
    console.error("funnel: write failed", error instanceof Error ? error.name : "error");
  }
}

/**
 * The launch offer's line on a card trial's Checkout (above the button): Stripe shows the discounted
 * month after the trial; this says when that is. Well under Stripe's 1,200.
 */
export function trialOfferText(priceUsd: number, percentOff: number, trialTokens: number, trialDays: number): string {
  const tokens = trialTokens >= 1_000_000 ? `${Math.round(trialTokens / 100_000) / 10}M` : trialTokens.toLocaleString("en-US");
  return `Launch offer: your first paid month is ${percentOff}% off (${usd(promoPrice(priceUsd, percentOff))} instead of ${usd(priceUsd)}). It's applied when your free ${tokens} tokens are used or after ${trialDays} days.`;
}

function usd(amount: number): string {
  return Number.isInteger(amount) ? `$${amount}` : `$${amount.toFixed(2)}`;
}

/** Stripe refused the launch offer's coupon: promoCouponId turns off ("none", logged) and the owner gets an alert. */
async function promoRefused(c: Ctx, coupon: string, error: unknown): Promise<void> {
  const message = error instanceof Error ? error.message : "error";
  console.warn("paid: Stripe refused the launch offer's coupon; promoCouponId turned off", message);
  await directory(c).updateOverrides([{ key: "promoCouponId", value: null }], { githubId: 0, login: `auto: Stripe refused coupon ${coupon}`, now: c.now() });
  bustRuntimeCache(c);
  await alert(c, [
    {
      subject: "dl.new: launch offer turned off (Stripe refused the coupon)",
      text: `Stripe refused the coupon "${coupon}" on a plan Checkout: ${message}\nThat checkout went ahead at full price, and the offer is off now (the plan page no longer shows it).\nCreate the coupon in Stripe (Product catalog > Coupons, ID ${coupon}, 50% off, duration once), then POST /admin/config {"promoCouponId": "${coupon}"}.`,
    },
  ]);
}

/** A paid plan Checkout as Stripe reports it (read again on every claim: the webhook may not have come yet). */
interface VerifiedCheckout {
  sessionId: string;
  plan: PlanId;
  customerId: string | null;
  subscriptionId: string | null;
  subscription: Record<string, any> | null;
  email: string | null;
  amountCents: number;
  paidAt: number;
  claimedBy: number | null;
  /** When the terms with the withdrawal waiver were accepted (the payment's time), or null without that consent. */
  termsAcceptedAt: number | null;
  /** The launch offer's discount on the first payment, or null. */
  promo: CheckoutPromo | null;
  /** ENG-932: the subscription carries the referralPath marker (the referral path, not the promo path). */
  referralPath: boolean;
  /** ENG-745: the seat quantity bought (the subscription's item quantity; 1 for a single membership). */
  seats: number;
  /** A card trial (trials.ts): nothing paid yet; the coupon the first real charge gets, if any. */
  trial: { promoEligible: string | undefined } | null;
  /** ENG-607: the Checkout's first and last touch (metadata), or null when it carried none. */
  firstTouch: Touch | null;
  lastTouch: Touch | null;
  /** ENG-988: the first-party visitor id (dl_vid) the Checkout carried in its metadata, or null. */
  visitorId: string | null;
}

/** ENG-607: a Touch stored as JSON in Checkout metadata, or undefined when it isn't one. */
function touchFromMetadata(raw: unknown, now: number): Touch | undefined {
  if (typeof raw !== "string" || raw === "") return undefined;
  try {
    return parseTouch(JSON.parse(raw), now);
  } catch {
    return undefined;
  }
}

/** Reads a Checkout Session from Stripe and checks it is a paid dl.new plan; else the error response. */
async function verifyCheckout(c: Ctx, sessionId: unknown): Promise<VerifiedCheckout | Response> {
  if (typeof sessionId !== "string" || !CHECKOUT_SESSION_ID.test(sessionId)) return apiError(404, "checkout_not_found", "We couldn't find that payment. Start again at dl.new.");
  if (!billingOn(c)) return billingUnavailable();
  let session: Record<string, any>;
  try {
    session = await stripeRequest(c.fetch, c.config.stripe.secretKey!, "GET", `/v1/checkout/sessions/${sessionId}`, { expand: ["subscription"] });
  } catch (error) {
    if (error instanceof StripeError && error.status === 404) return apiError(404, "checkout_not_found", "We couldn't find that payment. Start again at dl.new.");
    if (error instanceof StripeError) return apiError(502, "billing_error", "Stripe didn't answer. Try again in a minute.");
    throw error;
  }
  if (session.metadata?.product !== "plan" || session.mode !== "subscription") return apiError(404, "checkout_not_found", "We couldn't find that payment. Start again at dl.new.");
  // A card trial completes with nothing to pay (payment_status no_payment_required, the card saved).
  const trialCheckout = isTrialCheckout(session);
  if (session.status !== "complete" || (session.payment_status !== "paid" && !trialCheckout)) return apiError(402, "checkout_unpaid", "This checkout wasn't paid. Pick a plan at dl.new to try again.");
  const subscription = session.subscription && typeof session.subscription === "object" ? (session.subscription as Record<string, any>) : null;
  const plan = planOfPrice(c.config.stripe.prices ?? {}, subscription ? subscriptionPrice(subscription) : undefined) ?? (isPlanId(session.metadata?.plan) ? session.metadata.plan : undefined);
  if (!plan) return apiError(404, "checkout_not_found", "We couldn't find that payment. Start again at dl.new.");
  const row = await directory(c).paidCheckout(sessionId);
  const paidAt = typeof session.created === "number" ? session.created * 1000 : c.now();
  if ((row?.claimed_by ?? null) === null && !claimable({ paid_at: paidAt }, c.now(), CLAIM_DAYS)) {
    // Nobody can claim it any more: its subscription must not renew (the owner decides on a refund).
    const subscriptionId = idOf(session.subscription);
    if (subscriptionId) await cancelOrphan(c, { subscriptionId, sessionId, reason: "unclaimed", email: session.customer_details?.email ?? null, refundInvoice: null });
    return apiError(410, "checkout_expired", `This payment is more than ${CLAIM_DAYS} days old and wasn't set up, so its subscription is cancelled and won't renew. Write to contact@directionallylocal.com and we'll sort it out.`);
  }
  // ENG-607: the touches the page put on the Checkout, or a first touch from its campaign.
  const firstTouch = touchFromMetadata(session.metadata?.first_touch, c.now()) ?? touchFromCampaign(campaignFromMetadata(session.metadata), c.now());
  const lastTouch = touchFromMetadata(session.metadata?.last_touch, c.now());
  const visitorId = cleanVisitorId(session.metadata?.visitor_id) ?? null;
  return {
    sessionId,
    plan,
    customerId: idOf(session.customer) ?? null,
    subscriptionId: idOf(session.subscription) ?? null,
    subscription,
    email: typeof session.customer_details?.email === "string" ? session.customer_details.email : null,
    amountCents: typeof session.amount_total === "number" ? session.amount_total : 0,
    paidAt,
    claimedBy: row?.claimed_by ?? null,
    termsAcceptedAt: termsAccepted(session) ? paidAt : null,
    promo: checkoutPromo(session),
    referralPath: referralPathChosen(subscription?.metadata) || referralPathChosen(session.metadata),
    seats: subscription ? subscriptionQuantity(subscription) : (parseSeatQuantity(Number(session.metadata?.seats)) ?? 1),
    trial: trialCheckout ? { promoEligible: promoEligible(session) } : null,
    firstTouch: firstTouch ?? null,
    lastTouch: lastTouch ?? null,
    visitorId,
  };
}

/** GET /web/checkout/:sessionId: what dl.new/account shows before the account step. */
async function checkoutStatus(c: Ctx, sessionId: string): Promise<Response> {
  const retry = await limited(c, `paid:lookup:ip:${c.ipNet}`, PAID_LIMITS.checkoutLookupIp);
  if (retry !== undefined) return rateLimited(retry);
  const verified = await verifyCheckout(c, sessionId);
  if (verified instanceof Response) {
    const code = ((await verified.clone().json()) as { error?: { code?: string } }).error?.code;
    if (code === "checkout_unpaid") return json({ sessionId, status: "unpaid", plan: null, emailHint: null, claimable: false, claimBy: null });
    if (code === "checkout_expired") return json({ sessionId, status: "expired", plan: null, emailHint: null, claimable: false, claimBy: null });
    return verified;
  }
  const claimed = verified.claimedBy !== null;
  return json({
    sessionId,
    status: claimed ? "claimed" : "paid",
    trial: verified.trial !== null,
    plan: verified.plan,
    seats: verified.seats,
    emailHint: emailHint(verified.email),
    claimable: !claimed,
    claimBy: claimed ? null : new Date(verified.paidAt + CLAIM_DAYS * DAY_MS).toISOString(),
  });
}

/**
 * A claim: the plan and the Checkout; for a card trial Checkout, `trial` "started" (its free
 * tokens), or "repeat" (the account had a card trial already: no free tokens, the plan started
 * now and the card is charged; trial_converted says so).
 */
interface ClaimResult {
  plan: PlanId;
  sessionId: string;
  trial?: "started" | "repeat";
  /** ENG-745: the seats added to an existing same-plan subscription by this claim. */
  seats?: number;
  /** ENG-745: true when the seats were merged onto the account's existing subscription. */
  merged?: boolean;
}

/**
 * Links a verified Checkout to an account: the customer and subscription, the plan, the Stripe
 * customer's email. Idempotent for the same account; refused when another account has it.
 * ENG-753: an account already paying for one subscription can claim another plan's Checkout: its
 * subscription gets its own row and both stay active until their own period_end. A same-plan seats
 * Checkout still merges into that plan's existing subscription (ENG-745), and a $0 card-trial
 * Checkout onto a paying account is cancelled and refused (a trial only exists on a first
 * subscription).
 */
async function claimCheckout(c: Ctx, accountNumber: number, checkout: VerifiedCheckout, email: string | null): Promise<ClaimResult | Response> {
  if (checkout.claimedBy !== null && checkout.claimedBy !== accountNumber) return apiError(409, "checkout_claimed", "This payment is already linked to another dl.new account. Sign in with that one.");
  const person = account(c, accountNumber);
  const paying = (await person.plan(c.now())) === "pro";
  const subscriptions = await person.listSubscriptions();
  const hasOther = paying && subscriptions.some((sub) => (sub.state === "active" || sub.state === "past_due") && sub.subscriptionId !== checkout.subscriptionId);
  if (hasOther) {
    // ENG-745: buying the SAME plan onto an account active on it adds the seats to that plan's
    // existing subscription (prorated). The second Checkout's subscription is cancelled and its
    // payment refunded; the account keeps its plan and gains seats.
    if (
      checkout.trial === null &&
      planHasSeats(checkout.plan) &&
      checkout.subscriptionId !== null &&
      checkout.seats > 0
    ) {
      const same = subscriptions.find((sub) => (sub.state === "active" || sub.state === "past_due") && sub.tier === checkout.plan && !sub.trialing);
      if (same !== undefined && same.seats + checkout.seats <= MAX_SEATS) {
        const merged = await mergeSamePlanSeats(c, accountNumber, { subscriptionId: same.subscriptionId, seats: same.seats }, checkout);
        if (merged) return merged;
      }
    }
    // ENG-753: an additional subscription is list price. A signed-out Checkout made while the
    // launch coupon was active carries that discount (Stripe applied it before the account was
    // known): cancel it, refund its payment and refuse the claim, like a trial below.
    if (checkout.promo !== null) {
      const done = checkout.subscriptionId
        ? await cancelOrphan(c, { subscriptionId: checkout.subscriptionId, sessionId: checkout.sessionId, reason: "duplicate", email: checkout.email, account: accountNumber, refundInvoice: checkout.amountCents > 0 ? (idOf(checkout.subscription?.latest_invoice) ?? null) : null })
        : undefined;
      if (done?.ended) {
        const refunded = done.refundedCents !== null ? " and refunded its payment (it shows on your card in 5 to 10 days)" : "";
        return apiError(409, "already_subscribed", `This account already has a plan, so we cancelled the second subscription${refunded}. Additional plans are at list price; manage your plan at dl.new/billing.`);
      }
      return apiError(409, "already_subscribed", "This account already has a plan. Manage it at dl.new/billing; write to contact@directionallylocal.com about the second payment and we'll refund it.");
    }
    // ENG-753: a $0 card-trial Checkout claimed onto an account already paying: a trial only exists
    // on a first subscription, so the orphan is cancelled and the claim refused.
    if (checkout.trial !== null) {
      const done = checkout.subscriptionId
        ? await cancelOrphan(c, { subscriptionId: checkout.subscriptionId, sessionId: checkout.sessionId, reason: "duplicate", email: checkout.email, account: accountNumber, refundInvoice: checkout.amountCents > 0 ? (idOf(checkout.subscription?.latest_invoice) ?? null) : null })
        : undefined;
      if (done?.ended) {
        const refunded = done.refundedCents !== null ? " and refunded its payment (it shows on your card in 5 to 10 days)" : "";
        return apiError(409, "already_subscribed", `This account already has a plan, so we cancelled the second subscription${refunded}. Manage your plan at dl.new/billing.`);
      }
      return apiError(409, "already_subscribed", "This account already has a plan. Manage it at dl.new/billing; write to contact@directionallylocal.com about the second payment and we'll refund it.");
    }
    // ENG-753: an additional paid plan: no cancel or refund; the normal path below records and
    // claims this Checkout and inserts its subscription's own row.
  }
  const dir = directory(c);
  // ENG-1135: before anything is claimed or granted, the Checkout's first payment goes through
  // the payment review (one verdict per subscription; the webhook's later invoice.paid reuses it).
  // A held payment is claimed but grants nothing (the account stays on Free) until released;
  // when Stripe can't be read nothing is claimed, so the buyer can retry the claim.
  let reviewHeld = false;
  if (checkout.trial === null && checkout.amountCents > 0 && checkout.subscriptionId !== null && c.config.stripe.secretKey) {
    const review = await reviewCheckoutForSession(c, checkout, accountNumber);
    if (review.status === "unavailable") return apiError(503, "payment_review_unavailable", "We couldn't check the payment with Stripe just now. Try again in a minute.", { retryable: true });
    reviewHeld = review.status === "decided" && review.held;
  }
  await dir.recordPaidCheckout({ sessionId: checkout.sessionId, plan: checkout.plan, customerId: checkout.customerId, subscriptionId: checkout.subscriptionId, email: checkout.email, amountCents: checkout.amountCents, paidAt: checkout.paidAt, termsAcceptedAt: checkout.termsAcceptedAt, promo: checkout.promo, seats: checkout.seats, ...(checkout.trial ? { trial: true, promoEligible: checkout.trial.promoEligible ?? null } : {}) });
  const claimed = await dir.claimPaidCheckout(checkout.sessionId, accountNumber, c.now());
  if (claimed !== "claimed") return apiError(409, "checkout_claimed", "This payment is already linked to another dl.new account. Sign in with that one.");
  // ENG-607: the Checkout's touches, backfilling a first touch and moving the last one forward.
  // After the claim, never before: a Checkout claimed by another account on a race must not leave
  // its touch (or a first-touch backfill) on the account that didn't get it. A touch write never
  // fails the claim. ENG-988: the claim never stamps a visitor id; a new account already got it at
  // sign-up.
  try {
    await dir.noteTouches({ account: accountNumber, firstTouch: checkout.firstTouch ?? undefined, lastTouch: checkout.lastTouch ?? undefined, now: c.now() });
  } catch (error) {
    console.error("touches: claim", error instanceof Error ? error.name : "error");
  }
  // The funnel rows written before the claim (the Checkout as it started, the payment from its
  // webhook) had no account yet: the same ids now know theirs. A first payment whose webhook
  // hasn't come yet is written here too; the webhook's later write keeps one row.
  await recordFunnel(c, {
    id: `checkout:${checkout.sessionId}`,
    at: checkout.paidAt,
    event: "checkout_started",
    account: accountNumber,
    ...(checkout.visitorId ? { visitor: checkout.visitorId } : {}),
    props: { plan: checkout.plan, ...(checkout.promo ? { promo: checkout.promo.coupon } : {}) },
  });
  if (!checkout.trial && checkout.amountCents > 0 && checkout.subscriptionId) {
    await recordFunnel(c, {
      id: `paid:${checkout.subscriptionId}`,
      at: checkout.paidAt,
      event: "paid",
      account: accountNumber,
      ...(checkout.visitorId ? { visitor: checkout.visitorId } : {}),
      props: { plan: checkout.plan, amountCents: checkout.amountCents, ...(checkout.promo ? { promo: checkout.promo.coupon } : {}) },
    });
  }
  if (checkout.customerId) {
    await dir.mapCustomer(checkout.customerId, accountNumber);
    await person.setCustomer(checkout.customerId);
    // ENG-1228: a brand-new signup checks out signed-out, so its first stripe_* events
    // (checkout_completed, the first invoice_paid) are sent before the account exists and carry
    // stripe:<cus>. Now that the customer is mapped, stitch that person to the acct_ person
    // (PostHog $identify, same as the funnel's visitor→account link) so those rows resolve to the
    // account. Ids only; fire-and-forget, never blocks or fails the claim.
    const posthogToken = c.env.POSTHOG_TOKEN;
    if (typeof posthogToken === "string" && posthogToken.length > 0) {
      try {
        if ((await dir.customerOwner(checkout.customerId)) === accountNumber) {
          const linked = (async () => {
            try {
              await sendCapture(posthogToken, await buildStripeIdentify(checkout.customerId!, accountIdOf(accountNumber), c.now()));
            } catch {
              // analytics only: a lost $identify must never touch the claim
            }
          })();
          if (c.background) c.background(linked);
          else void linked;
        }
      } catch (error) {
        console.error("paid: stripe identify link failed", error instanceof Error ? error.message : "error");
      }
    }
  }
  const subscription = checkout.subscription;
  let trialOutcome: "started" | "repeat" | undefined;
  if (checkout.subscriptionId) {
    const state = subscription ? planState(subscription.status) : "active";
    const end = subscription ? periodEnd(subscription) : null;
    // ENG-1135: a held payment (payment review) is recorded as active on the account, but the
    // Account Object's grant stays off and the paid steps below are skipped until release.
    await person.applySubscription({
      subscriptionId: checkout.subscriptionId,
      state,
      periodEnd: end,
      cancelAtPeriodEnd: subscription ? cancelsAtPeriodEnd(subscription) : false,
      ...(checkout.customerId ? { customerId: checkout.customerId } : {}),
      eventAt: Math.floor(c.now() / 1000),
      tier: checkout.plan,
      seats: checkout.seats,
      paymentFailed: false,
      ...(subscription ? { trial: subscriptionTrial(subscription) } : checkout.trial ? { trial: { trialing: true, trialEnd: null } } : {}),
    });
    const summary = await person.subscriptionSummary();
    await dir.mirrorSubscription({ githubId: accountNumber, state: summary.state, periodEnd: summary.periodEnd, eventAt: Math.floor(c.now() / 1000) });
    const invoiceId = idOf(subscription?.latest_invoice);
    // A card trial: nothing was paid (the $0 trial invoice is no payment); the trial's meter starts.
    const trialing = checkout.trial !== null && (subscription === null || subscription.status === "trialing");
    if (!reviewHeld) {
      if (trialing) {
        trialOutcome = await startCardTrialOnClaim(c, accountNumber, { plan: checkout.plan, subscriptionId: checkout.subscriptionId, subscription, startedAt: checkout.paidAt, ...(checkout.trial?.promoEligible ? { promoEligible: checkout.trial.promoEligible } : {}) });
      } else await endNoCardTrialForPlan(c, accountNumber);
      if (invoiceId && !trialing && checkout.amountCents > 0) {
        await person.noteFirstPayment({ invoiceId, at: checkout.paidAt });
        // Recorded for the revenue numbers; the owner was emailed at Checkout (owner-payment-alerts.ts).
        await dir.recordPayment({ id: invoiceId, githubId: accountNumber, kind: "pro", amountCents: checkout.amountCents, at: checkout.paidAt, product: PLANS[checkout.plan].name });
        // ENG-695: a signed-out Checkout whose invoice.paid arrived before the claim was credited
        // nowhere then; the ledger makes this a no-op when the webhook got there first.
        await referralFreeMonth(c, invoiceId, accountNumber, checkout.plan, checkout.amountCents, checkout.referralPath, checkout.promo !== null);
      }
    }
  }
  // Stripe's customer gets the verified email; the subscription and customer carry the account id.
  // Best effort: the plan works without it, and the next claim or change tries again.
  if (c.config.stripe.secretKey) {
    const key = c.config.stripe.secretKey;
    const metadata = { account_id: accountIdOf(accountNumber) };
    try {
      if (checkout.customerId) await stripeRequest(c.fetch, key, "POST", `/v1/customers/${checkout.customerId}`, { ...(email ? { email } : {}), metadata });
      if (checkout.subscriptionId) await stripeRequest(c.fetch, key, "POST", `/v1/subscriptions/${checkout.subscriptionId}`, { metadata: { ...metadata, product: "plan", plan: checkout.plan } });
    } catch (error) {
      console.error("paid: claim's Stripe update failed", error instanceof StripeError ? error.status : "error");
    }
  }
  if (reviewHeld) return { plan: checkout.plan, sessionId: checkout.sessionId };
  // A trial's welcome went out with it (trial-web.ts); a plan's (once per payment): where the key is, the plan's limits, the bonus.
  if (checkout.trial !== null) return { plan: checkout.plan, sessionId: checkout.sessionId, ...(trialOutcome ? { trial: trialOutcome } : {}) };
  const welcome = sendPlanWelcome(c, accountNumber, checkout.plan, checkout.sessionId, checkout.promo, checkout.seats).catch((error) => console.error("paid: welcome failed", error instanceof Error ? error.message : "error"));
  if (c.background) c.background(welcome);
  else await welcome;
  return { plan: checkout.plan, sessionId: checkout.sessionId };
}

/**
 * ENG-1135: thrown by the webhook path when the payment review couldn't read Stripe. billingWebhook
 * catches it and answers 500: Stripe retries the event (the event isn't recorded as seen, nothing
 * is granted meanwhile).
 */
export class PaymentReviewUnavailable extends Error {
  constructor() {
    super("payment review: Stripe could not be read");
  }
}

/**
 * ENG-1135: the claim path's payment review: the Checkout Session read fresh from Stripe with its
 * subscription and the subscription's first invoice expanded, then the charge. The verdict is the
 * one the webhook and every later claim reuse (one row per subscription id).
 */
async function reviewCheckoutForSession(c: Ctx, checkout: VerifiedCheckout, accountNumber: number): Promise<ReviewResult> {
  const key = c.config.stripe.secretKey!;
  // An existing verdict (the webhook reviewed this payment before the claim) is reused without
  // reading the Checkout again; reviewCheckout binds it to this account and applies the hold.
  if (checkout.subscriptionId !== null && (await directory(c).paymentReviewRow(checkout.subscriptionId)) !== undefined) {
    return reviewCheckout(c, { subscription: checkout.subscriptionId }, accountNumber);
  }
  let session: Record<string, any>;
  try {
    session = await stripeRequest(timedFetch(c.fetch), key, "GET", `/v1/checkout/sessions/${encodeURIComponent(checkout.sessionId)}`, { expand: ["subscription", "subscription.latest_invoice"] });
  } catch (error) {
    console.error("payment review: checkout lookup failed", error instanceof StripeError ? `stripe ${error.status}` : "error");
    return { status: "unavailable" };
  }
  if (!checkoutReviewable(session)) {
    // A paid Checkout that doesn't look like a first plan payment: nothing to check here; the
    // webhook's invoice.paid still reviews it when it arrives.
    return { status: "decided", held: false, signals: [], chargeId: null };
  }
  return reviewCheckout(c, session, accountNumber);
}

/**
 * ENG-1135: the activation steps a held payment skipped for its first paid invoice, run by
 * POST /admin/payment-review/release once the hold is lifted. Every step is idempotent: the
 * first-payment note, a card trial's end, the payment row (keyed on the invoice id), the
 * referral credit (ledger keyed on the invoice id), the subscription mirror and the welcome
 * email (once per Checkout Session).
 */
export async function completeHeldRelease(c: Ctx, input: { owner: number; subscriptionId: string; invoice: Record<string, any>; paidAt: number }): Promise<void> {
  const person = account(c, input.owner);
  const dir = directory(c);
  const invoiceId = idOf(input.invoice.id);
  const amount = invoiceAmount(input.invoice);
  if (invoiceId) await person.noteFirstPayment({ invoiceId, at: input.paidAt });
  if (amount > 0) await trialFromInvoice(c, input.owner, input.invoice, input.subscriptionId);
  const tier = invoiceChargedPrices(input.invoice).map((price) => planOfPrice(c.config.stripe.prices ?? {}, price)).find((plan): plan is PlanId => plan !== undefined);
  const row = (await person.listSubscriptions()).find((sub) => sub.subscriptionId === input.subscriptionId);
  const billed = tier ?? row?.tier ?? (await person.billing()).tier;
  if (invoiceId) {
    await dir.recordPayment({
      id: invoiceId,
      githubId: input.owner,
      kind: "pro",
      amountCents: Math.round(Number(input.invoice.total_excluding_tax ?? input.invoice.subtotal ?? input.invoice.amount_paid ?? 0)),
      at: input.paidAt,
      renewal: false,
      ...(billed ? { product: PLANS[billed].name } : {}),
    });
  }
  const summary = await person.subscriptionSummary();
  await dir.mirrorSubscription({ githubId: input.owner, state: summary.state, periodEnd: summary.periodEnd, eventAt: Math.floor(c.now() / 1000) });
  const checkoutRow = await dir.paidCheckoutBySubscription(input.subscriptionId);
  if (amount > 0 && invoiceId) {
    const referralPath = referralPathChosen(invoiceSubscription(input.invoice).metadata) || (checkoutRow ? await subscriptionReferralPath(c, checkoutRow.subscription_id) : false);
    await referralFreeMonth(c, invoiceId, input.owner, tier, amount, referralPath, invoiceDiscountPercent(input.invoice) > 0);
  }
  if (checkoutRow && billed && checkoutRow.claimed_by !== null) {
    const promo = checkoutRow.promo_coupon !== null ? { coupon: checkoutRow.promo_coupon, discountCents: checkoutRow.discount_cents ?? 0, percentOff: checkoutRow.promo_percent_off ?? 0 } : null;
    await sendPlanWelcome(c, input.owner, billed, checkoutRow.session_id, promo, row?.seats ?? 1);
  }
}

/** ENG-932: whether the subscription carries the referral-path marker (the stored Checkout row has no flag of its own). */
async function subscriptionReferralPath(c: Ctx, subscriptionId: string | null): Promise<boolean> {
  const key = c.config.stripe.secretKey;
  if (!key || !subscriptionId) return false;
  try {
    const subscription = await stripeRequest(c.fetch, key, "GET", `/v1/subscriptions/${encodeURIComponent(subscriptionId)}`);
    return referralPathChosen(subscription.metadata);
  } catch {
    return false;
  }
}

/**
 * ENG-745/ENG-753: a signed-in account active on the same plan claimed a second Checkout. The
 * existing subscription's quantity goes up by the bought seats (prorated, invoiced now); the
 * second Checkout's subscription is cancelled and its payment refunded, and the checkout is
 * recorded as claimed so its webhook sends no claim email. Undefined when Stripe refused, never
 * throws.
 */
async function mergeSamePlanSeats(
  c: Ctx,
  accountNumber: number,
  existing: { subscriptionId: string; seats: number },
  checkout: VerifiedCheckout,
): Promise<ClaimResult | undefined> {
  const key = c.config.stripe.secretKey;
  if (!key || checkout.subscriptionId === null) return undefined;
  try {
    // The second Checkout's subscription and payment go back first: the account never ends up on two.
    const invoiceId = checkout.amountCents > 0 ? (idOf(checkout.subscription?.latest_invoice) ?? null) : null;
    const done = await cancelOrphan(c, { subscriptionId: checkout.subscriptionId, sessionId: checkout.sessionId, reason: "duplicate", email: checkout.email, account: accountNumber, refundInvoice: invoiceId });
    if (!done?.ended) return undefined;
    const newSeats = existing.seats + checkout.seats;
    await updateSubscriptionQuantity(c.fetch, key, { subscriptionId: existing.subscriptionId, quantity: newSeats, idempotencyKey: `merge-seats-${checkout.sessionId}` });
    const person = account(c, accountNumber);
    await person.setSeats(newSeats, existing.subscriptionId);
    const dir = directory(c);
    await dir.recordPaidCheckout({ sessionId: checkout.sessionId, plan: checkout.plan, customerId: checkout.customerId, subscriptionId: checkout.subscriptionId, email: checkout.email, amountCents: checkout.amountCents, paidAt: checkout.paidAt, termsAcceptedAt: checkout.termsAcceptedAt, promo: checkout.promo, seats: checkout.seats, ...(checkout.trial ? { trial: true, promoEligible: checkout.trial.promoEligible ?? null } : {}) });
    await dir.claimPaidCheckout(checkout.sessionId, accountNumber, c.now());
    return { plan: checkout.plan, sessionId: checkout.sessionId, seats: newSeats, merged: true };
  } catch (error) {
    console.error("paid: merging same-plan seats failed", error instanceof StripeError ? error.status : error instanceof Error ? error.name : "error");
    await alert(c, [{ subject: "dl.new: same-plan seat merge failed at claim", text: `Account ${accountIdOf(accountNumber)} claimed ${checkout.plan} Checkout ${checkout.sessionId} while active on subscription ${existing.subscriptionId}; merging the seats failed. Check both subscriptions in Stripe.` }]);
    return undefined;
  }
}

/**
 * Ends a plan subscription nobody can use: a second payment onto an account that has a plan
 * ("duplicate"), a Checkout whose claim window lapsed ("unclaimed"), or money taken on one later
 * ("renewal"). Cancels it now and, with
 * `refundInvoice`, refunds that invoice's payment in full; then tells the owner. Safe to repeat:
 * an ended subscription is left alone (no second refund or alert). A refund Stripe refuses
 * doesn't stop the cancel (the owner's alert says so).
 * Never throws; undefined when Stripe failed (the owner is told, the caller answers as before).
 */
async function cancelOrphan(
  c: Ctx,
  input: { subscriptionId: string; sessionId: string | null; reason: "duplicate" | "unclaimed" | "renewal"; email: string | null; account?: number; refundInvoice: string | null },
): Promise<{ ended: boolean; refundedCents: number | null } | undefined> {
  const key = c.config.stripe.secretKey;
  if (!key) return undefined;
  const what =
    input.reason === "duplicate"
      ? `a second plan payment onto ${input.account !== undefined ? accountIdOf(input.account) : "an account"}, which already has a plan`
      : input.reason === "unclaimed"
        ? `a plan Checkout nobody set up within ${CLAIM_DAYS} days`
        : `a renewal of a plan Checkout nobody set up within ${CLAIM_DAYS} days`;
  const ids = `Customer: ${input.email ?? "unknown"}\nStripe: subscription ${input.subscriptionId}${input.sessionId ? `, checkout ${input.sessionId}` : ""}${input.refundInvoice ? `, invoice ${input.refundInvoice}` : ""}`;
  let refundedCents: number | null = null;
  let refundError: string | null = null;
  try {
    const path = `/v1/subscriptions/${encodeURIComponent(input.subscriptionId)}`;
    const current = await stripeRequest(c.fetch, key, "GET", path);
    // Ended already (this ran before, or it was cancelled in Stripe): nothing more to do.
    if (current.status === "canceled" || current.status === "incomplete_expired") return { ended: true, refundedCents: null };
    if (input.refundInvoice) {
      try {
        const payment = await invoicePayment(c.fetch, key, input.refundInvoice);
        if (payment) {
          const refund = await stripeRequest(c.fetch, key, "POST", "/v1/refunds", { ...payment, ...(input.reason === "duplicate" ? { reason: "duplicate" } : {}), metadata: { subscription: input.subscriptionId, dl_reason: input.reason } }, `orphan-refund-${input.refundInvoice}`);
          refundedCents = typeof refund.amount === "number" ? refund.amount : 0;
          // Money left the business: say so in #growth, right after Stripe confirmed it (ENG-560).
          // "renewal" is the orphaned renewal the ticket calls "orphan".
          await sendGrowthRefundNotice(c, {
            reason: input.reason === "renewal" ? "orphan" : input.reason,
            amountCents: typeof refund.amount === "number" ? Math.round(refund.amount) : null,
            currency: typeof refund.currency === "string" ? refund.currency : "usd",
          });
        } else refundError = "Stripe has no payment for the invoice";
      } catch (error) {
        // Already refunded (a repeat), or Stripe refused: the cancel still goes ahead.
        refundError = error instanceof Error ? error.message : "error";
      }
    }
    await stripeRequest(c.fetch, key, "DELETE", path);
    await alert(c, [
      {
        subject: `dl.new: orphaned plan subscription cancelled (${input.reason})`,
        text: [
          `Cancelled ${input.subscriptionId}: ${what}.`,
          refundedCents !== null ? `Refunded ${usd(refundedCents / 100)} (invoice ${input.refundInvoice}).` : input.refundInvoice ? `Not refunded: ${refundError ?? "no payment"}. Refund it in the Stripe Dashboard.` : `Not refunded. To refund the first payment: POST /admin/paid/refund {${input.sessionId ? `"sessionId": "${input.sessionId}", ` : ""}"force": true}.`,
          ids,
        ].join("\n"),
      },
    ]);
    return { ended: true, refundedCents };
  } catch (error) {
    const message = error instanceof Error ? error.message : "error";
    console.error("paid: cancelling an orphaned subscription failed", error instanceof StripeError ? error.status : "error");
    await alert(c, [{ subject: `dl.new: couldn't cancel an orphaned plan subscription (${input.reason})`, text: `Stripe refused to cancel ${input.subscriptionId} (${what}): ${message}\nCancel it in the Stripe Dashboard${input.refundInvoice && refundedCents === null ? " and refund its payment" : ""}; it is on its own Stripe customer, so the billing portal can't reach it.\n${ids}` }]);
    return undefined;
  }
}

/** ENG-873: cancels the subscription of an unclaimed paid Checkout whose claim window passed; idempotent (a canceled subscription is left alone, no alert). */
export async function expireUnclaimedCheckout(c: Ctx, row: PaidCheckoutRow): Promise<boolean> {
  if (!row.subscription_id) return true;
  const done = await cancelOrphan(c, { subscriptionId: row.subscription_id, sessionId: row.session_id, reason: "unclaimed", email: row.email, refundInvoice: null });
  return done !== undefined;
}

/**
 * welcome_paid (user-emails.ts) after a claim: the plan's per-model weekly limits, each "(95.5%
 * caching applied)", and the GPT-6 launch bonus line when the account holds it (granted here,
 * right away, when it is on and there is room). Once per payment (the period is the session id).
 */
async function sendPlanWelcome(c: Ctx, accountNumber: number, plan: PlanId, sessionId: string, promo: CheckoutPromo | null, seats = 1): Promise<void> {
  const { config } = await runtime(c);
  // Lite is DeepSeek only (ENG-454): it gets no GPT-6 launch bonus and no welcome line offering one.
  const granted = isLitePlan(plan) ? false : await grantLaunchBonus(c, accountNumber);
  // The launch offer: the percent Stripe actually took off the first month (the setting's when Stripe gave no subtotal).
  const percentOff = promo ? promo.percentOff || config.promoPercentOff : null;
  await userEmail(c, config, "welcome_paid", accountNumber, sessionId, { planWelcome: welcomeValues(plan, withSeats(config, seats), granted, percentOff) });
  // ENG-1054: one #support line to Nicole on a new paid sub (once per Checkout; no email, no name).
  await notifyNewPaidSub(c, accountNumber, plan, sessionId);
}

/** welcome_paid's {plan}, {promo}, {limits} and {bonus} (no refund line: refunds are the owner's call, never promised). */
export function welcomeValues(plan: PlanId, config: PlanSettingsConfig & { cachedTokenWeight: number }, bonus: boolean, promoPercentOff: number | null = null) {
  return {
    /** " Your first month was 50% off. It renews at $7/mo." when the first payment had the launch offer, else "". */
    promo: welcomePromoLine(plan, promoPercentOff),
    plan: PLANS[plan].name,
    // ENG-281: one weekly budget and the models' rates, never a sum of per-model allowances.
    limits: planBudgetLines(plan, config),
    bonus: bonus ? `\nplus ${BONUS_LINE}, launch bonus through 31 Jan 2027.\n` : "",
  };
}

/** POST /web/checkout/claim {sessionId}: a signed-in person claims a new payment onto their account. */
async function webClaim(c: Ctx): Promise<Response> {
  const caller = await paidCaller(c);
  if (caller instanceof Response) return caller;
  const body = (await readJson(c)) ?? {};
  const checkout = await verifyCheckout(c, body.sessionId);
  if (checkout instanceof Response) return checkout;
  const claimed = await claimCheckout(c, caller.account, checkout, caller.email);
  if (claimed instanceof Response) return claimed;
  return json({ claimed, account: await accountView(c, caller.account) });
}

// ─── Sign-up and sign-in ────────────────────────────────────────────────────

interface SignInIdentity {
  kind: IdentityKind;
  subject: string;
  /** The address as typed, the GitHub login, or the Google account's email. */
  label: string;
  /** The verified email. */
  email: string;
}

/** Whether the pilot sign-up gate (PILOT_SIGNUP + PILOT_EMAILS) lets this verified address in. */
function pilotAllowed(config: { pilotSignup: boolean; pilotEmails: readonly string[] }, email: string): boolean {
  if (!config.pilotSignup) return false;
  const norm = normalizeEmail(email);
  const domain = emailDomain(norm);
  return config.pilotEmails.some((entry) => {
    const value = entry.trim().toLowerCase();
    if (!value) return false;
    if (value.startsWith("@")) return domain === value.slice(1);
    return normalizeEmail(value) === norm;
  });
}

/**
 * ENG-607: the first and last touch a sign-in page sent with its session body. The last touch is
 * the page's own; the first is its first touch, else the last, else the flat campaign/source the
 * page has always sent (ENG-477). Malformed input is simply no touch.
 */
export function touchesFromBody(body: Record<string, unknown>, now: number): { firstTouch?: Touch; lastTouch?: Touch } {
  const last = parseTouch(body.lastTouch, now);
  const first = parseTouch(body.firstTouch, now) ?? last ?? touchFromFlat(body.campaign, body.source, now);
  const lastSeen = last ?? first;
  return { ...(first ? { firstTouch: first } : {}), ...(lastSeen ? { lastTouch: lastSeen } : {}) };
}

/**
 * Signs an identity in: its account, or (with a paid, unclaimed Checkout) a new account, and the
 * Checkout claimed onto it. Answers the session response.
 */
async function signIn(c: Ctx, identity: SignInIdentity, sessionId: unknown, touches?: { firstTouch?: Touch; lastTouch?: Touch }, referralCode?: string, visitorId?: string | null): Promise<Response> {
  const dir = directory(c);
  const visitor = cleanVisitorId(visitorId) ?? null;
  let accountNumber = await dir.resolveIdentity(identity.kind, identity.subject, c.now());
  // ENG-1138: a verified address links an identity with no account to the account that already
  // signs in with it by another method (email code, Google, or a GitHub account's verified sign-up
  // address). A GitHub identity finds the account made with the same verified email.
  if (accountNumber === undefined) {
    accountNumber = await dir.resolveIdentityByVerifiedEmail({ kind: identity.kind, subject: identity.subject, label: identity.label, email: identity.email, now: c.now() });
  }
  // ENG-1250: recheck after verification too, including a code issued before rollout. Existing
  // verified identities have already resolved above; legacy contact addresses keep their path.
  if (identity.kind === "email" && accountNumber === undefined && isSignupDisposableDomain(emailDomain(normalizeEmail(identity.email))) && !(await dir.emailInUse(normalizeEmail(identity.email), 0))) {
    return disposableEmailError();
  }
  // ENG-1138: a GitHub account made before its verified sign-up address was recorded: record it
  // now, from the email GitHub verified on this very sign-in (never people.email_norm).
  if (identity.kind === "github" && accountNumber !== undefined && (await dir.githubVerifiedEmailUnrecorded(accountNumber))) {
    await dir.noteGithubVerifiedEmail(identity.email, accountNumber, c.now());
  }
  let checkout: VerifiedCheckout | undefined;
  if (sessionId !== undefined && sessionId !== null && sessionId !== "") {
    const verified = await verifyCheckout(c, sessionId);
    if (verified instanceof Response) return verified;
    checkout = verified;
    if (accountNumber === undefined && checkout.claimedBy !== null) return apiError(409, "checkout_claimed", "This payment is already linked to another dl.new account. Sign in with that one.");
  }
  // ENG-675: no Checkout id on this sign-in, but the verified address bought a plan and dropped
  // off before the account step: it is theirs, so this sign-in claims it. verifyCheckout reads
  // Stripe live, so a stale local row (unpaid, expired) is never claimed.
  if (checkout === undefined) {
    for (const row of await dir.unclaimedCheckoutsForEmail(identity.email, c.now(), CLAIM_DAYS)) {
      const verified = await verifyCheckout(c, row.session_id);
      if (!(verified instanceof Response) && verified.claimedBy === null) {
        checkout = verified;
        break;
      }
    }
  }
  let created = false;
  if (accountNumber === undefined) {
    if (!checkout) {
      // The invite-only pilot (PILOT_SIGNUP + PILOT_EMAILS): a listed verified address gets a
      // Free account with no plan picker, card or Stripe. Everyone else keeps the pending sign-in.
      // A runtime read that fails treats the pilot as off (noAccount), so a refusal stays a 403.
      const state = await Promise.resolve()
        .then(() => runtime(c))
        .catch(() => undefined);
      if (!state || !pilotAllowed(state.config, identity.email)) return noAccount(c, identity);
      const config = state.config;
      const norm = normalizeEmail(identity.email);
      // ENG-983: the pilot sign-up makes a Free account, so it respects the Free plan's weekly pool
      // too: full, refused with the same copy as the 402 free_capacity_full, no account or key.
      if (capacityFull((await dir.freePlanWeek(c.now())).usd, config)) return apiError(403, "free_plan_unavailable", freeCapacityFullMessage(config), { reason: "capacity_full", plansUrl: "https://dl.new" });
      // The Free plan's email checks (free-plan.ts): a blocked or disposable address is refused.
      if (isDisposableDomain(emailDomain(norm)) || emailBlocked(norm, config.blockedEmails)) return noAccount(c, identity);
      // The address may already have an account from a verified email identity (an email-code
      // sign-up, say): link this identity to it instead of making a second one. people.email_norm
      // is not proof of ownership (it is writable without verification), so it never matches here.
      // An email-kind sign-in already resolved its own identity above.
      const byEmail = identity.kind === "email" ? undefined : await dir.resolveIdentity("email", norm, c.now());
      if (byEmail !== undefined) {
        const linked = await dir.linkIdentity({ kind: identity.kind, subject: identity.subject, account: byEmail, label: identity.label, now: c.now() });
        if (linked === "taken") {
          // The identity already points at another account: never sign into an account whose
          // link did not happen. Use the one the identity now resolves to, or refuse.
          const own = await dir.resolveIdentity(identity.kind, identity.subject, c.now());
          if (own === undefined) return noAccount(c, identity);
          accountNumber = own;
        } else {
          accountNumber = byEmail;
        }
        created = false;
      } else {
        // ENG-1138: a GitHub sign-up records its verified sign-up address for cross-method sign-in links.
        const started = await dir.startPilotPlan({ kind: identity.kind, subject: identity.subject, label: identity.label, email: identity.email, ...(identity.kind === "github" ? { githubVerifiedEmail: identity.email } : {}), touch: touches?.firstTouch ?? touches?.lastTouch, ...(visitor ? { visitorId: visitor } : {}), now: c.now() });
        accountNumber = started.account;
        created = started.created;
        if (created) {
          const person = await dir.getPerson(accountNumber);
          await account(c, accountNumber).activate({ githubId: accountNumber, login: person?.login ?? accountIdOf(accountNumber), isAdmin: false, now: c.now() });
          await account(c, accountNumber).startFreePlan(c.now());
          // An email-code sign-in later lands on this account too (the reverse of the link above).
          if (identity.kind === "google" || identity.kind === "github") {
            await dir.linkIdentity({ kind: "email", subject: norm, account: accountNumber, label: identity.email, now: c.now() });
          }
        }
      }
    } else {
      // A card trial's Checkout took no money: its account is an unpaid web sign-up ("web"), and
      // only a paid Checkout admits as "paid".
      const signupVisitor = visitor ?? checkout.visitorId ?? undefined;
      const made = await dir.signUpPaid({ kind: identity.kind, subject: identity.subject, label: identity.label, email: identity.email, ...(identity.kind === "github" ? { githubVerifiedEmail: identity.email } : {}), touch: touches?.firstTouch ?? touches?.lastTouch, ...(signupVisitor ? { visitorId: signupVisitor } : {}), now: c.now(), via: checkout.trial ? "web" : "paid", ...(referralCode ? { referralCode } : {}) });
      accountNumber = made.account;
      created = made.created;
      if (created) {
        const person = await dir.getPerson(accountNumber);
        await account(c, accountNumber).activate({ githubId: accountNumber, login: person?.login ?? accountIdOf(accountNumber), isAdmin: false, now: c.now() });
      }
    }
  }
  const person = await dir.getPerson(accountNumber);
  if (!person) return apiError(403, "no_account", NO_ACCOUNT_MESSAGE);
  if (person.status === "blocked") {
    await countRefusal(c, "blocked", identity.kind === "github" ? Number(identity.subject) : undefined, "web");
    return blockedError();
  }
  // A free-tier account that never gave a contact email gets the verified one.
  if (!person.email) await dir.setEmail(accountNumber, identity.email, false, c.now());
  // ENG-607: this sign-in's touches (a returning account keeps its first touch; the last moves on).
  // Attribution only: a touch write never fails the sign-in.
  try {
    await dir.noteTouches({ account: accountNumber, ...touches, now: c.now() });
  } catch (error) {
    console.error("touches: sign-in", error instanceof Error ? error.name : "error");
  }
  let claimed: { plan: PlanId; sessionId: string } | null = null;
  if (checkout) {
    const result = await claimCheckout(c, accountNumber, checkout, person.email ?? identity.email);
    if (result instanceof Response) return result;
    claimed = result;
  }
  const session = await issueWebSession(c, accountNumber, person.login);
  return json({ ...session, account: await accountView(c, accountNumber), created, claimed }, 200, { "set-cookie": sessionCookie(session.token, session.expiresIn) });
}

/**
 * 403 no_account for a verified identity with no account and no payment. It carries `pending`: a
 * signed "pending" token (an hour) holding that identity, so the page can send its person to pick
 * a plan and, after Checkout, finish the account step with POST /web/auth/pending/session instead
 * of signing in again. The token is no web session (paidCaller wants typ "web") and works only
 * with a paid Checkout.
 */
async function noAccount(c: Ctx, identity: SignInIdentity): Promise<Response> {
  if (identity.kind === "github" || identity.kind === "google") {
    const welcome = sendNoAccountWelcome(c, identity.kind, identity.email).catch(() => undefined);
    if (c.background) c.background(welcome);
    else await welcome;
  }
  const iat = Math.floor(c.now() / 1000);
  const token = await signJwt(
    { iss: ISSUER, typ: "pending", sub: `${identity.kind}:${identity.subject}`, kind: identity.kind, subject: identity.subject, label: identity.label, email: identity.email, iat, exp: iat + PENDING_SIGNIN_TTL_S, jti: crypto.randomUUID() },
    await signingKey(c.config),
  );
  return apiError(403, "no_account", NO_ACCOUNT_MESSAGE, { pending: { token, email: identity.email, expiresIn: PENDING_SIGNIN_TTL_S } });
}

/** What the no-account emails offer: the site, Starter's price, and the card trial while it's open. */
async function noAccountOffer(c: Ctx): Promise<NoAccountOffer> {
  const { config } = await runtime(c);
  const card = (await directory(c).trialBudgets(config, c.now())).card;
  return { site: webOrigin(c), trialTokens: card.available ? config.cardTrialTokens : null };
}

/**
 * The welcome after a GitHub or Google sign-in found no account (no-account-emails.ts): at most
 * once per address per 7 days and a few per network an hour, from the transactional budget,
 * through the same transport as codes. Never throws; the HTTP answer never says whether it went.
 * ENG-1138: skipped when the address already has an account (its contact email, or a verified identity).
 */

async function sendNoAccountWelcome(c: Ctx, via: "github" | "google", email: string): Promise<void> {
  if (!plausibleEmail(email)) return;
  const norm = normalizeEmail(email);
  const { config } = await runtime(c);
  if (isDisposableDomain(emailDomain(norm)) || emailBlocked(norm, config.blockedEmails)) return;
  // ENG-1138: an address that already has an account (its contact email) gets no "no account"
  // welcome: the person signed in with a method the account does not know yet, it is not a new
  // user. Never the HTTP answer: the 403 stays the same.
  if (await directory(c).emailInUse(norm, 0)) return;
  const transport = userEmailVia(c);
  if (!transport) return;
  if ((await limited(c, `paid:welcome:ip:${c.ipNet}`, PAID_LIMITS.welcomeIp)) !== undefined) return;
  if ((await limited(c, `paid:welcome:addr:${norm}`, PAID_LIMITS.welcomeAddress)) !== undefined) return;
  if (!(await directory(c).takeEmailBudget({ emailClass: "transactional", now: c.now(), budget: emailBudgetOf(config) }))) return;
  const message = noAccountWelcomeEmail({ ...(await noAccountOffer(c)), via });
  await sendPlainEmail(transport, c.config, { to: email, ...message, idempotencyKey: `welcome-no-account-${norm}-${Math.floor(c.now() / (7 * DAY_MS))}` });
}

/**
 * POST /web/auth/pending/session {token, sessionId} → the session response: the sign-in a
 * no_account answer held (`pending.token`), finished with a paid Checkout (makes the account and
 * claims it, as signIn does with a sessionId). Without a sessionId it is refused: the token never
 * signs anyone in by itself.
 */
async function pendingSession(c: Ctx): Promise<Response> {
  const retry = await limited(c, `paid:verify:ip:${c.ipNet}`, PAID_LIMITS.verifyIp);
  if (retry !== undefined) return rateLimited(retry);
  const body = (await readJson(c)) ?? {};
  const invalid = () => apiError(400, "invalid_grant", "This sign-in expired. Sign in again.");
  if (typeof body.token !== "string" || body.token.length > 4096) return invalid();
  const claims = await verifyJwt(body.token, await jwtVerifyKeys(c.config), Math.floor(c.now() / 1000), 0);
  if (!claims || claims.typ !== "pending" || claims.iss !== ISSUER) return invalid();
  const { kind, subject, label, email } = claims;
  if (!PENDING_KINDS.includes(kind as IdentityKind) || typeof subject !== "string" || !subject || typeof label !== "string" || typeof email !== "string" || claims.sub !== `${kind}:${subject}`) return invalid();
  if (typeof body.sessionId !== "string" || !body.sessionId) return apiError(400, "checkout_required", "Pick a plan at dl.new first.");
  if (kind === "google") {
    if (!c.config.google) return invalid();
    await directory(c).resolveGoogleIdentity({ subject, email, now: c.now() });
  }
  return signIn(c, { kind: kind as IdentityKind, subject, label, email }, body.sessionId);
}

function disposableEmailError(): Response {
  return apiError(400, "email_disposable", "Use a permanent email address: we send your receipts and usage alerts there.");
}

/** The address from a body, checked: plausible, not disposable, not blocked. */
export async function checkedEmail(c: Ctx, raw: unknown): Promise<{ email: string; norm: string } | Response> {
  const email = typeof raw === "string" ? raw.trim() : "";
  if (!plausibleEmail(email)) return apiError(400, "invalid_email", "Enter an email address we can reach you at.");
  const norm = normalizeEmail(email);
  const { config } = await runtime(c);
  if (isDisposableDomain(emailDomain(norm)) || emailBlocked(norm, config.blockedEmails)) {
    return disposableEmailError();
  }
  return { email, norm };
}

type CodeEmail = (code: string) => { subject: string; text: string } | Promise<{ subject: string; text: string }>;

/** The plain code email: `intro`, the code, how long it works. */
function plainCodeEmail(subject: string, intro: string): CodeEmail {
  return (code) => ({ subject, text: `${intro}\n\n    ${code}\n\nIt works for ${EMAIL_CODE_TTL_MS / 60_000} minutes. If you didn't ask for it, ignore this email.\n\ndl.new` });
}

/**
 * Sends a 6-digit code to an address for a purpose, with the rate limits and the 30-second
 * resend. `extra` adds limits: `ip` ones before the code is made, `address` ones after (a
 * refusal drops the code), like the built-in ones.
 */
async function sendCode(c: Ctx, email: string, norm: string, purpose: string, compose: CodeEmail, extra: { ip?: Array<[string, Limit]>; address?: Array<[string, Limit]> } = {}, ipChecked = false): Promise<Response> {
  if (!ipChecked) {
    const ipRetry = await limited(c, `paid:email:ip:${c.ipNet}`, PAID_LIMITS.emailIp);
    if (ipRetry !== undefined) return rateLimited(ipRetry);
    for (const [key, limit] of extra.ip ?? []) {
      const retry = await limited(c, key, limit);
      if (retry !== undefined) return rateLimited(retry);
    }
  }
  const { config } = await runtime(c);
  const capture = config.signinEmailCapture;
  const transport = capture ? undefined : userEmailVia(c);
  if (!capture && !transport) return apiError(503, "email_unavailable", "We can't send email right now. Try GitHub, or again in a few minutes.");
  const issued = await auth(c).issueEmailCode({ emailNorm: norm, purpose, now: c.now() });
  if (!issued.ok) return apiError(429, "resend_too_soon", `Wait ${issued.retryAfter} seconds before asking for another code.`, { retryAfter: issued.retryAfter, retryable: true }, { "retry-after": String(issued.retryAfter) });
  for (const [key, limit] of [[`paid:email:addr:${norm}`, PAID_LIMITS.emailAddress] as [string, Limit], ...(extra.address ?? [])]) {
    const addressRetry = await limited(c, key, limit);
    if (addressRetry !== undefined) {
      await auth(c).dropEmailCode(norm, purpose);
      return rateLimited(addressRetry);
    }
  }
  // Codes never wait for the daily email cap, only for their own hard ceiling (email-budget.ts).
  if (!(await directory(c).takeEmailBudget({ emailClass: "code", now: c.now(), budget: emailBudgetOf(config) }))) {
    await auth(c).dropEmailCode(norm, purpose);
    return apiError(503, "email_unavailable", "We can't send more codes today. Try GitHub, or again tomorrow.");
  }
  const message = { to: email, ...(await compose(issued.code)), idempotencyKey: `code-${purpose}-${norm}-${c.now()}` };
  if (capture) {
    try {
      await auth(c).captureSigninEmail({ emailNorm: norm, to: email, purpose, subject: message.subject, text: message.text, now: c.now() });
    } catch (error) {
      await auth(c).dropEmailCode(norm, purpose);
      console.error("signin email capture failed", error instanceof Error ? error.name : "error");
      return apiError(502, "email_failed", "The email didn't go out. Try again in a minute, or use GitHub.");
    }
    return json({ sent: true, resendAfter: EMAIL_CODE_RESEND_MS / 1000, expiresIn: EMAIL_CODE_TTL_MS / 1000 });
  }
  const sent = await sendPlainEmail(transport!, c.config, message);
  if (!sent.ok) {
    await auth(c).dropEmailCode(norm, purpose);
    return apiError(502, "email_failed", "The email didn't go out. Try again in a minute, or use GitHub.");
  }
  return json({ sent: true, resendAfter: EMAIL_CODE_RESEND_MS / 1000, expiresIn: EMAIL_CODE_TTL_MS / 1000 });
}

/**
 * POST /web/auth/email/start {email, sessionId?}: a sign-up or sign-in code. Without a payment,
 * an address with no account gets the code too, in a short welcome (no-account-emails.ts):
 * entering it answers 403 no_account with a `pending` token, as GitHub and Google do. The answer
 * and the limits are the same whether the address has an account or not.
 */
async function emailStart(c: Ctx): Promise<Response> {
  const body = (await readJson(c)) ?? {};
  const checked = await checkedEmail(c, body.email);
  if (checked instanceof Response) return checked;
  // ENG-1250: refuse new email signups before issuing a code, not returning identities or
  // legacy contact addresses. Shared checkedEmail/GitHub behavior remains unchanged.
  if (isSignupDisposableDomain(emailDomain(checked.norm)) && (await directory(c).verifiedEmailAccount(checked.norm)) === undefined && !(await directory(c).emailInUse(checked.norm, 0))) {
    return disposableEmailError();
  }
  // ENG-1066 (INS-4): the sign-in caps apply on every start, with or without a Checkout Session id.
  const signinIpKey = `paid:signin:ip:${c.ipNet}`;
  const signinLimits = {
    ip: [[signinIpKey, PAID_LIMITS.signinIp] as [string, Limit]],
    address: [
      [`paid:signin:addr:${checked.norm}`, PAID_LIMITS.signinAddress] as [string, Limit],
      [`paid:signin:addr-day:${checked.norm}`, PAID_LIMITS.signinAddressDay] as [string, Limit],
    ],
  };
  const sessionId = body.sessionId;
  if (sessionId !== undefined && sessionId !== null && sessionId !== "") {
    // ENG-1066 (F2): spend the IP limiters before any Stripe lookup for the Checkout id.
    const retry = (await limited(c, `paid:email:ip:${c.ipNet}`, PAID_LIMITS.emailIp)) ?? (await limited(c, signinIpKey, PAID_LIMITS.signinIp));
    if (retry !== undefined) return rateLimited(retry);
    // A code for a sign-up goes out only for a real payment (no codes to strangers on a made-up id).
    const recorded = typeof sessionId === "string" ? await directory(c).paidCheckout(sessionId) : undefined;
    if (!recorded) {
      const verified = await verifyCheckout(c, sessionId);
      if (verified instanceof Response) return verified;
    }
    return sendCode(c, checked.email, checked.norm, "signin", plainCodeEmail("Your dl.new code", "Your dl.new sign-in code:"), signinLimits, true);
  }
  const known = (await directory(c).verifiedEmailAccount(checked.email)) !== undefined;
  const waiting = !known && (await directory(c).unclaimedCheckoutsForEmail(checked.email, c.now(), CLAIM_DAYS)).length > 0;
  // ENG-1138: an address that already is an account's contact email (an account from before GitHub
  // verified sign-up addresses were recorded, say) is no new user either: the plain code email
  // with no "pick a plan" welcome. The verify answer is the same for every address.
  const existing = !known && !waiting && (await directory(c).emailInUse(checked.norm, 0));
  const compose: CodeEmail = known || waiting ? plainCodeEmail("Your dl.new code", "Your dl.new sign-in code:") : existing ? plainCodeEmail("Your dl.new sign-in code", "Your dl.new sign-in code:") : async (code) => newAddressCodeEmail({ ...(await noAccountOffer(c)), code, minutes: EMAIL_CODE_TTL_MS / 60_000 });
  return sendCode(c, checked.email, checked.norm, "signin", compose, signinLimits);
}

function codeRefusal(check: { reason: "invalid"; attemptsLeft: number } | { reason: "expired" }): Response {
  return check.reason === "invalid"
    ? apiError(400, "invalid_code", `That code isn't right. ${check.attemptsLeft} ${check.attemptsLeft === 1 ? "try" : "tries"} left.`, { attemptsLeft: check.attemptsLeft })
    : apiError(400, "code_expired", "That code expired. Ask for a new one.");
}

/** POST /web/auth/email/verify {email, code, sessionId?} → the session response. */
async function emailVerify(c: Ctx): Promise<Response> {
  const retry = await limited(c, `paid:verify:ip:${c.ipNet}`, PAID_LIMITS.verifyIp);
  if (retry !== undefined) return rateLimited(retry);
  const body = (await readJson(c)) ?? {};
  const email = typeof body.email === "string" ? body.email.trim() : "";
  if (!plausibleEmail(email)) return apiError(400, "invalid_email", "Enter an email address we can reach you at.");
  const norm = normalizeEmail(email);
  const code = typeof body.code === "string" ? body.code.replace(/\s+/g, "") : "";
  const check = await auth(c).verifyEmailCode({ emailNorm: norm, purpose: "signin", code, now: c.now() });
  if (!check.ok) return codeRefusal(check);
  return signIn(c, { kind: "email", subject: norm, label: email, email }, body.sessionId);
}

/** GET /web/auth/github?return=&state=[&ref=]: dl.new's own GitHub sign-in (scope user:email). */
export async function githubStart(c: Ctx): Promise<Response> {
  const site = webOrigin(c);
  const returnUrl = c.url.searchParams.get("return") ?? "";
  const allowed = GITHUB_RETURN_PATHS.map((path) => `${site}${path}`);
  const state = c.url.searchParams.get("state") ?? "";
  if (!allowed.includes(returnUrl) || !PAGE_STATE.test(state)) return new Response("This sign-in link isn't valid. Start again at dl.new.", { status: 400, headers: { "content-type": "text/plain; charset=utf-8" } });
  const pkce = pagePkce(c);
  if (pkce instanceof Response) return pkce;
  const retry = await limited(c, `paid:github:ip:${c.ipNet}`, PAID_LIMITS.githubIp);
  if (retry !== undefined) return new Response(null, { status: 303, headers: { location: `${returnUrl}#error=rate_limited`, "cache-control": "no-store" } });
  // The invite code the page carried from a dl.new/r/<code> link (ENG-111); a code that isn't one is left out, not refused.
  const referralCode = normalizeReferralCode(c.url.searchParams.get("ref") ?? undefined) ?? null;
  const begun = await auth(c).beginAccountOAuth({ returnUrl, pageState: state, referralCode, pkceChallenge: pkce.challenge, now: c.now() });
  return new Response(null, {
    status: 302,
    headers: {
      location: githubAuthorizeUrl({ clientId: c.config.githubClientId }, `${c.base}${CALLBACK_PATH}`, begun.state, "user:email"),
      "set-cookie": `${ACCOUNT_OAUTH_COOKIE}=${begun.browser}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=600`,
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
    },
  });
}

/** The shared GitHub callback, for a state of purpose "account": back to the page with a one-time code. */
export async function githubCallback(c: Ctx): Promise<Response> {
  const state = c.url.searchParams.get("state") ?? "";
  const browser = readCookie(c.request, ACCOUNT_OAUTH_COOKIE);
  const claimed = browser ? await auth(c).claimAccountOAuth({ state, browser, now: c.now() }) : undefined;
  if (!claimed) return new Response(null, { status: 303, headers: { location: `${webOrigin(c)}/signin#error=expired`, "cache-control": "no-store" } });
  const back = (fragment: string) =>
    new Response(null, { status: 303, headers: { location: `${claimed.returnUrl}#${fragment}`, "cache-control": "no-store", "referrer-policy": "no-referrer", "set-cookie": `${ACCOUNT_OAUTH_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0` } });
  if (c.url.searchParams.get("error")) return back("error=github_cancelled");
  const code = c.url.searchParams.get("code");
  const signedIn = code
    ? await githubSignInFromCode({ clientId: c.config.githubClientId, clientSecret: c.config.githubClientSecret }, code, `${c.base}${CALLBACK_PATH}`, c.fetch, GITHUB_USER_AGENT)
    : undefined;
  if (!signedIn) return back("error=github_failed");
  const email = await githubPrimaryEmail(signedIn.accessToken, c.fetch, GITHUB_USER_AGENT, GITHUB_CHECK_TIMEOUT_MS);
  if (!email) return back("error=github_no_verified_email");
  // dl.new/trial, and any GitHub sign-in with no account while the Free plan is on (free-plan.ts):
  // the free tier's account check, read now while the GitHub token is at hand.
  const forTrial = new URL(claimed.returnUrl).pathname === "/trial";
  const forFree = !forTrial && freePlanOn((await runtime(c)).config) && (await directory(c).resolveIdentity("github", String(signedIn.user.id), c.now())) === undefined && (await directory(c).verifiedEmailAccount(email)) === undefined;
  const details = forTrial || forFree ? JSON.stringify({ trial: true, ...(await trialAccountCheck(c, signedIn.user, signedIn.accessToken)) }) : null;
  const handoff = await auth(c).issueAccountHandoff({ pageStateHash: claimed.pageStateHash, githubId: signedIn.user.id, login: signedIn.user.login, email, details, referralCode: claimed.referralCode, pkceChallenge: claimed.pkceChallenge, now: c.now() });
  return back(`signin=${handoff}`);
}

/** POST /web/auth/github/session {code, state, sessionId?} → the session response. */
async function githubSession(c: Ctx): Promise<Response> {
  const retry = await limited(c, `paid:verify:ip:${c.ipNet}`, PAID_LIMITS.verifyIp);
  if (retry !== undefined) return rateLimited(retry);
  const body = (await readJson(c)) ?? {};
  const invalid = () => apiError(400, "invalid_grant", "This sign-in is invalid, used or expired. Sign in with GitHub again.");
  if (typeof body.code !== "string" || !HANDOFF_CODE.test(body.code) || typeof body.state !== "string" || !PAGE_STATE.test(body.state)) return invalid();
  const handoff = await auth(c).claimAccountHandoff({ code: body.code, state: body.state, codeVerifier: bodyVerifier(body), now: c.now() });
  if (!handoff) return invalid();
  // ENG-477: the sign-up link's first-touch tags, sent by the page with the handoff. Plain tags
  // only; a missing or malformed campaign is simply no campaign.
  const campaign = parseCampaign(body.campaign);
  // ENG-477: a plain first-touch source for a sign-up with no utm tags (the page's referrer host
  // or "direct"). A value that isn't a plain tag is simply no source.
  const source = typeof body.source === "string" && /^[a-z0-9][a-z0-9._-]{0,63}$/.test(body.source) ? body.source : undefined;
  // ENG-607: the page's first and last touch, sent with the handoff.
  const touches = touchesFromBody(body, c.now());
  const visitor = cleanVisitorId(body.visitorId) ?? null;
  // ENG-675: a GitHub sign-in whose verified email has an unclaimed paid Checkout claims it
  // through signIn below, never a fresh Free account.
  const bought = !body.sessionId && handoff.email ? await directory(c).unclaimedCheckoutsForEmail(handoff.email, c.now(), CLAIM_DAYS) : [];
  const hasBought = bought.some((row) => row.claimed_by === null);
  // ENG-1138: a GitHub sign-in whose primary verified email matches an existing email-code or
  // Google identity signs into that account (linked now), not the Free or new-user flow. signIn
  // does the same for a Checkout sign-in; doing it here keeps the Free plan branch from running.
  if (!body.sessionId && !hasBought && (await directory(c).resolveIdentity("github", String(handoff.githubId), c.now())) === undefined) {
    await directory(c).resolveIdentityByVerifiedEmail({ kind: "github", subject: String(handoff.githubId), label: handoff.login, email: handoff.email, now: c.now() });
  }
  // The Free plan (free-plan.ts), while it is on: a GitHub sign-in with no account and no payment
  // makes a Free account instead of the pending "pick a plan" sign-in (and instead of the no-card
  // trial on dl.new/trial: one no-card option). Refused there, dl.new/trial says why; the other
  // pages hold the sign-in for a plan as before.
  if (!body.sessionId && !hasBought && freePlanOn((await runtime(c)).config) && (await directory(c).resolveIdentity("github", String(handoff.githubId), c.now())) === undefined) {
    // ENG-1138: handoff.email is GitHub's primary verified email, recorded on the new Free account.
    const identity = { githubId: handoff.githubId, login: handoff.login, email: handoff.email, githubVerifiedEmail: handoff.email, check: parseTrialCheck(handoff.details), referralCode: handoff.referralCode ?? undefined, ...(campaign ? { signupCampaign: campaign } : {}), ...(source ? { signupSource: source } : {}), ...touches, ...(visitor ? { visitorId: visitor } : {}) };
    const started = await freePlanSignIn(c, identity);
    if (started instanceof Response) {
      if (body.trial === true) return started;
      return signIn(c, { kind: "github", subject: String(handoff.githubId), label: handoff.login, email: handoff.email }, body.sessionId, touches, undefined, visitor);
    }
    // ENG-607: a returning account keeps its first touch; this sign-in's touch moves the last on.
    try {
      await directory(c).noteTouches({ account: started.account, ...touches, now: c.now() });
    } catch (error) {
      console.error("touches: free plan sign-in", error instanceof Error ? error.name : "error");
    }
    if (campaign) {
      // The campaign's own counters (web-signup.ts): a sign-in, and a new account. Best effort.
      try {
        const day = Math.floor(c.now() / DAY_MS);
        await directory(c).countCampaignStep(campaign, "signed_in", day);
        if (started.created) await directory(c).countCampaignStep(campaign, "signed_up", day);
      } catch (error) {
        console.error("campaigns: count failed", error instanceof Error ? error.name : "error");
      }
    }
    const person = await directory(c).getPerson(started.account);
    if (!person) return apiError(403, "no_account", NO_ACCOUNT_MESSAGE);
    if (person.status === "blocked") {
      await countRefusal(c, "blocked", handoff.githubId, "web");
      return blockedError();
    }
    const session = await issueWebSession(c, started.account, person.login);
    return json({ ...session, account: await accountView(c, started.account), created: started.created, claimed: null, freePlanStarted: started.created }, 200, { "set-cookie": sessionCookie(session.token, session.expiresIn) });
  }
  // dl.new/trial: the no-card trial (trial-web.ts). A GitHub account with an account already signs in as usual.
  if (body.trial === true && !body.sessionId && !hasBought) {
    const started = await noCardTrialSignIn(c, { githubId: handoff.githubId, login: handoff.login, email: handoff.email, githubVerifiedEmail: handoff.email, check: parseTrialCheck(handoff.details), ...(visitor ? { visitorId: visitor } : {}) });
    if (started instanceof Response) return started;
    const person = await directory(c).getPerson(started.account);
    if (!person) return apiError(403, "no_account", NO_ACCOUNT_MESSAGE);
    if (person.status === "blocked") {
      await countRefusal(c, "blocked", handoff.githubId, "web");
      return blockedError();
    }
    const session = await issueWebSession(c, started.account, person.login);
    return json({ ...session, account: await accountView(c, started.account), created: started.created, claimed: null, trialStarted: started.created }, 200, { "set-cookie": sessionCookie(session.token, session.expiresIn) });
  }
  // ENG-695 (and ENG-99): a paid Checkout claimed by a new GitHub account carries the invite code it arrived on.
  return signIn(c, { kind: "github", subject: String(handoff.githubId), label: handoff.login, email: handoff.email }, body.sessionId, touches, handoff.referralCode ?? undefined, visitor);
}

// ─── Continue with Google (google.ts) ────────────────────────────────────────

/** GET /web/auth/google?return=&state=: dl.new's Google sign-in (OIDC, PKCE). app.ts 404s it while Google is off. */
export async function googleStart(c: Ctx): Promise<Response> {
  const google = c.config.google!;
  const site = webOrigin(c);
  const returnUrl = c.url.searchParams.get("return") ?? "";
  const allowed = GOOGLE_RETURN_PATHS.map((path) => `${site}${path}`);
  const state = c.url.searchParams.get("state") ?? "";
  if (!allowed.includes(returnUrl) || !PAGE_STATE.test(state)) return new Response("This sign-in link isn't valid. Start again at dl.new.", { status: 400, headers: { "content-type": "text/plain; charset=utf-8" } });
  const page = pagePkce(c);
  if (page instanceof Response) return page;
  const retry = await limited(c, `paid:google:ip:${c.ipNet}`, PAID_LIMITS.googleIp);
  if (retry !== undefined) return new Response(null, { status: 303, headers: { location: `${returnUrl}#error=rate_limited`, "cache-control": "no-store" } });
  const pkce = await pkcePair();
  const nonce = randomToken(16);
  const begun = await auth(c).beginGoogleOAuth({ returnUrl, pageState: state, verifier: pkce.verifier, nonce, pkceChallenge: page.challenge, now: c.now() });
  return new Response(null, {
    status: 302,
    headers: {
      location: googleAuthorizeUrl({ clientId: google.clientId, redirectUri: `${c.base}${GOOGLE_CALLBACK_PATH}`, state: begun.state, nonce, challenge: pkce.challenge }),
      "set-cookie": `${GOOGLE_OAUTH_COOKIE}=${begun.browser}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=600`,
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
    },
  });
}

/** GET /web/auth/google/callback: Google's redirect. Back to the page with a one-time code (or #error=). */
export async function googleCallback(c: Ctx): Promise<Response> {
  const google = c.config.google!;
  const state = c.url.searchParams.get("state") ?? "";
  const browser = readCookie(c.request, GOOGLE_OAUTH_COOKIE);
  const claimed = browser ? await auth(c).claimGoogleOAuth({ state, browser, now: c.now() }) : undefined;
  if (!claimed) return new Response(null, { status: 303, headers: { location: `${webOrigin(c)}/signin#error=expired`, "cache-control": "no-store" } });
  const back = (fragment: string) =>
    new Response(null, { status: 303, headers: { location: `${claimed.returnUrl}#${fragment}`, "cache-control": "no-store", "referrer-policy": "no-referrer", "set-cookie": `${GOOGLE_OAUTH_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0` } });
  if (c.url.searchParams.get("error")) return back("error=google_cancelled");
  const code = c.url.searchParams.get("code");
  if (!code) return back("error=google_failed");
  const signedIn = await googleSignInFromCode(google, { code, verifier: claimed.verifier, redirectUri: `${c.base}${GOOGLE_CALLBACK_PATH}`, nonce: claimed.nonce, nowMs: c.now() }, c.fetch);
  if (signedIn === "unverified_email") return back("error=google_no_verified_email");
  if (!signedIn) return back("error=google_failed");
  const handoff = await auth(c).issueGoogleHandoff({ pageStateHash: claimed.pageStateHash, subject: signedIn.sub, email: signedIn.email, pkceChallenge: claimed.pkceChallenge, now: c.now() });
  return back(`signin=${handoff}`);
}

/**
 * POST /web/auth/google/session {code, state, sessionId?} → the session response. The account:
 * this Google account's, else the one that signs in with the same address by email code (linked
 * now), else a new one only with a paid Checkout (`sessionId`), as for email and GitHub. No
 * no-card trial: that stays GitHub-only.
 */
async function googleSession(c: Ctx): Promise<Response> {
  if (!c.config.google) return apiError(404, "not_found", "Google sign-in isn't on.");
  const retry = await limited(c, `paid:verify:ip:${c.ipNet}`, PAID_LIMITS.verifyIp);
  if (retry !== undefined) return rateLimited(retry);
  const body = (await readJson(c)) ?? {};
  const invalid = () => apiError(400, "invalid_grant", "This sign-in is invalid, used or expired. Continue with Google again.");
  if (typeof body.code !== "string" || !HANDOFF_CODE.test(body.code) || typeof body.state !== "string" || !PAGE_STATE.test(body.state)) return invalid();
  const handoff = await auth(c).claimGoogleHandoff({ code: body.code, state: body.state, codeVerifier: bodyVerifier(body), now: c.now() });
  if (!handoff) return invalid();
  await directory(c).resolveGoogleIdentity({ subject: handoff.subject, email: handoff.email, now: c.now() });
  // ENG-607: the page's first and last touch, sent with the handoff.
  const touches = touchesFromBody(body, c.now());
  return signIn(c, { kind: "google", subject: handoff.subject, label: handoff.email, email: handoff.email }, body.sessionId, touches, undefined, cleanVisitorId(body.visitorId) ?? null);
}

/** POST /web/signout: this web session stops working at once. */
async function signOut(c: Ctx): Promise<Response> {
  const caller = await paidCaller(c);
  if (caller instanceof Response) return caller;
  if (caller.sid) await account(c, caller.account).revokeSessions({ sids: [caller.sid], until: caller.exp * 1000, now: c.now() });
  return json({ signedOut: true }, 200, { "set-cookie": CLEAR_SESSION_COOKIE });
}

/**
 * POST /web/account/sessions/revoke {keepCurrent?}: ends every sign-in session of the account —
 * dl CLI sessions (their refresh tokens are deleted and their access tokens stop at once) and
 * every dl.new web session — except the calling web session when keepCurrent is true. API keys
 * are not touched (POST /web/account/keys/revoke-all does that). A user's own sign-out-everywhere;
 * no admin needed.
 */
async function revokeSessionsEverywhere(c: Ctx): Promise<Response> {
  const caller = await paidCaller(c);
  if (caller instanceof Response) return caller;
  const body = (await readJson(c)) ?? {};
  if (body.keepCurrent !== undefined && typeof body.keepCurrent !== "boolean") return apiError(400, "invalid_request", "Send {keepCurrent?: true|false}.");
  const keepCurrent = body.keepCurrent === true;
  const now = c.now();
  const person = account(c, caller.account);
  const families = await auth(c).revokeAllFor(caller.account);
  const keep = keepCurrent && caller.sid !== undefined ? caller.sid : undefined;
  if (keep !== undefined) await person.recordWebSession(keep, now, caller.exp * 1000);
  const sids = new Set<string>([...families, ...(await person.webSessionSids(now))]);
  if (keep !== undefined) sids.delete(keep);
  else if (caller.sid !== undefined) sids.add(caller.sid);
  const list = [...sids];
  await person.revokeSessions({ sids: list, until: now + PAID_WEB_SESSION_TTL_S * 1000, notBefore: Math.floor(now / 1000), now });
  return json({ revoked: true, sessions: list.length, keptCurrent: keep !== undefined }, 200, keep === undefined ? { "set-cookie": CLEAR_SESSION_COOKIE } : {});
}

/** POST /web/account/keys/revoke-all: deletes every API key of the account (dl keys, tool keys, harness and Autopilot keys). */
async function revokeAllKeys(c: Ctx): Promise<Response> {
  const caller = await paidCaller(c);
  if (caller instanceof Response) return caller;
  const keys = await account(c, caller.account).revokeAllKeys();
  return json({ revoked: keys });
}

// ─── The account ────────────────────────────────────────────────────────────

/** The account's plan (no refund fields: refunds aren't offered on the page; the owner refunds by hand). */
function planView(billing: BillingState, config: PlanSettingsConfig & { cachedTokenWeight: number }) {
  if (billing.tier === null || billing.subscriptionId === null || billing.proState === "none") return null;
  const plan = PLANS[billing.tier];
  // ENG-745: the seat count, its "N × Plus" label, and the allowances scaled by the seats.
  const seats = Math.max(1, billing.seats);
  return {
    id: plan.id,
    name: plan.name,
    priceUsd: plan.priceUsd,
    seats,
    seatsLabel: seatsLabel(seats, billing.tier),
    totalPriceUsd: plan.priceUsd * seats,
    description: planLine(plan.id, withSeats(config, seats)),
    status: billing.proState,
    periodEnd: billing.periodEnd === null ? null : new Date(billing.periodEnd).toISOString(),
    cancelAtPeriodEnd: billing.cancelAtPeriodEnd,
    paymentFailed: billing.paymentFailed,
    /** In its free trial (trials.ts): the plan starts at the trial's end at the latest. */
    trialing: billing.trialing,
    trialEndsAt: billing.trialEnd === null ? null : new Date(billing.trialEnd).toISOString(),
  };
}

/**
 * ENG-366: the DeepSeek top-up packs as the /usage page gets them, from the runtime config.
 * ENG-471: each carries its week's ceiling (`perWeek`), whether this week's is used
 * (`usedThisWeek`), when the next one opens (`nextAvailableAt`, ISO, when used) and the line to
 * show (`message`, when used). The card's markup lives in another repo; this is its data.
 */
function packCatalog(
  packs: ReadonlyArray<{ id: string; usd: number; realDeepseekTokens: number; days: number; perWeek?: number; unlimited?: boolean }>,
  grantedThisWeek: number,
  now: number,
): Array<{ id: string; usd: number; realTokens: number; days: number; perWeek: number; usedThisWeek: boolean; nextAvailableAt: string | null; message: string | null }> {
  return packs.map((pack) => {
    // ENG-454 slice 2: `perWeek: 0` is no weekly ceiling (Lite's pack can be bought any number
    // of times), so it is never "used this week" and has no next-opening date.
    const unlimited = pack.unlimited === true;
    const perWeek = unlimited ? 0 : packsPerWeek(pack);
    const usedThisWeek = !unlimited && grantedThisWeek >= perWeek;
    return {
      id: pack.id,
      usd: pack.usd,
      realTokens: pack.realDeepseekTokens,
      days: pack.days,
      perWeek,
      usedThisWeek,
      nextAvailableAt: usedThisWeek ? new Date(packWeekOpensAt(now)).toISOString() : null,
      message: usedThisWeek ? packWeekLimitMessage(now) : null,
    };
  });
}

/**
 * ENG-697: the allowed answers to "How did you hear about dl?". "skipped" is an answer too: it
 * lets the readout show the response rate. Stored as heard_from on people.
 */
export const HEARD_FROM = ["x", "reddit", "hackernews", "producthunt", "youtube", "friend", "community", "search", "ai", "github", "other", "skipped"] as const;

/** GET /web/account's body (also in every session response). */
export async function accountView(c: Ctx, accountNumber: number) {
  const { config } = await runtime(c);

  const person = account(c, accountNumber);
  const [stored, identities, billing, settings, plan, gate, bars, noticeRow, grants, packsThisWeek, subscriptions] = await Promise.all([
    directory(c).getPerson(accountNumber),
    directory(c).identities(accountNumber),
    person.billing(),
    person.settings(),
    person.plan(c.now()),
    runtime(c),
    planAccountFor(c, accountNumber),
    directory(c).personalNoticeFor(accountNumber, c.now()),
    person.tokenGrants(c.now()),
    // ENG-471: the packs granted this week (Monday 00:00 UTC), for the /usage card's ceiling.
    person.packsGrantedSince(weekStart(c.now())),
    person.listSubscriptions(),
  ]);
  // ENG-479: the /usage page's invite line, for any account with a code while the reward is on.
  // ENG-172: alongside it, the /invite page's referral history: who joined with the code, whether
  // each friend's first-request reward is credited, and the real tokens earned as a referrer.
  const referralCode = await directory(c).referralCode(accountNumber);
  const referralUrl = referralCode && referralRewardOn(gate.config) ? referralLink(gate.config.referralLinkBase, referralCode) : null;
  const referralLine = referralUrl
    ? {
        link: referralUrl,
        line: referralInviteLine(referralUrl, gate.config.referralRewardRealTokens, REFERRAL_REWARD_DAYS, gate.config.referralRewardMax),
        joined: (await directory(c).referralJoined(accountNumber)).map((friend) => ({
          login: friend.login,
          joinedAt: new Date(friend.at).toISOString(),
          rewarded: friend.rewarded,
        })),
        earnedRealTokens: Math.round((await person.referralRewardEarned()) / countedFactor(gate.config.cachedTokenWeight)),
      }
    : null;
  const trial = trialView(bars.state.trial, gate.config, c.now());
  // ENG-514: the effective state is the account's guard AND the global coordinator (activated,
  // inside the window, not tripped). Ask the coordinator only when the flag is on and the plan is
  // eligible, never on every page load.
  const testApplies = gate.config.deepseekUncappedTest === true && (bars.state.tier === "plus" || bars.state.tier === "max");
  const coordinator = testApplies ? await stopLossState(c.env, c.now()) : undefined;
  const deepseekTest = testApplies
      ? deepseekTestEffective({
          plan: bars.state.tier as "plus" | "max",
          on: true,
          latchGuardUsd: bars.state.deepseekTestLatchGuardUsd ?? 0,
          spendUsd: bars.state.deepseekTestSpendUsd ?? 0,
          now: c.now(),
          coordinator,
        })
      : undefined;
  const uncapped = deepseekTest?.uncapped === true;
  const current = planView(billing, gate.config);
  const tier = current && current.status !== "canceled" ? billing.tier : null;
  // ENG-444: the shared weekly budget as the plan meter enforces it (planBudgetUsed /
  // capacityBudgetMeter), so /usage displays the service's number instead of re-deriving it from
  // `limits`. Null when there is no budget bar to show: no active paid plan, a trial or trialing
  // plan, the shared budget turned off for this account (planBudgetOn false, or the per-account
  // stacked caps, ENG-331) or a Fast-only plan. ENG-1119: while the test serves the account
  // uncapped the bar reads the week's real tokens used; once capped the exempt uncapped units are
  // subtracted from the enforced counted budget.
  const stackedUntil = gate.config.planStackedUntil[String(accountNumber)];
  const budget = tier !== null
    ? planBudgetView({
        state: bars.state,
        config: gate.config,
        trial: trial !== null || current?.trialing === true,
        uncapped,
        budgetOn: gate.config.planBudgetOn !== false && !(stackedUntil !== undefined && c.now() < stackedUntil),
        now: c.now(),
      })
    : null;
  // Extra tokens (ENG-428): what admin grants and DeepSeek top-up packs still hold, in REAL tokens.
  // The rows are counted room (grant room is stored counted), ordered expires_at, id, so the first
  // qualifying row carries the earliest expiry. Legacy bare-id and dollar rows are not extra tokens.
  const extra = grants.filter((row) => (row.id.startsWith("grant:") || row.id.startsWith("pack:")) && row.left > 0);
  const extraLeft = extra.reduce((sum, row) => sum + row.left, 0);
  const earliest = extra[0];
  const extraTokens =
    earliest === undefined || extraLeft <= 0
      ? null
      : { realTokensLeft: Math.round(extraLeft / countedFactor(gate.config.cachedTokenWeight)), expiresAt: new Date(earliest.expiresAt).toISOString() };
  // ENG-121: what each bonus still holds, one row each, so the /usage page can list them.
  const bonuses = bonusRows(grants, gate.config.cachedTokenWeight);
  const upgradeFor = (planTier: PlanId | null) =>
    (planTier === null ? PLAN_IDS.filter((id) => isPlanOnSale(id)) : (plansAfter(planTier) as readonly PlanId[])).map((id) => ({ plan: id, name: PLANS[id].name, priceUsd: PLANS[id].priceUsd }));
  // ENG-753: one entry per active/past_due subscription, each with its own tier, period and
  // upgrades; the top-level `plan` stays the primary subscription for back-compat.
  // ENG-1135: a subscription held for payment review has no plan grant, so it is not listed as a plan.
  const plans = subscriptions
    .filter((sub): sub is SubscriptionState & { tier: PlanId } => (sub.state === "active" || sub.state === "past_due") && sub.tier !== null && !sub.reviewHeld)
    .map((sub) => ({
      subscriptionId: sub.subscriptionId,
      id: sub.tier,
      name: PLANS[sub.tier].name,
      priceUsd: PLANS[sub.tier].priceUsd,
      status: sub.state,
      periodEnd: sub.periodEnd === null ? null : new Date(sub.periodEnd).toISOString(),
      cancelAtPeriodEnd: sub.cancelAtPeriodEnd,
      paymentFailed: sub.paymentFailed,
      trialing: sub.trialing,
      seats: sub.seats,
      keptUntil: sub.keptUntil === null ? null : new Date(sub.keptUntil).toISOString(),
      upgrade: upgradeFor(sub.tier),
    }));
  return {
    accountId: accountIdOf(accountNumber),
    email: stored?.email ?? null,
    // ENG-697: the sign-up answer, or null while the account hasn't answered (the question is asked once).
    heardFrom: stored?.heard_from ?? null,
    identities: identities.map((identity) =>
      identity.kind === "github"
        ? { kind: "github", login: identity.label ?? (identity.subject === String(accountNumber) ? (stored?.login ?? null) : null) }
        : identity.kind === "google"
          ? { kind: "google", email: identity.label }
          : { kind: "email", email: identity.label ?? identity.subject },
    ),
    plan: current,
    // ENG-753: every active/past_due subscription on the account (one entry each).
    plans,
    // ENG-751: a plan kept until the paid period ends after a mid-period Standard↔Fast switch.
    keptPlan: bars.state.kept ? { plan: bars.state.kept.tier, name: PLANS[bars.state.kept.tier].name, until: new Date(bars.state.kept.until).toISOString() } : null,
    legacy: isPaidAccountNumber(accountNumber) || billing.tier !== null ? null : { plan },
    settings,
    // Part B: one bar per plan model and the GPT-6 launch bonus (plan-usage.ts), null without them.
    // ENG-1119: DeepSeek's bar stays while the test applies; it reads the normal plan bar on real
    // tokens used.
    limits: bars.limits,
    // ENG-444: the shared weekly budget in one place (planBudgetView): usedUnits and limitUnits
    // are whole budget units, usedShare is 0..1 capped at 1, spent is the used units as real
    // tokens at the plan mix; null when there is no budget to show.
    budget,
    // ENG-514: the effective DeepSeek cap state while the test applies, else null. A state and
    // its guard, never a sentinel allowance; capped unless the coordinator says uncapped.
    deepseekCapState: deepseekCapStateView(deepseekTest, c.now()),
    gpt6Bonus: bars.gpt6Bonus,
    // The free trial's meter (trials.ts), or null: counted used of its limit, and as real tokens at 95.5% caching.
    trial,
    // The Free plan's week (free-plan.ts), or null for an account not on it (or with a paid plan).
    // ENG-872: keyed on the effective plan state, so a paid account in its Free lapse (billing
    // still says past_due) shows the lapse meter here too, as /web/usage does.
    freePlan: bars.state.tier === "none" && bars.state.freePlan ? freePlanView({ on: freePlanOn(gate.config), counted: bars.state.counted[DEEPSEEK_MODEL] ?? 0, config: gate.config, meters: bars.meters, now: c.now() }) : null,
    // The extra tokens still spendable past the week (admin grants and DeepSeek packs), in real
    // tokens, with the earliest expiry; null when there are none. No ids or per-row data.
    extraTokens,
    // ENG-121: one row per bonus the account still holds in real tokens, soonest expiry first, the
    // order the service draws them in. Each says its kind and label, its tokens left and when it
    // expires; never an id, a login or any other identifier.
    bonuses,
    // ENG-366: the DeepSeek top-up packs on sale, from the runtime config. Every account gets the
    // list; the page decides who may buy (paid, non-trial), and checkout enforces eligibility.
    // ENG-471: each says whether this week's pack is used, and when the next one opens.
    // ENG-514: none while the test has this account uncapped — a pack would top up nothing.
    // ENG-454 slice 2: the packs sold to this account's plan (Lite: $2/50M; Starter and up:
    // $20/1B), so a Lite card never offers the $20 pack. No plan: none to buy, an empty list.
    topupPacks: uncapped ? [] : packCatalog(config.topupPacks.filter((pack) => packSellsTo(pack, bars.state.tier)), packsThisWeek, c.now()),
    // This week's pro-rata upgrade extra (ENG-416), or null: the bigger plan's share unlocked by
    // an upgrade within the billing period, in real tokens.
    planExtra: planExtraView(bars.state.extra),
    // The person's current personal notice (personal-notice.ts, ENG-97), or null: its text and
    // grant, for the usage card's claim button (the claim URL itself is never in an answer).
    notice: noticeRow ? { text: noticeRow.text, expiresAt: new Date(noticeRow.expires_at).toISOString(), grantTokens: noticeRow.grant_tokens } : null,
    // Upgrades stay on the account's own line (standard or Fast); no plan at all shows every plan.
    upgrade: (tier === null ? PLAN_IDS.filter((id) => isPlanOnSale(id)) : (plansAfter(tier) as readonly PlanId[])).map((id) => ({ plan: id, name: PLANS[id].name, priceUsd: PLANS[id].priceUsd })),
    // ENG-479: the /usage page's invite line, or null (no code, or the reward is off).
    referral: referralLine,
  };
}

async function webAccount(c: Ctx): Promise<Response> {
  const caller = await paidCaller(c);
  if (caller instanceof Response) return caller;
  return json(await accountView(c, caller.account));
}

/**
 * POST /web/account/notice/claim: applies the caller's current personal notice grant (ENG-97)
 * from the signed-in account page, exactly as POST /v1/claim/:token does. No contact here.
 */
async function claimAccountNotice(c: Ctx): Promise<Response> {
  const caller = await paidCaller(c);
  if (caller instanceof Response) return caller;
  const now = c.now();
  const notice = await directory(c).personalNoticeFor(caller.account, now);
  if (!notice) return apiError(404, "notice_missing", "There's no notice to claim.");
  const person = await directory(c).getPerson(caller.account);
  if (person?.status === "blocked") return blockedError();
  if (person?.status !== "active") return apiError(403, "suspended", "This account can't claim tokens now.");
  const grantExpiresAt = notice.grant_expires_at ?? now + DEFAULT_CLAIM_GRANT_MS;
  if (notice.expires_at <= now || grantExpiresAt <= now) return apiError(410, "claim_expired", "This claim link has expired.");
  const { config } = await runtime(c);
  const tokens = countedLimit(notice.grant_tokens, config.cachedTokenWeight);
  const grant = await account(c, caller.account).grantTopup({ id: `claim:${notice.token}`, tokens, createdAt: now, expiresAt: grantExpiresAt, model: DEEPSEEK_MODEL });
  if (grant.created) {
    await directory(c).logTokenGrant(caller.account, { id: `claim:${notice.token.slice(0, 8)}`, realTokens: notice.grant_tokens, tokens, expiresAt: new Date(grant.expiresAt).toISOString(), via: "claim" }, { githubId: caller.account, login: caller.login, now });
  }
  await directory(c).personalNoticeClaimed(notice.token, now, undefined);
  await account(c, caller.account).stopPersonalNotice(notice.token);
  return json(await accountView(c, caller.account));
}

/**
 * POST /web/account/heard-from {heardFrom, heardFromText?}: ENG-697. Records the optional
 * "How did you hear about dl?" answer once (the first answer wins; "skipped" is an answer).
 * "other" needs 1 to 100 characters of text; text is ignored for the other choices. Nothing about
 * the plan, tokens or keys changes here.
 */
async function heardFrom(c: Ctx): Promise<Response> {
  const caller = await paidCaller(c);
  if (caller instanceof Response) return caller;
  const body = (await readJson(c)) ?? {};
  const value = typeof body.heardFrom === "string" ? body.heardFrom.trim().toLowerCase() : "";
  if (!(HEARD_FROM as readonly string[]).includes(value)) return apiError(400, "invalid_heard_from", `Send heardFrom: one of ${HEARD_FROM.join(", ")}.`);
  const raw = typeof body.heardFromText === "string" ? body.heardFromText.trim() : "";
  if (value === "other" && (raw.length < 1 || raw.length > 100)) return apiError(400, "invalid_heard_from_text", "Say how in 1 to 100 characters.");
  const text = value === "other" ? raw : null;
  if (!(await directory(c).setHeardFrom(caller.account, value, text, c.now()))) return apiError(404, "not_found", "No such account.");
  return json({ ok: true, heardFrom: value, heardFromText: text });
}

/** POST /web/account/email {email}: a code to the new contact address. */
async function contactEmailStart(c: Ctx): Promise<Response> {
  const caller = await paidCaller(c);
  if (caller instanceof Response) return caller;
  const body = (await readJson(c)) ?? {};
  const checked = await checkedEmail(c, body.email);
  if (checked instanceof Response) return checked;
  if (await directory(c).emailIdentityTaken(checked.email, caller.account)) return apiError(409, "email_in_use", "Another dl.new account signs in with this email.");
  return sendCode(c, checked.email, checked.norm, `change:${caller.account}`, plainCodeEmail("Confirm your new dl.new email", "Confirm this address for your dl.new account with this code:"));
}

/** POST /web/account/email/verify {email, code}: the contact email moves (and Stripe's customer email). */
async function contactEmailVerify(c: Ctx): Promise<Response> {
  const caller = await paidCaller(c);
  if (caller instanceof Response) return caller;
  const body = (await readJson(c)) ?? {};
  const email = typeof body.email === "string" ? body.email.trim() : "";
  if (!plausibleEmail(email)) return apiError(400, "invalid_email", "Enter an email address we can reach you at.");
  const code = typeof body.code === "string" ? body.code.replace(/\s+/g, "") : "";
  const check = await auth(c).verifyEmailCode({ emailNorm: normalizeEmail(email), purpose: `change:${caller.account}`, code, now: c.now() });
  if (!check.ok) return codeRefusal(check);
  if ((await directory(c).changeContactEmail({ account: caller.account, email, now: c.now() })) === "taken") return apiError(409, "email_in_use", "Another dl.new account signs in with this email.");
  const billing = await account(c, caller.account).billing();
  let stripeUpdated = false;
  if (billing.customerId && c.config.stripe.secretKey) {
    try {
      await stripeRequest(c.fetch, c.config.stripe.secretKey, "POST", `/v1/customers/${billing.customerId}`, { email });
      stripeUpdated = true;
    } catch (error) {
      console.error("paid: Stripe customer email update failed", error instanceof StripeError ? error.status : "error");
    }
  }
  return json({ email, stripeUpdated });
}

async function getSettings(c: Ctx): Promise<Response> {
  const caller = await paidCaller(c);
  if (caller instanceof Response) return caller;
  return json(await account(c, caller.account).settings());
}

/** PUT /web/settings {fallback}. */
async function putSettings(c: Ctx): Promise<Response> {
  const caller = await paidCaller(c);
  if (caller instanceof Response) return caller;
  const body = (await readJson(c)) ?? {};
  if (typeof body.fallback !== "boolean") return apiError(400, "invalid_request", "Send {fallback: true | false}.");
  return json(await account(c, caller.account).setSettings({ fallback: body.fallback }));
}

// ─── API keys ───────────────────────────────────────────────────────────────

function apiKeyView(key: ServerKeyView, weeklyUsed = 0) {
  return { ...keyView(key), format: key.format, hint: key.format === "dl_sk" ? keyHint(key.hint) : "dlk_…", weeklyUsed };
}

async function listApiKeys(c: Ctx): Promise<Response> {
  const caller = await paidCaller(c);
  if (caller instanceof Response) return caller;
  const { config } = await runtime(c);
  const person = account(c, caller.account);
  const keys = (await person.listKeys()).filter((key) => key.kind === "tool");
  const usage = await person.keyUsageThisWeek(c.now());
  const max = (await planKeysMax(c, caller.account, config)) ?? config.toolKeysMax;
  return json({ keys: keys.map((key) => apiKeyView(key, usage[key.id]?.real ?? 0)), max });
}

/** Makes a dl_sk_ key with app.ts's checks; a missing name becomes "key N". */
export async function makeApiKey(c: Ctx, accountNumber: number, rawName: unknown, revokeHint: string, rawWeeklyLimit?: unknown, cliIssuance?: { beforeCreate: () => void }): Promise<Response> {
  let name = rawName;
  if (name === undefined || name === null || name === "") {
    const count = (await account(c, accountNumber).keyCount("tool")) + 1;
    name = `key ${count}`;
  }
  c.callerId = accountNumber;
  const response = await createKey(c, accountNumber, name, "tool", revokeHint, "dl_sk", rawWeeklyLimit, cliIssuance);
  if (response.status !== 201) return response;
  const made = (await response.json()) as Record<string, unknown> & { key: string };
  return json({ ...made, format: "dl_sk", hint: keyHint(made.key.slice(-4)), weeklyUsed: 0 }, 201);
}

async function createApiKey(c: Ctx): Promise<Response> {
  const caller = await paidCaller(c);
  if (caller instanceof Response) return caller;
  const body = (await readJson(c)) ?? {};
  return makeApiKey(c, caller.account, body.name, "on dl.new/keys", body.weeklyLimit);
}

/** PUT /web/api-keys/:id {weeklyLimit}: sets or clears one key's weekly real-token limit. */
async function updateApiKey(c: Ctx, id: string): Promise<Response> {
  const caller = await paidCaller(c);
  if (caller instanceof Response) return caller;
  const body = (await readJson(c)) ?? {};
  if (!Object.hasOwn(body, "weeklyLimit")) return apiError(400, "invalid_request", "Send {weeklyLimit}: a positive whole number of tokens, or null for no limit.");
  const raw = body.weeklyLimit;
  if (raw !== null && (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw <= 0)) {
    return apiError(400, "invalid_request", "Send {weeklyLimit}: a positive whole number of tokens, or null for no limit.");
  }
  const person = account(c, caller.account);
  const updated = await person.setKeyWeeklyLimit(id, raw, "tool");
  if (!updated) return apiError(404, "key_not_found", "No API key with that id on this account.");
  const usage = await person.keyUsageThisWeek(c.now());
  return json(apiKeyView(updated, usage[id]?.real ?? 0));
}

async function revokeApiKey(c: Ctx, id: string): Promise<Response> {
  const caller = await paidCaller(c);
  if (caller instanceof Response) return caller;
  if (!(await account(c, caller.account).revokeKey(id, "tool"))) return apiError(404, "key_not_found", "No API key with that id on this account.");
  return json({ id, revoked: true });
}

// ─── Management keys (ENG-970) ──────────────────────────────────────────────

function managementKeyView(key: ServerKeyView) {
  return { ...keyView(key), format: key.format, hint: key.hint ? `${MANAGEMENT_KEY_PREFIX}…${key.hint}` : `${MANAGEMENT_KEY_PREFIX}…` };
}

async function listManagementKeys(c: Ctx): Promise<Response> {
  const caller = await paidCaller(c);
  if (caller instanceof Response) return caller;
  const keys = (await account(c, caller.account).listKeys()).filter((key) => key.kind === "management");
  return json({ keys: keys.map(managementKeyView), max: MAX_MANAGEMENT_KEYS });
}

/** POST /web/management-keys {name?}: makes a dl_mk_ key; a missing name becomes "management key N". */
async function createManagementKey(c: Ctx): Promise<Response> {
  const caller = await paidCaller(c);
  if (caller instanceof Response) return caller;
  const body = (await readJson(c)) ?? {};
  if (body.weeklyLimit !== undefined && body.weeklyLimit !== null) {
    return apiError(400, "invalid_request", "Management keys can't have a weekly limit; they never serve inference.");
  }
  let name = body.name;
  if (name === undefined || name === null || name === "") {
    const count = (await account(c, caller.account).keyCount("management")) + 1;
    name = `management key ${count}`;
  }
  c.callerId = caller.account;
  const response = await createKey(c, caller.account, name, "management", "on dl.new/keys", "dl_mk");
  if (response.status !== 201) return response;
  const made = (await response.json()) as Record<string, unknown> & { key: string };
  return json({ ...made, format: "dl_mk", hint: `${MANAGEMENT_KEY_PREFIX}…${made.key.slice(-4)}` }, 201);
}

async function revokeManagementKey(c: Ctx, id: string): Promise<Response> {
  const caller = await paidCaller(c);
  if (caller instanceof Response) return caller;
  if (!(await account(c, caller.account).revokeKey(id, "management"))) return apiError(404, "key_not_found", "No management key with that id on this account.");
  return json({ id, revoked: true });
}

// ─── Billing ────────────────────────────────────────────────────────────────

/**
 * POST /web/topup/checkout {pack} → {url}: the DeepSeek top-up pack's Checkout (ENG-366) from
 * the signed-in account page, for a paid plan (never a free plan or a trial). 403
 * pack_not_available when the plan or pack doesn't fit; 402 topup_limit when this week's pack is
 * already bought (packsPerWeek, Monday 00:00 UTC), before any Stripe session is made.
 */
async function topupPackCheckout(c: Ctx): Promise<Response> {
  const caller = await paidCaller(c);
  if (caller instanceof Response) return caller;
  if (!billingOn(c)) return billingUnavailable();
  const body = (await readJson(c)) ?? {};
  const { config } = await runtime(c);
  const person = account(c, caller.account);
  const state = await person.planState(c.now());
  // ENG-514: no pack while the test has this account uncapped — there is nothing to top up.
  const test =
    config.deepseekUncappedTest === true && (state.tier === "plus" || state.tier === "max")
      ? deepseekTestEffective({ plan: state.tier, on: true, latchGuardUsd: state.deepseekTestLatchGuardUsd ?? 0, spendUsd: state.deepseekTestSpendUsd ?? 0, now: c.now(), coordinator: await stopLossState(c.env, c.now()) })
      : undefined;
  const eligibility = packEligibility({ plan: state.tier, trial: state.trial?.active === true, pack: packById(config.topupPacks, body.pack), uncapped: test?.uncapped === true });
  if (!eligibility.available) return apiError(403, "pack_not_available", packRefusalMessage(eligibility.reason), { reason: eligibility.reason });
  // ENG-471: one pack a week (Monday 00:00 UTC), counted before any Stripe session is made.
  // ENG-454 slice 2: Lite's pack has no weekly ceiling (`unlimited`), so it never hits this.
  if (!packCanBuyNow(eligibility.pack, await person.packsGrantedSince(weekStart(c.now())))) {
    return apiError(402, "topup_limit", packWeekLimitMessage(c.now()), {
      reason: "pack_week",
      nextAvailableAt: new Date(packWeekOpensAt(c.now())).toISOString(),
      pack: eligibility.pack.id,
    });
  }
  const billing = await person.billing();
  try {
    const session = await createCheckout(c.fetch, {
      product: "topup_pack",
      config: c.config.stripe,
      githubId: caller.account,
      login: caller.login,
      customerId: billing.customerId,
      idempotencyKey: crypto.randomUUID(),
      pack: eligibility.pack,
    });
    return json({ url: session.url });
  } catch (error) {
    if (error instanceof StripeError) return apiError(502, "billing_error", "Stripe couldn't start the checkout. Try again in a minute.");
    throw error;
  }
}

async function billingPortal(c: Ctx): Promise<Response> {
  const caller = await paidCaller(c);
  if (caller instanceof Response) return caller;
  if (!billingOn(c)) return billingUnavailable();
  const body = (await readJson(c)) ?? {};
  const person = account(c, caller.account);
  const billing = await person.billing();
  // ENG-753: an account with several subscriptions may have more than one Stripe customer (a
  // signed-out Checkout makes its own); `subscriptionId` opens the portal for that subscription's
  // customer, defaulting to the primary customer.
  let customer = billing.customerId;
  if (typeof body.subscriptionId === "string" && body.subscriptionId.length > 0) {
    const sub = (await person.listSubscriptions()).find((row) => row.subscriptionId === body.subscriptionId);
    if (sub === undefined) return apiError(404, "no_subscription", "No subscription with that id on this account.");
    customer = sub.customerId ?? customer;
  }
  if (!customer) return apiError(404, "no_billing_account", "There is nothing to manage yet: this account hasn't paid for a plan.");
  try {
    const session = await stripeRequest(c.fetch, c.config.stripe.secretKey!, "POST", "/v1/billing_portal/sessions", { customer, return_url: `${webOrigin(c)}/billing` });
    if (typeof session.url !== "string") return apiError(502, "billing_error", "Stripe couldn't open the billing portal. Try again in a minute.");
    return json({ url: session.url });
  } catch (error) {
    if (error instanceof StripeError) return apiError(502, "billing_error", "Stripe couldn't open the billing portal. Try again in a minute.");
    throw error;
  }
}

/** POST /web/billing/upgrade {plan, subscriptionId?}: one subscription moves up now, prorated and invoiced at once. ENG-753: `subscriptionId` picks it on an account with several; without it the primary is used when it can move to `plan`, else the single eligible subscription. */
async function billingUpgrade(c: Ctx): Promise<Response> {
  const caller = await paidCaller(c);
  if (caller instanceof Response) return caller;
  const body = (await readJson(c)) ?? {};
  if (!isPlanId(body.plan)) return apiError(400, "invalid_plan", 'Send {plan: "plus" | "max"}.');
  const plan = body.plan;
  const price = planPrice(c, plan);
  if (!billingOn(c) || !price) return billingUnavailable();
  const person = account(c, caller.account);
  const billing = await person.billing();
  const active = (await person.listSubscriptions()).filter((row) => (row.state === "active" || row.state === "past_due") && row.tier !== null);
  if (active.length === 0) return apiError(404, "no_subscription", "This account has no plan to upgrade. Pick one at dl.new.");
  const requested = typeof body.subscriptionId === "string" && body.subscriptionId.length > 0 ? body.subscriptionId : undefined;
  let target = requested !== undefined ? active.find((row) => row.subscriptionId === requested) : undefined;
  if (requested !== undefined && target === undefined) return apiError(404, "no_subscription", "No active subscription with that id on this account.");
  if (target === undefined) {
    const eligible = active.filter((row) => row.tier !== null && isUpgrade(row.tier, plan));
    if (eligible.length === 0) {
      const current = (active.find((row) => row.subscriptionId === billing.subscriptionId) ?? active[0]!).tier;
      if (current === null) return apiError(400, "not_an_upgrade", "That plan can't be upgraded. Pick one at dl.new/billing.");
      return apiError(400, "not_an_upgrade", `You're on ${PLANS[current].name}. To move to a smaller plan, use Manage billing.`);
    }
    target = eligible.find((row) => row.subscriptionId === billing.subscriptionId) ?? eligible[0]!;
    if (eligible.length > 1 && eligible[0]!.subscriptionId !== billing.subscriptionId) {
      return apiError(400, "subscription_required", "Send the subscriptionId of the plan to upgrade.", { subscriptions: eligible.map((row) => ({ subscriptionId: row.subscriptionId, plan: row.tier })) });
    }
  }
  const current = target.tier!;
  if (!isUpgrade(current, plan)) return apiError(400, "not_an_upgrade", `You're on ${PLANS[current].name}. To move to a smaller plan, use Manage billing.`);
  const key = c.config.stripe.secretKey!;
  const subscriptionId = target.subscriptionId;
  try {
    const subscription = await stripeRequest(c.fetch, key, "GET", `/v1/subscriptions/${subscriptionId}`);
    const itemId = idOf(subscription.items?.data?.[0]);
    if (!itemId) return apiError(502, "billing_error", "Stripe didn't return the subscription. Try again in a minute.");
    const updated = await stripeRequest(
      c.fetch,
      key,
      "POST",
      `/v1/subscriptions/${subscriptionId}`,
      { items: [{ id: itemId, price }], proration_behavior: "always_invoice", payment_behavior: "error_if_incomplete", metadata: { plan }, expand: ["latest_invoice"] },
      `upgrade-${subscriptionId}-${plan}-${Math.floor(c.now() / 60_000)}`,
    );
    // ENG-1130: raise the plan only when this upgrade's invoice actually collected money for the
    // new price. A $0 invoice (older pending proration credits netting the charge to nothing, or
    // a full discount/credit) must not grant the plan; it stays pending on the old tier, as a
    // portal upgrade does, until a paid invoice confirms it.
    const invoice = await planChangeInvoice(c, key, updated.latest_invoice);
    const paidCents = invoice !== undefined ? invoicePaidCents(invoice) : 0;
    const positivePrices = invoice !== undefined ? invoicePositivePrices(invoice) : [];
    if (!(paidCents > 0 && positivePrices.includes(price))) {
      // The subscription.updated and invoice.paid webhooks hold the upgrade as pending; the tier
      // rises once an invoice actually paid for the new price confirms it.
      console.error("billing: in-app upgrade invoice took no payment", { subscriptionId, plan, paidCents });
      return apiError(402, "upgrade_pending", "We couldn't confirm the payment for this upgrade yet. Your plan switches as soon as it goes through; nothing extra is charged until then.");
    }
    await person.setTier(plan, c.now(), subscriptionId);
    return json({ plan, status: "upgraded", amountDueUsd: paidCents / 100 });
  } catch (error) {
    if (error instanceof StripeError && (error.status === 402 || error.code === "card_declined")) return apiError(402, "payment_failed", "Your card was declined, so nothing changed. Update it in Manage billing and try again.");
    if (error instanceof StripeError) return apiError(502, "billing_error", "Stripe couldn't change the plan. Try again in a minute.");
    throw error;
  }
}

/** The invoice a subscription update just made: the expanded `latest_invoice`, else fetched by id. */
async function planChangeInvoice(c: Ctx, key: string, latest: unknown): Promise<Record<string, any> | undefined> {
  if (typeof latest === "object" && latest !== null) {
    const invoice = latest as Record<string, any>;
    if (Array.isArray(invoice.lines?.data)) return invoice;
    const id = idOf(invoice);
    if (!id) return undefined;
    try {
      return await stripeRequest(c.fetch, key, "GET", `/v1/invoices/${encodeURIComponent(id)}`);
    } catch {
      return undefined;
    }
  }
  const id = idOf(latest);
  if (!id) return undefined;
  try {
    return await stripeRequest(c.fetch, key, "GET", `/v1/invoices/${encodeURIComponent(id)}`);
  } catch {
    return undefined;
  }
}

/**
 * ENG-745: POST /web/billing/seats {seats: <new total>} or {delta: <+n|-n>} → {plan, seats,
 * seatsLabel, status, amountDueUsd}. Sets the subscription's quantity on Stripe, prorated: the
 * added seats are invoiced now at the remainder of the period and removed ones are credited for
 * the unused days (`always_invoice`). Starter, Plus and Max only; at least 1 seat. The billing
 * portal's cancel still cancels the single subscription.
 */
async function billingSeats(c: Ctx): Promise<Response> {
  const caller = await paidCaller(c);
  if (caller instanceof Response) return caller;
  if (!billingOn(c)) return billingUnavailable();
  const body = (await readJson(c)) ?? {};
  const person = account(c, caller.account);
  const billing = await person.billing();
  // ENG-753: target one subscription row. `subscriptionId` names it; without it the primary is
  // used when its plan sells teams, else the single teams-eligible subscription, else 400
  // subscription_required.
  const active = (await person.listSubscriptions()).filter((row) => (row.state === "active" || row.state === "past_due") && row.tier !== null);
  if (active.length === 0) return apiError(404, "no_subscription", "This account has no plan to change teams on. Pick one at dl.new.");
  const requested = typeof body.subscriptionId === "string" && body.subscriptionId.length > 0 ? body.subscriptionId : undefined;
  let target = requested !== undefined ? active.find((row) => row.subscriptionId === requested) : undefined;
  if (requested !== undefined && target === undefined) return apiError(404, "no_subscription", "No active subscription with that id on this account.");
  if (target === undefined) {
    const primary = active.find((row) => row.subscriptionId === billing.subscriptionId) ?? active[0]!;
    if (primary.tier !== null && planHasSeats(primary.tier)) target = primary;
    else {
      const eligible = active.filter((row) => row.tier !== null && planHasSeats(row.tier));
      if (eligible.length === 1) target = eligible[0]!;
      else if (eligible.length === 0) {
        const plan = primary.tier;
        return apiError(400, "seats_not_available", plan === null ? "This account has no plan with teams." : `${PLANS[plan].name} doesn't have teams. Teams are for Starter, Plus and Max.`);
      } else {
        return apiError(400, "subscription_required", "Send the subscriptionId of the plan to change teams on.", { subscriptions: eligible.map((row) => ({ subscriptionId: row.subscriptionId, plan: row.tier })) });
      }
    }
  }
  const current = target.tier;
  if (current === null) return apiError(404, "no_subscription", "This account has no plan to change teams on. Pick one at dl.new.");
  if (!planHasSeats(current)) return apiError(400, "seats_not_available", `${PLANS[current].name} doesn't have teams. Teams are for Starter, Plus and Max.`);
  const currentSeats = target.seats;
  const hasSeats = body.seats !== undefined && body.seats !== null;
  const hasDelta = body.delta !== undefined && body.delta !== null;
  if (hasSeats === hasDelta) return apiError(400, "invalid_request", "Send {seats: <new total>} or {delta: <±n>}.");
  let newSeats: number | undefined;
  if (hasSeats) {
    newSeats = parseSeatQuantity(body.seats);
  } else {
    const delta = typeof body.delta === "number" && Number.isSafeInteger(body.delta) ? body.delta : Number.NaN;
    if (Number.isSafeInteger(delta)) newSeats = parseSeatQuantity(currentSeats + delta);
  }
  if (newSeats === undefined) return apiError(400, "invalid_quantity", `Send a whole number of 1 to ${MAX_SEATS} teams.`);
  if (newSeats === currentSeats) {
    return json({ status: "unchanged", plan: current, seats: newSeats, seatsLabel: seatsLabel(newSeats, current), amountDueUsd: 0 });
  }
  try {
    const { amountDueUsd, creditUsd } = await updateSubscriptionQuantity(c.fetch, c.config.stripe.secretKey!, { subscriptionId: target.subscriptionId, quantity: newSeats, idempotencyKey: crypto.randomUUID() });
    await person.setSeats(newSeats, target.subscriptionId);
    return json({ status: "updated", plan: current, seats: newSeats, seatsLabel: seatsLabel(newSeats, current), amountDueUsd, ...(creditUsd !== null ? { creditUsd } : {}) });
  } catch (error) {
    if (error instanceof StripeError && (error.status === 402 || error.code === "card_declined")) return apiError(402, "payment_failed", "Your card was declined, so nothing changed. Update it in Manage billing and try again.");
    if (error instanceof StripeError) return apiError(502, "billing_error", "Stripe couldn't change the teams. Try again in a minute.");
    throw error;
  }
}

/**
 * POST /web/billing/refund-request {reason?}: recorded, and the owner is told. No page links to it
 * any more (no public refund promise); kept so a request from an old page still reaches the owner.
 */
async function refundRequest(c: Ctx): Promise<Response> {
  const caller = await paidCaller(c);
  if (caller instanceof Response) return caller;
  const body = (await readJson(c)) ?? {};
  const reason = typeof body.reason === "string" ? body.reason.trim().slice(0, 1000) || null : null;
  const billing = await account(c, caller.account).billing();
  if (!billing.subscriptionId || billing.tier === null) return apiError(404, "no_subscription", "This account has no plan to refund.");
  const { config } = await runtime(c);
  const hours = config.refundWindowHours;
  const withdrawal = withdrawalFrom(await directory(c).paidCheckoutBySubscription(billing.subscriptionId));
  const windowEnd = billing.firstPaidAt === null ? null : billing.firstPaidAt + hours * HOUR_MS;
  const deadline = withdrawal === null ? windowEnd : Math.max(windowEnd ?? 0, withdrawalDeadline(withdrawal));
  const reached = await limitsReached(c, caller.account, billing.tier, config);
  const block = billing.refundedAt !== null ? "already_refunded" : refundBlock({ firstPaidAt: billing.firstPaidAt, now: c.now(), hours, limitsReached: reached, withdrawalFrom: withdrawal });
  const eligible = block === undefined;
  const withdrawing = eligible && withdrawalOpen(withdrawal, c.now());
  const notEligible = block === undefined ? null : block === "already_refunded" ? "already refunded" : REFUND_BLOCK_TEXT[block];
  await directory(c).recordRefundRequest({ account: caller.account, reason, eligible, notEligible, now: c.now() });
  const id = accountIdOf(caller.account);
  const why = block === "limit_reached" ? `weekly limit reached (${reached.join(", ")})` : notEligible;
  await alert(c, [
    {
      subject: `dl.new: refund request from ${caller.email ?? id}${eligible ? "" : ` (not eligible: ${notEligible})`}`,
      text: `dl.new: ${caller.email ?? id} (${id}, ${PLANS[billing.tier].name}) asked for a refund.${reason ? `\nReason: ${reason}` : ""}\n${eligible ? `Eligible (${withdrawing ? `no withdrawal waiver at Checkout: inside the ${WITHDRAWAL_DAYS}-day withdrawal period, whatever was used` : `within ${refundWindowText(hours)}, no weekly limit reached`}): refund with POST /admin/paid/refund {"accountId": "${id}"}.` : `Not eligible: ${why}. Refund only with {"force": true}.`}`,
    },
  ]);
  return json({
    requested: true,
    eligible,
    /** Null when eligible; else "refund_not_eligible: weekly limit reached" and the like. */
    notEligible: notEligible === null ? null : `refund_not_eligible: ${notEligible}`,
    ...(block === "limit_reached" ? { limitsReached: reached } : {}),
    deadline: deadline === null ? null : new Date(deadline).toISOString(),
  });
}

/**
 * When the 14-day withdrawal period of a Checkout without the terms consent (its EU/UK withdrawal
 * waiver) started: its time; null when the waiver was accepted or the Checkout isn't known.
 */
function withdrawalFrom(row: PaidCheckoutRow | undefined): number | null {
  return row && row.terms_accepted_at === null ? row.paid_at : null;
}

/**
 * The names of the plan's models whose weekly meter is at 100% this week (counted tokens at or
 * over the limit, as plan-limits.ts refuses them): any one makes the first payment non-refundable.
 * A free trial's tokens are left out, as the plan meter leaves them out (plan-meter.ts).
 */
async function limitsReached(c: Ctx, accountNumber: number, plan: PlanId, config: PlanSettingsConfig & { cachedTokenWeight: number }): Promise<string[]> {
  const person = account(c, accountNumber);
  const [meters, state] = await Promise.all([person.meters(c.now()), person.planState(c.now(), [], config)]);
  const planCounted = (model: string) => {
    const row = meters.models.find((entry) => entry.model === model);
    const base = Math.max(0, (row?.counted ?? 0) - (row?.trialCounted ?? 0));
    // ENG-751 transition week: a Fast-only account's usage under the old Standard DeepSeek id
    // belongs to the Ultra Fast entry.
    if (model === ULTRAFAST_MODEL && standardPlanOf(state) === undefined) {
      const legacy = meters.models.find((entry) => entry.model === DEEPSEEK_MODEL);
      return base + Math.max(0, (legacy?.counted ?? 0) - (legacy?.trialCounted ?? 0));
    }
    return base;
  };
  // ENG-751/ENG-753: every grant's limits, each scaled by its own seats inside capacityLimits.
  return capacityLimits(state, config, state.extra, c.now())
    .filter((limit) => limit.countedTokens > 0 && planCounted(limit.model) >= limit.countedTokens)
    .map((limit) => limit.name);
}

// ─── cli-login ──────────────────────────────────────────────────────────────

/**
 * POST /v1/cli-login/start {tool?, deviceName?}: the CLI's half of a browser sign-in. `tool`: "dl"
 * for dl itself (the page names no agent), or the agent a per-agent command runs ("claude-code",
 * the default, "pi" …).
 */
async function cliStart(c: Ctx): Promise<Response> {
  const retry = await limited(c, `paid:cli:ip:${c.ipNet}`, PAID_LIMITS.cliStartIp);
  if (retry !== undefined) return rateLimited(retry);
  const body = (await readJson(c)) ?? {};
  const tool = body.tool === undefined ? "claude-code" : body.tool;
  if (typeof tool !== "string" || !TOOL.test(tool)) return apiError(400, "invalid_request", 'Send {tool?: "claude-code", deviceName?: "<host name>"}.');
  const deviceName = typeof body.deviceName === "string" && DEVICE_NAME.test(body.deviceName.trim()) ? body.deviceName.trim() : null;
  // ENG-706: a saved try key rides along to be claimed when the browser approves. Unknown or
  // stale keys are simply ignored at approval; an invalid shape is ignored here too (the login
  // still succeeds): the contract says a claim refusal never fails the sign-in.
  const tryKeyHash = typeof body.tryKey === "string" && body.tryKey.trim() !== "" ? await sha256Hex(body.tryKey.trim()) : null;
  // ENG-889: the install script's random id (install.sh → dl), so the funnel can join this sign-in
  // to the install and the account. A malformed one is ignored: the sign-in still works.
  const installId = cleanInstallId(body.installId) ?? null;
  // ENG-988: the first-party visitor id the install command carried (dl's DL_VISITOR_ID), for joining this sign-in to the visit.
  const visitorId = cleanVisitorId(body.visitorId) ?? null;
  const started = await auth(c).startCliLogin({ tool, deviceName, now: c.now(), tryKeyHash, installId, visitorId });
  // The first step a new install takes: `dl` (or an agent command) asking to sign in. No account
  // yet: it is known only when the browser approves, so this row has none; the install id joins it
  // to the install's install_finished row.
  await recordFunnel(c, { id: `cli:${started.userCode}`, at: c.now(), event: "cli_started", ...(installId ? { install: installId } : {}), ...(visitorId ? { visitor: visitorId } : {}), props: { tool } });
  return json({
    loginId: started.loginId,
    userCode: started.userCode,
    verificationUri: `${webOrigin(c)}/cli-login?code=${started.userCode}`,
    interval: CLI_LOGIN_INTERVAL_S,
    expiresIn: Math.round((started.expiresAt - c.now()) / 1000),
  });
}

/** POST /v1/cli-login/poll {loginId}: pending, or (once) the key. */
async function cliPoll(c: Ctx): Promise<Response> {
  const retry = await limited(c, `paid:clipoll:ip:${c.ipNet}`, PAID_LIMITS.cliPollIp);
  if (retry !== undefined) return rateLimited(retry);
  const body = (await readJson(c)) ?? {};
  if (typeof body.loginId !== "string" || !LOGIN_ID.test(body.loginId)) return apiError(400, "invalid_request", "Send {loginId}.");
  let polled;
  try {
    // A distinct RPC is the capability boundary: an old AuthObject fails before consuming
    // approval. Never call legacy poll as a fallback; it cannot recover a failed issuance.
    polled = await auth(c).claimCliLogin({ loginId: body.loginId, now: c.now() });
  } catch {
    return apiError(503, "login_upgrading", "Sign-in is temporarily unavailable while the service updates. Try again shortly.", { retryable: true });
  }
  switch (polled.status) {
    case "pending":
      return apiError(428, "authorization_pending", "Waiting for you to approve the sign-in in your browser.", { interval: CLI_LOGIN_INTERVAL_S });
    case "slow_down":
      return apiError(429, "slow_down", `Poll every ${CLI_LOGIN_INTERVAL_S} seconds.`, { interval: CLI_LOGIN_INTERVAL_S, retryable: true });
    case "denied":
      return apiError(403, "access_denied", "The sign-in was denied in the browser.");
    case "expired":
      return apiError(410, "expired_token", "This sign-in expired. Run the command again.");
  }
  if (!polled.claimId) return apiError(503, "login_upgrading", "Sign-in is temporarily unavailable while the service updates. Try again shortly.", { retryable: true });
  // One persisted issuer owns this approval. Retry only when we know no key was created;
  // an interrupted/ambiguous create must never recover an old secret or mint a second key.
  let retryIssuance = true;
  try {
    await flushTryCarries(c, polled.account);
    // Read response metadata before issuance, so a read outage cannot discard a new secret.
    const [plan, person, identities] = await Promise.all([
      account(c, polled.account).paidPlan(c.now()),
      directory(c).getPerson(polled.account),
      directory(c).identities(polled.account),
    ]);
    const apiBase = new URL(c.config.webApiUrl).origin;
    const github = identities.find((identity) => identity.kind === "github");
    const login = github ? (github.label ?? (github.subject === String(polled.account) ? (person?.login ?? null) : null)) : null;
    const toolName = polled.tool === "claude-code" ? "dl claude" : polled.tool === "dl" ? "dl" : `dl ${polled.tool}`;
    const base = `${toolName}${polled.deviceName ? ` on ${polled.deviceName}` : ""}`.slice(0, 56);
    const made = await makeApiKey(c, polled.account, base, "on dl.new/keys", undefined, { beforeCreate: () => { retryIssuance = false; } });
    if (made.status !== 201) {
      retryIssuance = true;
      return made;
    }
    const key = await made.json() as { id: string; key: string };
    return json({ key: key.key, keyId: key.id, accountId: accountIdOf(polled.account), plan, baseUrl: apiBase, anthropicBaseUrl: `${apiBase}/anthropic`, login, email: person?.email ?? null, ...(polled.tryClaim !== null ? { tryClaim: polled.tryClaim } : {}) });
  } finally {
    // A failed acknowledgement leaves the separate claim durable and cannot enable another issuer.
    // In particular, do not throw away a successfully issued key's only response for cleanup.
    await auth(c).finishCliLogin({ loginId: body.loginId, claimId: polled.claimId, retry: retryIssuance }).catch(() => console.error("CLI login completion failed"));
  }
}

async function cliView(c: Ctx, raw: string): Promise<Response> {
  const caller = await paidCaller(c);
  if (caller instanceof Response) return caller;
  const userCode = normalizeUserCode(raw);
  const found = userCode ? await auth(c).cliLogin(userCode, c.now()) : undefined;
  if (!found) return apiError(404, "cli_login_not_found", "That code is unknown or expired. Run the command again.");
  return json({ ...found, createdAt: new Date(found.createdAt).toISOString(), expiresAt: new Date(found.expiresAt).toISOString() });
}

/** POST /web/cli-login/:userCode/approve | deny. Approving needs a plan (or an account from before the launch). */
async function cliDecide(c: Ctx, raw: string, approve: boolean): Promise<Response> {
  const caller = await paidCaller(c);
  if (caller instanceof Response) return caller;
  const userCode = normalizeUserCode(raw);
  if (!userCode) return apiError(404, "cli_login_not_found", "That code is unknown or expired. Run the command again.");
  if (approve && isPaidAccountNumber(caller.account) && (await account(c, caller.account).paidPlan(c.now())) === null && !(await account(c, caller.account).trialAccess(c.now()))) {
    return apiError(403, "no_plan", "This account has no active plan. Pick one at dl.new.", { url: `${webOrigin(c)}/` });
  }
  const decided = await auth(c).decideCliLogin({ userCode, account: caller.account, approve, now: c.now() });
  if (decided === "missing" || decided === "expired") return apiError(404, "cli_login_not_found", "That code is unknown or expired. Run the command again.");
  if (decided === "decided") return apiError(409, "cli_login_decided", "This sign-in was already answered.");
  if (decided === "approved") {
    // ENG-889: the account joins the cli_started row and every install_finished row of the login's install id.
    await linkCliLoginInstall(c, caller.account, userCode);
    // ENG-706: the browser approved, so the account is known: claim the try key the CLI carried.
    // Never fails the login (a claim refusal is only a line in the poll's `tryClaim`).
    try {
      const outcome = await claimTryOnApprove(c, caller.account, userCode);
      if (outcome !== null) await auth(c).noteCliLoginTryClaim(userCode, outcome);
    } catch (error) {
      console.error("try key claim on approval failed", error instanceof Error ? error.name : "error");
      await auth(c).noteCliLoginTryClaim(userCode, "refused").catch(() => undefined);
    }
  }
  return json({ status: decided });
}

/**
 * ENG-889: writes the account onto the login's cli_started row and onto the install_finished rows
 * of the install id the CLI sent with the login start. Never fails the approval.
 */
async function linkCliLoginInstall(c: Ctx, accountNumber: number, userCode: string): Promise<void> {
  try {
    const visitorId = cleanVisitorId(await auth(c).cliLoginVisitor(userCode)) ?? null;
    await recordFunnel(c, { id: `cli:${userCode}`, at: c.now(), event: "cli_started", account: accountNumber, ...(visitorId ? { visitor: visitorId } : {}) });
    const installId = await auth(c).cliLoginInstall(userCode);
    if (installId !== null) await directory(c).linkInstall(installId, accountNumber);
  } catch (error) {
    console.error("cli login install link failed", error instanceof Error ? error.name : "error");
  }
}

/**
 * ENG-706: attaches the try key the login carried to the approving account, once. The account
 * takes the key's usage over into this week's meter (AccountObject.carryTryUsage), the key is
 * revoked and counted in the funnel, and the poll says "claimed". An inactive account (blocked or
 * suspended) leaves the key unclaimed: "refused", and the login still succeeds. Null when the
 * login carried no try key at all.
 */
async function claimTryOnApprove(c: Ctx, accountNumber: number, userCode: string): Promise<"claimed" | "refused" | null> {
  const keyHash = await auth(c).cliLoginTryKeyHash(userCode);
  if (keyHash === null) return null;
  const { config } = await runtime(c);
  const person = await directory(c).getPerson(accountNumber);
  const eligible = person !== undefined && person.status === "active";
  const claimed = await directory(c).claimTry({ keyHash, account: accountNumber, eligible, settings: trySettingsOf(config), cachedTokenWeight: config.cachedTokenWeight, now: c.now() });
  if (!claimed.claimed) return "refused";
  await flushTryCarries(c, accountNumber);
  return "claimed";
}

/**
 * ENG-706 follow-up (Ash, 16 Dec): moves every claimed try key's usage into the account's week,
 * once per key. Safe to call whenever the account is seen: a carry that failed after the claim
 * (the key is already marked claimed in the directory) stays listed with `carried_at` NULL and is
 * picked up by the next poll instead of being lost. Never throws.
 */
async function flushTryCarries(c: Ctx, accountNumber: number): Promise<void> {
  try {
    const dir = directory(c);
    for (const carry of await dir.pendingTryCarries(accountNumber)) {
      await account(c, accountNumber).carryTryUsage({ keyId: carry.id, counted: carry.counted, prompt: carry.prompt, cached: carry.cached, output: carry.output, now: c.now() });
      await dir.markTryCarried(carry.id, c.now());
    }
  } catch (error) {
    console.error("try key carry failed", error instanceof Error ? error.name : "error");
  }
}

// ─── Usage ──────────────────────────────────────────────────────────────────

/** A request row's client as the usage page names it. */
function toolOf(row: UsageRow & { via_key?: number }): string {
  if (row.harness?.startsWith("tool:")) return row.harness.slice(5) || "other";
  if (row.harness) return row.harness;
  return "autopilot";
}

/** A meter's client ("tool:cursor") as the usage page names it ("cursor"). */
function meterTool(tool: string): string {
  return tool.startsWith("tool:") ? tool.slice(5) || "other" : tool || "other";
}

function tokensOf(row: UsageRow, weight: number) {
  const cached = Math.max(0, row.cached_tokens);
  const fresh = Math.max(0, row.prompt_tokens - cached);
  const output = Math.max(0, row.completion_tokens);
  return { cached, fresh, output, real: cached + fresh + output, counted: Math.round(cached * weight + fresh + output) };
}

function share(part: number, whole: number): number {
  return whole > 0 ? Math.round((part / whole) * 1000) / 1000 : 0;
}

/**
 * GET /web/usage?week=YYYY-MM-DD: the week's usage from the account's per-model meters (part B's
 * `planUsageFor`, plan-meter.ts: this week and the four before it), with each plan model's bar
 * (`limit`, as `/web/account` `limits[]`). The request log feeds only the live box. Every
 * account's settled requests are metered (AccountObject.settle), plan or not: free tier, admins
 * and legacy dl Pro see their usage without bars. Meters start with the paid-plans release.
 */
async function usage(c: Ctx): Promise<Response> {
  const caller = await paidCaller(c);
  if (caller instanceof Response) return caller;
  const { config } = await runtime(c);
  const raw = c.url.searchParams.get("week");
  const now = c.now();
  let start = weekStart(now);
  if (raw !== null) {
    const parsed = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? Date.parse(`${raw}T00:00:00.000Z`) : Number.NaN;
    if (!Number.isFinite(parsed) || weekStart(parsed) !== parsed || parsed > now) return apiError(400, "invalid_week", "Send ?week= as a Monday (YYYY-MM-DD).");
    start = parsed;
  }
  if (start < weekStart(now - METER_KEEP_DAYS * DAY_MS) + WEEK_MS) return apiError(400, "week_unavailable", `Usage is kept for this week and the ${Math.floor(METER_KEEP_DAYS / 7)} before it.`);
  const end = weekEnd(start);
  const at = Math.min(now, end - 1);
  const weight = config.cachedTokenWeight;
  const view = await planUsageFor(c, caller.account, at);
  // The bars are this week's only: a past week's usage isn't held to today's limits.
  const thisWeek = start === weekStart(now);
  const accountNow = thisWeek ? await planAccountFor(c, caller.account) : null;
  const bars = accountNow?.limits ?? null;
  // ENG-514: uncapped only while the account guard AND the coordinator (activated, inside the
  // window, not tripped) both say so. The coordinator is asked only when the flag is on and the
  // week is the current one; a past week keeps its history and never calls it.
  const testApplies = thisWeek && config.deepseekUncappedTest === true && accountNow !== null && (accountNow.state.tier === "plus" || accountNow.state.tier === "max");
  const coordinator = testApplies ? await stopLossState(c.env, now) : undefined;
  const testNow =
    testApplies && accountNow
      ? deepseekTestEffective({
          plan: accountNow.state.tier as "plus" | "max",
          on: true,
          latchGuardUsd: accountNow.state.deepseekTestLatchGuardUsd ?? 0,
          spendUsd: accountNow.state.deepseekTestSpendUsd ?? 0,
          now,
          coordinator,
        })
      : undefined;
  const uncapped = testNow?.uncapped === true;
  const t = view.totals;
  const prompt = t.cachedInput + t.freshInput;
  return json({
    week: { start: new Date(start).toISOString(), resetsAt: new Date(end).toISOString() },
    plan: view.plan,
    plansEnforced: view.plansEnforced,
    totals: {
      requests: t.requests,
      realTokens: t.realTokens,
      countedTokens: t.countedTokens,
      cachedInput: t.cachedInput,
      cachedCountedAs: Math.round(t.cachedInput * weight),
      freshInput: t.freshInput,
      output: t.output,
      cachingShare: share(t.cachedInput, prompt),
      realToCounted: t.realTokens > 0 ? Math.round((t.countedTokens / t.realTokens) * 10_000) / 10_000 : null,
      failovers: t.failovers,
    },
    models: view.models
      // ENG-514: keep the uncapped DeepSeek row (it carries usage numbers and its normal limit).
      .filter((model) => model.requests > 0 || model.realLimit !== null || (uncapped && model.model === DEEPSEEK_MODEL))
      .map((model) => ({
        model: model.model,
        name: model.name,
        requests: model.requests,
        cachedInput: model.cachedInput,
        freshInput: model.freshInput,
        output: model.output,
        realTokens: model.realTokens,
        countedTokens: model.countedUsed,
        cachingShare: share(model.cachedInput, model.cachedInput + model.freshInput),
        failovers: model.failovers,
        limit: bars?.find((bar) => bar.model === model.model) ?? null,
      })),
    days: view.days.map((day) => ({ day: day.date, countedTokens: day.counted, realTokens: day.real })),
    tools: view.tools.map((tool) => ({ tool: meterTool(tool.tool), requests: tool.requests, realTokens: tool.real, countedTokens: tool.counted })).sort((a, b) => b.countedTokens - a.countedTokens),
    trial: trialView(accountNow ? accountNow.state.trial : (await planAccountFor(c, caller.account)).state.trial, config, now),
    // The Free plan's week (free-plan.ts): used of the weekly cap, the upgrade line; null when not on Free.
    freePlan: await freePlanUsage(c, caller.account, thisWeek),
    // ENG-882: shared weekly budget for this week only; null on a past week.
    budget: thisWeek ? view.budget : null,
    gpt6Bonus: thisWeek && view.bonus.enabled && view.bonus.granted ? { usdPerWeek: view.bonus.weeklyUsd, usedUsd: view.bonus.spentUsd, leftUsd: view.bonus.leftUsd, label: view.bonus.label, line: view.bonus.line } : null,
    // ENG-514: the current week's effective DeepSeek cap state while the test has this account
    // uncapped, else null. A past week never reports it (its usage was held to the caps of its day).
    deepseekCapState: deepseekCapStateView(testNow, now),
    cachedTokenWeight: weight,
  });
}

function ordinal(n: number): string {
  const tens = n % 100;
  const suffix = tens >= 11 && tens <= 13 ? "th" : n % 10 === 1 ? "st" : n % 10 === 2 ? "nd" : n % 10 === 3 ? "rd" : "th";
  return `${n}${suffix}`;
}

/** GET /web/usage/live?after=<id>: the connect page's box, polled every 2 seconds. */
async function usageLive(c: Ctx): Promise<Response> {
  const caller = await paidCaller(c);
  if (caller instanceof Response) return caller;
  const retry = await limited(c, `paid:live:${caller.account}`, PAID_LIMITS.livePerson);
  if (retry !== undefined) return rateLimited(retry);
  const rawAfter = c.url.searchParams.get("after");
  const after = rawAfter === null ? 0 : Number(rawAfter);
  if (!Number.isSafeInteger(after) || after < 0) return apiError(400, "invalid_request", "Send ?after= as the cursor from the last answer.");
  const { config } = await runtime(c);
  const weight = config.cachedTokenWeight;
  const { rows, first } = await directory(c).liveRows(caller.account, after, LIVE_ROWS);
  const requests = rows.map((row) => {
    const tokens = tokensOf(row, weight);
    return {
      id: row.id,
      at: new Date(row.at).toISOString(),
      model: row.model,
      tool: toolOf(row),
      cachedInput: tokens.cached,
      freshInput: tokens.fresh,
      output: tokens.output,
      countedTokens: tokens.counted,
      latencyMs: row.latency_ms,
      status: row.status,
    };
  });
  // "The 2nd request reused cached context, so 18,204 tokens counted as 364.": the first cached one shown.
  let line: string | null = null;
  const ascending = [...rows].reverse();
  const cachedRow = ascending.find((row) => row.cached_tokens > 0);
  if (cachedRow && first) {
    const position = ascending.findIndex((row) => row.id === first.id);
    const index = position >= 0 ? ascending.indexOf(cachedRow) - position + 1 : undefined;
    const cached = cachedRow.cached_tokens;
    line = `${index !== undefined && index > 0 ? `The ${ordinal(index)} request` : "A request"} reused cached context, so ${cached.toLocaleString("en-US")} tokens counted as ${Math.round(cached * weight).toLocaleString("en-US")}.`;
  }
  return json({ connected: first !== undefined, firstRequestAt: first ? new Date(first.at).toISOString() : null, cursor: rows[0]?.id ?? after, requests, line });
}

/**
 * POST /web/invite/shown (ENG-479, ENG-699): the /usage or /invite page says it showed the invite
 * line. Body {surface:"invite"} for the /invite page; no body (or anything else) is "usage".
 * Logged, never fails the page.
 */
async function inviteShownEvent(c: Ctx): Promise<Response> {
  const caller = await paidCaller(c);
  if (caller instanceof Response) return caller;
  const body = await readJson(c);
  const surface = body?.surface === "invite" ? "invite" : "usage";
  try {
    await directory(c).funnelEvent({ id: `invite:${surface}:${caller.account}:${crypto.randomUUID()}`, at: c.now(), event: "invite_shown", account: caller.account, props: { surface } });
  } catch {
    // Best effort: a lost row never stops the page.
  }
  return json({ ok: true });
}

// ─── Admin ──────────────────────────────────────────────────────────────────

function checkoutAdminView(row: PaidCheckoutRow, now: number) {
  return {
    sessionId: row.session_id,
    plan: row.plan,
    email: row.email,
    customerId: row.customer_id,
    subscriptionId: row.subscription_id,
    amountCents: row.amount_cents,
    paidAt: new Date(row.paid_at).toISOString(),
    claimedBy: row.claimed_by === null ? null : accountIdOf(row.claimed_by),
    claimedAt: row.claimed_at === null ? null : new Date(row.claimed_at).toISOString(),
    claimEmailSentAt: row.claim_email_sent_at === null ? null : new Date(row.claim_email_sent_at).toISOString(),
    claimEmailFailedAt: row.claim_email_failed_at === null ? null : new Date(row.claim_email_failed_at).toISOString(),
    termsAcceptedAt: row.terms_accepted_at === null ? null : new Date(row.terms_accepted_at).toISOString(),
    // ENG-745: the seat quantity bought (1 for a single membership).
    seats: Math.max(1, row.seats ?? 1),
    // The launch offer: the coupon on this Checkout (null: full price), what it took off, and its percent.
    trial: row.trial === 1 ? { promoEligible: row.promo_eligible } : null,
    promo: row.promo_coupon === null ? null : { coupon: row.promo_coupon, discountCents: row.discount_cents, percentOff: row.promo_percent_off },
    expired: row.claimed_by === null && !claimable(row, now, CLAIM_DAYS),
  };
}

/** GET /admin/paid/reconcile: every paid plan Checkout in Stripe against paid_checkouts (read-only). */
async function paidReconcile(c: Ctx): Promise<Response> {
  if (!billingOn(c)) return billingUnavailable();
  const sessions: StripePaidCheckout[] = [];
  let startingAfter: string | undefined;
  try {
    for (let page = 0; page < 20; page++) {
      const query: Record<string, unknown> = { limit: 100, "created[gte]": Math.floor(RECONCILE_SINCE_MS / 1000) };
      if (startingAfter) query.starting_after = startingAfter;
      const listing = await stripeRequest(c.fetch, c.config.stripe.secretKey!, "GET", "/v1/checkout/sessions", query);
      const data = Array.isArray(listing.data) ? (listing.data as Record<string, any>[]) : [];
      for (const session of data) {
        const paid = stripePaidCheckout(session);
        if (paid) sessions.push(paid);
      }
      const last = data[data.length - 1];
      if (listing.has_more !== true || typeof last?.id !== "string" || last.id === startingAfter) break;
      startingAfter = last.id;
    }
  } catch (error) {
    if (error instanceof StripeError) return apiError(502, "billing_error", `Stripe didn't answer: ${error.message}`);
    throw error;
  }
  return json(reconcilePayments(await directory(c).paidCheckouts("all"), sessions));
}

/** One row of GET /admin/paid/subscriptions: money in dollars, no customer details. */
interface SubscriptionAdminRow {
  accountId: string | null;
  plan: string | null;
  status: string;
  listPriceUsd: number;
  amountThisPeriodUsd: number;
  nextAmountUsd: number;
  discountPercent: number | null;
  currentPeriodEnd: string | null;
  createdAt: string | null;
}

/** The start of the current calendar month, UTC, in Unix ms. */
function startOfMonthUtc(now: number): number {
  const date = new Date(now);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1);
}

function roundUsd(value: number): number {
  return Math.round(value * 100) / 100;
}

/** A coupon's percent off, fetched once per id (a subscription's discount may be only an id). Null when it can't be read. */
async function couponPercentOff(c: Ctx, key: string, couponId: string, cache: Map<string, number | null>): Promise<number | null> {
  if (cache.has(couponId)) return cache.get(couponId)!;
  try {
    const coupon = await stripeRequest(c.fetch, key, "GET", `/v1/coupons/${encodeURIComponent(couponId)}`);
    const percent = typeof coupon.percent_off === "number" ? coupon.percent_off : 0;
    cache.set(couponId, percent);
    return percent;
  } catch (error) {
    // ENG-638: a restricted key without coupon_read must not 502 the whole list; the row shows
    // its discount as unknown (null) and the rest of the money view still loads.
    if (error instanceof StripeError) {
      cache.set(couponId, null);
      return null;
    }
    throw error;
  }
}

/** A discount's percent off: the coupon embedded, or fetched by id. Undefined: no coupon; null: coupon unreadable. */
async function discountPercentOff(c: Ctx, key: string, discount: unknown, cache: Map<string, number | null>): Promise<number | null | undefined> {
  if (typeof discount === "string") return couponPercentOff(c, key, discount, cache);
  if (!discount || typeof discount !== "object") return undefined;
  const record = discount as Record<string, any>;
  if (typeof record.percent_off === "number") return record.percent_off;
  const coupon = record.coupon ?? record.source?.coupon ?? record.discount?.coupon;
  if (coupon && typeof coupon === "object") {
    if (typeof coupon.percent_off === "number") return coupon.percent_off;
    const id = idOf(coupon);
    return id ? couponPercentOff(c, key, id, cache) : undefined;
  }
  const id = idOf(coupon);
  return id ? couponPercentOff(c, key, id, cache) : undefined;
}

/** The subscription's active discount percent, from `discount` and the newer `discounts` array. Null: a discount exists but couldn't be read. */
async function subscriptionDiscountPercent(c: Ctx, key: string, subscription: Record<string, any>, cache: Map<string, number | null>): Promise<number | null | undefined> {
  const candidates: unknown[] = [];
  if (subscription.discount) candidates.push(subscription.discount);
  if (Array.isArray(subscription.discounts)) candidates.push(...subscription.discounts);
  let unknown = false;
  for (const candidate of candidates) {
    const percent = await discountPercentOff(c, key, candidate, cache);
    if (percent === null) unknown = true;
    else if (percent !== undefined && percent > 0) return percent;
  }
  return unknown ? null : undefined;
}

/** The latest invoice, expanded or fetched by id. */
async function latestInvoice(c: Ctx, key: string, subscription: Record<string, any>): Promise<Record<string, any> | undefined> {
  const latest = subscription.latest_invoice;
  if (!latest) return undefined;
  if (typeof latest === "object") return latest as Record<string, any>;
  if (typeof latest === "string") return stripeRequest(c.fetch, key, "GET", `/v1/invoices/${encodeURIComponent(latest)}`);
  return undefined;
}

/** One admin row for a subscription, or undefined when it has no items or isn't active/trialing/past_due. */
async function subscriptionAdminRow(c: Ctx, key: string, prices: Partial<Record<PlanId, string>>, subscription: Record<string, any>, couponCache: Map<string, number>): Promise<SubscriptionAdminRow | undefined> {
  const status = subscription.status;
  if (status !== "active" && status !== "trialing" && status !== "past_due") return undefined;
  const items = Array.isArray(subscription.items?.data) ? (subscription.items.data as Record<string, any>[]) : [];
  const item = items[0];
  if (!item) return undefined;
  const price = (item.price ?? {}) as Record<string, any>;
  const unitAmount = typeof price.unit_amount === "number" ? price.unit_amount : 0;
  const quantity = typeof item.quantity === "number" ? item.quantity : 1;
  let listPriceUsd = (unitAmount * quantity) / 100;
  if (price.recurring?.interval === "year") listPriceUsd /= 12;
  listPriceUsd = roundUsd(listPriceUsd);

  const planId = planOfPrice(prices, idOf(price));
  const plan = planId
    ? planName(planId)
    : typeof subscription.metadata?.plan === "string"
      ? subscription.metadata.plan
      : typeof price.nickname === "string"
        ? price.nickname
        : typeof price.lookup_key === "string"
          ? price.lookup_key
          : null;

  const invoice = await latestInvoice(c, key, subscription);
  const amountThisPeriodUsd = invoice && invoice.status === "paid" && typeof invoice.amount_paid === "number" ? roundUsd(invoice.amount_paid / 100) : 0;

  const activeDiscount = await subscriptionDiscountPercent(c, key, subscription, couponCache);
  const invoiceDiscount = invoice ? invoiceDiscountPercent(invoice) : 0;
  const discountPercent = activeDiscount === null ? (invoiceDiscount > 0 ? invoiceDiscount : null) : (activeDiscount ?? invoiceDiscount);
  // A duration:"once" coupon is consumed by the first invoice: only a discount still on the
  // subscription lowers the next invoice. When the coupon couldn't be read (null), next month's
  // amount stays at list price rather than guessing.
  const nextAmountUsd = typeof activeDiscount === "number" && activeDiscount > 0 ? roundUsd(listPriceUsd * (1 - activeDiscount / 100)) : listPriceUsd;

  const end = periodEnd(subscription);
  return {
    accountId: typeof subscription.metadata?.account_id === "string" ? subscription.metadata.account_id : null,
    plan,
    status,
    listPriceUsd,
    amountThisPeriodUsd,
    nextAmountUsd,
    discountPercent,
    currentPeriodEnd: end === null ? null : new Date(end).toISOString(),
    createdAt: typeof subscription.created === "number" ? new Date(subscription.created * 1000).toISOString() : null,
  };
}

/** Paid invoices this month minus refunds since the same instant, in dollars. */
async function collectedThisMonth(c: Ctx, key: string, sinceMs: number): Promise<number> {
  const since = Math.floor(sinceMs / 1000);
  let paidCents = 0;
  let startingAfter: string | undefined;
  for (let page = 0; page < 20; page++) {
    const query: Record<string, unknown> = { status: "paid", limit: 100, "created[gte]": since };
    if (startingAfter) query.starting_after = startingAfter;
    const listing = await stripeRequest(c.fetch, key, "GET", "/v1/invoices", query);
    const data = Array.isArray(listing.data) ? (listing.data as Record<string, any>[]) : [];
    for (const invoice of data) {
      if (invoice.status === "paid" && typeof invoice.amount_paid === "number") paidCents += invoice.amount_paid;
    }
    const last = data[data.length - 1];
    if (listing.has_more !== true || typeof last?.id !== "string" || last.id === startingAfter) break;
    startingAfter = last.id;
  }
  let refundCents = 0;
  startingAfter = undefined;
  for (let page = 0; page < 20; page++) {
    const query: Record<string, unknown> = { limit: 100, "created[gte]": since };
    if (startingAfter) query.starting_after = startingAfter;
    const listing = await stripeRequest(c.fetch, key, "GET", "/v1/refunds", query);
    const data = Array.isArray(listing.data) ? (listing.data as Record<string, any>[]) : [];
    for (const refund of data) {
      if (typeof refund.amount === "number") refundCents += refund.amount;
    }
    const last = data[data.length - 1];
    if (listing.has_more !== true || typeof last?.id !== "string" || last.id === startingAfter) break;
    startingAfter = last.id;
  }
  return (paidCents - refundCents) / 100;
}

/** GET /admin/paid/subscriptions: every active, trialing or past-due subscription in Stripe (read-only). */
async function paidSubscriptions(c: Ctx): Promise<Response> {
  if (!billingOn(c)) return billingUnavailable();
  const key = c.config.stripe.secretKey!;
  const prices = c.config.stripe.prices ?? {};
  const couponCache = new Map<string, number>();
  try {
    const rows: SubscriptionAdminRow[] = [];
    let startingAfter: string | undefined;
    for (let page = 0; page < 20; page++) {
      const query: Record<string, unknown> = { status: "all", limit: 100 };
      if (startingAfter) query.starting_after = startingAfter;
      const listing = await stripeRequest(c.fetch, key, "GET", "/v1/subscriptions", query);
      const data = Array.isArray(listing.data) ? (listing.data as Record<string, any>[]) : [];
      for (const subscription of data) {
        const row = await subscriptionAdminRow(c, key, prices, subscription, couponCache);
        if (row) rows.push(row);
      }
      const last = data[data.length - 1];
      if (listing.has_more !== true || typeof last?.id !== "string" || last.id === startingAfter) break;
      startingAfter = last.id;
    }
    const collected = await collectedThisMonth(c, key, startOfMonthUtc(c.now()));
    return json({
      subscriptions: rows,
      totals: {
        mrrListUsd: roundUsd(rows.reduce((sum, row) => sum + row.listPriceUsd, 0)),
        collectedThisMonthUsd: roundUsd(collected),
        nextMonthUsd: roundUsd(rows.reduce((sum, row) => sum + row.nextAmountUsd, 0)),
      },
    });
  } catch (error) {
    if (error instanceof StripeError) return apiError(502, "billing_error", `Stripe didn't answer: ${error.message}`);
    throw error;
  }
}

/** /admin/paid/*: unclaimed payments, refunds and refund requests. The caller is an admin already. */
export async function paidAdmin(c: Ctx, rest: string, method: string): Promise<Response> {
  if (method === "GET" && rest === "checkouts") {
    const status = c.url.searchParams.get("status") ?? "unclaimed";
    if (status !== "unclaimed" && status !== "claimed" && status !== "all") return apiError(400, "invalid_request", "Use ?status=unclaimed|claimed|all.");
    return json({ checkouts: (await directory(c).paidCheckouts(status)).map((row) => checkoutAdminView(row, c.now())) });
  }
  if (method === "GET" && rest === "reconcile") return paidReconcile(c);
  // ENG-1135: who is blocked from starting a signed-out Checkout (read-only).
  if (method === "GET" && rest === "checkout-blocklist") return json(blocklistView(await directory(c).checkoutBlocks(c.now()), c.now()));
  // ENG-1135: subscriptions held for payment review at their first paid invoice.
  if (method === "GET" && rest === "payment-review") return json({ holds: await paymentReviewAdmin(c, c.url.searchParams.get("held") !== "0") });
  if (method === "POST" && rest === "payment-review/release") {
    // POST /admin/payment-review/release?subscription=sub_… or {subscription} in the JSON body.
    const body = (await readJson(c)) as { subscription?: unknown } | undefined;
    const fromBody = typeof body?.subscription === "string" ? body.subscription : "";
    const subscription = (c.url.searchParams.get("subscription") ?? fromBody).trim();
    if (!/^sub_[A-Za-z0-9]{1,64}$/.test(subscription)) return apiError(400, "invalid_request", "Use ?subscription=sub_… to name the subscription.");
    const result = await releaseReviewHold(c, subscription);
    if (!result.released) {
      if (result.error) return apiError(409, "release_failed", result.error);
      return apiError(404, "not_found", "No held subscription with that id.");
    }
    return json({ released: true, subscriptionId: result.subscriptionId });
  }
  if (method === "GET" && rest === "subscriptions") return paidSubscriptions(c);
  if (method === "GET" && rest === "refund-requests") {
    return json({
      requests: (await directory(c).refundRequests()).map((row) => ({
        accountId: accountIdOf(row.account),
        email: row.email,
        reason: row.reason,
        at: new Date(row.at).toISOString(),
        eligible: row.eligible === 1,
        notEligible: row.not_eligible === null ? null : `refund_not_eligible: ${row.not_eligible}`,
        refundedAt: row.refunded_at === null ? null : new Date(row.refunded_at).toISOString(),
      })),
    });
  }
  if (method === "POST" && rest === "refund") return adminRefund(c);
  // ENG-1236: cancel one subscription now, with no refund.
  if (method === "POST" && rest === "cancel") return adminCancel(c);
  // ENG-1213: early-fraud-warning auto-refund sweep. GET is a dry run (lists what it would do and
  // writes nothing; admin GETs are auto-allowed reads); POST runs the real sweep (moves money).
  if (method === "GET" && rest === "efw-sweep") return (await import("./efw-refund.js")).efwSweepAdmin(c, true);
  if (method === "POST" && rest === "efw-sweep") return (await import("./efw-refund.js")).efwSweepAdmin(c, false);
  // The free trials (trials.ts): both budgets (spent, projected, fully claimed) and the latest trials.
  if (method === "GET" && rest === "trials") {
    const { config } = await runtime(c);
    return json(await directory(c).trialsAdmin(config, c.now()));
  }
  return apiError(404, "not_found", `${method} /admin/paid/${rest} isn't a route.`);
}

/** A Stripe time (Unix seconds) as Unix ms; undefined for null, absent or not a number. */
function stripeTimeMs(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value * 1000 : undefined;
}

/**
 * POST /admin/cancel-emails {sinceDays?: 1, dryRun?: true, excludeCustomerIds?: ["cus_..."]}:
 * the cancellation follow-up (cancel_why) for the cancellations the webhook missed. For every
 * subscription set to cancel or ended since sinceDays it maps the customer to an account and
 * takes the same send path as the webhook, so the claim and dedupe (one per subscription id)
 * are shared and nobody gets it twice. Skipped: a trial that never paid, an excluded customer,
 * an unknown or inactive account, no email, a stop, an admin, an account with a renewing
 * subscription now (a cancellation that was undone, or a new plan after it), and one already
 * emailed. Also skipped (ENG-1295): a refund/fraud/admin cancellation, logged with a skip
 * reason on a live run. Sends nothing on a dry run, which is the default. Counts only: the
 * response and the log never carry an account id, an address or a name.
 */
export async function adminCancelEmails(c: Ctx, method: string, config: FreeConfig): Promise<Response> {
  if (method !== "POST") return apiError(405, "method_not_allowed", "POST /admin/cancel-emails only.");
  if (!billingOn(c)) return billingUnavailable();
  const body = ((await readJson(c)) ?? {}) as Record<string, unknown>;
  if (body.dryRun !== undefined && typeof body.dryRun !== "boolean") return apiError(400, "invalid_request", "dryRun must be true or false.");
  const sinceDays = typeof body.sinceDays === "number" && Number.isFinite(body.sinceDays) && body.sinceDays >= 0 ? Math.min(body.sinceDays, 30) : 1;
  const dryRun = body.dryRun !== false;
  const excluded = new Set(Array.isArray(body.excludeCustomerIds) ? body.excludeCustomerIds.filter((id): id is string => typeof id === "string") : []);
  const since = c.now() - sinceDays * DAY_MS;
  const key = c.config.stripe.secretKey!;
  const prices = c.config.stripe.prices ?? {};
  const dir = directory(c);
  const skipped = { trial: 0, excluded: 0, noAccount: 0, notActive: 0, noEmail: 0, stopped: 0, admin: 0, renewed: 0, alreadySent: 0, notUserRequested: 0 };
  let considered = 0;
  let sent = 0;
  let wouldSend = 0;
  let failed = 0;
  try {
    let startingAfter: string | undefined;
    for (let page = 0; page < 50; page++) {
      const query: Record<string, unknown> = { status: "all", limit: 100 };
      if (startingAfter) query.starting_after = startingAfter;
      const listing = await stripeRequest(c.fetch, key, "GET", "/v1/subscriptions", query);
      const data = Array.isArray(listing.data) ? (listing.data as Record<string, any>[]) : [];
      for (const subscription of data) {
        const id = idOf(subscription);
        const canceled = subscription.status === "canceled" || subscription.cancel_at_period_end === true || typeof subscription.cancel_at === "number";
        // When Stripe says it was cancelled: the event that dated the cancel, not a period end.
        const canceledAt = stripeTimeMs(subscription.canceled_at) ?? stripeTimeMs(subscription.ended_at);
        if (id === undefined || !canceled || canceledAt === undefined || canceledAt < since) continue;
        considered += 1;
        if (trialNeverPaid(subscription)) {
          skipped.trial += 1;
          continue;
        }
        const customerId = idOf(subscription.customer);
        if (customerId === undefined) {
          skipped.noAccount += 1;
          continue;
        }
        if (excluded.has(customerId)) {
          skipped.excluded += 1;
          continue;
        }
        const owner = await dir.customerOwner(customerId);
        if (owner === undefined) {
          skipped.noAccount += 1;
          continue;
        }
        const facts = await dir.personEmailFacts(owner);
        if (!facts || facts.status !== "active") {
          skipped.notActive += 1;
          continue;
        }
        if (!facts.hasEmail) {
          skipped.noEmail += 1;
          continue;
        }
        if (facts.stopped) {
          skipped.stopped += 1;
          continue;
        }
        if (facts.admittedVia === "admin" || config.adminGithubIds.has(owner)) {
          skipped.admin += 1;
          continue;
        }
        // A renewal now running means the account has another active subscription besides the one
        // being cancelled here: it resubscribed, or moved plans (ENG-753: any active row with a
        // different id counts). The same subscription is never "renewing" in this list: Stripe
        // dates a scheduled cancellation in `cancel_at` and keeps `cancel_at_period_end` false in
        // this API version, so its own row reads renewing.
        const subs = await account(c, owner).listSubscriptions();
        const otherActive = subs.some((sub) => (sub.state === "active" || sub.state === "past_due") && sub.tier !== null && sub.subscriptionId !== id);
        if (otherActive) {
          skipped.renewed += 1;
          continue;
        }
        if (await dir.userEmailClaimed(owner, "cancel_why", id)) {
          skipped.alreadySent += 1;
          continue;
        }
        const cancelSkip = await cancelWhySkipReason(c, subscription);
        if (cancelSkip) {
          skipped.notUserRequested += 1;
          if (!dryRun) await logCancelWhySkip(c, owner, id, cancelSkip);
          continue;
        }
        if (dryRun) {
          wouldSend += 1;
          continue;
        }
        const tier = planOfPrice(prices, subscriptionPrice(subscription));
        const outcome = await userEmail(c, config, "cancel_why", owner, id, { cancelWhy: { planline: cancelPlanLine(tier) } });
        if (outcome === "sent") sent += 1;
        else if (outcome === "failed") failed += 1;
        else skipped.alreadySent += 1;
      }
      const last = data[data.length - 1];
      if (listing.has_more !== true || typeof last?.id !== "string" || last.id === startingAfter) break;
      startingAfter = last.id;
    }
  } catch (error) {
    if (error instanceof StripeError) return apiError(502, "billing_error", `Stripe didn't answer: ${error.message}`);
    throw error;
  }
  console.log(`cancel emails backfill (${dryRun ? "dry run" : "live"}): ${considered} considered, ${sent} sent, ${failed} failed, ${wouldSend} would send`);
  return json({ sinceDays, dryRun, considered, sent, wouldSend, failed, skipped });
}

/**
 * POST /admin/paid/refund {accountId | sessionId, subscriptionId?, force?}: the subscription's
 * first payment back in full, and that subscription cancelled now. ENG-753: `subscriptionId`
 * picks one of the account's subscriptions (default the primary); the account-level refunded mark
 * is written only once no other active/past_due subscription remains.
 */
async function adminRefund(c: Ctx): Promise<Response> {
  if (!billingOn(c)) return billingUnavailable();
  const body = (await readJson(c)) ?? {};
  const force = body.force === true;
  const dir = directory(c);
  let accountNumber = parseAccountId(body.accountId);
  let row: PaidCheckoutRow | undefined;
  if (accountNumber === undefined) {
    row = typeof body.sessionId === "string" ? await dir.paidCheckout(body.sessionId) : undefined;
    if (!row) return apiError(404, "no_subscription", "Send {accountId} or the {sessionId} of a recorded payment.");
    accountNumber = row.claimed_by ?? undefined;
  }
  const key = c.config.stripe.secretKey!;
  const person = accountNumber === undefined ? undefined : account(c, accountNumber);
  const billing = person ? await person.billing() : undefined;
  if (billing?.refundedAt) return apiError(409, "already_refunded", "This account's first payment was already refunded.");
  const requested = typeof body.subscriptionId === "string" && body.subscriptionId.length > 0 ? body.subscriptionId : undefined;
  const subscriptionId = requested ?? billing?.subscriptionId ?? row?.subscription_id ?? null;
  if (!subscriptionId) return apiError(404, "no_subscription", "No subscription to refund.");
  const subs = person ? await person.listSubscriptions() : [];
  const subRow = subs.find((sub) => sub.subscriptionId === subscriptionId);
  const isPrimary = billing?.subscriptionId === subscriptionId;
  const checkout = row?.subscription_id === subscriptionId ? row : await dir.paidCheckoutBySubscription(subscriptionId);
  const paidAt =
    (isPrimary ? billing?.firstPaidAt ?? null : checkout?.paid_at ?? subRow?.createdAt ?? null) ??
    row?.paid_at ??
    (isPrimary && accountNumber !== undefined ? (await dir.firstCheckoutOf(accountNumber))?.paid_at : undefined) ??
    null;
  if (!force) {
    const { config } = await runtime(c);
    const hours = config.refundWindowHours;
    const tier = subRow?.tier ?? (isPrimary ? billing?.tier ?? null : null) ?? (row && isPlanId(row.plan) ? row.plan : null);
    const reached = accountNumber !== undefined && tier !== null ? await limitsReached(c, accountNumber, tier, config) : [];
    const withdrawal = withdrawalFrom(checkout);
    const block = refundBlock({ firstPaidAt: paidAt, now: c.now(), hours, limitsReached: reached, withdrawalFrom: withdrawal });
    if (block === "window_passed") {
      return apiError(409, "refund_window_passed", `The first payment is more than ${refundWindowText(hours)} old. Send {"force": true} to refund anyway.`, { reason: REFUND_BLOCK_TEXT.window_passed });
    }
    if (block === "limit_reached") {
      return apiError(409, "refund_not_eligible", `Not eligible: weekly limit reached (${reached.join(", ")}). Send {"force": true} to refund anyway.`, { reason: REFUND_BLOCK_TEXT.limit_reached, limitsReached: reached });
    }
  }
  try {
    // The account's first invoice id belongs to the primary subscription; another subscription's
    // invoice comes from Stripe itself.
    let invoiceId = isPrimary ? billing?.firstInvoiceId ?? null : null;
    if (!invoiceId) invoiceId = idOf((await stripeRequest(c.fetch, key, "GET", `/v1/subscriptions/${subscriptionId}`)).latest_invoice) ?? null;
    if (!invoiceId) return apiError(404, "no_payment", "Stripe has no invoice for this subscription.");
    const payment = await invoicePayment(c.fetch, key, invoiceId);
    if (!payment) return apiError(404, "no_payment", "Stripe has no payment for the first invoice.");
    const refund = await stripeRequest(c.fetch, key, "POST", "/v1/refunds", { ...payment, reason: "requested_by_customer", metadata: { subscription: subscriptionId, ...(accountNumber !== undefined ? { account_id: accountIdOf(accountNumber) } : {}) } }, `refund-${invoiceId}`);
    // The owner's refund went through: #growth hears money leave too, before anything else can fail (ENG-560).
    await sendGrowthRefundNotice(c, {
      reason: "owner-approved",
      amountCents: typeof refund.amount === "number" ? Math.round(refund.amount) : null,
      currency: typeof refund.currency === "string" ? refund.currency : "usd",
    });
    await noteCancelSource(c, subscriptionId, "admin_refund");
    try {
      await cancelSubscription(c.fetch, key, subscriptionId);
    } catch (error) {
      // The cancel did not go through: drop the marker so a later user-requested cancel still emails.
      try {
        await directory(c).clearBillingEvent(`cancel-source:${subscriptionId}`);
      } catch {
        // The marker only suppresses an email; never fail the response over it.
      }
      throw error;
    }
    if (person && accountNumber !== undefined) {
      const eventAt = Math.floor(c.now() / 1000);
      await person.applySubscription({ subscriptionId, state: "canceled", periodEnd: null, eventAt });
      const remaining = (await person.listSubscriptions()).some((sub) => sub.subscriptionId !== subscriptionId && (sub.state === "active" || sub.state === "past_due"));
      if (!remaining) {
        await person.markRefunded(c.now());
        await dir.markRefunded(accountNumber, c.now());
      }
      const summary = await person.subscriptionSummary();
      await dir.mirrorSubscription({ githubId: accountNumber, state: summary.state, periodEnd: summary.periodEnd, eventAt });
    }
    // The refund itself, recorded after it went through: by the charge it refunded (else the
    // subscription), so a retried admin call writes nothing more.
    await recordFunnel(c, {
      id: `refund:${idOf(refund.charge) ?? subscriptionId}`,
      at: c.now(),
      event: "refunded",
      ...(accountNumber !== undefined ? { account: accountNumber } : {}),
      props: { amountCents: typeof refund.amount === "number" ? Math.round(refund.amount) : 0 },
    });
    return json({ refunded: true, amountCents: typeof refund.amount === "number" ? refund.amount : null, refundId: refund.id ?? null, subscriptionCanceled: true });
  } catch (error) {
    if (error instanceof StripeError) return apiError(502, "billing_error", `Stripe refused: ${error.message}`);
    throw error;
  }
}

/**
 * POST /admin/paid/cancel {accountId, subscriptionId}: cancels one subscription on the account
 * now, with no refund (ENG-1236: a card-test subscription whose charge was already refunded by
 * the EFW sweep). Only the named subscription ends; the account keeps its other plans and no
 * refunded mark is written. Idempotent: a subscription already canceled answers 200 with
 * alreadyCanceled: true.
 */
async function adminCancel(c: Ctx): Promise<Response> {
  if (!billingOn(c)) return billingUnavailable();
  const body = (await readJson(c)) ?? {};
  const accountNumber = parseAccountId(body.accountId);
  const subscriptionId = typeof body.subscriptionId === "string" ? body.subscriptionId.trim() : "";
  if (accountNumber === undefined || subscriptionId.length === 0) {
    return apiError(400, "invalid_request", 'Send {"accountId": "acct_…", "subscriptionId": "sub_…"}.');
  }
  const person = account(c, accountNumber);
  const dir = directory(c);
  const rows = await person.listSubscriptions();
  const target = rows.find((row) => row.subscriptionId === subscriptionId);
  if (!target) return apiError(404, "no_subscription", "That subscription is not on this account.");
  let result: { canceled: boolean };
  try {
    await noteCancelSource(c, subscriptionId, "admin_cancel");
    result = await cancelSubscription(c.fetch, c.config.stripe.secretKey!, subscriptionId);
  } catch (error) {
    if (error instanceof StripeError) {
      // The cancel did not go through: drop the marker so a later user-requested cancel still emails.
      try {
        await directory(c).clearBillingEvent(`cancel-source:${subscriptionId}`);
      } catch {
        // The marker only suppresses an email; never fail the response over it.
      }
      return apiError(502, "billing_error", `Stripe refused: ${error.message}`);
    }
    throw error;
  }
  const eventAt = Math.floor(c.now() / 1000);
  if (result.canceled || target.state !== "canceled") {
    await person.applySubscription({ subscriptionId, state: "canceled", periodEnd: null, eventAt });
    const summary = await person.subscriptionSummary();
    await dir.mirrorSubscription({ githubId: accountNumber, state: summary.state, periodEnd: summary.periodEnd, eventAt });
  }
  // Same id as the customer.subscription.deleted webhook row, so a repeated call or the webhook
  // arriving later never counts the cancellation twice.
  await recordFunnel(c, { id: `cancel:${subscriptionId}`, at: c.now(), event: "cancelled", account: accountNumber, props: { ...(isPlanId(target.tier) ? { plan: target.tier } : {}) } });
  return json({ canceled: true, alreadyCanceled: !result.canceled, subscriptionId });
}

// ─── Webhooks ───────────────────────────────────────────────────────────────

const str = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

/** The account a Stripe charge belongs to: metadata, its customer (directory map), else its invoice's subscription's Checkout row. */
export async function chargeAccount(c: Ctx, charge: Record<string, any>): Promise<number | undefined> {
  const fromMetadata = githubIdFrom(charge.metadata?.github_id) ?? parseAccountId(charge.metadata?.account_id);
  if (fromMetadata !== undefined) return fromMetadata;
  const dir = directory(c);
  const customerId = idOf(charge.customer);
  if (customerId) {
    const owner = await dir.customerOwner(customerId);
    if (owner !== undefined) return owner;
  }
  const invoiceId = idOf(charge.invoice);
  if (invoiceId && c.config.stripe.secretKey) {
    const invoice = await stripeRequest(c.fetch, c.config.stripe.secretKey, "GET", `/v1/invoices/${encodeURIComponent(invoiceId)}`);
    const subscriptionId = invoiceSubscription(invoice).subscriptionId;
    if (subscriptionId) {
      const row = await dir.paidCheckoutBySubscription(subscriptionId);
      if (row?.claimed_by !== undefined && row?.claimed_by !== null) return row.claimed_by;
    }
    const invoiceCustomer = idOf(invoice.customer);
    if (invoiceCustomer) {
      const owner = await dir.customerOwner(invoiceCustomer);
      if (owner !== undefined) return owner;
    }
  }
  return undefined;
}

/** Only a plan subscription on this account that the charge's invoice explicitly identifies. */
export async function chargeSubscriptionId(c: Ctx, charge: Record<string, any>, person: ReturnType<typeof account>): Promise<string | undefined> {
  const invoiceId = idOf(charge.invoice);
  if (invoiceId && c.config.stripe.secretKey) {
    const invoice = await stripeRequest(c.fetch, c.config.stripe.secretKey, "GET", `/v1/invoices/${encodeURIComponent(invoiceId)}`);
    const fromInvoice = invoiceSubscription(invoice).subscriptionId;
    if (fromInvoice && (await person.listSubscriptions()).some((row) => row.subscriptionId === fromInvoice && isPlanId(row.tier))) return fromInvoice;
  }
  return undefined;
}

/** Ends only the identified, owned plan after Stripe cancellation succeeds. */
export async function endPlanForRefund(c: Ctx, accountNumber: number, opts: { subscriptionId: string; funnelId: string; amountCents: number; reason?: string; cancelSource?: CancelSource }): Promise<{ remaining: boolean }> {
  const person = account(c, accountNumber);
  const dir = directory(c);
  const key = c.config.stripe.secretKey;
  const eventAt = Math.floor(c.now() / 1000);
  const rows = await person.listSubscriptions();
  const target = rows.find((row) => row.subscriptionId === opts.subscriptionId && isPlanId(row.tier));
  if (!target) throw new Error("Refund subscription is not an owned plan");
  if (target.state === "active" || target.state === "past_due") {
    if (!key) throw new Error("Stripe is not configured");
    await noteCancelSource(c, target.subscriptionId, opts.cancelSource ?? "refund");
    await cancelSubscription(c.fetch, key, target.subscriptionId);
    const row = target;
    await person.applySubscription({ subscriptionId: row.subscriptionId, state: "canceled", periodEnd: null, eventAt });
  }
  const remaining = (await person.listSubscriptions()).some((row) => row.state === "active" || row.state === "past_due");
  if (!remaining) {
    await person.markRefunded(c.now());
    await dir.markRefunded(accountNumber, c.now());
  }
  const summary = await person.subscriptionSummary();
  await dir.mirrorSubscription({ githubId: accountNumber, state: summary.state, periodEnd: summary.periodEnd, eventAt });
  await recordFunnel(c, { id: opts.funnelId, at: c.now(), event: "refunded", account: accountNumber, props: { amountCents: opts.amountCents, ...(opts.reason ? { reason: opts.reason } : {}) } });
  return { remaining };
}

/**
 * ENG-1213: cancels the subscription an early-fraud-warning charge's invoice identifies, whatever
 * its tier (a plan, a teams subscription, a Fast plan) — a flagged card must not keep being billed.
 * Only a subscription on this account's own rows is touched. The ENG-415 bookkeeping (plan ended,
 * refunded markers, subscription mirror, one funnel `refunded` row with reason `efw`) matches
 * endPlanForRefund; used only by efw-refund.ts so the admin refund and charge.refunded paths keep
 * their plan-only behaviour.
 */
export async function cancelSubscriptionForEfwRefund(c: Ctx, accountNumber: number, opts: { subscriptionId: string; funnelId: string; amountCents: number }): Promise<{ remaining: boolean }> {
  const person = account(c, accountNumber);
  const dir = directory(c);
  const key = c.config.stripe.secretKey;
  const eventAt = Math.floor(c.now() / 1000);
  const rows = await person.listSubscriptions();
  const target = rows.find((row) => row.subscriptionId === opts.subscriptionId);
  if (!target) throw new Error("Refund subscription is not on this account");
  if (target.state === "active" || target.state === "past_due") {
    if (!key) throw new Error("Stripe is not configured");
    await noteCancelSource(c, target.subscriptionId, "efw_refund");
    await cancelSubscription(c.fetch, key, target.subscriptionId);
    await person.applySubscription({ subscriptionId: target.subscriptionId, state: "canceled", periodEnd: null, eventAt });
  }
  const remaining = (await person.listSubscriptions()).some((row) => row.state === "active" || row.state === "past_due");
  if (!remaining) {
    await person.markRefunded(c.now());
    await dir.markRefunded(accountNumber, c.now());
  }
  const summary = await person.subscriptionSummary();
  await dir.mirrorSubscription({ githubId: accountNumber, state: summary.state, periodEnd: summary.periodEnd, eventAt });
  await recordFunnel(c, { id: opts.funnelId, at: c.now(), event: "refunded", account: accountNumber, props: { amountCents: opts.amountCents, reason: "efw" } });
  return { remaining };
}

/** charge.refunded: a refund issued in Stripe (Dashboard/API, or our own admin refund arriving late). */
export async function applyChargeRefunded(c: Ctx, charge: Record<string, any>): Promise<string> {
  const accountNumber = await chargeAccount(c, charge);
  if (accountNumber === undefined) return "ignored";
  const amount = typeof charge.amount === "number" ? Math.round(charge.amount) : 0;
  const refunded = typeof charge.amount_refunded === "number" ? Math.round(charge.amount_refunded) : 0;
  if (refunded <= 0) return "ignored";
  const full = charge.refunded === true || (amount > 0 && refunded >= amount);
  const person = account(c, accountNumber);
  const chargeId = idOf(charge);
  if (!chargeId) return "ignored";
  // Separate cumulative partial amounts from full completion: a partial must not block a full
  // refund, and another charge on a resubscribed account must still be reconciled.
  const dir = directory(c);
  const fullCompletion = `refund-complete:${chargeId}:full`;
  const completion = full ? fullCompletion : `refund-complete:${chargeId}:partial:${refunded}`;
  if (await dir.billingEventSeen(fullCompletion) || await dir.billingEventSeen(completion)) return "refund_already_recorded";
  if (!full) {
    await alert(c, [
      {
        subject: `dl.new: partial refund in Stripe for ${accountIdOf(accountNumber)}`,
        text: `Stripe refunded $${(refunded / 100).toFixed(2)} of $${(amount / 100).toFixed(2)} on charge ${str(charge.id)}. The plan was NOT changed. Check the Stripe Dashboard.`,
      },
    ]);
    await dir.markBillingEvent(completion, "charge.refunded", c.now());
    return "plan_partial_refunded";
  }
  const subscriptionId = await chargeSubscriptionId(c, charge, person);
  if (!subscriptionId) {
    await alert(c, [{
      subject: `dl.new: refund issued in Stripe, plan unchanged for ${accountIdOf(accountNumber)}`,
      text: `Stripe refunded $${(refunded / 100).toFixed(2)} on charge ${chargeId}. Its invoice does not identify a plan subscription owned by this account. The plan was NOT changed. Check the Stripe Dashboard.`,
    }]);
    await dir.markBillingEvent(completion, "charge.refunded", c.now());
    return "refund_alert_only";
  }
  const { remaining } = await endPlanForRefund(c, accountNumber, {
    subscriptionId,
    funnelId: `refund:${chargeId}`,
    amountCents: refunded,
  });
  await alert(c, [
    {
      subject: `dl.new: refund issued in Stripe, plan ended for ${accountIdOf(accountNumber)}`,
      text: `Stripe refunded $${(refunded / 100).toFixed(2)} on charge ${str(charge.id)} (${str(charge.invoice) || "no invoice"}). The live subscription was cancelled and the account's plan ended; remaining active subscriptions: ${remaining ? "yes" : "none"}.`,
    },
  ]);
  await dir.markBillingEvent(completion, "charge.refunded", c.now());
  return "plan_refunded";
}

/** charge.dispute.created / charge.dispute.closed: a chargeback on a dl.new charge. */
export async function applyChargeDispute(c: Ctx, event: StripeEvent): Promise<string> {
  const dispute = event.data.object;
  const chargeId = idOf(dispute.charge);
  const key = c.config.stripe.secretKey;
  if (!chargeId || !key) return "ignored";
  const charge = (await stripeRequest(c.fetch, key, "GET", `/v1/charges/${encodeURIComponent(chargeId)}`)) as Record<string, any>;
  const accountNumber = await chargeAccount(c, charge);
  if (accountNumber === undefined) return "ignored";
  const amount = typeof dispute.amount === "number" ? Math.round(dispute.amount) : 0;
  const reason = typeof dispute.reason === "string" ? dispute.reason : "unknown";
  const status = typeof dispute.status === "string" ? dispute.status : "unknown";
  if (event.type === "charge.dispute.created") {
    // ENG-1230: a chargeback opened is a confirmed-level signal in the fraud ledger (read-only).
    fraudFlag(c, accountNumber, { dispute: true }, "dispute");
    await alert(c, [
      {
        subject: `dl.new: Stripe dispute opened (${reason}) for ${accountIdOf(accountNumber)}`,
        text: `Dispute ${str(dispute.id)}: $${(amount / 100).toFixed(2)} disputed on charge ${chargeId}, status ${status}. The plan is left active until the dispute closes; respond in the Stripe Dashboard.`,
      },
    ]);
    return "plan_disputed";
  }
  if (event.type === "charge.dispute.closed") {
    if (status === "lost") {
      const dir = directory(c);
      const completion = `refund-complete:${chargeId}:full`;
      if (await dir.billingEventSeen(completion)) return "refund_already_recorded";
      const person = account(c, accountNumber);
      const subscriptionId = await chargeSubscriptionId(c, charge, person);
      if (!subscriptionId) {
        await alert(c, [{
          subject: `dl.new: Stripe dispute lost, plan unchanged for ${accountIdOf(accountNumber)}`,
          text: `Dispute ${str(dispute.id)} on charge ${chargeId} was lost: $${(amount / 100).toFixed(2)}. Its invoice does not identify a plan subscription owned by this account. The plan was NOT changed. Check the Stripe Dashboard.`,
        }]);
        await dir.markBillingEvent(completion, "charge.dispute.closed", c.now());
        return "dispute_alert_only";
      }
      fraudFlag(c, accountNumber, { dispute: true, disputeLost: true }, "dispute_lost");
      await endPlanForRefund(c, accountNumber, {
        subscriptionId,
        funnelId: `refund:${str(charge.id) || chargeId}`,
        amountCents: amount,
        cancelSource: "dispute",
      });
      await alert(c, [
        {
          subject: `dl.new: Stripe dispute lost, plan ended for ${accountIdOf(accountNumber)}`,
          text: `Dispute ${str(dispute.id)} on charge ${chargeId} was lost: $${(amount / 100).toFixed(2)}. The live subscription was cancelled and the account's plan ended.`,
        },
      ]);
      await dir.markBillingEvent(completion, "charge.dispute.closed", c.now());
      return "plan_dispute_lost";
    }
    await alert(c, [
      {
        subject: `dl.new: Stripe dispute closed (${status}) for ${accountIdOf(accountNumber)}`,
        text: `Dispute ${str(dispute.id)} on charge ${chargeId} closed as ${status}; the plan was not changed.`,
      },
    ]);
    return status === "won" ? "plan_dispute_won" : `plan_dispute_${status.replace(/[^a-z0-9]+/gi, "_").toLowerCase()}`;
  }
  return "ignored";
}

/**
 * ENG-1135: a failed first payment at a plan Checkout arrives as `payment_intent.payment_failed`
 * with description "Subscription creation" (not invoice.payment_failed: Stripe sent none in the
 * 48h of the card-testing wave). The PaymentIntent carries the Stripe customer, no metadata and,
 * since Stripe API 2025-03-31, no invoice; the buyer's email and visitor id are on the customer's
 * Checkout session metadata (our attribution). 3 failures in an hour block the buyer's email /
 * visitor id / customer from a signed-out Checkout for 24h, and the customer's open Checkout
 * session is expired too: a tester retries up to 10 cards inside one session.
 * Fails closed: when the session or its metadata can't be read the failure isn't counted.
 * Returns the webhook outcome.
 */
/**
 * ENG-1230: classify a charge-level fraud signal (EFW, dispute) in the FraudLevelObject ledger.
 * Runs off the request path (c.background, one total budget), never throws, never blocks,
 * refunds or suspends anyone: it appends the classification row and enqueues the
 * `fraud_level_changed` event into the outbox (ENG-1226).
 */
function fraudFlag(c: Ctx, accountNumber: number, signals: import("./fraud-scorer.js").FraudSignals, reason: string): void {
  // ENG-1230: runs off the request path (c.background, one total budget) and never throws:
  // a dispute or EFW webhook never waits on scoring and never fails because of it.
  void (async () => {
    try {
      const { classifyAccount, noteFraudSignal, fraudInBackground } = await import("./fraud-signals.js");
      await fraudInBackground(c, async () => {
        const result = await classifyAccount(c, { accountId: accountIdOf(accountNumber), signals });
        if (result.event) console.log("fraud: classified", accountIdOf(accountNumber), result.event.properties.level, reason);
        // ENG-1230: alert-window signal only (never blocks, refunds or suspends anyone).
        if (reason === "efw" || reason === "dispute" || reason === "dispute_lost") await noteFraudSignal(c, "suspected", [accountIdOf(accountNumber)]);
      });
    } catch (error) {
      console.error("fraud flag failed", error instanceof Error ? error.name : "error");
    }
  })();
}

/** ENG-1230: `radar.early_fraud_warning.created` — a Stripe early fraud warning is a confirmed-level signal (read-only). */
export async function recordEarlyFraudWarning(c: Ctx, event: StripeEvent): Promise<string> {
  const warning = event.data.object;
  const chargeId = idOf(warning.charge);
  const key = c.config.stripe.secretKey;
  if (!chargeId || !key) return "ignored";
  let charge: Record<string, any> | undefined;
  try {
    charge = (await stripeRequest(c.fetch, key, "GET", `/v1/charges/${encodeURIComponent(chargeId)}`)) as Record<string, any>;
  } catch {
    charge = undefined;
  }
  if (!charge) return "ignored";
  const accountNumber = await chargeAccount(c, charge);
  if (accountNumber === undefined) return "ignored";
  fraudFlag(c, accountNumber, { efw: true }, "efw");
  return "fraud_efw_recorded";
}

async function recordCheckoutFailure(c: Ctx, event: StripeEvent): Promise<string> {
  const intent = event.data.object;
  const key = c.config.stripe.secretKey;
  const customerId = idOf(intent.customer);
  if (!key || !customerId) return "ignored";
  // Only the first payment of a new subscription (at Checkout): a renewal ("Subscription cycle")
  // or an update is not card testing. Fails closed: anything else is not counted.
  if (intent.description !== "Subscription creation") return "ignored";
  const sessions = await stripeRequest(c.fetch, key, "GET", "/v1/checkout/sessions", { customer: customerId, limit: 10 }).catch(() => undefined);
  const list = Array.isArray(sessions?.data) ? (sessions.data as Array<Record<string, any>>) : [];
  // The customer's most recent plan Checkout (metadata.product === "plan"); not one of ours -> ignore.
  const session = list.find((row) => row?.metadata?.product === "plan");
  if (!session) return "ignored";
  const metadata = (session.metadata ?? {}) as Record<string, unknown>;
  const email = cleanBlockEmail(metadata.checkout_email) ?? cleanBlockEmail(session.customer_details?.email);
  const keys = checkoutFailKeys({ customerId, email, visitorId: cleanVisitorId(metadata.visitor_id) }).fail;
  if (keys.length === 0) return "ignored";
  const tripped = await directory(c).recordCheckoutFailure({ keys, at: c.now(), windowMs: CHECKOUT_FAIL_WINDOW_MS, limit: CHECKOUT_FAIL_LIMIT, blockMs: CHECKOUT_BLOCK_MS });
  // ENG-1230: a failed payment counts toward the 5-minute fraud alert windows (no Directory
  // read). Runs off the request path (c.background, one total budget) and never throws.
  {
    const error = (intent.last_payment_error ?? {}) as Record<string, any>;
    const cvcDecline = error.decline_code === "incorrect_cvc" || error.code === "incorrect_cvc";
    const fingerprint = typeof error.payment_method?.card?.fingerprint === "string" ? error.payment_method.card.fingerprint : null;
    void (async () => {
      try {
        const { noteFraudSignal, noteCardFingerprint, fraudInBackground } = await import("./fraud-signals.js");
        await fraudInBackground(c, async () => {
          // The account is not known at a failed Checkout (no claim yet): the signal names the
          // Stripe customer (`stripe:<cus>`), the same fallback the webhook path uses.
          await noteFraudSignal(c, "failed_payment", [`stripe:${customerId}`]);
          // A CVC decline is its own signal (a burst of them is the card-testing signature); the
          // card fingerprint (when Stripe included it) feeds the reuse-across-accounts counter.
          if (cvcDecline) await noteFraudSignal(c, "cvc_fail", [`stripe:${customerId}`]);
          if (fingerprint) await noteCardFingerprint(c, { fingerprint, accountId: `stripe:${customerId}` });
        });
      } catch (error) {
        console.error("fraud failed-payment note failed", error instanceof Error ? error.name : "error");
      }
    })();
  }
  if (tripped.length === 0) return "checkout_failure_counted";
  await expireOpenCheckoutSessions(c, customerId);
  return "plan_card_testing_blocked";
}

/**
 * ENG-1135: when a key trips, expire the customer's open Checkout session(s) so the tester can't
 * keep retrying cards in the session they already have open (`POST /v1/checkout/sessions/:id/expire`;
 * Checkout only allows expiring an open session). Best effort: the webhook never fails on it.
 */
async function expireOpenCheckoutSessions(c: Ctx, customerId: string): Promise<number> {
  const key = c.config.stripe.secretKey;
  if (!key) return 0;
  const open = await stripeRequest(c.fetch, key, "GET", "/v1/checkout/sessions", { customer: customerId, status: "open", limit: 10 }).catch(() => undefined);
  const data = Array.isArray(open?.data) ? (open.data as Array<Record<string, any>>) : [];
  let expired = 0;
  for (const session of data) {
    if (typeof session?.id !== "string" || !session.id.startsWith("cs_")) continue;
    try {
      await stripeRequest(c.fetch, key, "POST", `/v1/checkout/sessions/${encodeURIComponent(session.id)}/expire`);
      expired += 1;
    } catch (error) {
      console.error("paid: expiring a blocked Checkout session failed", error instanceof StripeError ? error.status : "error");
    }
  }
  return expired;
}

/** Whether an event is about a dl.new plan (its metadata, or one of the plans' prices). */
function isPlanEvent(c: Ctx, event: StripeEvent): boolean {
  const object = event.data.object;
  const prices = Object.values(c.config.stripe.prices ?? {});
  // A delayed payment method (Pay by Bank, Pix, some SEPA) completes the Checkout unpaid and
  // settles later as checkout.session.async_payment_succeeded: both are the same plan purchase.
  if (event.type === "checkout.session.completed" || event.type === "checkout.session.async_payment_succeeded") return object.metadata?.product === "plan";
  // ENG-1135: a failed payment attempt at a plan Checkout (the PaymentIntent carries no plan
  // metadata: the Checkout session lookup in recordCheckoutFailure decides whether it is ours).
  if (event.type === "payment_intent.payment_failed") return true;
  if (event.type === "invoice.paid" || event.type === "invoice.payment_failed") {
    return invoiceSubscription(object).metadata.product === "plan" || invoicePrices(object).some((price) => prices.includes(price));
  }
  if (event.type === "customer.subscription.updated" || event.type === "customer.subscription.deleted" || event.type === "customer.subscription.trial_will_end") {
    const price = subscriptionPrice(object);
    return object.metadata?.product === "plan" || (price !== undefined && prices.includes(price));
  }
  return false;
}

/** "Finish setting up dl.new": the link back to the account step, for a paid Checkout nobody claimed yet. */
export async function sendClaimEmail(c: Ctx, row: PaidCheckoutRow): Promise<boolean> {
  if (!row.email || !isPlanId(row.plan)) return false;
  const transport = userEmailVia(c);
  if (!transport) return false;
  if (!(await directory(c).markClaimEmail(row.session_id, c.now()))) return false;
  const plan = PLANS[row.plan];
  // ENG-745: a seat Checkout's line shows the seat count, the multiplied allowance and the total price.
  const seats = Math.max(1, row.seats ?? 1);
  const seatPrefix = seats > 1 ? `${seats} × ` : "";
  const priceUsd = plan.priceUsd * seats;
  const link = `${webOrigin(c)}/account?session_id=${row.session_id}`;
  const { config } = await runtime(c);
  // Transactional: it may use the reserve bulk mail can't (email-budget.ts).
  if (!(await directory(c).takeEmailBudget({ emailClass: "transactional", now: c.now(), budget: emailBudgetOf(config) }))) {
    console.error("paid: claim email over the daily email budget");
    await directory(c).releaseClaimEmail(row.session_id, c.now());
    return false;
  }
  const trialText = row.trial === 1;
  const text = trialText
    ? [
        `You picked ${seatPrefix}${plan.name} with a free trial: on a first dl.new trial, the first ${config.cardTrialTokens / 1_000_000}M tokens are free (95.5% caching applied) and your plan ($${priceUsd}/month${row.promo_eligible ? `, first month ${config.promoPercentOff}% off` : ""}) starts when you've used them or after ${config.cardTrialDays} days.`,
        "",
        `One free trial per account: if your dl.new account already had one, your plan starts when you finish setting up, and your card is charged then.`,
        "",
        "Finish setting up dl.new to get started:",
        link,
        "",
        `The link works for ${CLAIM_DAYS} days. Nothing was charged today.`,
        "Questions? Reply to this email.",
        "",
        "dl.new, by Directionally Local",
      ].join("\n")
    : [
    `Thanks for subscribing to ${seatPrefix}${plan.name} (${row.promo_coupon === null ? `$${priceUsd}/month` : `first month ${row.promo_percent_off ?? config.promoPercentOff}% off, then $${priceUsd}/month`}): ${planLine(row.plan, withSeats(config, seats))}`,
    "",
    "Finish setting up dl.new to get started:",
    link,
    "",
    `The link works for ${CLAIM_DAYS} days. Stripe sends your receipt separately.`,
    "Questions? Reply to this email.",
    "",
    "dl.new, by Directionally Local",
  ].join("\n");
  // The day in the key: a retried delivery on the same day dedupes, while the backfill's retry on
  // a later day is a new request (Resend remembers a failed key for 24 hours).
  const sent = await sendPlainEmail(transport, c.config, { to: row.email, subject: "Finish setting up dl.new", text, idempotencyKey: `claim-${row.session_id}-${Math.floor(c.now() / DAY_MS)}` });
  if (!sent.ok) {
    console.error("paid: claim email failed", sent.code ?? "error");
    await directory(c).releaseClaimEmail(row.session_id, c.now());
  } else {
    await directory(c).clearClaimEmailFailure(row.session_id);
  }
  return sent.ok;
}

/**
 * A cancellation of a trial that never paid: still trialing, or ended before its trial end.
 * cancel_why is for paid plans (Sina's spec), and naming a monthly price to someone whose card
 * was never charged is wrong, so both the webhook and the backfill leave these out.
 */
function trialNeverPaid(subscription: Record<string, any>): boolean {
  if (subscription.status === "trialing") return true;
  const canceledAt = stripeTimeMs(subscription.canceled_at);
  const trialEnd = stripeTimeMs(subscription.trial_end);
  return canceledAt !== undefined && trialEnd !== undefined && canceledAt < trialEnd;
}

type CancelSource = "admin_refund" | "admin_cancel" | "admin_reset" | "efw_refund" | "refund" | "dispute";

/** ENG-1295: records why a subscription was cancelled, so cancel_why can skip non-user cancellations. */
export async function noteCancelSource(c: Ctx, subscriptionId: string, source: CancelSource): Promise<void> {
  try {
    await directory(c).markBillingEvent(`cancel-source:${subscriptionId}`, source, c.now());
  } catch {
    console.error("cancel source note failed");
  }
}

/** The latest charge behind a subscription's latest invoice, or undefined when it can't be read. */
async function latestCharge(c: Ctx, key: string, subscription: Record<string, any>): Promise<Record<string, any> | undefined> {
  try {
    const invoice = await latestInvoice(c, key, subscription);
    if (!invoice) return undefined;
    const direct = idOf(invoice.charge);
    if (direct) return await stripeRequest(c.fetch, key, "GET", `/v1/charges/${encodeURIComponent(direct)}`);
    const invoiceId = idOf(invoice);
    if (!invoiceId) return undefined;
    const payment = await invoicePayment(c.fetch, key, invoiceId);
    if (!payment) return undefined;
    if ("charge" in payment) {
      const chargeId = idOf(payment.charge);
      if (!chargeId) return undefined;
      return await stripeRequest(c.fetch, key, "GET", `/v1/charges/${encodeURIComponent(chargeId)}`);
    }
    const intentId = idOf(payment.payment_intent);
    if (!intentId) return undefined;
    const intent = await stripeRequest(c.fetch, key, "GET", `/v1/payment_intents/${encodeURIComponent(intentId)}`, { expand: ["latest_charge"] });
    const chargeId = idOf(intent.latest_charge);
    if (!chargeId) return undefined;
    return await stripeRequest(c.fetch, key, "GET", `/v1/charges/${encodeURIComponent(chargeId)}`);
  } catch {
    return undefined;
  }
}

/** ENG-1295: why a cancellation was not user-requested, or undefined when it was. */
async function cancelWhySkipReason(c: Ctx, subscription: Record<string, any>): Promise<string | undefined> {
  if (typeof subscription.id === "string") {
    try {
      const source = await directory(c).billingEventKind(`cancel-source:${subscription.id}`);
      if (typeof source === "string" && source.length > 0) return source;
    } catch {
      // Fall through to the Stripe signals.
    }
  }
  const details = subscription.cancellation_details;
  if (details && typeof details === "object" && !Array.isArray(details)) {
    const reason = (details as Record<string, unknown>).reason;
    if (typeof reason === "string" && reason.length > 0 && reason !== "cancellation_requested") {
      return `stripe_reason:${reason.toLowerCase().replace(/[^a-z0-9_]+/g, "_")}`;
    }
  }
  const key = c.config.stripe.secretKey;
  if (key) {
    const charge = await latestCharge(c, key, subscription);
    if (charge) {
      if (charge.refunded === true || (typeof charge.amount_refunded === "number" && charge.amount_refunded > 0)) return "refunded_charge";
      if (charge.disputed === true || (charge.dispute !== null && typeof charge.dispute === "object")) return "disputed_charge";
    }
  }
  return undefined;
}

/** ENG-1295: records a skipped cancel_why in email_log with its reason (never silent). */
async function logCancelWhySkip(c: Ctx, owner: number, subscriptionId: string, reason: string): Promise<void> {
  try {
    const dir = directory(c);
    // Already emailed (a scheduled cancel, then a refund/fraud cancel before the period ended):
    // there is no skipped send to record.
    if (await dir.userEmailClaimed(owner, "cancel_why", subscriptionId)) return;
    const facts = await dir.personEmailFacts(owner);
    if (!facts?.email) return;
    const { config } = await runtime(c);
    await dir.logEmailEntry(owner, facts.email, "cancel_why", subscriptionId, `cancel_why skipped: ${reason}`, userEmailSender(config, "cancel_why").from, c.now(), `skip-cancel_why-${owner}-${subscriptionId}`, reason);
  } catch {
    console.error("cancel_why skip log failed");
  }
}

/**
 * The founder's follow-up after a cancellation (cancel_why, user-emails.ts): one email per
 * subscription, keyed on its id, so a redelivered event never sends twice and a cancellation
 * that is undone and set again never sends a second one. `subscription.cancel_at_period_end`
 * true or a `cancel_at` time is a subscription set to cancel at its period end; a deleted
 * event is one that has ended. A trial that never paid is left out. ENG-1295: a cancellation
 * from a refund, fraud or admin path is skipped and recorded in the email log with its reason.
 * Never throws: a failed email can't fail Stripe's webhook, and only counts are logged, never
 * an address.
 */
async function sendCancelEmail(c: Ctx, owner: number, subscription: Record<string, any>, tier: PlanId | undefined, type: string): Promise<void> {
  if (typeof subscription.id !== "string") return;
  const canceling = type === "customer.subscription.deleted" || subscription.cancel_at_period_end === true || typeof subscription.cancel_at === "number";
  if (!canceling || trialNeverPaid(subscription)) return;
  const skip = await cancelWhySkipReason(c, subscription);
  if (skip) {
    await logCancelWhySkip(c, owner, subscription.id, skip);
    return;
  }
  try {
    const { config } = await runtime(c);
    await userEmail(c, config, "cancel_why", owner, subscription.id, { cancelWhy: { planline: cancelPlanLine(tier) } });
  } catch {
    console.error("user emails (cancel_why): could not send");
  }
}

/**
 * ENG-695 (GROWTH-265) + ENG-932: a referred person's first paid plan invoice takes their second
 * month and the inviter's next month off the next invoices, as Stripe customer balance credits
 * (never a coupon). Paid means an amount above zero: a $0 invoice and a card trial never start it.
 * The plan must be Starter, Plus or Max, the inviter a paying, renewing Standard-plan subscriber
 * and not internal, and the inviter's credits at most `referralMonthsMax` in all (a referral they
 * already credited never pays twice, whatever the webhook delivers again).
 *
 * No stacking (ENG-932): the invitee's free month is granted only when the subscription carries
 * the referralPath marker and the first invoice was not discounted. On the 50%-off promo path
 * (no marker) the invitee never earns month 2; the inviter earns their month only when
 * `referralInviterOnPromoPath` is on (default off).
 *
 * Runs after the account's billing state is applied, so an inviter renewing in the same event
 * reads as active. Never throws and never blocks the last step of the handler that records the
 * payment: a Stripe failure here is logged (counts and ids only) and the invoice stands unspent.
 */
async function referralFreeMonth(c: Ctx, invoiceId: string | undefined, owner: number, tier: PlanId | undefined, amount: number, referralPath: boolean, discounted: boolean): Promise<boolean> {
  try {
    const { config } = await runtime(c);
    const key = c.config.stripe.secretKey;
    if (key === undefined) return false;
    const dir = directory(c);
    // The first paid plan invoice only: no earlier paid payment under another id. The Checkout's
    // claim records this invoice as a payment before the webhook writes the rest, and the claim
    // and the webhook can each call this for the same invoice, so the current one is left out.
    // A card trial's $0 start is not a payment (its first real charge still counts).
    const earlierPayment = (await dir.paidPlanPayments(owner, [invoiceId ?? "", (await account(c, owner).billing()).firstInvoiceId ?? ""])) > 0;
    const decision = inviteeFreeMonth({ amountCents: amount, invoiceId, tier, earlierPayment, referralPath, discounted }, config.referralMonthsMax);
    const invitee = decision.credit;
    const inviterOnPromoPath = !invitee && !referralPath && decision.reason === "not_referral_path" && config.referralInviterOnPromoPath;
    if (!invitee && !inviterOnPromoPath) return false;
    const ledgerInvoiceId = decision.credit ? decision.invoiceId : invoiceId;
    const ledgerTier = decision.credit ? decision.tier : tier;
    if (ledgerInvoiceId === undefined || ledgerTier === undefined) return false;
    // The inviter must still count as an `ok` referral (not later turned same_network), as for ENG-99.
    const inviter = await dir.referralInviter(owner);
    if (!inviter) return false;
    const referrer = account(c, inviter.referrerId);
    // The inviter's subscriptions, from Stripe itself, so a renewal in the same batch counts.
    // ENG-753: any active renewing Standard subscription on the inviter earns the month.
    const billing = await referrer.billing();
    const rows = (await referrer.listSubscriptions()).filter((sub) => (sub.state === "active" || sub.state === "past_due") && sub.tier !== null && !isFastPlan(sub.tier));
    let current: { tier: PlanId | undefined; status: unknown; cancels: boolean; customerId: string | null } | undefined;
    let skip: ReturnType<typeof inviterSkip> = undefined;
    for (const row of rows) {
      const candidate = await referrerSubscription(c, key, row, row.customerId ?? billing.customerId);
      const candidateSkip = inviterSkip({ tier: candidate.tier, status: candidate.status, cancels: candidate.cancels, internal: inviter.referrerInternal });
      if (candidateSkip === undefined) {
        current = candidate;
        skip = undefined;
        break;
      }
      if (skip === undefined) skip = candidateSkip;
    }
    if (current === undefined) {
      console.log(`referral months: invoice ${ledgerInvoiceId} for ${owner}: inviter ${inviter.referrerId} skipped (${skip ?? "not_paying"})`);
      return false;
    }
    const inviteeCents = invitee ? Math.round(PLANS[decision.tier].priceUsd * 100) : 0;
    const inviterCents = Math.round(PLANS[current.tier!].priceUsd * 100);
    // No invitee credit without a customer: the promise would be half kept (the inviter's month
    // still given). A dl.new plan's Checkout always makes one, so this is a guard, not a path.
    const inviteeCustomer = invitee ? (await account(c, owner).billing()).customerId : null;
    if (inviterCents <= 0 || (invitee && (inviteeCents <= 0 || inviteeCustomer === null))) return false;
    if (inviterOnPromoPath && current.customerId === null) return false;
    const outcome = await dir.referralMonthCredit({ referred: owner, referrer: inviter.referrerId, invoiceId: ledgerInvoiceId, tier: ledgerTier, inviteeCents, inviterCents, max: config.referralMonthsMax, now: c.now() });
    if (outcome !== "credited") {
      console.log(`referral months: invoice ${ledgerInvoiceId} for ${owner}: ${outcome}`);
      return false;
    }
    // The ledger holds the claim; each Stripe call is idempotent on its own key. The customers are
    // the ones the claims write, under each account's AccountObject.
    if (invitee && inviteeCustomer !== null) {
      await creditCustomerBalance(c.fetch, key, { customerId: inviteeCustomer, amountCents: inviteeCents, description: `dl.new referral: your second month free`, idempotencyKey: `ref-month-invitee-${ledgerInvoiceId}` });
    }
    if (current.customerId !== null) {
      await creditCustomerBalance(c.fetch, key, { customerId: current.customerId, amountCents: inviterCents, description: `dl.new referral: your next month free`, idempotencyKey: `ref-month-inviter-${ledgerInvoiceId}` });
    }
    console.log(`referral months: invoice ${ledgerInvoiceId}: ${invitee ? `invitee ${owner} (${decision.tier}, ${inviteeCents}c), ` : ""}inviter ${inviter.referrerId} (${current.tier}, ${inviterCents}c)${inviterOnPromoPath ? " (inviter only, promo path)" : ""}`);
    return true;
  } catch (error) {
    console.error("referral months: could not credit", error instanceof StripeError ? `stripe ${error.status}` : "error");
    return false;
  }
}

/** The inviter's subscription row for ENG-695, from Stripe when there is one (else the row's account state). */
async function referrerSubscription(c: Ctx, key: string, row: SubscriptionState, customerId: string | null): Promise<{ tier: PlanId | undefined; status: unknown; cancels: boolean; customerId: string | null }> {
  const from = { tier: row.tier ?? undefined, status: row.state === "past_due" ? "past_due" : "active", cancels: row.cancelAtPeriodEnd, customerId };
  try {
    const subscription = await stripeRequest(c.fetch, key, "GET", `/v1/subscriptions/${encodeURIComponent(row.subscriptionId)}`);
    return { ...from, tier: planOfPrice((c.config.stripe.prices ?? {}) as Partial<Record<PlanId, string>>, subscriptionPrice(subscription)) ?? from.tier, status: subscription.status, cancels: cancelsAtPeriodEnd(subscription) };
  } catch (error) {
    if (error instanceof StripeError) return from;
    throw error;
  }
}

/**
 * A plan event's handling, or undefined for any other event (app.ts handles those as before).
 * The account is found from the customer, which a claim maps; before the claim there is none, and
 * the claim reads the subscription from Stripe itself.
 *
 * checkout.session.completed and checkout.session.async_payment_succeeded share one block: a
 * delayed payment method (Pay by Bank, Pix, some SEPA) completes the Checkout with
 * payment_status "unpaid" and settles later, so the completed event is a no-op ("plan_unpaid")
 * and the async event grants. The payment_status guard below is what keeps that safe.
 */
export async function applyPlanEvent(c: Ctx, event: StripeEvent): Promise<string | undefined> {
  if (!isPlanEvent(c, event)) return undefined;
  const object = event.data.object;
  const dir = directory(c);
  const customerId = idOf(object.customer);
  const owner = customerId ? await dir.customerOwner(customerId) : undefined;
  const prices = c.config.stripe.prices ?? {};
  switch (event.type) {
    case "checkout.session.completed":
    case "checkout.session.async_payment_succeeded": {
      const trialCheckout = isTrialCheckout(object);
      if (object.payment_status !== "paid" && !trialCheckout) return "plan_unpaid";
      const plan: PlanId | undefined = isPlanId(object.metadata?.plan) ? object.metadata.plan : undefined;
      if (!plan || typeof object.id !== "string") return "ignored";
      const campaign = campaignFromMetadata(object.metadata);
      // ENG-988: the visitor id the plan page put on the Checkout, carried onto the paid row.
      const visitorId = cleanVisitorId(object.metadata?.visitor_id) ?? null;
      const row = await dir.recordPaidCheckout({
        sessionId: object.id,
        plan,
        customerId: customerId ?? null,
        subscriptionId: idOf(object.subscription) ?? null,
        email: typeof object.customer_details?.email === "string" ? object.customer_details.email : null,
        amountCents: typeof object.amount_total === "number" ? object.amount_total : 0,
        paidAt: event.created * 1000,
        termsAcceptedAt: termsAccepted(object) ? event.created * 1000 : null,
        promo: checkoutPromo(object),
        seats: parseSeatQuantity(Number(object.metadata?.seats)) ?? 1,
        ...(trialCheckout ? { trial: true, promoEligible: promoEligible(object) ?? null } : {}),
        ...(campaign ? { campaign: JSON.stringify(campaign) } : {}),
      });
      // A link campaign's Checkout (web-signup.ts): a card trial, or the first real payment.
      if (campaign) {
        const day = Math.floor((event.created * 1000) / DAY_MS);
        const subscription = idOf(object.subscription);
        if (trialCheckout) await countCampaign(c, () => dir.countCampaignStepOnce(`trial:${object.id}`, campaign, "trial_started", day, c.now()));
        else if (object.payment_status === "paid" && typeof object.amount_total === "number" && object.amount_total > 0) {
          await countCampaign(c, () => dir.countCampaignStepOnce(`paid:${subscription ?? object.id}`, campaign, "paid", day, c.now()));
        }
      }
      // A card trial (trials.ts) is on the trial budget from now, whoever claims it.
      const { config: trialConfig } = await runtime(c);
      const subscriptionId = idOf(object.subscription);
      // The subscription's first payment (a trial's $0 Checkout is no payment): one row per
      // subscription id, so an invoice.paid for the same payment writes nothing more. Before the
      // claim there is no account yet; the row is still the fact.
      const paidCents = typeof object.amount_total === "number" ? object.amount_total : 0;
      if (!trialCheckout && object.payment_status === "paid" && paidCents > 0 && subscriptionId) {
        const promo = checkoutPromo(object);
        await recordFunnel(c, {
          id: `paid:${subscriptionId}`,
          at: event.created * 1000,
          event: "paid",
          ...(row.claimed_by !== null ? { account: row.claimed_by } : {}),
          ...(visitorId ? { visitor: visitorId } : {}),
          props: { plan, amountCents: paidCents, ...(promo ? { promo: promo.coupon } : {}) },
        });
      }
      if (trialCheckout && subscriptionId) {
        await dir.recordCardTrial({ subscriptionId, plan, limit: trialCountedLimit("card", trialConfig), startedAt: event.created * 1000, endsAt: event.created * 1000 + trialConfig.cardTrialDays * DAY_MS, ...(row.claimed_by !== null ? { account: row.claimed_by } : {}) });
      }
      if (row.claimed_by !== null) return "plan_claimed";
      await sendClaimEmail(c, row);
      // The owner's email about it is owner-payment-alerts.ts's (one per event, claimed or not).
      return "plan_unclaimed";
    }
    case "payment_intent.payment_failed":
      // ENG-1135: a failed first payment at a plan Checkout (its PaymentIntent, description
      // "Subscription creation"). Nothing else on the account changes: the plan is unclaimed
      // until paid, and the block lives in the Directory (recordCheckoutFailure).
      return recordCheckoutFailure(c, event);
    case "invoice.paid":
    case "invoice.payment_failed": {
      const { subscriptionId, metadata: invoiceMetadata } = invoiceSubscription(object);
      if (!subscriptionId) return "ignored";
      // Money taken on a subscription whose Checkout can't be claimed any more (a renewal, or a
      // card trial's first charge): refunded, and the subscription cancelled.
      if (owner === undefined && event.type === "invoice.paid" && invoiceAmount(object) > 0 && typeof object.id === "string") {
        const row = await dir.paidCheckoutBySubscription(subscriptionId);
        if (row && row.claimed_by === null && !claimable(row, c.now(), CLAIM_DAYS)) {
          const done = await cancelOrphan(c, { subscriptionId, sessionId: row.session_id, reason: "renewal", email: row.email, refundInvoice: object.id });
          if (done) return "plan_orphan_canceled";
        }
      }
      // A link campaign's subscription's first real payment (a card trial's first charge; a paid
      // Checkout counted it already, once per subscription), claimed or not.
      if (event.type === "invoice.paid" && invoiceAmount(object) > 0) {
        await countCampaign(c, async () => {
          const checkout = await dir.paidCheckoutBySubscription(subscriptionId);
          const campaign = checkout?.campaign ? parseCampaign(JSON.parse(checkout.campaign)) : undefined;
          if (campaign) await dir.countCampaignStepOnce(`paid:${subscriptionId}`, campaign, "paid", Math.floor((event.created * 1000) / DAY_MS), c.now());
        });
      }
      // ENG-1135: the first payment of a new subscription nobody claimed yet is reviewed here,
      // before any account exists: the verdict is stored against the subscription, so the claim
      // that follows sees it and grants nothing on a hold. A lookup Stripe can't answer retries.
      if (owner === undefined && event.type === "invoice.paid" && isFirstPlanPayment(event)) {
        const review = await reviewFirstPlanPayment(c, event);
        if (review.status === "unavailable") throw new PaymentReviewUnavailable();
      }
      if (owner === undefined) return "plan_unclaimed";
      const person = account(c, owner);
      // The plan the invoice charges for: a prorated change's credit line for the old plan doesn't count.
      const tier = invoiceChargedPrices(object).map((price) => planOfPrice(prices, price)).find((plan): plan is PlanId => plan !== undefined);
      if (event.type === "invoice.payment_failed") {
        const applied = await person.applySubscription({ subscriptionId, state: "past_due", periodEnd: undefined, eventAt: event.created, paymentFailed: true });
        if (applied) {
          const summary = await person.subscriptionSummary();
          await dir.mirrorSubscription({ githubId: owner, state: summary.state, periodEnd: summary.periodEnd, eventAt: event.created });
          // ENG-1003: the renewal payment failed email, after the state is applied (flag-gated inside).
          // A card trial whose first charge failed never gets the 3-day grace, so the copy would be wrong.
          if (await person.pastDueGraceHolds(subscriptionId, c.now())) await renewalPaymentFailedEmail(c, owner, object, tier);
        }
        return "plan_past_due";
      }
      const end = invoicePeriodEnd(object);
      const amount = invoiceAmount(object);
      // The subscription's first payment, same id as the Checkout's row (a card trial's first
      // real charge lands here). A renewal keeps the id already written, so it adds nothing.
      if (amount > 0) {
        const checkout = await dir.paidCheckoutBySubscription(subscriptionId);
        // ENG-988: a subscription's metadata carries the Checkout's visitor_id; fill it on the paid row.
        const visitorId = cleanVisitorId(invoiceMetadata?.visitor_id) ?? cleanVisitorId(invoiceSubscription(object).metadata?.visitor_id) ?? null;
        await recordFunnel(c, {
          id: `paid:${subscriptionId}`,
          at: event.created * 1000,
          event: "paid",
          account: owner,
          ...(visitorId ? { visitor: visitorId } : {}),
          props: { ...(tier ? { plan: tier } : {}), amountCents: Math.round(amount), ...(checkout?.promo_coupon ? { promo: checkout.promo_coupon } : {}) },
        });
      }
      const prior = (await person.listSubscriptions()).find((sub) => sub.subscriptionId === subscriptionId);
      const wasDunning = prior !== undefined && (prior.state === "past_due" || prior.paymentFailed);
      // ENG-1130 follow-up: a $0 invoice (zero-net proration, or a 100% coupon/credit) must not
      // confirm a held portal upgrade or raise the tier without money paid for the new price.
      const pendingTier = prior && prior.state !== "canceled" && isPlanId(prior.pendingTier) ? prior.pendingTier : null;
      const prevTier = prior && (prior.state === "active" || prior.state === "past_due") && isPlanId(prior.tier) ? prior.tier : null;
      const paidCents = invoicePaidCents(object);
      const positivePrices = invoicePositivePrices(object);
      let upgradeHeld = false;
      let confirmedTier: PlanId | undefined;
      if (pendingTier !== null) {
        const pendingPrice = prices[pendingTier];
        if (paidCents > 0 && pendingPrice !== undefined && positivePrices.includes(pendingPrice)) confirmedTier = pendingTier;
        else upgradeHeld = true;
      } else if (tier !== undefined && prevTier !== null && isPriceUpgrade(prevTier, tier) && !(paidCents > 0 && prices[tier] !== undefined && positivePrices.includes(prices[tier]!))) {
        upgradeHeld = true;
      } else {
        confirmedTier = tier;
      }
      // ENG-1135: the first payment of a new subscription (billing_reason subscription_create,
      // money taken) is checked against the card's CVC check and country before the plan is
      // granted. The claim usually checked it already (one verdict per subscription id); this
      // covers a subscription nobody claimed and a claim whose lookup failed. When Stripe can't
      // be read the event answers 500 so Stripe retries, and nothing is granted meanwhile.
      if (isFirstPlanPayment(event)) {
        const review = await reviewFirstPlanPayment(c, event);
        if (review.status === "unavailable") throw new PaymentReviewUnavailable();
      }
      // ENG-1135: on a hold the plan is not granted and none of the paid steps run: no
      // first-payment note, trial end, payment row, referral credit or emails. The subscription
      // state is still recorded; release (POST /admin/payment-review/release) runs the rest.
      const applied = await person.applySubscription({ subscriptionId, state: "active", periodEnd: end, eventAt: event.created, paymentFailed: false, ...(confirmedTier ? { tier: confirmedTier } : {}) });
      if (await isReviewHeld(c, subscriptionId)) {
        if (applied) {
          const summary = await person.subscriptionSummary();
          await dir.mirrorSubscription({ githubId: owner, state: summary.state, periodEnd: summary.periodEnd, eventAt: event.created });
        }
        return applied ? "plan_payment_review" : "stale";
      }

      // The first money taken (a trial's $0 invoice isn't a payment): it starts the refund window.
      if (amount > 0 && typeof object.id === "string") await person.noteFirstPayment({ invoiceId: object.id, at: event.created * 1000 });
      // Money taken while a card trial is open: the trial is over and the plan started (trials.ts).
      if (amount > 0) await trialFromInvoice(c, owner, object, subscriptionId);
      if (amount === 0 && object.billing_reason === "subscription_create") return applied ? "plan_trial_invoice" : "stale";
      const billed = tier ?? (await person.listSubscriptions()).find((sub) => sub.subscriptionId === subscriptionId)?.tier ?? (await person.billing()).tier;
      // Recorded for the revenue numbers; the owner's email is owner-payment-alerts.ts's.
      await dir.recordPayment({
        id: String(object.id),
        githubId: owner,
        kind: "pro",
        amountCents: Math.round(Number(object.total_excluding_tax ?? object.subtotal ?? object.amount_paid ?? 0)),
        at: event.created * 1000,
        renewal: object.billing_reason === "subscription_cycle",
        ...(billed ? { product: PLANS[billed].name } : {}),
      });
      if (applied) {
        const summary = await person.subscriptionSummary();
        await dir.mirrorSubscription({ githubId: owner, state: summary.state, periodEnd: summary.periodEnd, eventAt: event.created });
        // ENG-1003: the renewal paid email, after the state is applied (flag-gated inside).
        if (amount > 0) await renewalPaidEmail(c, owner, object, tier, wasDunning);
      }
      // ENG-1130 follow-up: a discounted/credited $0 upgrade invoice is kept pending for the owner
      // to review. A plain zero-net proration invoice (subtotal 0, no discount) doesn't alert.
      if (upgradeHeld && applied && (invoiceDiscountPercent(object) > 0 || (Number(object.subtotal ?? 0) > 0 && paidCents === 0))) {
        const oldTier = prevTier;
        const newTier = pendingTier ?? tier;
        const subtotalUsd = Number(object.subtotal ?? 0) / 100;
        const discountCents = ((object.total_discount_amounts ?? []) as Array<{ amount?: number }>).reduce((sum, entry) => sum + (typeof entry.amount === "number" ? entry.amount : 0), 0);
        await alert(c, [
          {
            subject: `dl.new: $0 upgrade invoice kept pending for review (${accountIdOf(owner)})`,
            text: `Account ${accountIdOf(owner)}: a $0 upgrade invoice ${String(object.id)} (${oldTier ? PLANS[oldTier].name : "unknown"} -> ${newTier ? PLANS[newTier].name : "unknown"}) was not applied. Subtotal ${usd(subtotalUsd)}, discount ${usd(discountCents / 100)}. The upgrade stays pending until a positive payment for the new price.`,
          },
        ]);
      }
      const freeMonthly = await referralFreeMonth(c, typeof object.id === "string" ? object.id : undefined, owner, tier, amount, referralPathChosen(invoiceMetadata), invoiceDiscountPercent(object) > 0);
      if (upgradeHeld) return applied ? "plan_upgrade_unpaid_zero" : "stale";
      return applied ? (freeMonthly ? "plan_active_referral_month" : "plan_active") : "stale";
    }
    case "customer.subscription.trial_will_end":
      // The launch offer's coupon onto a trialing subscription before its first real charge.
      return `plan_${await trialWillEnd(c, object)}`;
    case "customer.subscription.updated":
    case "customer.subscription.deleted": {
      if (typeof object.id !== "string") return "ignored";
      if (owner === undefined) return "plan_unclaimed";
      const state = event.type === "customer.subscription.deleted" ? "canceled" : planState(object.status);
      const tier = planOfPrice(prices, subscriptionPrice(object));
      // A Customer Portal plan change rewrites the item price but leaves metadata.plan at the old
      // plan; growth-payments.ts falls back to metadata.plan when no price is mapped, so keep it
      // equal to the price's plan. Never fail the webhook over this.
      if (event.type === "customer.subscription.updated" && tier && object.metadata?.plan !== tier) {
        const key = c.config.stripe.secretKey;
        if (key) {
          try {
            await stripeRequest(c.fetch, key, "POST", `/v1/subscriptions/${encodeURIComponent(object.id)}`, { metadata: { plan: tier } });
          } catch (error) {
            console.error("subscription metadata update failed", error instanceof StripeError ? `stripe ${error.status}` : "error");
          }
        }
      }
      const end = periodEnd(object);
      // ENG-745: the subscription's item quantity keeps the account's seats in sync (add/remove,
      // Stripe Dashboard, a portal quantity change).
      const person = account(c, owner);
      const existing = (await person.listSubscriptions()).find((row) => row.subscriptionId === object.id);
      const currentTier = existing !== undefined && (existing.state === "active" || existing.state === "past_due") && isPlanId(existing.tier) ? existing.tier : null;
      // ENG-1130: a plan change can be invoiced later (proration_behavior=create_prorations in the
      // Customer Portal), so a move to a higher-priced plan is held as pending until its invoice is
      // paid; only invoice.paid (or the in-app upgrade, which invoices now) raises the tier.
      const unconfirmedUpgrade = tier !== undefined && currentTier !== null && isPriceUpgrade(currentTier, tier);
      const holdTier = event.type === "customer.subscription.updated" && state !== "canceled" && unconfirmedUpgrade;
      const applied = await person.applySubscription({
        subscriptionId: object.id,
        state,
        periodEnd: end,
        cancelAtPeriodEnd: cancelsAtPeriodEnd(object),
        eventAt: event.created,
        seats: subscriptionQuantity(object),
        ...(tier !== undefined && !unconfirmedUpgrade ? { tier } : {}),
        ...(holdTier && tier !== undefined ? { pendingTier: tier } : {}),
        trial: event.type === "customer.subscription.deleted" ? { trialing: false, trialEnd: null } : subscriptionTrial(object),
      });
      if (applied) {
        const summary = await person.subscriptionSummary();
        await dir.mirrorSubscription({ githubId: owner, state: summary.state, periodEnd: summary.periodEnd, eventAt: event.created });
      }
      // Churn: the subscription ended (cancelled now, or at its period end). One row per
      // subscription id, however many times Stripe delivers the event.
      if (applied && event.type === "customer.subscription.deleted") {
        await recordFunnel(c, { id: `cancel:${object.id}`, at: event.created * 1000, event: "cancelled", account: owner, props: { ...(tier ? { plan: tier } : {}) } });
      }
      // A card trial over in Stripe (its plan started, or it was canceled) closes here (trials.ts).
      if (applied) await trialFromSubscription(c, owner, object, event.type === "customer.subscription.deleted");
      // The founder's follow-up after a cancellation (cancel_why): on the event that sets the
      // subscription to cancel at its period end, or ends it. Never on the update that undoes a
      // cancellation, and never twice (the claim is keyed on the subscription id). ENG-753: not
      // when the account keeps another active subscription (it didn't churn).
      if (applied) {
        const others = (await person.listSubscriptions()).some((sub) => sub.subscriptionId !== object.id && (sub.state === "active" || sub.state === "past_due"));
        if (!others) await sendCancelEmail(c, owner, object, tier, event.type);
      }
      return applied ? (holdTier ? "plan_upgrade_pending" : `plan_${state}`) : "stale";
    }
  }
  return "ignored";
}

