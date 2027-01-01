/**
 * The funnel: one row per step, written where the step happens. Append-only and idempotent
 * (every write carries a deterministic id, so a retried action or a re-delivered webhook never
 * counts twice), so the counts are facts. The one exception is install_finished: an install
 * script sends no id, so each report gets a random one and a retried send counts twice. Props
 * are a short allowlisted set: never an email, login, IP or prompt content. GET /admin/funnel
 * reads the rows back. ENG-889: the `install` column (not props) holds the install script's
 * random install id, so a terminal install's rows can be joined to the account that signed in.
 */

import { PLANS } from "./plan-prices.js";

/**
 * The funnel, in path order: each step can follow the one before it. The branch events go after
 * the path (a refusal, churn, a refund): `cancelled` and `refunded` follow `paid`, and
 * `free_refused` is a sign-in that never became an account.
 *
 * `web_visit` and `install_copied` (ENG-151) are the two website steps. They are anonymous: a
 * browser sends no account, so a row has no `account` and counts only as a row (the same person
 * counts once a UTC day, under visit:<visitorId>:<day> / copy:<visitorId>:<day>).
 *
 * `selftest` (ENG-166) is a branch event at the end: dl's first-run setup check reports its
 * outcome once per account per UTC day with `result` (pass/fail) and, on a fail, the `step`, the
 * HTTP `status` the service answered with and the `reason` it failed (ENG-481). It is
 * not in the path because not every run makes it (it is skippable, and a first `dl <agent>` skips
 * the router altogether), so it never becomes the denominator of the step after it.
 *
 * `invite_shown` (ENG-479, ENG-699) is a branch event: one row per time the invite line is put in
 * front of a person, with `props.surface` = "cli", "usage", "invite" (the /invite page) or
 * "cli-invite" (`dl invite`). Never the link, the code or a token.
 *
 * `checkout_clicked` and `checkout_redirected` (ENG-658) are branch/diagnostic events, not path
 * steps: a check that the plan page's click reached the API, and that the browser then navigated
 * to the Stripe URL. They are anonymous (no account, no IP, no login, no email) and one row per
 * event, so two clicks are two rows; `props.session` joins a redirect to the service's own
 * `checkout_started` row.
 */
export const FUNNEL_EVENTS = [
  "web_visit",
  "install_copied",
  "install_finished",
  "cli_started",
  "signin_finished",
  "account_created",
  "key_created",
  "first_request",
  "checkout_started",
  "paid",
  "limit_hit",
  "topup_granted",
  "cancelled",
  "refunded",
  "free_refused",
  "selftest",
  // Experiment A1 (the +30 minute nudge email): the arm every candidate is assigned to, the
  // treatment's send, and a treatment skipped because the account activated first. Branch events,
  // not path steps.
  "a1_assigned",
  "a1_sent",
  "a1_skipped",
  // ENG-951 (the activation nudge email, nudge_d1): the arm every candidate 24 to 48 hours after
  // sign-up is assigned to, the treatment's send, and a treatment skipped because the account
  // activated first. Branch events, not path steps.
  "d1_assigned",
  "d1_sent",
  "d1_skipped",
  // Experiment C1 (the low-cache warning email): the arm every eligible account is assigned to
  // (once, ever) and the email arm's send. Branch events, not path steps.
  "c1_assigned",
  "c1_sent",
  // ENG-676: one row per account the low-cache rule evaluated, with the week's request count and
  // the two windows' cache shares (props.index, w1, w2) and whether the email went (props.sent).
  // A branch event, not a path step.
  "low_cache_check",
  // Experiment R1's branch events (ENG-478): their own counts are what's read.
  "r1_assigned",
  "r1_shown",
  // ENG-479: the invite line was put in front of a person (props.surface: "cli", "usage", "invite" or "cli-invite").
  "invite_shown",
  // ENG-658: the plan page's own two checkout steps. Branch/diagnostic events, not path steps.
  "checkout_clicked",
  "checkout_redirected",
  // ENG-706: try dl with no sign-in. Branch events on unclaimed try keys (anonymous: no account,
  // keyed by the key's id in the row id): a key issued, its first served request, its cap hit, its
  // expiry seen, and a claim that attached it to an account. Props: tool.
  "try_issued",
  "try_first_request",
  "try_hit_cap",
  "try_expired",
  "try_claimed",
  // ENG-723: an issue attempt refused, with props.reason = datacenter | blocked | ip | device | daily_cap (anonymous: one row per refusal).
  "try_refused",
  // ENG-890: the account's first successful (status ok) request, separately from first_request
  // (the first recorded attempt, which can be a failed or abandoned request). A branch event:
  // its own count and the account's first_ok_at are what's read; it is not in the path.
  "first_ok_request",
] as const;
export type FunnelEvent = (typeof FUNNEL_EVENTS)[number];

/** ENG-889: the install script's random id: 16 random bytes as 32 lowercase hex characters. Opaque, never a person. */
export const INSTALL_ID_RE = /^[0-9a-f]{32}$/;
/** An install id from a request body, or undefined when it isn't one (32 lowercase hex). */
export function cleanInstallId(raw: unknown): string | undefined {
  return typeof raw === "string" && INSTALL_ID_RE.test(raw) ? raw : undefined;
}

/**
 * ENG-988: the first-party visitor id dl.new's pages send (the dl_vid cookie): random, 8 to 64
 * letters, digits, "-" or "_" (a UUID fits). Opaque, never a person. It is the one id carried
 * from a landing page through sign-in, checkout, the install command and the CLI's sign-in, so
 * the funnel's rows can be joined end to end.
 */
export const VISITOR_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{7,63}$/;
/** A visitor id from a request body, query or header, or undefined when it isn't one. */
export function cleanVisitorId(raw: unknown): string | undefined {
  return typeof raw === "string" && VISITOR_ID_RE.test(raw) ? raw : undefined;
}

/**
 * The only prop keys a row may carry. `path`, `utm_source`, `utm_campaign`, `referrer`,
 * `variant` and `method` are the website steps' (ENG-151): the page, the link's tags, the
 * referring host, the hero variant (?v=a|b|c|d) and the install method the copy button used
 * (curl or npm), never anything about the person. `ua`, `signedIn` and `session` are the
 * checkout steps' (ENG-658): the browser's own user-agent string, whether the page had a dl.new
 * session, and Stripe's opaque Checkout session id.
 */
export const FUNNEL_PROP_KEYS = ["via", "level", "reason", "tool", "model", "plan", "campaign", "os", "result", "step", "status", "amountCents", "promo", "limit", "path", "utm_source", "utm_medium", "utm_campaign", "utm_content", "referrer", "hero_variant", "landing_path", "dl_version", "client", "country", "variant", "method", "arm", "surface", "cacheShare", "budgetUsedPct", "index", "w1", "w2", "sent", "ua", "signedIn", "session"] as const;
export type FunnelPropKey = (typeof FUNNEL_PROP_KEYS)[number];
export type FunnelProps = Partial<Record<FunnelPropKey, string | number | boolean | null>>;

/** Props JSON longer than this is dropped; the event itself is still written. */
export const FUNNEL_PROPS_MAX_BYTES = 1024;

/**
 * The table and its indexes, created with the Directory's own SCHEMA (directory-object.ts).
 * An index on a column added later (visitor, ENG-988) is NOT here: these statements run before
 * the Directory's ADDED_COLUMNS adds the column to an existing database, so it would throw
 * "no such column: visitor" there. The Directory creates funnel_events_visitor after that step.
 */
