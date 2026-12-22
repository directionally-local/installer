/**
 * ENG-720: the live business dashboard at GET /live (Sina's ask, 17 Dec).
 *
 * One server-rendered page on every request. Every source is fetched fresh and in parallel:
 *   - Stripe: MRR from GET /v1/subscriptions?status=active on every load, using our rule
 *     (ENG-484): active subscriptions at list price, monthly-normalised, leaving out those whose
 *     cancel date is their next period boundary; a cancel date further out still counts.
 *   - Cloudflare GraphQL: site visits to dl.new (real-browser HTML page loads, bots out).
 *   - The funnel log (Directory): installs, sign-ups, first requests, paid.
 *   - The referral tables (Directory): sign-ups and paid by referral code.
 *   - Attribution (Directory, campaign-readout.ts): sign-ups and paid subscriptions by first touch.
 *   - How they found us (Directory, found-us.ts): the referring site and the "How did you hear about
 *     dl?" answer of the sign-ups that carried no campaign tag.
 *   - directionallylocal.com's /api/funnel and /api/ai-referrals: site page views by source and
 *     AI-assistant referrals.
 *
 * Each tile carries its own fetched-at time and renders its own error when its source fails;
 * nothing is cached and no old number is shown. Internal accounts are left out everywhere they
 * can be attributed: internal_accounts, admins and the LIVE_DASHBOARD_EXCLUDE Worker secret.
 *
 * Access: the page sits behind a Cloudflare Access application (Sina's email only). The Worker
 * checks the Cf-Access-Jwt-Assertion token against the team's JWKS and requires the issuer, the
 * application audience (CF_ACCESS_AUD) and the expiry, then checks the email against the
 * LIVE_DASHBOARD_EMAILS secret. Without CF_ACCESS_TEAM_DOMAIN or CF_ACCESS_AUD the page answers
 * 503 and serves nothing.
 */
import { base64urlDecode } from "../../shared/src/auth.js";
import { parseAccountId } from "./accounts.js";
import type { Ctx, Env } from "./app.js";
import type { DirectoryObject } from "./directory-object.js";
import { STRIPE_API, formEncode } from "./stripe.js";
import { DAY_MS } from "./week.js";
import type { LiveActivityStats, LiveBurnStats, LiveCacheStats, LiveCohortStats, LiveExclusions, LiveRange, LiveRangeStats, LiveReferrals } from "./live-stats.js";
import { parseLiveBucket, parseLiveTab, resolveLiveRange } from "./live-stats.js";
import { dashboardHeaders, nonce } from "./dashboard-page.js";
import {
  liveHref,
  renderActivityTile,
  renderAiReferralsTile,
  renderAttributionTile,
  renderBurnTile,
  renderCacheTile,
  renderCohortsTile,
  renderFoundUsTile,
  renderFunnelTile,
  renderGrowthTile,
  renderLiveDenied,
  renderLiveFoot,
  renderLiveHead,
  renderMrrTile,
  renderPaidTile,
  renderReferralsTile,
  renderSiteFunnelTile,
  renderTileOpen,
} from "./live-dashboard-page.js";

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

/** One source's answer: its data and when it was fetched, or the error and when it failed. */
export type Tile<T> = { ok: true; fetchedAt: number; data: T } | { ok: false; fetchedAt: number; error: string };

/** Every source's own deadline; one slow source fails alone. */
export const SOURCE_TIMEOUT_MS = 6_000;
/** The most subscription pages one MRR read will page through (100 subscriptions per page). */
export const MAX_SUBSCRIPTION_PAGES = 100;

const ACCESS_LEEWAY_S = 60;
const ACCESS_JWKS_MAX_AGE_MS = 6 * 3_600_000;
const ACCESS_FETCH_TIMEOUT_MS = 8_000;
const DEFAULT_SITE_BASE = "https://directionallylocal.com";
const SITE_DAYS = 28;

// ─── Access (Cloudflare Access) ─────────────────────────────────────────────

export interface AccessGrant {
  ok: true;
  email: string;
}
export interface AccessDenied {
  ok: false;
  status: number;
  heading: string;
  message: string;
}
export type AccessResult = AccessGrant | AccessDenied;

/** The allowlist from LIVE_DASHBOARD_EMAILS (comma-separated, lowercased). */
export function allowedEmails(raw: string | undefined): string[] {
  return (raw ?? "")
    .split(",")
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
}

