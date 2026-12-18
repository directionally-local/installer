/**
 * ENG-727: named read-only cross-account queries for agents (Sina, 17 Dec). Agents asked
 * questions no single-account lookup could answer ("who holds an active grant", "Free accounts
 * over their cap", "top burners with plan and grant") and resorted to users.csv or guesses.
 * GET /admin/queries lists these; GET /admin/queries/<name> answers one, with its source and
 * fetched-at time. The queries return counts and logins only; account-email-hashes returns
 * email hashes only (never plaintext).
 *
 * The data comes from one pass over the directory's people and each account's own plan meter
 * (AccountObject.querySnapshot): the number is the one the service meters with, never a
 * re-derivation. Grant top-ups are stored in counted tokens; `realTokens` are counted / the
 * plan mix's counted factor, the unit dl.new shows users.
 */

export const ADMIN_QUERY_NAMES = ["active-grants", "free-over-cap-no-grant", "top-burners", "speed-exposure", "account-email-hashes"] as const;
export type AdminQueryName = (typeof ADMIN_QUERY_NAMES)[number];

export const ADMIN_QUERY_DESCRIPTIONS: Readonly<Record<AdminQueryName, string>> = {
  "active-grants": "Active token grants (admin grants and referral rewards) grouped by campaign: accounts, grants, tokens counted and real.",
  "free-over-cap-no-grant": "Non-admin Free accounts at or over this week's counted cap with no active grant: account, real tokens this week, requests.",
  "top-burners": "Top non-admin accounts by this week's real tokens, with plan and active grants. ?limit=1..100 (default 20).",
  "speed-exposure": "Per-account DeepSeek provider mix and latency by UTC day: upstream, requests, real tokens, failovers, upstream errors, p50 TTFT and median tok/s, plus per-day upstream totals and provider attempts. ?days=1..30 (default 14).",
  "account-email-hashes": "SHA-256 hex digests of every email tied to a dl.new account (any status), for the outbound exclusion list. Hashes only, never plaintext.",
};

/** One account's snapshot for the queries (AccountObject.querySnapshot). */
export interface QueryAccount {
  githubId: number;
  login: string;
  isAdmin: boolean;
  status: string;
  /** "free", "none", or the paid tier ("starter", "plus", "max", "fast20", ...). */
  plan: string;
  /** This week's real tokens (prompt + output, the same figure /admin/people shows). */
  realTokens: number;
  requests: number;
  /** At or over a weekly cap this week (Free: the counted cap; paid: a model or budget). */
  capped: boolean;
  /** Active token grants (top-ups with tokens left), packs left out. Counted units. */
  grants: Array<{ id: string; tokens: number; used: number; left: number; expiresAt: number }>;
}

/**
 * The campaign a grant row belongs to: an admin grant's own name (`grant:plus-50m` → "plus-50m"),
 * referral rewards and notice bonuses as "referral" and "claim", anything else by its id as
 * stored. A `claim:` id is only ever the short label (`claim:<first 8 chars>`, ENG-234): the full
 * id is a bearer token and never reaches here or any answer.
 */
export function grantCampaign(id: string): string {
  if (id.startsWith("grant:")) return id.slice("grant:".length) || "grant";
  if (id.startsWith("claim:")) return "claim";
  if (id.startsWith("ref-") || id.startsWith("ref:")) return "referral";
  return id;
}

/** The grants this module counts: admin grants, claim bonuses and referrals (topup-pack.ts bonusKinds). */
function isGrant(id: string): boolean {
  return id.startsWith("grant:") || id.startsWith("claim:") || id.startsWith("ref-");
}

function activeGrants(account: QueryAccount, now: number): QueryAccount["grants"] {
  return account.grants.filter((grant) => grant.left > 0 && grant.expiresAt > now && isGrant(grant.id));
}