export const FUNNEL_EVENT_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS funnel_events (
     id      TEXT PRIMARY KEY,
     at      INTEGER NOT NULL,
     event   TEXT NOT NULL,
     account INTEGER,
     install TEXT,
     visitor TEXT,
     props   TEXT
   )`,
  `CREATE INDEX IF NOT EXISTS funnel_events_at ON funnel_events (at)`,
  `CREATE INDEX IF NOT EXISTS funnel_events_event_at ON funnel_events (event, at)`,
  // ENG-1156: the per-account lookups (newAccounts' key_created / first_request / first_ok_request /
  // visitor / install subqueries, funnelJoins' per-account joins) were full scans of the event's
  // rows on every account_created row (O(accounts x events)); at ~3.3k accounts one 24h
  // /admin/funnel call spent ~30s CPU on the Directory DO and reset it. `account` is in the
  // original table (ENG-138), so this index is safe to create before ADDED_COLUMNS runs.
  `CREATE INDEX IF NOT EXISTS funnel_events_account_event_at ON funnel_events (account, event, at)`,
];

/** The part of Durable Object SQL storage used here. */
interface Sql {
  exec<T extends Record<string, unknown> = Record<string, unknown>>(query: string, ...bindings: unknown[]): { toArray(): T[] };
}

export interface FunnelEventInput {
  /** Deterministic: the same step twice (a retry, a webhook delivered again) keeps one row. install_finished is the exception (random per report). */
  id: string;
  at: number;
  event: FunnelEvent;
  /** The account number: a GitHub id, or a dl.new account number (both are `people.github_id`). */
  account?: number;
  props?: FunnelProps;
  /** ENG-889: the install script's random id this row belongs to (install_finished, cli_started); never a person. */
  install?: string;
  /** ENG-988: the first-party visitor id (dl_vid) this row belongs to; never a person. */
  visitor?: string;
}

function propsJson(props: FunnelProps | undefined): string | null {
  if (!props) return null;
  // null is kept: low_cache_check's w1/w2 are null when a window has no prompt tokens, and that
  // absence is the fact being recorded.
  const kept: Record<string, string | number | boolean | null> = {};
  for (const key of FUNNEL_PROP_KEYS) {
    const value = props[key];
    if (value !== undefined) kept[key] = value;
  }
  if (Object.keys(kept).length === 0) return null;
  const json = JSON.stringify(kept);
  return new TextEncoder().encode(json).length <= FUNNEL_PROPS_MAX_BYTES ? json : null;
}

/** One source/campaign row of the joined funnel (ENG-988). Counts only; never a login, email or visitor id. */
export interface JoinedFunnelRow {
  source: string;
  campaign: string;
  /** The most common first-visit landing path among this row's visits/sign-ups (ties: alphabetical; "" when none). */
  path: string;
  /** Distinct visitors with a web_visit row in the window for this source/campaign. */
  visits: number;
  /** Distinct visitors with an install_copied row in the window (counted under the visitor's source/campaign). */
  installCopied: number;
  /** Install ids linked to cohort accounts (an install id is one computer's install; two accounts
   *  on the same computer both count it, so this can exceed the computer count). */
  installs: number;
  signUps: number;
  keyCreated: number;
  firstRequest: number;
  firstOk: number;
  /** ENG-995: accounts in the cohort with a non-error request on the UTC day after sign-up. */
  d1Request: number;
  /** ENG-995: accounts in the cohort with any non-error request in days 0..7 after sign-up. */
  week1Active: number;
  checkoutStarted: number;
  paid: number;
  /** List price of the plans the cohort paid for (Stripe list prices, not cash). */
  mrrListUsd: number;
}

/** One landing-path row of the joined funnel (ENG-988): the same counts as JoinedFunnelRow, grouped by path. */
export interface JoinedPathRow {
  path: string;
  visits: number;
  installCopied: number;
  installs: number;
  signUps: number;
  keyCreated: number;
  firstRequest: number;
  firstOk: number;
  d1Request: number;
  week1Active: number;
  checkoutStarted: number;
  paid: number;
  mrrListUsd: number;
}

/** How much of the window's cohort carries the joining ids and a named source (ENG-988). Shares are 0..1. */
export interface JoinedFunnelCoverage {
  signUps: number;
  withVisitor: number;
  withInstall: number;
  withSource: number;
  unknownSource: number;
  visitorShare: number;
  installShare: number;
  unknownSourceShare: number;
}

export interface JoinedFunnelReport {
  coverage: JoinedFunnelCoverage;
  bySource: JoinedFunnelRow[];
  byPath: JoinedPathRow[];
  totals: Omit<JoinedFunnelRow, "source" | "campaign" | "path">;
}

const UNKNOWN_SOURCE = "unknown";
const DIRECT_SOURCE = "direct";
/** ENG-995: one UTC day in milliseconds (person_daily.day is a UTC day number). */
const DAY_MS = 86_400_000;
/**
 * ENG-1156: the longest window GET /admin/funnel reads in one call. A wider window (since=0, a
 * multi-day range) is clamped to the last 24h ending at `until`: the report's per-account joins
 * are O(accounts), and an all-time read on the busy Directory DO was taking ~30s CPU a call and
 * the DO's 32s CPU limit reset it (1101s on api.dl.new, ENG-1156). One UTC day is the window
 * every caller actually needs (the funnel reads a day at a time).
 */
export const FUNNEL_REPORT_MAX_WINDOW_MS = DAY_MS;
/** "visit:<visitorId>:<utc-day>", written before the visitor column existed (ENG-151). */
const VISIT_ROW = /^visit:([A-Za-z0-9][A-Za-z0-9_-]{7,63}):\d+$/;
const COPY_ROW = /^copy:([A-Za-z0-9][A-Za-z0-9_-]{7,63}):\d+$/;

function nonEmpty(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function share(part: number, whole: number): number {
  return whole === 0 ? 0 : Math.round((part / whole) * 10_000) / 10_000;
}

function parseProps(raw: unknown): Record<string, unknown> {
  if (typeof raw !== "string" || raw === "") return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function hasTable(sql: Sql, name: string): boolean {
  return sql.exec<{ n: number }>("SELECT 1 AS n FROM sqlite_master WHERE type = 'table' AND name = ?", name).toArray().length > 0;
}

function tableColumns(sql: Sql, table: string): Set<string> {
  try {
    return new Set(sql.exec<{ name: string }>(`PRAGMA table_info(${table})`).toArray().map((row) => row.name));
  } catch {
    return new Set();
  }
}

function emptyJoinedRow(source: string, campaign: string): JoinedFunnelRow {
  return { source, campaign, path: "", visits: 0, installCopied: 0, installs: 0, signUps: 0, keyCreated: 0, firstRequest: 0, firstOk: 0, d1Request: 0, week1Active: 0, checkoutStarted: 0, paid: 0, mrrListUsd: 0 };
}

function emptyPathRow(path: string): JoinedPathRow {
  return { path, visits: 0, installCopied: 0, installs: 0, signUps: 0, keyCreated: 0, firstRequest: 0, firstOk: 0, d1Request: 0, week1Active: 0, checkoutStarted: 0, paid: 0, mrrListUsd: 0 };
}

/** The source/campaign of a visit row's tags: utm_source, else the referring host, else "direct"; its utm_campaign or "". */
function visitTags(props: string | null): { source: string; campaign: string } {
  const parsed = parseProps(props);
  return {
    source: nonEmpty(parsed.utm_source) || nonEmpty(parsed.referrer) || DIRECT_SOURCE,
    campaign: nonEmpty(parsed.utm_campaign),
  };
}

/**
 * ENG-988: the end-to-end joined funnel for the accounts created in [since, until]. Each account
 * is placed under one (source, campaign): its stored first touch, else its flat signup_source and
 * signup_campaign, else its visitor's first web_visit tags, else "unknown". The account's own
 * funnel rows give the step counts (key_created, first_request, first_ok_request,
 * checkout_started, paid, any time up to `until`), its linked install ids the installs, and its
 * visitor id joins the beacon rows: `visits` and `installCopied` count distinct visitors in the
 * window whose first visit has those tags. Internal accounts are left out as everywhere in the
 * funnel. Counts only: nothing here returns a login, email or visitor id.
 *
 * `coverage` says how many of the window's sign-ups carry a visitor id, an install id and a named
 * source; the old beacon rows (id visit:<id>:<day> / copy:<id>:<day>, no visitor column) still join.
 */
export function joinedFunnel(sql: Sql, window: { since: number; until: number; excludeAccounts?: readonly number[]; excludeLogins?: readonly string[] }): JoinedFunnelReport {
  // Every visitor's first visit's tags (up to `until`), and the visitors that copied a command.
  const firstVisit = new Map<string, { source: string; campaign: string }>();
  // ENG-988: every visitor's first visit's landing path ("" when the row has none).
  const firstVisitPath = new Map<string, string>();
  const beaconVisits: Array<{ visitor: string; at: number; tags: { source: string; campaign: string }; first: boolean }> = [];
  const copiedInWindow = new Set<string>();
  if (hasTable(sql, "funnel_events")) {
    for (const row of sql.exec<{ id: string; at: number; event: string; visitor: string | null; props: string | null }>("SELECT id, at, event, visitor, props FROM funnel_events WHERE event IN ('web_visit','install_copied') AND at <= ? ORDER BY at, id", window.until).toArray()) {
      const visit = row.event === "web_visit" ? VISIT_ROW.exec(row.id) : null;
      const copy = row.event === "install_copied" ? COPY_ROW.exec(row.id) : null;
      const visitor = row.visitor ?? visit?.[1] ?? copy?.[1] ?? null;
      if (!visitor) continue;
      if (row.event === "install_copied") {
        if (row.at >= window.since) copiedInWindow.add(visitor);
        continue;
      }
      const first = !firstVisit.has(visitor);
      const tags = first ? visitTags(row.props) : firstVisit.get(visitor)!;
      if (first) {
        firstVisit.set(visitor, tags);
        firstVisitPath.set(visitor, nonEmpty(parseProps(row.props).path));
      }
      if (row.at >= window.since) beaconVisits.push({ visitor, at: row.at, tags, first });
    }
  }

  const rows = new Map<string, JoinedFunnelRow>();
  const rowOf = (source: string, campaign: string): JoinedFunnelRow => {
    const key = `${source}\u0000${campaign}`;
    let row = rows.get(key);
    if (!row) rows.set(key, (row = emptyJoinedRow(source, campaign)));
    return row;
  };
  // ENG-988: per bySource row, the tally of first-visit landing paths among its visits/sign-ups.
  const pathTallies = new Map<string, Map<string, number>>();
  const tallyPath = (source: string, campaign: string, path: string): void => {
    const key = `${source}\u0000${campaign}`;
    let tally = pathTallies.get(key);
    if (!tally) pathTallies.set(key, (tally = new Map()));
    tally.set(path, (tally.get(path) ?? 0) + 1);
  };
  const paths = new Map<string, JoinedPathRow>();
  const pathRowOf = (path: string): JoinedPathRow => {
    let row = paths.get(path);
    if (!row) paths.set(path, (row = emptyPathRow(path)));
    return row;
  };

  const hasPeople = hasTable(sql, "people");
  const peopleColumns = hasPeople ? tableColumns(sql, "people") : new Set<string>();
  const skipInternal = hasTable(sql, "internal_accounts");
  const people = hasPeople
    ? sql
        .exec<{ account: number; visitor_id: string | null; first_touch: string | null; signup_source: string | null; signup_campaign: string | null }>(
          `SELECT p.github_id AS account, ${peopleColumns.has("visitor_id") ? "p.visitor_id" : "NULL"} AS visitor_id, ${peopleColumns.has("first_touch") ? "p.first_touch" : "NULL"} AS first_touch, ${peopleColumns.has("signup_source") ? "p.signup_source" : "NULL"} AS signup_source, ${peopleColumns.has("signup_campaign") ? "p.signup_campaign" : "NULL"} AS signup_campaign
             FROM funnel_events c JOIN people p ON p.github_id = c.account
            WHERE c.event = 'account_created' AND c.at >= ? AND c.at <= ? AND c.account IS NOT NULL
              ${skipInternal ? "AND NOT EXISTS (SELECT 1 FROM internal_accounts i WHERE i.account = c.account)" : ""}
            ORDER BY c.at, c.account`,
          window.since,
          window.until,
        )
        .toArray()
    : [];

  // First visitor id on any row of each cohort account (a fallback when people.visitor_id is NULL).
  const accountVisitor = new Map<number, string>();
  // The steps each cohort account reached, and the install ids linked to it.
  const accountSteps = new Map<number, Set<string>>();
  const accountInstalls = new Map<number, Set<string>>();
  const paidPlan = new Map<number, string>();
  // Each cohort account's sign-up time: an install id linked only before it (a pre-install
  // download on the same computer, then a reinstall that signed in) is not this sign-up's install.
  const accountStart = new Map<number, number>();
  for (const row of sql.exec<{ account: number; at: number }>("SELECT account, MIN(at) AS at FROM funnel_events WHERE event = 'account_created' AND account IS NOT NULL AND at >= ? AND at <= ? GROUP BY account", window.since, window.until).toArray()) {
    accountStart.set(row.account, row.at);
  }
  if (people.length > 0) {
    const want = new Set(people.map((person) => person.account));
    for (const row of sql.exec<{ id: string; at: number; event: string; account: number; install: string | null; visitor: string | null; props: string | null }>("SELECT id, at, event, account, install, visitor, props FROM funnel_events WHERE account IS NOT NULL AND at <= ? ORDER BY at, id", window.until).toArray()) {
      if (!want.has(row.account)) continue;
      const visitor = row.visitor ?? VISIT_ROW.exec(row.id)?.[1] ?? COPY_ROW.exec(row.id)?.[1] ?? null;
      if (visitor && !accountVisitor.has(row.account)) accountVisitor.set(row.account, visitor);
      if (row.install && row.at >= (accountStart.get(row.account) ?? 0)) {
        let set = accountInstalls.get(row.account);
        if (!set) accountInstalls.set(row.account, (set = new Set()));
        set.add(row.install);
      }
      if (row.event === "key_created" || row.event === "first_request" || row.event === "first_ok_request" || row.event === "checkout_started" || row.event === "paid") {
        let set = accountSteps.get(row.account);
        if (!set) accountSteps.set(row.account, (set = new Set()));
        set.add(row.event);
      }
      if (row.event === "paid") {
        const plan = nonEmpty(parseProps(row.props).plan);
        if (plan) paidPlan.set(row.account, plan);
      }
    }
    // A payment written before the account was claimed (id paid:<subscription>, claimed at Checkout
    // before its first real payment, e.g. a card trial's first charge): the row is the account's,
    // one per account in the window.
    for (const row of sql.exec<{ account: number; props: string | null }>("SELECT account, props FROM funnel_events WHERE event = 'paid' AND account IS NOT NULL AND at >= ? AND at <= ? ORDER BY at, id", window.since, window.until).toArray()) {
      if (!want.has(row.account)) continue;
      let set = accountSteps.get(row.account);
      if (!set) accountSteps.set(row.account, (set = new Set()));
      set.add("paid");
      const plan = nonEmpty(parseProps(row.props).plan);
      if (plan) paidPlan.set(row.account, plan);
    }
  }

  // ENG-720: extra accounts and logins to leave out (the live dashboard's explicit exclusions).
  const excludeAccounts = new Set(window.excludeAccounts ?? []);
  const excludeLogins = new Set((window.excludeLogins ?? []).map((login) => login.toLowerCase()));
  const excluded = new Set<number>();
  if (excludeAccounts.size > 0 || excludeLogins.size > 0) {
    for (const person of people) if (excludeAccounts.has(person.account)) excluded.add(person.account);
    if (excludeLogins.size > 0) {
      for (const p of sql.exec<{ github_id: number; login: string | null }>("SELECT github_id, login FROM people").toArray()) {
        if (p.login && excludeLogins.has(p.login.toLowerCase())) excluded.add(p.github_id);
      }
    }
  }

  // ENG-995: stickiness from person_daily (the Directory's per-day request counts). d1Request is
  // a non-error request on the UTC day after sign-up; week1Active is any non-error request in
  // days 0..7 after sign-up. Only the non-excluded cohort accounts with a sign-up time count.
  const stickiness = new Map<number, { d1: boolean; week1: boolean }>();
  if (hasTable(sql, "person_daily")) {
    const signupDayOf = new Map<number, number>();
    const cohortAccounts: number[] = [];
    let minDay = Infinity;
    let maxDay = -Infinity;
    for (const person of people) {
      if (excluded.has(person.account)) continue;
      const start = accountStart.get(person.account);
      if (start === undefined) continue;
      const signupDay = Math.floor(start / DAY_MS);
      signupDayOf.set(person.account, signupDay);
      cohortAccounts.push(person.account);
      if (signupDay < minDay) minDay = signupDay;
      if (signupDay + 7 > maxDay) maxDay = signupDay + 7;
    }
    if (cohortAccounts.length > 0) {
      for (const row of sql
        .exec<{ github_id: number; day: number }>(
          "SELECT DISTINCT github_id, day FROM person_daily WHERE day >= ? AND day <= ? AND is_admin = 0 AND requests > errors AND github_id IN (SELECT value FROM json_each(?))",
          minDay,
          maxDay,
          JSON.stringify(cohortAccounts),
        )
        .toArray()) {
        const signupDay = signupDayOf.get(row.github_id);
        if (signupDay === undefined) continue;
        const offset = row.day - signupDay;
        if (offset < 0 || offset > 7) continue;
        let stick = stickiness.get(row.github_id);
        if (!stick) stickiness.set(row.github_id, (stick = { d1: false, week1: false }));
        if (offset === 1) stick.d1 = true;
        stick.week1 = true;
      }
    }
  }

  let withVisitor = 0;
  let withInstall = 0;
  let withSource = 0;
  let cohort = 0;
  for (const person of people) {
    if (excluded.has(person.account)) continue;
    cohort += 1;
    const visitor = person.visitor_id ?? accountVisitor.get(person.account) ?? null;
    const touch = parseProps(person.first_touch);
    const visit = visitor ? firstVisit.get(visitor) : undefined;
    const source = nonEmpty(touch.source) || nonEmpty(touch.ref) || nonEmpty(person.signup_source) || visit?.source || UNKNOWN_SOURCE;
    const campaign = nonEmpty(touch.campaign) || nonEmpty(person.signup_campaign) || visit?.campaign || "";
    const key = `${source}\u0000${campaign}`;
    const row = rowOf(source, campaign);
    const landingPath = visitor ? (firstVisitPath.get(visitor) ?? "") : "";
    tallyPath(source, campaign, landingPath);
    const pathRow = pathRowOf(landingPath);
    row.signUps += 1;
    pathRow.signUps += 1;
    const steps = accountSteps.get(person.account);
    if (steps?.has("key_created")) {
      row.keyCreated += 1;
      pathRow.keyCreated += 1;
    }
    if (steps?.has("first_request")) {
      row.firstRequest += 1;
      pathRow.firstRequest += 1;
    }
    if (steps?.has("first_ok_request")) {
      row.firstOk += 1;
      pathRow.firstOk += 1;
    }
    const stick = accountStart.has(person.account) ? stickiness.get(person.account) : undefined;
    if (stick) {
      if (stick.d1) {
        row.d1Request += 1;
        pathRow.d1Request += 1;
      }
      if (stick.week1) {
        row.week1Active += 1;
        pathRow.week1Active += 1;
      }
    }
    if (steps?.has("checkout_started")) {
      row.checkoutStarted += 1;
      pathRow.checkoutStarted += 1;
    }
    if (steps?.has("paid")) {
      row.paid += 1;
      pathRow.paid += 1;
      const plan = paidPlan.get(person.account);
      if (plan && plan in PLANS) {
        row.mrrListUsd += PLANS[plan as keyof typeof PLANS].priceUsd;
        pathRow.mrrListUsd += PLANS[plan as keyof typeof PLANS].priceUsd;
      }
    }
    const installs = accountInstalls.get(person.account);
    if (installs) {
      row.installs += installs.size;
      pathRow.installs += installs.size;
      withInstall += 1;
    }
    if (visitor) withVisitor += 1;
    if (source !== UNKNOWN_SOURCE) withSource += 1;
  }

  // Beacon rows in the window: visits are distinct visitors of the window (first-visit tags for
  // the whole count, a repeat day's row falls under the visitor's first visit's tags), copies are
  // distinct visitors by their first visit's tags (else unknown).
  const countedVisits = new Set<string>();
  const countedCopies = new Set<string>();
  for (const visit of beaconVisits) {
    const row = rowOf(visit.tags.source, visit.tags.campaign);
    if (countedVisits.has(visit.visitor)) continue;
    countedVisits.add(visit.visitor);
    row.visits += 1;
    const landingPath = firstVisitPath.get(visit.visitor) ?? "";
    tallyPath(visit.tags.source, visit.tags.campaign, landingPath);
    pathRowOf(landingPath).visits += 1;
  }
  for (const visitor of copiedInWindow) {
    if (countedCopies.has(visitor)) continue;
    countedCopies.add(visitor);
    const tags = firstVisit.get(visitor) ?? { source: UNKNOWN_SOURCE, campaign: "" };
    rowOf(tags.source, tags.campaign).installCopied += 1;
    pathRowOf(firstVisitPath.get(visitor) ?? "").installCopied += 1;
  }
  for (const row of rows.values()) row.mrrListUsd = Math.round(row.mrrListUsd * 100) / 100;
  for (const row of paths.values()) row.mrrListUsd = Math.round(row.mrrListUsd * 100) / 100;
  // ENG-988: each bySource row's path is its most common first-visit landing path (ties: alphabetical; "" when none).
  for (const [key, row] of rows) {
    const tally = pathTallies.get(key);
    if (!tally || tally.size === 0) continue;
    let best = "";
    let bestCount = -1;
    for (const [path, count] of tally) {
      if (count > bestCount || (count === bestCount && path.localeCompare(best) < 0)) {
        best = path;
        bestCount = count;
      }
    }
    row.path = best;
  }

  const bySource = [...rows.values()].sort((a, b) => b.signUps - a.signUps || b.visits - a.visits || a.source.localeCompare(b.source) || a.campaign.localeCompare(b.campaign));
  const byPath = [...paths.values()].sort((a, b) => b.signUps - a.signUps || b.visits - a.visits || a.path.localeCompare(b.path));
  const totals = bySource.reduce(
    (sum, row) => ({
      visits: sum.visits + row.visits,
      installCopied: sum.installCopied + row.installCopied,
      installs: sum.installs + row.installs,
      signUps: sum.signUps + row.signUps,
      keyCreated: sum.keyCreated + row.keyCreated,
      firstRequest: sum.firstRequest + row.firstRequest,
      firstOk: sum.firstOk + row.firstOk,
      d1Request: sum.d1Request + row.d1Request,
      week1Active: sum.week1Active + row.week1Active,
      checkoutStarted: sum.checkoutStarted + row.checkoutStarted,
      paid: sum.paid + row.paid,
      mrrListUsd: Math.round((sum.mrrListUsd + row.mrrListUsd) * 100) / 100,
    }),
    { visits: 0, installCopied: 0, installs: 0, signUps: 0, keyCreated: 0, firstRequest: 0, firstOk: 0, d1Request: 0, week1Active: 0, checkoutStarted: 0, paid: 0, mrrListUsd: 0 },
  );
  const signUps = cohort;
  const unknownSource = signUps - withSource;
  return {
    coverage: {
      signUps,
      withVisitor,
      withInstall,
      withSource,
      unknownSource,
      visitorShare: share(withVisitor, signUps),
      installShare: share(withInstall, signUps),
      unknownSourceShare: share(unknownSource, signUps),
    },
    bySource,
    byPath,
    totals,
  };
}

/** One funnel row as the trace readout returns it (ENG-988). */
export interface FunnelTraceRow {
  id: string;
  at: number;
  event: string;
  account: number | null;
  install: string | null;
  visitor: string | null;
  props: Record<string, unknown> | null;
}

export interface FunnelTrace {
  visitor: string | null;
  account: number | null;
  rows: FunnelTraceRow[];
}

/**
 * ENG-988: every funnel row for one visitor id (and the account it became, when one carries
 * that visitor id, or an account given directly with its linked install ids), oldest first, so
 * one sign-up can be traced from web_visit through sign-up, install, key, first request,
 * checkout and paid by id. Admin only. `account` is looked up from the visitor id when none is
 * given (people.visitor_id first, then any funnel row's account).
 */
export function traceRows(sql: Sql, input: { visitor?: string; account?: number; limit?: number }, limit = 200): FunnelTrace {
  const max = Math.min(1000, Math.max(1, input.limit ?? limit));
  const visitor = cleanVisitorId(input.visitor) ?? null;
  let account: number | null = input.account !== undefined && Number.isSafeInteger(input.account) ? input.account : null;
  const peopleVisitor = hasTable(sql, "people") && tableColumns(sql, "people").has("visitor_id");
  if (visitor !== null && account === null) {
    if (peopleVisitor) {
      const found = sql.exec<{ github_id: number }>("SELECT github_id FROM people WHERE visitor_id = ? ORDER BY admitted_at LIMIT 1", visitor).toArray()[0];
      if (found) account = found.github_id;
    }
    if (account === null) {
      const found = sql
        .exec<{ account: number }>("SELECT account FROM funnel_events WHERE account IS NOT NULL AND (visitor = ? OR id LIKE ? OR id LIKE ?) ORDER BY at LIMIT 1", visitor, `visit:${visitor}:%`, `copy:${visitor}:%`)
        .toArray()[0];
      if (found) account = found.account;
    }
  }
  // An account with no visitor id given: use the visitor id it is stored under, when it has one.
  if (visitor === null && account !== null) {
    const stored = peopleVisitor ? (sql.exec<{ visitor_id: string | null }>("SELECT visitor_id FROM people WHERE github_id = ?", account).toArray()[0]?.visitor_id ?? null) : null;
    const fromRow = stored ?? sql.exec<{ visitor: string | null }>("SELECT visitor FROM funnel_events WHERE account = ? AND visitor IS NOT NULL ORDER BY at LIMIT 1", account).toArray()[0]?.visitor ?? null;
    if (fromRow) return traceRows(sql, { visitor: fromRow, account }, max);
  }
  const installs: string[] =
    account === null ? [] : sql.exec<{ install: string }>("SELECT DISTINCT install FROM funnel_events WHERE account = ? AND install IS NOT NULL", account).toArray().map((row) => row.install);
  const marks: string[] = [];
  const bindings: unknown[] = [];
  if (visitor !== null) {
    marks.push("visitor = ?", "id LIKE ?", "id LIKE ?");
    bindings.push(visitor, `visit:${visitor}:%`, `copy:${visitor}:%`);
  }
  if (account !== null) {
    marks.push("account = ?");
    bindings.push(account);
  }
  for (const install of installs) {
    marks.push("install = ?");
    bindings.push(install);
  }
  if (marks.length === 0) return { visitor, account, rows: [] };
  const rows = sql
    .exec<{ id: string; at: number; event: string; account: number | null; install: string | null; visitor: string | null; props: string | null }>(
      `SELECT id, at, event, account, install, visitor, props FROM funnel_events WHERE (${marks.join(" OR ")}) ORDER BY at, id LIMIT ?`,
      ...bindings,
      max,
    )
    .toArray()
    .map((row) => ({
      id: row.id,
      at: row.at,
      event: row.event,
      account: row.account,
      install: row.install,
      visitor: row.visitor ?? VISIT_ROW.exec(row.id)?.[1] ?? COPY_ROW.exec(row.id)?.[1] ?? visitor,
      props: row.props ? parseProps(row.props) : null,
    }));
  return { visitor, account, rows };
}

/**
 * Writes one funnel row; false when the id was already there (a retry). A later call that knows
 * the account a first one couldn't (a Checkout claimed after its webhook) fills it in on the same
 * row; an existing account is never replaced.
 */
export function recordFunnelEvent(sql: Sql, input: FunnelEventInput): boolean {
  const account = input.account !== undefined && Number.isSafeInteger(input.account) ? input.account : null;
  const install = cleanInstallId(input.install) ?? null;
  const visitor = cleanVisitorId(input.visitor) ?? null;
  const inserted = sql.exec("INSERT OR IGNORE INTO funnel_events (id, at, event, account, props, install, visitor) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id", input.id, input.at, input.event, account, propsJson(input.props), install, visitor).toArray().length > 0;
  if (!inserted && account !== null) sql.exec("UPDATE funnel_events SET account = ? WHERE id = ? AND account IS NULL", account, input.id);
  // ENG-988: a later write that knows the row's visitor id (the claim, the sign-in) fills it in on
  // the same row; an existing visitor id is never replaced.
  if (!inserted && visitor !== null) sql.exec("UPDATE funnel_events SET visitor = ? WHERE id = ? AND visitor IS NULL", visitor, input.id);
  return inserted;
}

export interface FunnelEventCount {
  count: number;
  /** Distinct accounts that reached the step in the window (a row without an account doesn't count). */
  accounts: number;
}

export interface FunnelNewAccount {
  account: number;
  createdAt: number;
  via: string | null;
  keys: number;
  firstRequestAt: number | null;
  /** ENG-890: when the account's first successful (status ok) request happened (its `first_ok_request` row); null until one. */
  firstOkAt: number | null;
  tool: string | null;
  /** ENG-988: the first-party visitor id (people.visitor_id, else the account's earliest funnel row with one); null when none was carried. */
  visitor: string | null;
  /** ENG-889/988: an install id linked to the account (install_finished, cli_started), when one was; null otherwise. */
  install: string | null;
}

export interface FunnelTerminalReport {
  /** Distinct install ids the install script reported (install_finished rows carrying an install id) in the window. */
  installs: number;
  /** Distinct install ids whose `dl` sign-in started (cli_started rows carrying an install id) in the window. */
  loginsStarted: number;
  /** Distinct install ids in the install_finished rows of the window that have an account linked. */
  linked: number;
  /** The linked accounts: new ones (an account_created row at or after the install) and returning ones. */
  accounts: { new: number; returning: number };
  /** The new accounts, by step (each step's row at or after that account's install): installed, started a login, were created, got a key, made a first request, and had a first successful (status ok) request. */
  steps: { installed: number; cliStarted: number; accountCreated: number; keyCreated: number; firstRequest: number; firstOk: number };
  /** Each step's new accounts / the previous step's; `firstOk` is firstOk / firstRequest (the success share of the accounts that made a first attempt); null when the previous step has none. */
  conversion: { cliStarted: number | null; accountCreated: number | null; keyCreated: number | null; firstRequest: number | null; firstOk: number | null };
}

/**
 * ENG-889: the terminal sign-up funnel. The install script's random install id joins
 * install_finished → cli_started → account_created → key_created → first_request for one
 * account: those rows carry it in `install`, and an approved sign-in writes the account onto
 * every row with that id. `installs`/`loginsStarted` count distinct install ids in the window;
 * an account that already existed before this install is a returning account, not a new
 * sign-up, and is left out of the steps. For the new accounts, a step counts only when its row
 * happened at or after that account's install (so nothing an account did earlier counts), and
 * `steps` follows them through the later steps whenever they happened. Internal accounts are
 * left out, as everywhere in the funnel. `firstRequest` stays the first recorded attempt; `firstOk` is the accounts whose first successful (status ok) request (`first_ok_request`) is also after the install.
 */
function terminalReport(sql: Sql, window: { since: number; until: number }): FunnelTerminalReport {
  const skipInternal = hasTable(sql, "internal_accounts");
  const distinct = (event: string): number =>
    sql.exec<{ n: number }>("SELECT COUNT(DISTINCT install) AS n FROM funnel_events WHERE event = ? AND install IS NOT NULL AND at >= ? AND at <= ?", event, window.since, window.until).toArray()[0]?.n ?? 0;
  const installs = distinct("install_finished");
  const loginsStarted = distinct("cli_started");
  const linked =
    sql
      .exec<{ n: number }>(
        `SELECT COUNT(DISTINCT f.install) AS n FROM funnel_events f
          WHERE f.install IS NOT NULL AND f.account IS NOT NULL AND f.at >= ? AND f.at <= ?
            ${skipInternal ? "AND NOT EXISTS (SELECT 1 FROM internal_accounts i WHERE i.account = f.account)" : ""}`,
        window.since,
        window.until,
      )
      .toArray()[0]?.n ?? 0;
  const row = sql
    .exec<{ linked_accounts: number; installed: number; cli_started: number; account_created: number; key_created: number; first_request: number; first_ok: number }>(
      `WITH linked(account, installed_at) AS (
         SELECT f.account, MIN(f.at) FROM funnel_events f
          WHERE f.event = 'install_finished' AND f.install IS NOT NULL AND f.account IS NOT NULL
            AND f.at >= ? AND f.at <= ?
            ${skipInternal ? "AND NOT EXISTS (SELECT 1 FROM internal_accounts i WHERE i.account = f.account)" : ""}
          GROUP BY f.account
       ),
       cohort(account, installed_at) AS (
         SELECT l.account, l.installed_at FROM linked l
          WHERE EXISTS (SELECT 1 FROM funnel_events e WHERE e.event = 'account_created' AND e.account = l.account AND e.at >= l.installed_at)
       )
       SELECT
         (SELECT COUNT(*) FROM linked) AS linked_accounts,
         (SELECT COUNT(*) FROM cohort) AS installed,
         (SELECT COUNT(*) FROM cohort c WHERE EXISTS (SELECT 1 FROM funnel_events e WHERE e.event = 'cli_started' AND e.account = c.account AND e.at >= c.installed_at)) AS cli_started,
         (SELECT COUNT(*) FROM cohort c WHERE EXISTS (SELECT 1 FROM funnel_events e WHERE e.event = 'account_created' AND e.account = c.account AND e.at >= c.installed_at)) AS account_created,
         (SELECT COUNT(*) FROM cohort c WHERE EXISTS (SELECT 1 FROM funnel_events e WHERE e.event = 'key_created' AND e.account = c.account AND e.at >= c.installed_at)) AS key_created,
         (SELECT COUNT(*) FROM cohort c WHERE EXISTS (SELECT 1 FROM funnel_events e WHERE e.event = 'first_request' AND e.account = c.account AND e.at >= c.installed_at)) AS first_request,
         (SELECT COUNT(*) FROM cohort c WHERE EXISTS (SELECT 1 FROM funnel_events e WHERE e.event = 'first_ok_request' AND e.account = c.account AND e.at >= c.installed_at)) AS first_ok`,
      window.since,
      window.until,
    )
    .toArray()[0];
  const steps = { installed: row?.installed ?? 0, cliStarted: row?.cli_started ?? 0, accountCreated: row?.account_created ?? 0, keyCreated: row?.key_created ?? 0, firstRequest: row?.first_request ?? 0, firstOk: row?.first_ok ?? 0 };
  const returning = Math.max(0, (row?.linked_accounts ?? 0) - steps.installed);
  const rate = (part: number, whole: number): number | null => (whole === 0 ? null : Math.round((part / whole) * 10_000) / 10_000);
  return {
    installs,
    loginsStarted,
    linked,
    accounts: { new: steps.installed, returning },
    steps,
    conversion: {
      cliStarted: rate(steps.cliStarted, steps.installed),
      accountCreated: rate(steps.accountCreated, steps.cliStarted),
      keyCreated: rate(steps.keyCreated, steps.accountCreated),
      firstRequest: rate(steps.firstRequest, steps.keyCreated),
      firstOk: rate(steps.firstOk, steps.firstRequest),
    },
  };
}

/** ENG-997: per-account event joins (counts only; internal accounts left out). */
export interface FunnelJoinsLimitHit {
  /** Distinct accounts with a limit_hit row in [since, until]. */
  accounts: number;
  /** Of those, how many also have a first_request / first_ok_request row at or before their earliest limit_hit in the window. */
  hadRequestBefore: number;
  /** Of those, how many had a checkout_started row after one of their limit_hit rows (at >= a limit_hit at, up to until). */
  checkoutAfter: number;
  /** Of those, how many had a paid row after one of their limit_hit rows (at >= a limit_hit at, up to until). */
  paidAfter: number;
}
export interface FunnelJoinsRefusal {
  /** Distinct accounts with a free_refused row in [since, until]. */
  accounts: number;
  /** Of those, how many also have an account_created row at or after their earliest free_refused row in the window (up to until) — they came back and signed up. */
  signedUp: number;
  /** Of those, how many had a checkout_started row after one of their free_refused rows (at >= a free_refused at, up to until). */
  checkoutAfter: number;
  /** Of those, how many had a paid row after one of their free_refused rows (at >= a free_refused at, up to until). */
  paidAfter: number;
}
export interface FunnelJoinsEmailKind {
  /** Accounts sent this email kind (row at in [since, until]). */
  sent: number;
  /** Of those, accounts with a non-error request within 48h after the send. `requests` rows (is_admin = 0 AND status = 'ok', at >= sent at AND at <= sent at + 48h) are primary; person_daily (is_admin = 0 AND requests > errors) is a conservative fallback that counts only a UTC day wholly inside the 48h window (it never counts a request before the send and can undercount partial days). `requests` rows are pruned by the store, so person_daily is the durable fallback. Missing tables are skipped (hasTable). */
  requestWithin48h: number;
  /** requestWithin48h / sent (0 when sent is 0), rounded to 4 decimals. */
  share: number;
}
export interface FunnelJoinsReport {
  limitHit: FunnelJoinsLimitHit;
  freeRefused: FunnelJoinsRefusal;
  emails: { a1_sent: FunnelJoinsEmailKind; d1_sent: FunnelJoinsEmailKind; c1_sent: FunnelJoinsEmailKind };
}

/**
 * ENG-997: the accounts with event `earlier` in the window, and how many of them also have one of
 * the `later` events at/after (or at/before) one of their earlier rows.
 *
 * The per-account aggregate time is computed in a CTE first: a bare `f.at` outside an aggregate
 * in a GROUP BY query is an arbitrary row of the group in SQLite, so the join is against MIN(at),
 * the earliest `earlier` row in the window, for both directions: "after" is a later row at in
 * [min_at, until], "before" is a later row at in [0, min_at] (at or before the earliest
 * `earlier` row). `later` may be several events: they are one union, not a max of separate counts.
 */
function joinAccounts(
  sql: Sql,
  window: { since: number; until: number },
  earlier: string,
  later: string | readonly string[],
  direction: "after" | "before",
  skipInternal: boolean,
  excluded: ReadonlySet<number>,
): { accounts: number; joined: number } {
  const laterEvents = typeof later === "string" ? [later] : later;
  const placeholders = laterEvents.map(() => "?").join(", ");
  const internal = skipInternal ? "AND NOT EXISTS (SELECT 1 FROM internal_accounts i WHERE i.account = funnel_events.account)" : "";
  const rows = sql
    .exec<{ account: number; n: number }>(
      `WITH earlier(account, min_at) AS (
         SELECT account, MIN(at) AS min_at
           FROM funnel_events
          WHERE event = ? AND account IS NOT NULL AND at >= ? AND at <= ? ${internal}
          GROUP BY account
       )
       SELECT e.account AS account,
              EXISTS (SELECT 1 FROM funnel_events g
                       WHERE g.event IN (${placeholders}) AND g.account = e.account
                         AND g.at ${direction === "after" ? ">= e.min_at AND g.at <= ?" : "<= e.min_at AND g.at >= 0"}) AS n
         FROM earlier e`,
      earlier,
      window.since,
      window.until,
      ...laterEvents,
      ...(direction === "after" ? [window.until] : []),
    )
    .toArray();
  let accounts = 0;
  let joined = 0;
  for (const row of rows) {
    if (excluded.has(row.account)) continue;
    accounts += 1;
    if (row.n) joined += 1;
  }
  return { accounts, joined };
}

/**
 * ENG-997: per-account event joins for GET /admin/funnel, read-only and counts only (never an
 * account id, login, email or visitor id). Internal accounts and the window's explicit exclusions
 * are left out, as everywhere in the funnel. Rows with no account are ignored.
 */
export function funnelJoins(sql: Sql, window: { since: number; until: number; excludeAccounts?: readonly number[]; excludeLogins?: readonly string[] }): FunnelJoinsReport {
  const skipInternal = hasTable(sql, "internal_accounts");
  const excluded = new Set<number>(window.excludeAccounts ?? []);
  const excludeLogins = new Set((window.excludeLogins ?? []).map((login) => login.toLowerCase()));
  if (excludeLogins.size > 0 && hasTable(sql, "people")) {
    for (const p of sql.exec<{ github_id: number; login: string | null }>("SELECT github_id, login FROM people").toArray()) {
      if (p.login && excludeLogins.has(p.login.toLowerCase())) excluded.add(p.github_id);
    }
  }

  // limit_hit → checkout_started / paid, and whether a request came before the last limit_hit.
  const limitHit = joinAccounts(sql, window, "limit_hit", "checkout_started", "after", skipInternal, excluded);
  const limitHitPaid = joinAccounts(sql, window, "limit_hit", "paid", "after", skipInternal, excluded);
  const limitHitRequest = joinAccounts(sql, window, "limit_hit", ["first_request", "first_ok_request"], "before", skipInternal, excluded);
  // free_refused → account_created / checkout_started / paid.
  const refusal = joinAccounts(sql, window, "free_refused", "account_created", "after", skipInternal, excluded);
  const refusalCheckout = joinAccounts(sql, window, "free_refused", "checkout_started", "after", skipInternal, excluded);
  const refusalPaid = joinAccounts(sql, window, "free_refused", "paid", "after", skipInternal, excluded);

  // Email kinds → a non-error request within 48h of the send (requests rows, else person_daily days).
  const hasRequests = hasTable(sql, "requests");
  const hasPersonDaily = hasTable(sql, "person_daily");
  const emailKind = (event: string): FunnelJoinsEmailKind => {
    const sentRows = sql
      .exec<{ account: number; at: number }>(
        `SELECT f.account AS account, f.at AS at FROM funnel_events f
          WHERE f.event = ? AND f.account IS NOT NULL AND f.at >= ? AND f.at <= ?
            ${skipInternal ? "AND NOT EXISTS (SELECT 1 FROM internal_accounts i WHERE i.account = f.account)" : ""}`,
        event,
        window.since,
        window.until,
      )
      .toArray();
    const sent = new Map<number, number[]>();
    for (const row of sentRows) {
      if (excluded.has(row.account)) continue;
      let times = sent.get(row.account);
      if (!times) sent.set(row.account, (times = []));
      times.push(row.at);
    }
    let requestWithin48h = 0;
    for (const [account, times] of sent) {
      let ok = false;
      for (const at of times) {
        const end = at + 48 * 3_600_000;
        if (hasRequests) {
          const hit = sql
            .exec<{ n: number }>("SELECT COUNT(*) AS n FROM requests WHERE github_id = ? AND is_admin = 0 AND status = 'ok' AND at >= ? AND at <= ?", account, at, end)
            .toArray()[0]?.n ?? 0;
          if (hit > 0) {
            ok = true;
            break;
          }
        }
        if (hasPersonDaily) {
          const hit = sql
            .exec<{ n: number }>(
              "SELECT COUNT(*) AS n FROM person_daily WHERE github_id = ? AND is_admin = 0 AND requests > errors AND day * 86400000 >= ? AND day * 86400000 + 86400000 <= ?",
              account,
              at,
              end,
            )
            .toArray()[0]?.n ?? 0;
          if (hit > 0) {
            ok = true;
            break;
          }
        }
      }
      if (ok) requestWithin48h += 1;
    }
    return { sent: sent.size, requestWithin48h, share: share(requestWithin48h, sent.size) };
  };

  return {
    limitHit: {
      accounts: limitHit.accounts,
      hadRequestBefore: limitHitRequest.joined,
      checkoutAfter: limitHit.joined,
      paidAfter: limitHitPaid.joined,
    },
    freeRefused: {
      accounts: refusal.accounts,
      signedUp: refusal.joined,
      checkoutAfter: refusalCheckout.joined,
      paidAfter: refusalPaid.joined,
    },
    emails: { a1_sent: emailKind("a1_sent"), d1_sent: emailKind("d1_sent"), c1_sent: emailKind("c1_sent") },
  };
}

export interface FunnelReport {
  /** ENG-1156: the window actually read (the request's [since, until] clamped to at most 24h ending at `until`). */
  since: number;
  until: number;
  events: Record<FunnelEvent, FunnelEventCount>;
  /** Per step, its distinct accounts / the previous step's distinct accounts, in FUNNEL_EVENTS order. */
  conversion: Record<FunnelEvent, number | null>;
  newAccounts: FunnelNewAccount[];
  terminal: FunnelTerminalReport;
  /** ENG-988: the joined visit → install → sign-up → key → first request → checkout → paid funnel by source/campaign, with visitor/install/source coverage. */
  joined: JoinedFunnelReport;
  /** ENG-997: per-account event joins (limit_hit/free_refused → checkout/paid, email kind → request within 48h). */
  joins: FunnelJoinsReport;
}

function prop(props: string | null, key: FunnelPropKey): string | null {
  if (!props) return null;
  try {
    const value = (JSON.parse(props) as Record<string, unknown>)[key];
    return typeof value === "string" ? value : typeof value === "number" || typeof value === "boolean" ? String(value) : null;
  } catch {
    return null;
  }
}

/**
 * Counts per event and the accounts created in [since, until], for GET /admin/funnel. Internal
 * service accounts (internal-accounts.ts) are unmetered and drop out of every funnel number on
 * read: their rows stay, but no count, distinct-account figure or new account includes them. Rows
 * with no account (web_visit, install_copied) are unaffected.
 *
 * ENG-1156: the window is clamped to the last FUNNEL_REPORT_MAX_WINDOW_MS (24h) ending at `until`
 * before any query runs: `since: 0` (or a multi-day range) reads the last 24h, never all-time,
 * because an all-time read on the Directory DO took ~30s CPU a call and reset the DO. The
 * response reports the window actually read (`since`, `until`).
 */
export function funnelReport(sql: Sql, window: { since: number; until: number; excludeAccounts?: readonly number[]; excludeLogins?: readonly string[] }): FunnelReport {
  const until = window.until;
  const since = Math.max(window.since, until - FUNNEL_REPORT_MAX_WINDOW_MS);
  const windowed = { ...window, since, until };
  const events = Object.fromEntries(FUNNEL_EVENTS.map((event) => [event, { count: 0, accounts: 0 }])) as Record<FunnelEvent, FunnelEventCount>;
  const skipInternal = hasTable(sql, "internal_accounts");
  const internal = skipInternal ? "AND NOT EXISTS (SELECT 1 FROM internal_accounts i WHERE i.account = funnel_events.account)" : "";
  for (const row of sql.exec<{ event: string; n: number; accounts: number }>(`SELECT event, COUNT(*) AS n, COUNT(DISTINCT account) AS accounts FROM funnel_events WHERE at >= ? AND at <= ? ${internal} GROUP BY event`, windowed.since, windowed.until).toArray()) {
    if (row.event in events) events[row.event as FunnelEvent] = { count: row.n, accounts: row.accounts };
  }
  // Step-to-step conversion over distinct accounts: the first step (and a step after one that no
  // account reached) has none. Web sign-ups enter at account_created, so they count in
  // signin_finished's denominator only when they also signed in through the device flow.
  const conversion = {} as Record<FunnelEvent, number | null>;
  let previous: FunnelEvent | null = null;
  for (const event of FUNNEL_EVENTS) {
    const before = previous === null ? 0 : events[previous].accounts;
    conversion[event] = previous === null || before === 0 ? null : Math.round((events[event].accounts / before) * 10_000) / 10_000;
    previous = event;
  }
  const peopleVisitorCol = hasTable(sql, "people") && tableColumns(sql, "people").has("visitor_id");
  const newAccounts = sql
    .exec<{ account: number; at: number; props: string | null; keys: number; first_at: number | null; first_ok_at: number | null; first_props: string | null; visitor_col: string | null; visitor_row: string | null; install: string | null }>(
      `SELECT c.account AS account, c.at AS at, c.props AS props,
              (SELECT COUNT(*) FROM funnel_events k WHERE k.event = 'key_created' AND k.account = c.account) AS keys,
              (SELECT MIN(f.at) FROM funnel_events f WHERE f.event = 'first_request' AND f.account = c.account) AS first_at,
              (SELECT MIN(f.at) FROM funnel_events f WHERE f.event = 'first_ok_request' AND f.account = c.account) AS first_ok_at,
              (SELECT f.props FROM funnel_events f WHERE f.event = 'first_request' AND f.account = c.account ORDER BY f.at, f.id LIMIT 1) AS first_props,
              ${peopleVisitorCol ? "(SELECT p.visitor_id FROM people p WHERE p.github_id = c.account) AS visitor_col," : "NULL AS visitor_col,"}
              (SELECT f.visitor FROM funnel_events f WHERE f.account = c.account AND f.visitor IS NOT NULL ORDER BY f.at, f.id LIMIT 1) AS visitor_row,
              (SELECT f.install FROM funnel_events f WHERE f.account = c.account AND f.install IS NOT NULL ORDER BY f.at, f.id LIMIT 1) AS install
         FROM funnel_events c
        WHERE c.event = 'account_created' AND c.at >= ? AND c.at <= ? AND c.account IS NOT NULL
          ${skipInternal ? "AND NOT EXISTS (SELECT 1 FROM internal_accounts i WHERE i.account = c.account)" : ""}
        ORDER BY c.at, c.account`,
      windowed.since,
      windowed.until,
    )
    .toArray()
    .map((row) => ({
      account: row.account,
      createdAt: row.at,
      via: prop(row.props, "via"),
      keys: row.keys,
      firstRequestAt: row.first_at,
      firstOkAt: row.first_ok_at,
      tool: prop(row.first_props, "tool"),
      visitor: row.visitor_col ?? row.visitor_row ?? null,
      install: row.install,
    }));
  return { since: windowed.since, until: windowed.until, events, conversion, newAccounts, terminal: terminalReport(sql, windowed), joined: joinedFunnel(sql, windowed), joins: funnelJoins(sql, windowed) };
}

/**
 * One Free plan refusal as support reads it: the day, the GitHub id and which gate refused it.
 * The gate is the only property a free_refused row carries, and until now it was only readable
 * inside the row, so "which gate fired for this person?" took a code read and a guess (ENG-561).
 */
export interface FunnelRefusalRow {
  /** The row's id (`refuse:<githubId>:<day>`), for reading it again. */
  id: string;
  at: number;
  /** The GitHub id: `people.github_id`, and the same number the funnel row is keyed by. */
  account: number | null;
  /** The gate's own reason (free-plan.ts freePlanSignIn): starter_level, batch, network, age, email_used, ... */
  reason: string | null;
}

/**
 * GET /admin/funnel/refused: the free_refused rows in [since, until], newest first, so support
 * can tell which gate refused one GitHub id without guessing (ENG-561). `account` narrows it to
 * one GitHub id; `since`/`until` are Unix milliseconds.
 */
export function refusalRows(sql: Sql, window: { since: number; until: number; account?: number }, limit = 500): FunnelRefusalRow[] {
  const rows =
    window.account === undefined
      ? sql.exec<{ id: string; at: number; account: number | null; props: string | null }>("SELECT id, at, account, props FROM funnel_events WHERE event = 'free_refused' AND at >= ? AND at <= ? ORDER BY at DESC, id LIMIT ?", window.since, window.until, limit)
      : sql.exec<{ id: string; at: number; account: number | null; props: string | null }>("SELECT id, at, account, props FROM funnel_events WHERE event = 'free_refused' AND at >= ? AND at <= ? AND account = ? ORDER BY at DESC, id LIMIT ?", window.since, window.until, window.account, limit);
  return rows.toArray().map((row) => ({ id: row.id, at: row.at, account: row.account, reason: prop(row.props, "reason") }));
}

/**
 * One checkout step as the plan page reported it (ENG-658): the event, the plan, whether the page
 * had a dl.new session, the referring host, the browser's user-agent string and, on a redirect,
 * Stripe's Checkout session id. Anonymous: no account, no IP, no login, no email.
 */
export interface FunnelCheckoutRow {
  id: string;
  at: number;
  event: "checkout_clicked" | "checkout_redirected";
  account: number | null;
  plan: string | null;
  signedIn: string | null;
  referrer: string | null;
  ua: string | null;
  session: string | null;
}

/**
 * GET /admin/funnel/checkout: the page's checkout_clicked/checkout_redirected rows in
 * [since, until], newest first, so support can see whether a click reached the API and whether
 * the browser then navigated to Stripe (ENG-658). `since`/`until` are Unix milliseconds.
 */
export function checkoutRows(sql: Sql, window: { since: number; until: number }, limit = 500): FunnelCheckoutRow[] {
  return sql
    .exec<{ id: string; at: number; event: "checkout_clicked" | "checkout_redirected"; account: number | null; props: string | null }>(
      "SELECT id, at, event, account, props FROM funnel_events WHERE event IN ('checkout_clicked','checkout_redirected') AND at >= ? AND at <= ? ORDER BY at DESC, id LIMIT ?",
      window.since,
      window.until,
      limit,
    )
    .toArray()
    .map((row) => ({
      id: row.id,
      at: row.at,
      event: row.event,
      account: row.account,
      plan: prop(row.props, "plan"),
      signedIn: prop(row.props, "signedIn"),
      referrer: prop(row.props, "referrer"),
      ua: prop(row.props, "ua"),
      session: prop(row.props, "session"),
    }));
}

/**
 * One Checkout session and whether its tab ever reached Stripe (ENG-658): the service's own
 * `checkout_started` row (id `checkout:<session>`) joined to the page's `checkout_redirected` row
 * by the same Stripe session id. `redirectedAt` is null when the session was created but no tab
 * ever reported leaving for Stripe's URL. This is the join that answers "13 sessions, how many
 * reached Stripe", newest session first.
 */
export interface FunnelCheckoutSession {
  session: string;
  startedAt: number;
  plan: string | null;
  account: number | null;
  redirectedAt: number | null;
  signedIn: string | null;
  referrer: string | null;
  ua: string | null;
}

/** GET /admin/funnel/checkout: Checkout sessions in [since, until] with whether each one redirected (ENG-658). */
export function checkoutSessions(sql: Sql, window: { since: number; until: number }, limit = 500): FunnelCheckoutSession[] {
  const rows = sql
    .exec<{ id: string; at: number; event: string; account: number | null; props: string | null }>(
      "SELECT id, at, event, account, props FROM funnel_events WHERE event IN ('checkout_started','checkout_redirected') AND at >= ? AND at <= ? ORDER BY at DESC, id DESC",
      window.since,
      window.until,
    )
    .toArray();
  const sessions = new Map<string, FunnelCheckoutSession>();
  for (const row of rows) {
    if (row.event !== "checkout_started") continue;
    const session = row.id.startsWith("checkout:") ? row.id.slice("checkout:".length) : row.id;
    if (sessions.has(session)) continue;
    sessions.set(session, { session, startedAt: row.at, plan: prop(row.props, "plan"), account: row.account, redirectedAt: null, signedIn: null, referrer: null, ua: null });
  }
  for (const row of rows) {
    if (row.event !== "checkout_redirected") continue;
    const session = prop(row.props, "session");
    const entry = session === null ? undefined : sessions.get(session);
    if (!entry) continue;
    entry.redirectedAt = row.at;
    entry.signedIn = prop(row.props, "signedIn");
    entry.referrer = prop(row.props, "referrer");
    entry.ua = prop(row.props, "ua");
  }
  return [...sessions.values()].slice(0, limit);
}

/**
 * ENG-980: one UTC day's `free_capacity_full` refusals (limit_hit rows with
 * props.limit = "free_capacity_full"): how many refusal rows and distinct accounts that day, so
 * D0 and funnel effects can be split from product effects. The rows are per account, limit and
 * day (app.ts countLimitHit), so a person counts once a day here too.
 */
export interface FreeCapacityFullDay {
  /** YYYY-MM-DD (UTC). */
  day: string;
  /** `limit_hit` rows with limit "free_capacity_full" that day (one per refusing account). */
  refusals: number;
  /** Distinct accounts refused that day. */
  accounts: number;
}

/**
 * GET /admin/funnel/free-capacity-full?days=N: `free_capacity_full` refusals by UTC day over the
 * last `days` days, oldest first, every day in the window present (zeros included), internal
 * accounts left out like every funnel number. Reads the funnel_events table only: the
 * `free_capacity_full` 402 is recorded there as limit_hit with props.limit, one row per account
 * and UTC day (app.ts countLimitHit), from the switch-on (ENG-980, 20 Dec 2026).
 */
export function freeCapacityFullByDay(sql: Sql, window: { days: number; now: number }): FreeCapacityFullDay[] {
  const dayMs = 86_400_000;
  const today = Math.floor(window.now / dayMs);
  const from = today - window.days + 1;
  const counts = new Map<number, { refusals: number; accounts: number }>();
  for (const row of sql
    .exec<{ day: number; refusals: number; accounts: number }>(
      `SELECT CAST(at / ${dayMs} AS INTEGER) AS day, COUNT(*) AS refusals, COUNT(DISTINCT account) AS accounts
         FROM funnel_events
        WHERE event = 'limit_hit' AND at >= ? AND at < ?
          AND json_extract(props, '$.limit') = 'free_capacity_full'
          AND NOT EXISTS (SELECT 1 FROM internal_accounts i WHERE i.account = funnel_events.account)
        GROUP BY day`,
      from * dayMs,
      (today + 1) * dayMs,
    )
    .toArray()) {
    counts.set(row.day, { refusals: row.refusals, accounts: row.accounts });
  }
  const out: FreeCapacityFullDay[] = [];
  for (let day = from; day <= today; day++) {
    const count = counts.get(day);
    out.push({ day: new Date(day * dayMs).toISOString().slice(0, 10), refusals: count?.refusals ?? 0, accounts: count?.accounts ?? 0 });
  }
  return out;
}

export interface CopyMethodCounts {
  curl: number;
  npm: number;
  none: number;
}

/** Counts install_copied rows by the copy button's method (curl or npm); a missing, other or unreadable one is none. */
export function countCopyMethods(rows: Array<{ props: string | null }>): CopyMethodCounts {
  const counts: CopyMethodCounts = { curl: 0, npm: 0, none: 0 };
  for (const row of rows) {
    let method: unknown;
    try {
      method = row.props === null ? undefined : (JSON.parse(row.props) as Record<string, unknown>).method;
    } catch {
      method = undefined;
    }
    if (method === "curl") counts.curl += 1;
    else if (method === "npm") counts.npm += 1;
    else counts.none += 1;
  }
  return counts;
}

/** ENG-1231: one raw funnel row for the PostHog backfill (funnel-posthog.ts), in (at, id) order. */
export interface FunnelBackfillRow {
  /** SQLite rowid: the tie-breaker of the (at, rowid) cursor; passed back as `afterRowid`. */
  rowid: number;
  id: string;
  at: number;
  event: string;
  account: number | null;
  install: string | null;
  visitor: string | null;
  props: Record<string, unknown> | null;
}

/**
 * ENG-1231: a page of funnel rows after the (at, rowid) cursor, oldest first, for the one-off
 * PostHog backfill (GET /admin/funnel/rows). `afterAt`/`afterRowid` absent = from the start.
 * The row-value comparison rides the existing funnel_events_at index (at) (a scan from the
 * cursor by rowid within one `at`, no sort, no new index for the Directory DO to build).
 */
export function backfillRows(sql: Sql, after: { afterAt?: number; afterRowid?: number }, limit = 500): FunnelBackfillRow[] {
  const rows = after.afterAt === undefined
    ? sql.exec<{ id: string; at: number; event: string; account: number | null; install: string | null; visitor: string | null; props: string | null; rowid: number }>("SELECT rowid, id, at, event, account, install, visitor, props FROM funnel_events ORDER BY at, rowid LIMIT ?", limit).toArray()
    : sql.exec<{ id: string; at: number; event: string; account: number | null; install: string | null; visitor: string | null; props: string | null; rowid: number }>("SELECT rowid, id, at, event, account, install, visitor, props FROM funnel_events WHERE (at, rowid) > (?, ?) ORDER BY at, rowid LIMIT ?", after.afterAt, after.afterRowid ?? 0, limit).toArray();
  return rows.map((row) => ({ rowid: row.rowid, id: row.id, at: row.at, event: row.event, account: row.account, install: row.install, visitor: row.visitor, props: row.props ? parseProps(row.props) : null }));
}

/**
 * ENG-1259: one UTC day's funnel rows after the (at, rowid) cursor, oldest first, for the R2
 * archive. Rides the existing funnel_events_at index (at); no new index for the DO to build.
 */
export function r2DayRows(sql: Sql, dayStartMs: number, dayEndMs: number, after: { afterAt?: number; afterRowid?: number } = {}, limit = 500): FunnelBackfillRow[] {
  const rows = after.afterAt === undefined
    ? sql.exec<{ id: string; at: number; event: string; account: number | null; install: string | null; visitor: string | null; props: string | null; rowid: number }>("SELECT rowid, id, at, event, account, install, visitor, props FROM funnel_events WHERE at >= ? AND at < ? ORDER BY at, rowid LIMIT ?", dayStartMs, dayEndMs, limit).toArray()
    : sql.exec<{ id: string; at: number; event: string; account: number | null; install: string | null; visitor: string | null; props: string | null; rowid: number }>("SELECT rowid, id, at, event, account, install, visitor, props FROM funnel_events WHERE (at, rowid) > (?, ?) AND at < ? ORDER BY at, rowid LIMIT ?", after.afterAt, after.afterRowid ?? 0, dayEndMs, limit).toArray();
  return rows.map((row) => ({ rowid: row.rowid, id: row.id, at: row.at, event: row.event, account: row.account, install: row.install, visitor: row.visitor, props: row.props ? parseProps(row.props) : null }));
}

/** ENG-1259: funnel rows in [fromMs, toMs) that have a distinct_id (mirrorable = distinctId(row) !== undefined). */
export function mirrorableFunnelCount(sql: Sql, fromMs: number, toMs: number): number {
  return sql
    .exec<{ n: number }>(
      "SELECT COUNT(*) AS n FROM funnel_events WHERE at >= ? AND at < ? AND (account IS NOT NULL OR (visitor IS NOT NULL AND visitor <> '') OR (install IS NOT NULL AND install <> ''))",
      fromMs,
      toMs,
    )
    .toArray()[0]?.n ?? 0;
}