/** The Access team domain, normalised: `team.cloudflareaccess.com`; undefined when unset or malformed. */
export function accessTeamDomain(raw: string | undefined): string | undefined {
  const domain = (raw ?? "")
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/\/+$/, "")
    .toLowerCase();
  return /^[a-z0-9.-]+\.[a-z]{2,}$/.test(domain) ? domain : undefined;
}

interface AccessKeyCache {
  keys: Map<string, CryptoKey>;
  until: number;
}
const accessKeys = new Map<string, AccessKeyCache>();

/** Forgets the cached Access signing keys (tests). */
export function resetAccessKeyCache(): void {
  accessKeys.clear();
}

/** Whether the request may see the page: a Cloudflare Access token for an allowed email. */
export async function checkAccess(input: { request: Request; env: Env; fetch: Fetch; nowMs: number }): Promise<AccessResult> {
  const emails = allowedEmails(input.env.LIVE_DASHBOARD_EMAILS);
  if (emails.length === 0) {
    return { ok: false, status: 403, heading: "Not allowed", message: "No one is on the dashboard's allowlist: set LIVE_DASHBOARD_EMAILS." };
  }
  const team = accessTeamDomain(input.env.CF_ACCESS_TEAM_DOMAIN);
  if (!team) {
    return {
      ok: false,
      status: 503,
      heading: "Access isn't configured",
      message: "Set CF_ACCESS_TEAM_DOMAIN to the Cloudflare Access team domain and put a Cloudflare Access application in front of this page.",
    };
  }
  const audience = (input.env.CF_ACCESS_AUD ?? "").trim();
  if (!audience) {
    return {
      ok: false,
      status: 503,
      heading: "Access isn't configured",
      message: "Set CF_ACCESS_AUD to the Cloudflare Access application's AUD tag.",
    };
  }
  const token = input.request.headers.get("Cf-Access-Jwt-Assertion");
  if (!token) {
    return { ok: false, status: 403, heading: "Sign in through Cloudflare Access", message: "This page only answers requests that passed Cloudflare Access." };
  }
  const claims = await verifyAccessToken(token, { teamDomain: team, audience, nowMs: input.nowMs }, input.fetch);
  if (!claims) {
    return { ok: false, status: 403, heading: "Not allowed", message: "The Cloudflare Access token is missing, expired, or not for this application." };
  }
  const email = typeof claims.email === "string" ? claims.email.trim().toLowerCase() : "";
  if (!email || !emails.includes(email)) {
    return { ok: false, status: 403, heading: "Not allowed", message: "This account isn't allowed to see the dashboard." };
  }
  const headerEmail = (input.request.headers.get("Cf-Access-Authenticated-User-Email") ?? "").trim().toLowerCase();
  if (headerEmail && headerEmail !== email) {
    return { ok: false, status: 403, heading: "Not allowed", message: "The Cloudflare Access headers disagree about who is signed in." };
  }
  return { ok: true, email };
}

/** The claims of an Access JWT that passes signature, issuer, audience and expiry checks. */
export async function verifyAccessToken(token: string, expected: { teamDomain: string; audience: string; nowMs: number }, fetcher: Fetch): Promise<Record<string, unknown> | undefined> {
  const parts = token.split(".");
  if (parts.length !== 3) return undefined;
  const [headerPart, payloadPart, signaturePart] = parts as [string, string, string];
  let header: Record<string, unknown>;
  let claims: Record<string, unknown>;
  try {
    header = JSON.parse(new TextDecoder().decode(base64urlDecode(headerPart))) as Record<string, unknown>;
    claims = JSON.parse(new TextDecoder().decode(base64urlDecode(payloadPart))) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  if (header.alg !== "RS256" || typeof header.kid !== "string") return undefined;
  const key = await accessKey(expected.teamDomain, header.kid, expected.nowMs, fetcher);
  if (!key) return undefined;
  let valid = false;
  try {
    valid = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, base64urlDecode(signaturePart), new TextEncoder().encode(`${headerPart}.${payloadPart}`));
  } catch {
    return undefined;
  }
  if (!valid) return undefined;
  const now = Math.floor(expected.nowMs / 1000);
  if (claims.iss !== `https://${expected.teamDomain}`) return undefined;
  const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!audience.includes(expected.audience)) return undefined;
  if (typeof claims.exp !== "number" || claims.exp + ACCESS_LEEWAY_S <= now) return undefined;
  if (typeof claims.iat === "number" && claims.iat - ACCESS_LEEWAY_S > now) return undefined;
  if (claims.type !== undefined && claims.type !== "app") return undefined;
  return claims;
}

