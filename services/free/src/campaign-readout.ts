/**
 * ENG-609: the campaign readout, by first touch and last touch.
 *
 * `GET /admin/campaigns?from=&to=` lists every campaign that had a visit, a sign-up or a paid
 * subscription in the window (the full list, never a top-5 cut), and `GET /admin/campaigns/<slug>`
 * gives one campaign for the last 7 days with the time of its latest sign-up, so a link owner can
 * watch one sign-up land before the link goes out at scale (Joe's rule for the stats feed).
 *
 * Counts and campaign slugs only: no login, GitHub id, email or any other touch field is ever
 * returned. The only names here are the campaign tags themselves.
 *
 * Touches live on `people.first_touch`/`people.last_touch` (ENG-607, written as a JSON object with
 * `source`, `medium`, `campaign`, `content`, `ref`, `path`, `at`). ENG-607 is not merged yet, so
 * this module reads those columns defensively: when they are absent, or hold no campaign, the
 * account falls back to its `signup_campaign` (ENG-88, the first-touch tags a dl.new sign-up link
 * carried), and a missing one counts under the unknown row.
 */
import { apiError, json } from "./errors.js";
import { PLANS } from "./plan-prices.js";
import { DAY_MS, isoDay } from "./week.js";
import type { Ctx } from "./app.js";
import { directory } from "./directory-rpc.js";

/** The row a sign-up or a paid subscription with no campaign counts under. */
export const UNKNOWN_CAMPAIGN = "unknown";

/**
 * Legacy tags mapped to the partner slug they count under (ENG-609). Empty on purpose: under Joe's
 * tag scheme (agents/joe/memory/attribution-links.md) both utm_source and utm_campaign are the
 * partner slug, so accelr8 and lucentcode are already canonical and nothing is folded. Add one line
 * here only if a partner ever renames, and the old tag keeps counting under the new slug.
 */
export const CAMPAIGN_ALIASES: Readonly<Record<string, string>> = {};

/** What one campaign did in the window. Counts only; `mrrListUsd` is the list price, not cash. */
export interface CampaignRow {
  campaign: string;
  visits: number;
  signUpsFirstTouch: number;
  signUpsLastTouch: number;
  paidSubsFirstTouch: number;
  paidSubsLastTouch: number;
  mrrListUsd: number;
  /** The latest sign-up in the window, in Unix ms; null when the campaign had none. */
  latestSignUpAt: number | null;
}

export interface CampaignReadout {
  rows: CampaignRow[];
  /** Sign-ups and paid subscriptions whose first touch carried no campaign. */
  unknown: { campaign: string; signUps: number; paidSubs: number; mrrListUsd: number };
  /** Unknown first-touch sign-ups over all sign-ups, 0 when the window had none. */
  unknownShareOfSignUps: number;
  totals: { signUps: number; paidSubs: number; mrrListUsd: number };
}

/** The slice of `SqlStorage` this module reads. */
export interface ReadoutSql {
  exec<T>(query: string, ...bindings: unknown[]): { toArray(): T[] };
}

type Sql = ReadoutSql;

const round = (value: number, places = 2): number => Math.round(value * 10 ** places) / 10 ** places;

/** The campaign a tag counts under: aliases resolved, empty means unknown. */
export function campaignOf(raw: unknown): string {
  const value = typeof raw === "string" ? raw.trim() : "";
  if (value === "") return UNKNOWN_CAMPAIGN;
  return CAMPAIGN_ALIASES[value.toLowerCase()] ?? value;
}

/** The campaign inside a stored touch, an object or its JSON string; undefined when there is none. */
export function touchCampaign(raw: unknown): string | undefined {
  let value = raw;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value) as unknown;
    } catch {
      return undefined;
    }
  }
  if (!value || typeof value !== "object") return undefined;
  const campaign = (value as Record<string, unknown>)["campaign"];
  return typeof campaign === "string" && campaign.trim() !== "" ? campaign : undefined;
}

/** Which touch columns the `people` table has today (ENG-607 adds them; accept either spelling). */
function touchColumns(sql: Sql): { first: string | null; last: string | null } {
  const names = new Set(sql.exec<{ name: string }>("PRAGMA table_info(people)").toArray().map((row) => row.name));
  const pick = (...candidates: string[]) => candidates.find((name) => names.has(name)) ?? null;
  return { first: pick("first_touch", "firstTouch"), last: pick("last_touch", "lastTouch") };
}

/** Whether `internal_accounts` exists yet (its table lives in internal-accounts.ts). */
function hasInternalAccounts(sql: Sql): boolean {
  return (
    sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'internal_accounts'").toArray().length > 0
  );
}

interface PersonTouch {
  github_id: number;
  login?: string | null;
  status: string;
  signup_campaign: string | null;
  first: string | null;
  last: string | null;
}