const round = (value: number) => Math.round(value * 100) / 100;
/** Counted tokens as real tokens at the plan mix. */
const toReal = (counted: number, countedFactor: number) => (countedFactor > 0 ? Math.round(counted / countedFactor) : Math.round(counted));

export interface CampaignGrantRow {
  campaign: string;
  accounts: number;
  grants: number;
  tokens: number;
  used: number;
  left: number;
  realTokens: number;
  realUsed: number;
  realLeft: number;
}

/** Active grants grouped by campaign, biggest remaining first. */
export function activeGrantsByCampaign(accounts: readonly QueryAccount[], now: number, countedFactor: number): CampaignGrantRow[] {
  const byCampaign = new Map<string, { accounts: Set<number>; grants: number; tokens: number; used: number; left: number }>();
  for (const account of accounts) {
    if (account.isAdmin) continue;
    for (const grant of activeGrants(account, now)) {
      const campaign = grantCampaign(grant.id);
      const row = byCampaign.get(campaign) ?? { accounts: new Set<number>(), grants: 0, tokens: 0, used: 0, left: 0 };
      byCampaign.set(campaign, row);
      row.accounts.add(account.githubId);
      row.grants++;
      row.tokens += grant.tokens;
      row.used += grant.used;
      row.left += grant.left;
    }
  }
  return [...byCampaign.entries()]
    .map(([campaign, row]) => ({
      campaign,
      accounts: row.accounts.size,
      grants: row.grants,
      tokens: row.tokens,
      used: row.used,
      left: row.left,
      realTokens: toReal(row.tokens, countedFactor),
      realUsed: toReal(row.used, countedFactor),
      realLeft: toReal(row.left, countedFactor),
    }))
    .sort((a, b) => b.realLeft - a.realLeft || a.campaign.localeCompare(b.campaign));
}

export interface FreeOverCapRow {
  githubId: number;
  login: string;
  status: string;
  realTokens: number;
  requests: number;
}

/** Non-admin Free accounts at or over this week's counted cap with no active grant. */
export function freeOverCapNoGrant(accounts: readonly QueryAccount[], now: number): FreeOverCapRow[] {
  return accounts
    .filter((account) => !account.isAdmin && account.plan === "free" && account.capped && activeGrants(account, now).length === 0)
    .map((account) => ({ githubId: account.githubId, login: account.login, status: account.status, realTokens: account.realTokens, requests: account.requests }))
    .sort((a, b) => b.realTokens - a.realTokens || a.githubId - b.githubId);
}

export interface TopBurnerRow {
  githubId: number;
  login: string;
  status: string;
  plan: string;
  realTokens: number;
  requests: number;
  capped: boolean;
  /** Active grants: counted tokens and the real-token equivalent. */
  grants: Array<{ id: string; campaign: string; tokens: number; used: number; left: number; realLeft: number; expiresAt: string }>;
  grantRealLeft: number;
}

/** Top non-admin accounts by this week's real tokens, with plan and active grant balance. */
export function topBurners(accounts: readonly QueryAccount[], limit: number, now: number, countedFactor: number): TopBurnerRow[] {
  return accounts
    .filter((account) => !account.isAdmin)
    .sort((a, b) => b.realTokens - a.realTokens || a.githubId - b.githubId)
    .slice(0, limit)
    .map((account) => {
      const grants = activeGrants(account, now).map((grant) => ({
        id: grant.id,
        campaign: grantCampaign(grant.id),
        tokens: grant.tokens,
        used: grant.used,
        left: grant.left,
        realLeft: toReal(grant.left, countedFactor),
        expiresAt: new Date(grant.expiresAt).toISOString(),
      }));
      return {
        githubId: account.githubId,
        login: account.login,
        status: account.status,
        plan: account.plan,
        realTokens: account.realTokens,
        requests: account.requests,
        capped: account.capped,
        grants,
        grantRealLeft: round(grants.reduce((sum, grant) => sum + grant.left, 0) / (countedFactor > 0 ? countedFactor : 1)),
      };
    });
}
