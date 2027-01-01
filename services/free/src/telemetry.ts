/**
 * Anonymous install counts: one count per install script served (from the dl.new and
 * directionallylocal.run Workers) and one per install that finished (from install.sh itself).
 * Each body is a handful of allowlisted words; anything else is refused before storage. The
 * counts keep only per-day totals: no IP address, user agent, invite code or account. The one
 * exception is the finished-install count's random install id (ENG-889, funnel-events.ts): stored
 * on the funnel row, never in the daily totals, and linked to an account only when that computer
 * signs in.
 *
 * The dl.new plan page's two checkout steps (ENG-658) are the exception to "no user agent": a
 * checkout_clicked / checkout_redirected row keeps the browser's own user-agent string (control
 * characters stripped, at most 180 characters) and, on a redirect, Stripe's opaque Checkout
 * session id (cs_live_… / cs_test_…), so the row joins to the service's own checkout_started
 * row. Still anonymous: no IP, no login, no email, and the session id is Stripe's, not a person's.
 */

import { isPlanId, PLAN_IDS, type PlanId } from "./plan-prices.js";
import { cleanInstallId, cleanVisitorId, VISITOR_ID_RE } from "./funnel-events.js";

/**
 * Where a script was served. `run` is directionallylocal.run itself: a laptop and a server get
 * the same script from the same URL (`| sh`, or `| sudo DL_MODE=server sh`), so the split between them comes
 * from the install count's `mode`. `private_invite` is dl.new/i/<code>, once it serves a script.
 */
export const DOWNLOAD_ROUTES = ["home", "invite", "private_invite", "continue", "run"] as const;
export type DownloadRoute = (typeof DOWNLOAD_ROUTES)[number];
export const DOWNLOAD_CLIENTS = ["curl", "wget", "other"] as const;
export type DownloadClient = (typeof DOWNLOAD_CLIENTS)[number];

export const INSTALL_OS = ["darwin", "linux"] as const;
export const INSTALL_ARCH = ["arm64", "x64"] as const;
export const INSTALL_MODES = ["laptop", "server"] as const;
export const INSTALL_RESULTS = ["ok", "failed"] as const;
/** Which page the install started from: DL_INSTALL_VIA, set by the dl.new scripts; `run` otherwise. */
export const INSTALL_VIA = ["home", "invite", "continue", "run"] as const;
/** The step install.sh was on when it failed (see `stage` in install.sh). */
export const INSTALL_STEPS = ["preflight", "node", "install_dl", "path", "dl_up"] as const;
/**
 * What went wrong within the step, when install.sh knows (`REASON` in install.sh): Android's
 * Termux, a 32-bit ARM system, musl Linux, missing tar/gzip, a glibc too old for Node.js 24, and
 * the Node.js download's phases (fetch, download, checksum, unpack, run, unpatched). Stored with
 * the step as `step:reason` (node:run), so the table and its key are unchanged; a reason that
 * isn't in this list is dropped and the step is kept, so a newer script is still counted.
 */
export const INSTALL_FAIL_REASONS = ["termux", "arm32", "musl", "tools", "glibc", "fetch", "download", "checksum", "unpack", "run", "unpatched"] as const;

/** A body bigger than this is refused unread: a real one is under 200 bytes. */
export const MAX_TELEMETRY_BYTES = 1024;
const VERSION = /^\d{1,4}\.\d{1,4}\.\d{1,4}$/;

export interface DownloadCount {
  route: DownloadRoute;
  client: DownloadClient;
}