async function accessKey(teamDomain: string, kid: string, nowMs: number, fetcher: Fetch): Promise<CryptoKey | undefined> {
  const cached = accessKeys.get(teamDomain);
  if (cached && cached.until > nowMs && cached.keys.has(kid)) return cached.keys.get(kid);
  const fresh = await fetchAccessKeys(teamDomain, nowMs, fetcher);
  if (fresh) accessKeys.set(teamDomain, fresh);
  return accessKeys.get(teamDomain)?.keys.get(kid);
}

async function fetchAccessKeys(teamDomain: string, nowMs: number, fetcher: Fetch): Promise<AccessKeyCache | undefined> {
  try {
    const response = await fetcher(`https://${teamDomain}/cdn-cgi/access/certs`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(ACCESS_FETCH_TIMEOUT_MS) });
    if (!response.ok) return undefined;
    const body = (await response.json()) as { keys?: unknown };
    if (!Array.isArray(body.keys)) return undefined;
    const keys = new Map<string, CryptoKey>();
    for (const jwk of body.keys as Array<Record<string, unknown>>) {
      if (jwk.kty !== "RSA" || typeof jwk.kid !== "string" || typeof jwk.n !== "string" || typeof jwk.e !== "string") continue;
      if (jwk.use !== undefined && jwk.use !== "sig") continue;
      try {
        keys.set(jwk.kid, await crypto.subtle.importKey("jwk", { kty: "RSA", n: jwk.n, e: jwk.e, alg: "RS256", ext: true }, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]));
      } catch {
        // A key we can't read is skipped; a token signed with it fails.
      }
    }
    const maxAge = /max-age=(\d+)/.exec(response.headers.get("cache-control") ?? "");
    const ttl = Math.min(maxAge ? Number(maxAge[1]) * 1000 : 3_600_000, ACCESS_JWKS_MAX_AGE_MS);
    return { keys, until: nowMs + ttl };
  } catch {
    return undefined;
  }
}

// ─── Accounts the dashboard leaves out ──────────────────────────────────────

/** The admin ids plus LIVE_DASHBOARD_EXCLUDE (acct_ ids, numeric ids or logins) as exclusions. */
export function liveExclusions(config: { adminGithubIds: ReadonlySet<number> }, raw: string | undefined): Required<LiveExclusions> {
  const accounts = new Set<number>();
  for (const id of config.adminGithubIds) accounts.add(id);
  const logins = new Set<string>();
  for (const rawItem of (raw ?? "").split(",")) {
    const item = rawItem.trim();
    if (!item) continue;
    if (item.startsWith("acct_")) {
      const parsed = parseAccountId(item);
      if (parsed !== undefined) accounts.add(parsed);
      else logins.add(item.toLowerCase());
    } else if (/^\d+$/.test(item)) {
      accounts.add(Number(item));
    } else {
      logins.add(item.toLowerCase());
    }
  }
  return { excludeAccounts: [...accounts], excludeLogins: [...logins] };
}

// ─── Tiles ──────────────────────────────────────────────────────────────────

function tileError(error: unknown): string {
  if (error instanceof Error) {
    if (error.name === "AbortError" || error.name === "TimeoutError") return `timed out after ${SOURCE_TIMEOUT_MS / 1000}s`;
    return `${error.name}: ${error.message}`.slice(0, 220);
  }
  return String(error).slice(0, 220);
}

/** Runs one source under its own deadline; never rejects. */
export async function runTile<T>(clock: () => number, run: (signal: AbortSignal) => Promise<T>): Promise<Tile<T>> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SOURCE_TIMEOUT_MS);
  try {
    const data = await run(controller.signal);
    return { ok: true, fetchedAt: clock(), data };
  } catch (error) {
    return { ok: false, fetchedAt: clock(), error: tileError(error) };
  } finally {
    clearTimeout(timer);
  }
}

// ─── Stripe: MRR ────────────────────────────────────────────────────────────

export interface MrrData {
  /** Current MRR in cents (USD). */
  mrrCents: number;
  activeSubscriptions: number;
  renewingSubscriptions: number;
  endingSubscriptions: number;
}

function isoSeconds(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
}

function stripeErrorMessage(parsed: Record<string, unknown>, status: number): string {
  const error = parsed.error as { code?: unknown; message?: unknown } | undefined;
  const code = typeof error?.code === "string" ? ` ${error.code}` : "";
  const message = typeof error?.message === "string" ? error.message : typeof parsed.message === "string" ? parsed.message : "";
  return `HTTP ${status}${code}${message ? `: ${message}` : ""}`;
}