export interface ReadoutInput {
  from: number;
  to: number;
  adminIds: readonly number[];
  /** Extra accounts to leave out (ENG-720's live dashboard passes its explicit exclusion list). */
  excludeAccounts?: readonly number[];
  /** Extra logins to leave out, compared lowercased. */
  excludeLogins?: readonly string[];
}

/** Whether a person is left out of a readout: blocked, admin, internal or explicitly excluded. */
export function readoutExclusion(sql: Sql, input: ReadoutInput): (person: { github_id: number; login?: string | null; status: string }) => boolean {
  const adminIds = new Set(input.adminIds);
  const excludeAccounts = new Set(input.excludeAccounts ?? []);
  const excludeLogins = new Set((input.excludeLogins ?? []).map((login) => login.toLowerCase()));
  const skipInternal = hasInternalAccounts(sql);
  const internal = skipInternal
    ? new Set(sql.exec<{ account: number }>("SELECT account FROM internal_accounts").toArray().map((row) => row.account))
    : new Set<number>();
  return (person) => {
    const login = typeof person.login === "string" ? person.login.toLowerCase() : "";
    return (
      person.status === "blocked" ||
      adminIds.has(person.github_id) ||
      internal.has(person.github_id) ||
      excludeAccounts.has(person.github_id) ||
      (login !== "" && excludeLogins.has(login))
    );
  };
}

/** Aggregate the window for every campaign. Pure over the database: no writes. */
export function campaignReadout(sql: Sql, input: ReadoutInput): CampaignReadout {
  const { from, to } = input;
  const excluded = readoutExclusion(sql, input);

  const byCampaign = new Map<string, CampaignRow>();
  const rowOf = (campaign: string): CampaignRow => {
    const existing = byCampaign.get(campaign);
    if (existing) return existing;
    const row: CampaignRow = {
      campaign,
      visits: 0,
      signUpsFirstTouch: 0,
      signUpsLastTouch: 0,
      paidSubsFirstTouch: 0,
      paidSubsLastTouch: 0,
      mrrListUsd: 0,
      latestSignUpAt: null,
    };
    byCampaign.set(campaign, row);
    return row;
  };

  // Visits, as dl.new's link tags counted them per UTC day (web-signup.ts).
  const fromDay = Math.floor(from / DAY_MS);
  const toDay = Math.ceil(to / DAY_MS) - 1;
  for (const visit of sql
    .exec<{ campaign: string | null; n: number }>(
      "SELECT campaign, SUM(n) AS n FROM web_campaign_daily WHERE day >= ? AND day <= ? AND step = 'visited' GROUP BY campaign",
      fromDay,
      toDay,
    )
    .toArray()) {
    rowOf(campaignOf(visit.campaign)).visits += visit.n;
  }

  const columns = touchColumns(sql);
  const selectTouch = (column: string | null) => (column ? `"${column}"` : "NULL");

  // Sign-ups admitted in the window, by the campaign their first and last touch carried.
  const signUps = sql
    .exec<PersonTouch & { admitted_at: number }>(
      `SELECT github_id, login, status, admitted_at, signup_campaign, ${selectTouch(columns.first)} AS first, ${selectTouch(columns.last)} AS last
         FROM people WHERE admitted_at >= ? AND admitted_at < ?`,
      from,
      to,
    )
    .toArray();
  for (const person of signUps) {
    if (excluded(person)) continue;
    // ENG-607 writes both touches. A stored touch with no campaign is genuinely unknown; only a
    // missing column (the state before 607) falls back to the sign-up link's first-touch tags.
    const first = campaignOf(columns.first ? touchCampaign(person.first) : person.signup_campaign);
    const last = campaignOf(columns.last ? touchCampaign(person.last) : person.signup_campaign);
    const firstRow = rowOf(first);
    firstRow.signUpsFirstTouch++;
    const lastRow = rowOf(last);
    lastRow.signUpsLastTouch++;
    for (const row of firstRow === lastRow ? [firstRow] : [firstRow, lastRow]) {
      if (row.latestSignUpAt === null || person.admitted_at > row.latestSignUpAt) row.latestSignUpAt = person.admitted_at;
    }
  }

  // Paid subscriptions that started in the window (a real first payment, not a trial), by touch.
  const paid = sql
    .exec<{ account: number; plan: string; paid_at: number }>(
      `SELECT claimed_by AS account, plan, paid_at FROM paid_checkouts
        WHERE paid_at >= ? AND paid_at < ? AND claimed_by IS NOT NULL AND trial = 0
        ORDER BY paid_at`,
      from,
      to,
    )
    .toArray();
  const latestPlan = new Map<number, string>();
  for (const payment of paid) latestPlan.set(payment.account, payment.plan);
  if (latestPlan.size > 0) {
    const accounts = [...latestPlan.keys()];
    const marks = accounts.map(() => "?").join(", ");
    const people = sql
      .exec<PersonTouch>(
        `SELECT github_id, login, status, signup_campaign, ${selectTouch(columns.first)} AS first, ${selectTouch(columns.last)} AS last
           FROM people WHERE github_id IN (${marks})`,
        ...accounts,
      )
      .toArray();
    for (const person of people) {
      if (excluded(person)) continue;
      const plan = latestPlan.get(person.github_id);
      const mrr = plan && plan in PLANS ? PLANS[plan as keyof typeof PLANS].priceUsd : 0;
      const firstRow = rowOf(campaignOf(columns.first ? touchCampaign(person.first) : person.signup_campaign));
      firstRow.paidSubsFirstTouch++;
      firstRow.mrrListUsd += mrr;
      rowOf(campaignOf(columns.last ? touchCampaign(person.last) : person.signup_campaign)).paidSubsLastTouch++;
    }
  }

  const rows = [...byCampaign.values()].sort(
    (a, b) => b.signUpsFirstTouch - a.signUpsFirstTouch || b.visits - a.visits || a.campaign.localeCompare(b.campaign),
  );
  const unknownRow = byCampaign.get(UNKNOWN_CAMPAIGN);
  const signUpTotal = rows.reduce((sum, row) => sum + row.signUpsFirstTouch, 0);
  return {
    rows,
    unknown: {
      campaign: UNKNOWN_CAMPAIGN,
      signUps: unknownRow?.signUpsFirstTouch ?? 0,
      paidSubs: unknownRow?.paidSubsFirstTouch ?? 0,
      mrrListUsd: round(unknownRow?.mrrListUsd ?? 0),
    },
    unknownShareOfSignUps: signUpTotal === 0 ? 0 : round((unknownRow?.signUpsFirstTouch ?? 0) / signUpTotal, 4),
    totals: {
      signUps: signUpTotal,
      paidSubs: rows.reduce((sum, row) => sum + row.paidSubsFirstTouch, 0),
      mrrListUsd: round(rows.reduce((sum, row) => sum + row.mrrListUsd, 0)),
    },
  };
}