export interface InstallCount {
  os: (typeof INSTALL_OS)[number];
  arch: (typeof INSTALL_ARCH)[number];
  mode: (typeof INSTALL_MODES)[number];
  /** x.y.z, or "unknown" when the install failed before dl was there to ask. */
  dlVersion: string;
  result: (typeof INSTALL_RESULTS)[number];
  /** "" for an install that finished, or failed without saying where; `step:reason` when it said why. */
  failedStep: (typeof INSTALL_STEPS)[number] | `${(typeof INSTALL_STEPS)[number]}:${(typeof INSTALL_FAIL_REASONS)[number]}` | "";
  via: (typeof INSTALL_VIA)[number];
  /** ENG-889: the install script's random id (32 hex) when it sent a valid one; dropped when malformed. */
  installId?: string;
  /** ENG-988: the first-party visitor id (dl_vid) the install command carried, when valid; dropped when malformed. */
  visitorId?: string;
}

function oneOf<T extends string>(list: readonly T[], value: unknown): T | undefined {
  return typeof value === "string" && (list as readonly string[]).includes(value) ? (value as T) : undefined;
}

function object(input: unknown): Record<string, unknown> | undefined {
  return input && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : undefined;
}

/** `{route, client}`, both allowlisted, or a reason it was refused. Other keys are ignored. */
export function cleanDownload(input: unknown): DownloadCount | string {
  const raw = object(input);
  if (!raw) return "Send {route, client}.";
  const route = oneOf(DOWNLOAD_ROUTES, raw.route);
  if (!route) return `route is one of ${DOWNLOAD_ROUTES.join(", ")}.`;
  const client = oneOf(DOWNLOAD_CLIENTS, raw.client);
  if (!client) return `client is one of ${DOWNLOAD_CLIENTS.join(", ")}.`;
  return { route, client };
}

/** One finished install, every field allowlisted, or a reason it was refused. Other keys are ignored. */
export function cleanInstall(input: unknown): InstallCount | string {
  const raw = object(input);
  if (!raw) return "Send {os, arch, mode, dlVersion, result, failedStep?, failedReason?, via}.";
  const os = oneOf(INSTALL_OS, raw.os);
  if (!os) return `os is one of ${INSTALL_OS.join(", ")}.`;
  const arch = oneOf(INSTALL_ARCH, raw.arch);
  if (!arch) return `arch is one of ${INSTALL_ARCH.join(", ")}.`;
  const mode = oneOf(INSTALL_MODES, raw.mode);
  if (!mode) return `mode is one of ${INSTALL_MODES.join(", ")}.`;
  const result = oneOf(INSTALL_RESULTS, raw.result);
  if (!result) return `result is one of ${INSTALL_RESULTS.join(", ")}.`;
  const via = oneOf(INSTALL_VIA, raw.via);
  if (!via) return `via is one of ${INSTALL_VIA.join(", ")}.`;
  let dlVersion = "unknown";
  if (raw.dlVersion !== undefined && raw.dlVersion !== "") {
    if (typeof raw.dlVersion !== "string" || !VERSION.test(raw.dlVersion)) return "dlVersion is a version like 0.13.0.";
    dlVersion = raw.dlVersion;
  }
  let failedStep: InstallCount["failedStep"] = "";
  if (raw.failedStep !== undefined && raw.failedStep !== "") {
    const step = oneOf(INSTALL_STEPS, raw.failedStep);
    if (!step) return `failedStep is one of ${INSTALL_STEPS.join(", ")}.`;
    if (result === "ok") return "failedStep goes only with result failed.";
    const reason = oneOf(INSTALL_FAIL_REASONS, raw.failedReason);
    failedStep = reason ? `${step}:${reason}` : step;
  }
  const installId = cleanInstallId(raw.installId);
  const visitorId = cleanVisitorId(raw.visitorId);
  return { os, arch, mode, dlVersion, result, failedStep, via, ...(installId ? { installId } : {}), ...(visitorId ? { visitorId } : {}) };
}

/**
 * The website's two funnel steps (ENG-151), sent by dl.new's own pages with navigator.sendBeacon
 * as text/plain (no preflight): a unique visit, and the install command copied. The browser sends
 * only a random first-party id (the dl_vid cookie), the page path, the link's utm tags, the
 * referring host, the hero variant and, on a copy, the install method (curl or npm); never a
 * login, email, IP or prompt. Everything is allowlisted again here before a row is written, and
 * the visitor id only goes into the row's id
 * (visit:<id>:<utc-day> / copy:<id>:<utc-day>), never into the props.
 */