/** MRR from Stripe on every page load: GET /v1/subscriptions?status=active under our rule (ENG-484). */
export async function stripeMrr(input: { now: number; key: string | undefined; fetch: Fetch; signal: AbortSignal }): Promise<MrrData> {
  const { key, fetch: fetcher, signal, now } = input;
  if (!key) throw new Error("STRIPE_READ_KEY is not set");
  return subscriptionsMrr({ key, fetch: fetcher, now, signal });
}

export interface SubscriptionShape {
  id?: unknown;
  status?: unknown;
  cancel_at_period_end?: unknown;
  cancel_at?: unknown;
  current_period_end?: unknown;
  trial_end?: unknown;
  items?: { data?: unknown };
}

/**
 * One subscription's contribution to MRR under the documented filter: active subscriptions at
 * list price, monthly-normalised, leaving out trials and subscriptions that end at their next
 * period boundary (cancel_at_period_end, or cancel_at at/before the current period end — this
 * Stripe API keeps cancel_at_period_end false and dates a scheduled cancellation in cancel_at).
 */
export function subscriptionMonthlyCents(sub: SubscriptionShape, nowMs: number): { active: boolean; renewing: boolean; cents: number } {
  if (sub.status !== "active") return { active: false, renewing: false, cents: 0 };
  const trialEnd = typeof sub.trial_end === "number" ? sub.trial_end * 1000 : null;
  if (trialEnd !== null && trialEnd > nowMs) return { active: true, renewing: false, cents: 0 };
  const items = Array.isArray(sub.items?.data) ? (sub.items.data as Array<Record<string, unknown>>) : [];
  let periodEndMs: number | null = null;
  const consider = (value: unknown) => {
    if (typeof value === "number" && Number.isFinite(value)) {
      const ms = value * 1000;
      if (periodEndMs === null || ms > periodEndMs) periodEndMs = ms;
    }
  };
  consider(sub.current_period_end);
  for (const item of items) consider(item.current_period_end);
  const cancelAt = typeof sub.cancel_at === "number" ? sub.cancel_at * 1000 : null;
  const ending = sub.cancel_at_period_end === true || (cancelAt !== null && (periodEndMs === null || cancelAt <= periodEndMs));
  if (ending) return { active: true, renewing: false, cents: 0 };
  let cents = 0;
  for (const item of items) {
    const price = item.price as Record<string, unknown> | undefined;
    if (!price || typeof price !== "object") continue;
    if (price.type !== undefined && price.type !== "recurring") continue;
    const recurring = price.recurring as Record<string, unknown> | undefined;
    if (!recurring || typeof recurring.interval !== "string") continue;
    if (recurring.usage_type !== undefined && recurring.usage_type !== "licensed") continue;
    if (typeof price.currency === "string" && price.currency.toLowerCase() !== "usd") continue;
    const amount = typeof price.unit_amount === "number" ? price.unit_amount : typeof price.unit_amount_decimal === "string" ? Number(price.unit_amount_decimal) : Number.NaN;
    if (!Number.isFinite(amount)) continue;
    const quantity = typeof item.quantity === "number" ? item.quantity : 1;
    const intervalCount = typeof recurring.interval_count === "number" && recurring.interval_count > 0 ? recurring.interval_count : 1;
    const factor =
      recurring.interval === "month"
        ? 1 / intervalCount
        : recurring.interval === "year"
          ? 1 / (12 * intervalCount)
          : recurring.interval === "week"
            ? 52 / 12 / intervalCount
            : recurring.interval === "day"
              ? 365 / 12 / intervalCount
              : NaN;
    if (!Number.isFinite(factor)) continue;
    cents += amount * quantity * factor;
  }
  return { active: true, renewing: true, cents: Math.round(cents) };
}