/** One row as the endpoints write it: no `latestSignUpAt` unless asked for, MRR rounded. */
function rowView(row: CampaignRow, withLatest: boolean): Record<string, unknown> {
  return {
    campaign: row.campaign,
    visits: row.visits,
    signUpsFirstTouch: row.signUpsFirstTouch,
    signUpsLastTouch: row.signUpsLastTouch,
    paidSubsFirstTouch: row.paidSubsFirstTouch,
    paidSubsLastTouch: row.paidSubsLastTouch,
    mrrListUsd: round(row.mrrListUsd),
    ...(withLatest ? { latestSignUpAt: row.latestSignUpAt === null ? null : new Date(row.latestSignUpAt).toISOString() } : {}),
  };
}

/** The `from`/`to` query as a window (the last `days` days by default), or the 400 to answer. */
export function readoutWindow(c: Ctx, days: number): { from: number; to: number } | Response {
  const parse = (name: string) => {
    const raw = c.url.searchParams.get(name);
    if (!raw) return undefined;
    const parsed = Date.parse(raw);
    return Number.isFinite(parsed) ? parsed : Number.NaN;
  };
  const to = parse("to") ?? c.now();
  const from = parse("from") ?? to - days * DAY_MS;
  if (Number.isNaN(to) || Number.isNaN(from) || from > to) return apiError(400, "invalid_request", "from and to must be ISO dates with from <= to.");
  if (to - from > 366 * DAY_MS) return apiError(400, "invalid_request", "The range can't be longer than 366 days.");
  return { from, to };
}

/** GET /admin/campaigns?from=&to= and GET /admin/campaigns/<slug>. The caller is an admin already. */
export async function adminCampaigns(c: Ctx, slug: string | undefined): Promise<Response> {
  const now = c.now();
  const single = slug !== undefined;
  const window = readoutWindow(c, single ? 7 : 28);
  if (window instanceof Response) return window;
  const { from, to } = window;

  const readout = await directory(c).campaignReadout({ from, to, adminIds: [...c.config.adminGithubIds] });
  if (!single) {
    return json({
      from: isoDay(from),
      to: isoDay(to),
      campaigns: readout.rows.map((row) => rowView(row, false)),
      unknown: readout.unknown,
      unknownShareOfSignUps: readout.unknownShareOfSignUps,
      totals: readout.totals,
      generatedAt: new Date(now).toISOString(),
    });
  }

  const wanted = campaignOf(slug);
  const row = readout.rows.find((candidate) => candidate.campaign === wanted);
  if (!row) return apiError(404, "not_found", `No campaign ${JSON.stringify(wanted)} had a visit, a sign-up or a paid subscription in the last 7 days.`);
  return json({
    from: isoDay(from),
    to: isoDay(to),
    ...rowView(row, true),
    generatedAt: new Date(now).toISOString(),
  });
}
