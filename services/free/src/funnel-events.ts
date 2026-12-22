/**
 * The funnel: one row per step, written where the step happens. Append-only and idempotent
 * (every write carries a deterministic id, so a retried action or a re-delivered webhook never
 * counts twice), so the counts are facts. The one exception is install_finished: an install
 * script sends no id, so each report gets a random one and a retried send counts twice. Props
 * are a short allowlisted set: never an email, login, IP or prompt content. GET /admin/funnel
 * reads the rows back. ENG-889: the `install` column (not props) holds the install script's
 * random install id, so a terminal install's rows can be joined to the account that signed in.
 */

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
 * The only prop keys a row may carry. `path`, `utm_source`, `utm_campaign`, `referrer`,
 * `variant` and `method` are the website steps' (ENG-151): the page, the link's tags, the
 * referring host, the hero variant (?v=a|b|c|d) and the install method the copy button used
 * (curl or npm), never anything about the person. `ua`, `signedIn` and `session` are the
 * checkout steps' (ENG-658): the browser's own user-agent string, whether the page had a dl.new
 * session, and Stripe's opaque Checkout session id.
 */
export const FUNNEL_PROP_KEYS = ["via", "level", "reason", "tool", "model", "plan", "campaign", "os", "result", "step", "status", "amountCents", "promo", "limit", "path", "utm_source", "utm_medium", "utm_campaign", "utm_content", "referrer", "dl_version", "client", "country", "variant", "method", "arm", "surface", "cacheShare", "budgetUsedPct", "index", "w1", "w2", "sent", "ua", "signedIn", "session"] as const;
export type FunnelPropKey = (typeof FUNNEL_PROP_KEYS)[number];
export type FunnelProps = Partial<Record<FunnelPropKey, string | number | boolean | null>>;

/** Props JSON longer than this is dropped; the event itself is still written. */
export const FUNNEL_PROPS_MAX_BYTES = 1024;

/** The table and its indexes, created with the Directory's own SCHEMA (directory-object.ts). */
export const FUNNEL_EVENT_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS funnel_events (
     id      TEXT PRIMARY KEY,
     at      INTEGER NOT NULL,
     event   TEXT NOT NULL,
     account INTEGER,
     install TEXT,
     props   TEXT
   )`,
  `CREATE INDEX IF NOT EXISTS funnel_events_at ON funnel_events (at)`,
  `CREATE INDEX IF NOT EXISTS funnel_events_event_at ON funnel_events (event, at)`,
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

/**
 * Writes one funnel row; false when the id was already there (a retry). A later call that knows
 * the account a first one couldn't (a Checkout claimed after its webhook) fills it in on the same
 * row; an existing account is never replaced.
 */
export function recordFunnelEvent(sql: Sql, input: FunnelEventInput): boolean {
  const account = input.account !== undefined && Number.isSafeInteger(input.account) ? input.account : null;
  const install = cleanInstallId(input.install) ?? null;
  const inserted = sql.exec("INSERT OR IGNORE INTO funnel_events (id, at, event, account, props, install) VALUES (?, ?, ?, ?, ?, ?) RETURNING id", input.id, input.at, input.event, account, propsJson(input.props), install).toArray().length > 0;
  if (!inserted && account !== null) sql.exec("UPDATE funnel_events SET account = ? WHERE id = ? AND account IS NULL", account, input.id);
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
  const distinct = (event: string): number =>
    sql.exec<{ n: number }>("SELECT COUNT(DISTINCT install) AS n FROM funnel_events WHERE event = ? AND install IS NOT NULL AND at >= ? AND at <= ?", event, window.since, window.until).toArray()[0]?.n ?? 0;
  const installs = distinct("install_finished");
  const loginsStarted = distinct("cli_started");
  const linked =
    sql
      .exec<{ n: number }>(
        `SELECT COUNT(DISTINCT f.install) AS n FROM funnel_events f
          WHERE f.install IS NOT NULL AND f.account IS NOT NULL AND f.at >= ? AND f.at <= ?
            AND NOT EXISTS (SELECT 1 FROM internal_accounts i WHERE i.account = f.account)`,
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
            AND NOT EXISTS (SELECT 1 FROM internal_accounts i WHERE i.account = f.account)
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

export interface FunnelReport {
  events: Record<FunnelEvent, FunnelEventCount>;
  /** Per step, its distinct accounts / the previous step's distinct accounts, in FUNNEL_EVENTS order. */
  conversion: Record<FunnelEvent, number | null>;
  newAccounts: FunnelNewAccount[];
  terminal: FunnelTerminalReport;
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
 */
export function funnelReport(sql: Sql, window: { since: number; until: number }): FunnelReport {
  const events = Object.fromEntries(FUNNEL_EVENTS.map((event) => [event, { count: 0, accounts: 0 }])) as Record<FunnelEvent, FunnelEventCount>;
  for (const row of sql.exec<{ event: string; n: number; accounts: number }>("SELECT event, COUNT(*) AS n, COUNT(DISTINCT account) AS accounts FROM funnel_events WHERE at >= ? AND at <= ? AND NOT EXISTS (SELECT 1 FROM internal_accounts i WHERE i.account = funnel_events.account) GROUP BY event", window.since, window.until).toArray()) {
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
  const newAccounts = sql
    .exec<{ account: number; at: number; props: string | null; keys: number; first_at: number | null; first_ok_at: number | null; first_props: string | null }>(
      `SELECT c.account AS account, c.at AS at, c.props AS props,
              (SELECT COUNT(*) FROM funnel_events k WHERE k.event = 'key_created' AND k.account = c.account) AS keys,
              (SELECT MIN(f.at) FROM funnel_events f WHERE f.event = 'first_request' AND f.account = c.account) AS first_at,
              (SELECT MIN(f.at) FROM funnel_events f WHERE f.event = 'first_ok_request' AND f.account = c.account) AS first_ok_at,
              (SELECT f.props FROM funnel_events f WHERE f.event = 'first_request' AND f.account = c.account ORDER BY f.at, f.id LIMIT 1) AS first_props
         FROM funnel_events c
        WHERE c.event = 'account_created' AND c.at >= ? AND c.at <= ? AND c.account IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM internal_accounts i WHERE i.account = c.account)
        ORDER BY c.at, c.account`,
      window.since,
      window.until,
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
    }));
  return { events, conversion, newAccounts, terminal: terminalReport(sql, window) };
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