export const VISIT_VARIANTS = ["a", "b", "c", "d"] as const;
/** The install command the copy button copied: the curl one-liner or the npm one. */
export const INSTALL_METHODS = ["curl", "npm"] as const;
/**
 * A page the beacon runs on: the beacon runs on every public marketing/landing page (never
 * /account, /signin, /welcome or /claim/<token>); this is the allowlist of those paths. Query
 * strings are never sent: the site sends location.pathname.
 */
// Exported for the PostHog funnel forwarder (ENG-1231): a path that already passed this allowlist
// (marketing pages and /blog, /vs/ slugs only) is forwarded unmasked.
export const VISIT_PATH = /^\/(?:pricing|plan|continue|providers|trial|teams|free|caching|install|start|bill|support|blog|claude|t3|cursor|zed|grok|codex|opencode|cline|pi|vs\/[a-z0-9][a-z0-9-]{0,80}|blog\/[a-z0-9][a-z0-9-]{0,80})?$/;
/** A utm tag, the same shape the site's campaign counter keeps: lowercase and plain. */
const CAMPAIGN_TAG = /^[a-z0-9][a-z0-9._-]{0,63}$/;
/** ENG-1231: a homepage hero split-test arm (e5, f3, g2, or a/b/c/d); plain, short, no user data. */
export const HERO_VARIANT = /^[a-z0-9][a-z0-9_-]{0,15}$/;
const REFERRER_HOST = /^[a-z0-9](?:[a-z0-9.-]{0,98}[a-z0-9])?$/;

export interface WebEventInput {
  /** The dl_vid cookie: random, first-party, used only to de-dupe a person's rows per UTC day. */
  visitorId: string;
  path?: string;
  utm_source?: string;
  utm_campaign?: string;
  /** ENG-1231: the rest of the utm set and the landing path the site's beacon sends (attribution). */
  utm_medium?: string;
  utm_content?: string;
  landing_path?: string;
  /** The referring site's hostname (news.ycombinator.com); the page's own host is left out. */
  referrer?: string;
  /** ENG-1231: the homepage hero split-test arm as the site sends it (e5/f3/g2), not only a/b/c/d. */
  hero_variant?: string;
  /** The older a/b/c/d visit test (kept as `variant`). */
  variant?: (typeof VISIT_VARIANTS)[number];
  /** The install command the copy button copied (install_copied only). */
  method?: (typeof INSTALL_METHODS)[number];
}

/**
 * One website funnel event, every field allowlisted, or a reason it was refused. A missing or
 * malformed visitor id refuses the whole event; a bad optional field is only left out, so the
 * visit still counts without that tag.
 */
export function cleanWebEvent(input: unknown): WebEventInput | string {
  const raw = object(input);
  if (!raw) return "Send {visitorId, path?, utm_source?, utm_campaign?, referrer?, variant?}.";
  if (typeof raw.visitorId !== "string" || !VISITOR_ID_RE.test(raw.visitorId)) return "visitorId is a random id of 8 to 64 letters, digits, - or _.";
  const event: WebEventInput = { visitorId: raw.visitorId };
  const value = (name: string) => (typeof raw[name] === "string" ? (raw[name] as string).trim() : "");
  const path = value("path");
  if (VISIT_PATH.test(path)) event.path = path;
  const source = value("utm_source").toLowerCase();
  if (CAMPAIGN_TAG.test(source)) event.utm_source = source;
  const campaign = value("utm_campaign").toLowerCase();
  if (CAMPAIGN_TAG.test(campaign)) event.utm_campaign = campaign;
  let host = "";
  try { host = new URL(value("referrer")).hostname.toLowerCase(); } catch { /* no referrer, or not a URL */ }
  if (host && host !== "dl.new" && host !== "www.dl.new" && REFERRER_HOST.test(host)) event.referrer = host;
  const variant = value("variant").toLowerCase();
  if ((VISIT_VARIANTS as readonly string[]).includes(variant)) event.variant = variant as WebEventInput["variant"];
  // ENG-1231 (Ash review): the homepage hero split test (e5/f3/g2) arrives as `hero_variant`;
  // campaigns also send the rest of the utm set and a landing path. Same plain-tag shapes as above.
  const medium = value("utm_medium").toLowerCase();
  if (CAMPAIGN_TAG.test(medium)) event.utm_medium = medium;
  const content = value("utm_content").toLowerCase();
  if (CAMPAIGN_TAG.test(content)) event.utm_content = content;
  const hero = value("hero_variant").toLowerCase();
  if (HERO_VARIANT.test(hero)) event.hero_variant = hero;
  const landing = value("landing_path");
  if (VISIT_PATH.test(landing)) event.landing_path = landing;
  const method = oneOf(INSTALL_METHODS, raw.method);
  if (method) event.method = method;
  return event;
}