/** The documented subscription filter: GET /v1/subscriptions?status=active, summed at list price. */
export async function subscriptionsMrr(input: { key: string; fetch: Fetch; now: number; signal: AbortSignal }): Promise<MrrData> {
  const { key, fetch: fetcher, now, signal } = input;
  let mrrCents = 0;
  let activeSubscriptions = 0;
  let renewingSubscriptions = 0;
  let endingSubscriptions = 0;
  let startingAfter: string | undefined;
  for (let page = 0; ; page += 1) {
    if (page >= MAX_SUBSCRIPTION_PAGES) throw new Error(`Stripe subscriptions: more than ${MAX_SUBSCRIPTION_PAGES} pages`);
    const params = formEncode({
      status: "active",
      limit: 100,
      expand: ["data.items.data.price"],
      ...(startingAfter ? { starting_after: startingAfter } : {}),
    });
    const response = await fetcher(`${STRIPE_API}/v1/subscriptions?${params}`, {
      method: "GET",
      headers: { authorization: `Bearer ${key}`, accept: "application/json" },
      signal,
    });
    const parsed = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    if (!response.ok) throw new Error(`Stripe subscriptions ${stripeErrorMessage(parsed, response.status)}`);
    const list = Array.isArray(parsed.data) ? (parsed.data as SubscriptionShape[]) : [];
    for (const sub of list) {
      const view = subscriptionMonthlyCents(sub, now);
      if (!view.active) continue;
      activeSubscriptions += 1;
      if (view.renewing) {
        renewingSubscriptions += 1;
        mrrCents += view.cents;
      } else {
        endingSubscriptions += 1;
      }
    }
    if (parsed.has_more !== true) break;
    const lastId = list[list.length - 1]?.id;
    if (list.length === 0 || typeof lastId !== "string") throw new Error("Stripe subscriptions: has_more is true without a cursor");
    startingAfter = lastId;
  }
  return { mrrCents, activeSubscriptions, renewingSubscriptions, endingSubscriptions };
}

// ─── Cloudflare GraphQL: site visits ────────────────────────────────────────

export interface VisitCounts {
  today: number;
  last7d: number;
  last28d: number;
}

const VISITS_QUERY = `query($z:String!,$t0:Time!,$t1:Time!,$w0:Time!,$w1:Time!,$m0:Time!,$m1:Time!){
  viewer {
    zones(filter: { zoneTag: $z }) {
      today: httpRequestsAdaptiveGroups(limit: 2000, filter: { datetime_geq: $t0, datetime_lt: $t1, requestSource: "eyeball", edgeResponseContentTypeName: "html", userAgentBrowser_neq: "Unknown" }) { count dimensions { userAgentBrowser } }
      week: httpRequestsAdaptiveGroups(limit: 2000, filter: { datetime_geq: $w0, datetime_lt: $w1, requestSource: "eyeball", edgeResponseContentTypeName: "html", userAgentBrowser_neq: "Unknown" }) { count dimensions { userAgentBrowser } }
      month: httpRequestsAdaptiveGroups(limit: 2000, filter: { datetime_geq: $m0, datetime_lt: $m1, requestSource: "eyeball", edgeResponseContentTypeName: "html", userAgentBrowser_neq: "Unknown" }) { count dimensions { userAgentBrowser } }
    }
  }
}`;

function browserVisits(rows: unknown): number {
  if (!Array.isArray(rows)) return 0;
  let total = 0;
  for (const row of rows as Array<{ count?: unknown; dimensions?: { userAgentBrowser?: unknown } }>) {
    const browser = typeof row.dimensions?.userAgentBrowser === "string" ? row.dimensions.userAgentBrowser.toLowerCase() : "";
    if (browser.includes("bot")) continue;
    if (typeof row.count === "number") total += row.count;
  }
  return total;
}

/** Site visits to dl.new from Cloudflare's zone logs: real-browser HTML page loads, bots out. */
export async function cloudflareVisits(input: { zoneId: string | undefined; token: string | undefined; now: number; fetch: Fetch; signal: AbortSignal }): Promise<VisitCounts> {
  const { zoneId, token, now, fetch: fetcher, signal } = input;
  if (!token) throw new Error("CF_ANALYTICS_TOKEN is not set");
  if (!zoneId) throw new Error("CF_ANALYTICS_ZONE_ID is not set");
  const dayStart = Math.floor(now / DAY_MS) * DAY_MS;
  const response = await fetcher("https://api.cloudflare.com/client/v4/graphql", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({
      query: VISITS_QUERY,
      variables: { z: zoneId, t0: isoSeconds(dayStart), t1: isoSeconds(now), w0: isoSeconds(now - 7 * DAY_MS), w1: isoSeconds(now), m0: isoSeconds(now - 28 * DAY_MS), m1: isoSeconds(now) },
    }),
    signal,
  });
  const parsed = (await response.json().catch(() => ({}))) as { errors?: Array<{ message?: string }>; data?: { viewer?: { zones?: Array<Record<string, unknown>> } } };
  if (!response.ok) throw new Error(`Cloudflare GraphQL HTTP ${response.status}`);
  if (Array.isArray(parsed.errors) && parsed.errors.length > 0) throw new Error(`Cloudflare GraphQL: ${String(parsed.errors[0]?.message ?? "error").slice(0, 160)}`);
  const zone = parsed.data?.viewer?.zones?.[0];
  if (!zone) throw new Error("Cloudflare GraphQL returned no zone");
  return { today: browserVisits(zone.today), last7d: browserVisits(zone.week), last28d: browserVisits(zone.month) };
}