/** The dl.new plan page's two checkout steps (ENG-658): the click reached the API, then the browser navigated to Stripe. */
export const CHECKOUT_PHASES = ["clicked", "redirected"] as const;
export type CheckoutPhase = (typeof CHECKOUT_PHASES)[number];
/** Stripe's own Checkout session id: opaque, and the same id the service's checkout_started row is keyed by. */
const CHECKOUT_SESSION = /^cs_(live|test)_[A-Za-z0-9]{10,}$/;
/** Control characters a user agent may carry; stripped before the string is kept. */
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/g;

export interface CheckoutEventInput {
  phase: CheckoutPhase;
  plan: PlanId;
  /** The page had a dl.new session; never the session or the person. */
  signedIn: boolean;
  /** ENG-988: the page's first-party visitor id (dl_vid), when valid. */
  visitorId?: string;
  /** The referring site's hostname (news.ycombinator.com); the page's own host is left out. */
  referrer?: string;
  /** The browser's own user-agent string, control characters stripped and at most 180 characters. */
  ua?: string;
  /** The Checkout session id (redirected only): Stripe's opaque id, so the row joins to checkout_started. */
  session?: string;
}

/**
 * One checkout step, every field allowlisted, or a reason it was refused. Anonymous: no IP, no
 * login, no email. The UA is the browser's own string, truncated; the session id is Stripe's
 * opaque id, so the row joins to the service's own checkout_started row. A bad optional field is
 * only left out, so the step still counts without it.
 */
export function cleanCheckoutEvent(input: unknown): CheckoutEventInput | string {
  const raw = object(input);
  if (!raw) return "Send {phase, plan, signedIn, referrer?, ua?, session?}.";
  const phase = oneOf(CHECKOUT_PHASES, raw.phase);
  if (!phase) return `phase is one of ${CHECKOUT_PHASES.join(", ")}.`;
  if (!isPlanId(raw.plan)) return `plan is one of ${PLAN_IDS.join(", ")}.`;
  const visitorId = cleanVisitorId(raw.visitorId);
  const event: CheckoutEventInput = { phase, plan: raw.plan, signedIn: raw.signedIn === true, ...(visitorId ? { visitorId } : {}) };
  const value = (name: string) => (typeof raw[name] === "string" ? (raw[name] as string).trim() : "");
  let host = "";
  try { host = new URL(value("referrer")).hostname.toLowerCase(); } catch { /* no referrer, or not a URL */ }
  if (host && host !== "dl.new" && host !== "www.dl.new" && REFERRER_HOST.test(host)) event.referrer = host;
  const ua = typeof raw.ua === "string" ? raw.ua.replace(CONTROL_CHARS, "").trim().slice(0, 180) : "";
  if (ua) event.ua = ua;
  if (phase === "redirected") {
    const session = value("session");
    if (CHECKOUT_SESSION.test(session)) event.session = session;
  }
  return event;
}