const VISITS_RANGE_QUERY = `query($z:String!,$t0:Time!,$t1:Time!){
  viewer {
    zones(filter: { zoneTag: $z }) {
      range: httpRequestsAdaptiveGroups(limit: 2000, filter: { datetime_geq: $t0, datetime_lt: $t1, requestSource: "eyeball", edgeResponseContentTypeName: "html", userAgentBrowser_neq: "Unknown" }) { count dimensions { userAgentBrowser } }
    }
  }
}`;

/** Site visits to dl.new in [fromMs, toMs): real-browser HTML page loads, bots out. */
export async function cloudflareVisitsRange(input: { zoneId: string | undefined; token: string | undefined; fromMs: number; toMs: number; fetch: Fetch; signal: AbortSignal }): Promise<number> {
  const { zoneId, token, fromMs, toMs, fetch: fetcher, signal } = input;
  if (!token) throw new Error("CF_ANALYTICS_TOKEN is not set");
  if (!zoneId) throw new Error("CF_ANALYTICS_ZONE_ID is not set");
  const response = await fetcher("https://api.cloudflare.com/client/v4/graphql", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({
      query: VISITS_RANGE_QUERY,
      variables: { z: zoneId, t0: isoSeconds(fromMs), t1: isoSeconds(toMs) },
    }),
    signal,
  });
  const parsed = (await response.json().catch(() => ({}))) as { errors?: Array<{ message?: string }>; data?: { viewer?: { zones?: Array<Record<string, unknown>> } } };
  if (!response.ok) throw new Error(`Cloudflare GraphQL HTTP ${response.status}`);
  if (Array.isArray(parsed.errors) && parsed.errors.length > 0) throw new Error(`Cloudflare GraphQL: ${String(parsed.errors[0]?.message ?? "error").slice(0, 160)}`);
  const zone = parsed.data?.viewer?.zones?.[0];
  if (!zone) throw new Error("Cloudflare GraphQL returned no zone");
  return browserVisits(zone.range);
}

// ─── directionallylocal.com: site funnel and AI referrals ───────────────────

export interface SiteFunnelData {
  from: string;
  to: string;
  days: number;
  pageViews: number;
  byRef: Array<{ source: string; views: number }>;
  events: Array<{ event: string; count: number }>;
}

export interface AiReferralsData {
  from: string;
  to: string;
  days: number;
  total: number;
  byAssistant: Array<{ assistant: string; visits: number }>;
}

function numericEntries(raw: unknown): Array<[string, number]> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
  const out: Array<[string, number]> = [];
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value === "number" && Number.isFinite(value) && value > 0) out.push([key, value]);
  }
  return out.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

async function siteJson(fetcher: Fetch, url: string, token: string, signal: AbortSignal, label: string): Promise<Record<string, unknown>> {
  const response = await fetcher(url, { method: "GET", headers: { authorization: `Bearer ${token}`, accept: "application/json" }, signal });
  const parsed = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok) throw new Error(`${label} HTTP ${response.status}${response.status === 404 ? " (token refused?)" : ""}`);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(`${label} returned an unexpected body`);
  return parsed;
}

/** GET /api/funnel?days=N on directionallylocal.com (SITE_STATS_TOKEN): page views by referring source. */
export async function siteFunnel(input: { base: string; token: string | undefined; days?: number; fetch: Fetch; signal: AbortSignal }): Promise<SiteFunnelData> {
  const { base, token, fetch: fetcher, signal } = input;
  if (!token) throw new Error("SITE_STATS_TOKEN is not set");
  const days = input.days ?? SITE_DAYS;
  const body = await siteJson(fetcher, `${base}/api/funnel?days=${days}`, token, signal, "site funnel");
  const byEvent = numericEntries(body.byEvent);
  return {
    from: typeof body.from === "string" ? body.from : "",
    to: typeof body.to === "string" ? body.to : "",
    days: typeof body.days === "number" ? body.days : days,
    pageViews: byEvent.find(([event]) => event === "page_view")?.[1] ?? 0,
    byRef: numericEntries(body.pageViewsByRef)
      .slice(0, 12)
      .map(([source, views]) => ({ source, views })),
    events: byEvent.slice(0, 12).map(([event, count]) => ({ event, count })),
  };
}

/** GET /api/ai-referrals?days=N on directionallylocal.com: visits by AI assistant. */
export async function aiReferrals(input: { base: string; token: string | undefined; days?: number; fetch: Fetch; signal: AbortSignal }): Promise<AiReferralsData> {
  const { base, token, fetch: fetcher, signal } = input;
  if (!token) throw new Error("SITE_STATS_TOKEN is not set");
  const days = input.days ?? SITE_DAYS;
  const body = await siteJson(fetcher, `${base}/api/ai-referrals?days=${days}`, token, signal, "AI referrals");
  const byAssistant = numericEntries(body.byAssistant);
  const total = typeof body.total === "number" ? body.total : byAssistant.reduce((sum, [, visits]) => sum + visits, 0);
  return {
    from: typeof body.from === "string" ? body.from : "",
    to: typeof body.to === "string" ? body.to : "",
    days: typeof body.days === "number" ? body.days : days,
    total,
    byAssistant: byAssistant.slice(0, 12).map(([assistant, visits]) => ({ assistant, visits })),
  };
}

/** The site API's day window for a selected range, clamped to 1..365 days. */
export function liveSiteDays(range: LiveRange): number {
  return Math.min(365, Math.max(1, Math.round((range.toExclusiveMs - range.fromMs) / DAY_MS)));
}

// ─── The page: GET /live ────────────────────────────────────────────────────

/**
 * GET /live: the live business dashboard. Server-rendered on every request; each tile streams
 * as its own source settles, so a slow or failing source only delays or breaks its own tile.
 * `dir` is app.ts's `directory(c)` accessor (passed in so this module never imports app.ts at
 * runtime, which would drag in cloudflare:workers under node:test).
 */
export async function liveDashboard(c: Ctx, dir: (c: Ctx) => DirectoryObject): Promise<Response> {
  const method = c.request.method;
  if (method !== "GET" && method !== "HEAD") return renderLiveDenied(405, "Method not allowed", "GET /live only.");
  const nowMs = c.now();
  const access = await checkAccess({ request: c.request, env: c.env, fetch: c.fetch, nowMs });
  if (!access.ok) return renderLiveDenied(access.status, access.heading, access.message);

  const url = new URL(c.request.url);
  const tab = parseLiveTab(url.searchParams.get("tab"));
  const bucket = parseLiveBucket(url.searchParams.get("bucket"));
  const rangeParam = url.searchParams.get("range");
  const fromParam = url.searchParams.get("from");
  const toParam = url.searchParams.get("to");
  const earliest = rangeParam === "all" && !fromParam && !toParam ? await dir(c).liveEarliest().catch(() => null) : null;
  const range = resolveLiveRange({ from: fromParam, to: toParam, range: rangeParam, now: nowMs, earliest });
  const nav = { tab, range, bucket };
  const styleNonce = nonce();

  const exclusions = liveExclusions(c.config, c.env.LIVE_DASHBOARD_EXCLUDE);
  const siteBase = ((c.env.SITE_BASE_URL ?? "").trim() || DEFAULT_SITE_BASE).replace(/\/+$/, "");
  const clock = () => c.now();
  const dayHref = liveHref(nav, { bucket: "day" });
  const weekHref = liveHref(nav, { bucket: "week" });

  let tiles: Array<{ key: string; html: Promise<string> }>;
  if (tab === "retention") {
    const activity = runTile<LiveActivityStats>(clock, () => dir(c).liveActivity({ from: range.fromMs, to: range.toExclusiveMs, ...exclusions }));
    const cohorts = runTile<LiveCohortStats>(clock, () => dir(c).liveCohorts({ from: range.fromMs, to: range.toExclusiveMs, now: nowMs, ...exclusions }));
    tiles = [
      { key: "activity", html: activity.then((result) => renderActivityTile(result, { range })) },
      { key: "cohorts", html: cohorts.then((result) => renderCohortsTile(result, { range })) },
    ];
  } else if (tab === "token-burn") {
    const burn = runTile<LiveBurnStats>(clock, () => dir(c).liveBurn({ from: range.fromMs, to: range.toExclusiveMs, bucket, ...exclusions }));
    tiles = [{ key: "burn", html: burn.then((result) => renderBurnTile(result, { range, bucket, dayHref, weekHref })) }];
  } else if (tab === "cache") {
    const cache = runTile<LiveCacheStats>(clock, () => dir(c).liveCache({ from: range.fromMs, to: range.toExclusiveMs, bucket, ...exclusions }));
    tiles = [{ key: "cache", html: cache.then((result) => renderCacheTile(result, { range, bucket, dayHref, weekHref })) }];
  } else if (tab === "monetization") {
    const mrr = runTile(clock, (signal) => stripeMrr({ now: nowMs, key: c.env.STRIPE_READ_KEY, fetch: c.fetch, signal }));
    const stats = runTile<LiveRangeStats>(clock, () => dir(c).liveRange({ from: range.fromMs, to: range.toExclusiveMs, bucket, ...exclusions }));
    const referrals = runTile<LiveReferrals>(clock, () => dir(c).liveReferrals({ now: nowMs, from: range.fromMs, to: range.toExclusiveMs, ...exclusions }));
    const attribution = runTile(clock, () =>
      dir(c).campaignReadout({ from: range.fromMs, to: range.toExclusiveMs, adminIds: [...c.config.adminGithubIds], ...exclusions }),
    );
    tiles = [
      { key: "mrr", html: mrr.then((result) => renderMrrTile(result)) },
      { key: "paid", html: stats.then((result) => renderPaidTile(result, { range, bucket, dayHref, weekHref })) },
      { key: "referrals", html: referrals.then((result) => renderReferralsTile(result, { range })) },
      { key: "attribution", html: attribution.then((result) => renderAttributionTile(result, { range })) },
    ];
  } else {
    const stats = runTile<LiveRangeStats>(clock, () => dir(c).liveRange({ from: range.fromMs, to: range.toExclusiveMs, bucket, ...exclusions }));
    const visits = runTile(clock, (signal) =>
      cloudflareVisitsRange({ zoneId: c.env.CF_ANALYTICS_ZONE_ID, token: c.env.CF_ANALYTICS_TOKEN, fromMs: range.fromMs, toMs: range.toExclusiveMs, fetch: c.fetch, signal }),
    );
    const referrals = runTile<LiveReferrals>(clock, () => dir(c).liveReferrals({ now: nowMs, from: range.fromMs, to: range.toExclusiveMs, ...exclusions }));
    const attribution = runTile(clock, () =>
      dir(c).campaignReadout({ from: range.fromMs, to: range.toExclusiveMs, adminIds: [...c.config.adminGithubIds], ...exclusions }),
    );
    const foundUs = runTile(clock, () =>
      dir(c).foundUs({ from: range.fromMs, to: range.toExclusiveMs, adminIds: [...c.config.adminGithubIds], ...exclusions }),
    );
    const site = runTile(clock, (signal) => siteFunnel({ base: siteBase, token: c.env.SITE_STATS_TOKEN, days: liveSiteDays(range), fetch: c.fetch, signal }));
    const ai = runTile(clock, (signal) => aiReferrals({ base: siteBase, token: c.env.SITE_STATS_TOKEN, days: liveSiteDays(range), fetch: c.fetch, signal }));
    tiles = [
      { key: "growth", html: stats.then((result) => renderGrowthTile(result, { range, bucket, dayHref, weekHref })) },
      { key: "funnel", html: Promise.all([visits, stats]).then(([v, s]) => renderFunnelTile(v, s, { range })) },
      { key: "referrals", html: referrals.then((result) => renderReferralsTile(result, { range })) },
      { key: "attribution", html: attribution.then((result) => renderAttributionTile(result, { range })) },
      { key: "foundUs", html: foundUs.then((result) => renderFoundUsTile(result, { range })) },
      { key: "siteFunnel", html: site.then((result) => renderSiteFunnelTile(result)) },
      { key: "aiReferrals", html: ai.then((result) => renderAiReferralsTile(result)) },
    ];
  }

  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        controller.enqueue(encoder.encode(renderLiveHead({ email: access.email, now: nowMs, styleNonce, tab, range, bucket })));
        type Pending = { key: string; result?: string };
        const remaining: Array<{ entry: Pending; promise: Promise<Pending> }> = tiles.map(({ key, html }) => {
          const entry: Pending = { key };
          const promise = html.then((value) => {
            entry.result = value;
            return entry;
          });
          return { entry, promise };
        });
        while (remaining.length > 0) {
          const entry = await Promise.race(remaining.map((item) => item.promise));
          const index = remaining.findIndex((item) => item.entry === entry);
          if (index >= 0) remaining.splice(index, 1);
          controller.enqueue(encoder.encode(entry.result ?? renderTileOpen(entry.key, "Tile error", `<p class="error" role="alert">The tile returned no content.</p>`, nowMs)));
        }
        controller.enqueue(encoder.encode(renderLiveFoot()));
        controller.close();
      } catch {
        try {
          controller.close();
        } catch {
          // The client went away; nothing to do.
        }
      }
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/html; charset=utf-8", ...dashboardHeaders(styleNonce) },
  });
}
