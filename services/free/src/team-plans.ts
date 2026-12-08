/**
 * The per-seat team tiers (ENG-189): Team $100, Team Plus $250 and Team Max $500 a seat a month,
 * each with its own weekly allowance per model. A team tier is a plan like a Standard one
 * (plans.ts): the account's own per-model meters enforce it, at the same 1x/0.667x/3.33x budget
 * rates and the same counted-token enforcement, with a hard stop at the limit and no overage.
 *
 * This module is pure and imports nothing from config.ts or plans.ts, so the numbers and the
 * TEAM_TIERS setting can be read and tested on their own. The one place the tier numbers live is
 * TEAM_TIER_DEFAULTS (ENG-189: "tier allowance = 0.375 of the Standard budget per $100-equivalent
 * ... every number from a named constant").
 */

/** The team tiers, smallest first: the order the upgrade line walks (ENG-189). */
export const TEAM_TIERS = ["team", "team_plus", "team_max"] as const;
export type TeamTier = (typeof TEAM_TIERS)[number];

/**
 * One team tier's numbers (ENG-189). `priceUsd` is per seat per month; the token numbers are
 * REAL tokens a week at 95.5% caching applied, counted as plans.ts countedLimit.
 */
export interface TeamTierPlan {
  priceUsd: number;
  realDeepseekTokens: number;
  realKimiTokens: number;
}

/** The three tiers' numbers, keyed by tier (ENG-189). */
export type TeamTiersConfig = Readonly<Record<TeamTier, TeamTierPlan>>;

/**
 * The team tiers' numbers (ENG-189), the ONE place they live: Team $100 a seat a month for 2B real
 * DeepSeek tokens a week plus 4M Kimi, Team Plus $250 for 5B + 10M, Team Max $500 for 10B + 20M.
 * Hy4 and GLM are derived from the DeepSeek budget at the Standard plans' rates (plans.ts
 * teamPlanLimits), so they are not repeated here.
 */
export const TEAM_TIER_DEFAULTS: TeamTiersConfig = {
  team: { priceUsd: 100, realDeepseekTokens: 2_000_000_000, realKimiTokens: 4_000_000 },
  team_plus: { priceUsd: 250, realDeepseekTokens: 5_000_000_000, realKimiTokens: 10_000_000 },
  team_max: { priceUsd: 500, realDeepseekTokens: 10_000_000_000, realKimiTokens: 20_000_000 },
};

/** How long an invite link works: 7 days from when it was made (ENG-189). */
export const TEAM_INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** Whether a value names a team tier (ENG-189). */
export function isTeamTier(value: unknown): value is TeamTier {
  return typeof value === "string" && (TEAM_TIERS as readonly string[]).includes(value);
}

/** The name users see for a team tier: "Team", "Team Plus", "Team Max" (ENG-189). */
export function teamTierName(tier: TeamTier): string {
  if (tier === "team") return "Team";
  if (tier === "team_plus") return "Team Plus";
  return "Team Max";
}

/** A team's monthly recurring revenue at `seats` seats: seats x the tier's price (ENG-189). */
export function teamMrrUsd(tiers: TeamTiersConfig, tier: TeamTier, seats: number): number {
  return seats * tiers[tier].priceUsd;
}

/** The fields a TEAM_TIERS entry may set (ENG-189). */
const TEAM_TIER_FIELDS = ["priceUsd", "realDeepseekTokens", "realKimiTokens"] as const;

/**
 * The team tiers from the TEAM_TIERS setting (ENG-189): a JSON object keyed by tier, each present
 * tier merged over TEAM_TIER_DEFAULTS, every field a positive integer. Undefined or an empty
 * string means the defaults. An unknown tier or field, or a bad value, throws an Error naming
 * TEAM_TIERS. Tests use this to make the caps small.
 */
export function teamTiersFrom(value: unknown): TeamTiersConfig {
  if (value === undefined || value === null) return TEAM_TIER_DEFAULTS;
  if (typeof value !== "string") throw new Error("TEAM_TIERS must be a JSON object keyed by team tier.");
  const raw = value.trim();
  if (raw === "") return TEAM_TIER_DEFAULTS;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("TEAM_TIERS must be a JSON object keyed by team tier.");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("TEAM_TIERS must be a JSON object keyed by team tier.");
  const tiers: Record<TeamTier, TeamTierPlan> = { ...TEAM_TIER_DEFAULTS };
  for (const [key, entry] of Object.entries(parsed as Record<string, unknown>)) {
    if (!isTeamTier(key)) throw new Error(`TEAM_TIERS has an unknown tier "${key}".`);
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new Error(`TEAM_TIERS.${key} must be an object.`);
    const plan: TeamTierPlan = { ...TEAM_TIER_DEFAULTS[key] };
    for (const [field, fieldValue] of Object.entries(entry as Record<string, unknown>)) {
      if (!(TEAM_TIER_FIELDS as readonly string[]).includes(field)) throw new Error(`TEAM_TIERS.${key} has an unknown field "${field}".`);
      if (typeof fieldValue !== "number" || !Number.isSafeInteger(fieldValue) || fieldValue <= 0) throw new Error(`TEAM_TIERS.${key}.${field} must be a positive integer.`);
      plan[field as (typeof TEAM_TIER_FIELDS)[number]] = fieldValue;
    }
    tiers[key] = plan;
  }
  return tiers;
}

/** Whether a value is a TEAM_TIERS setting teamTiersFrom accepts (ENG-189). */
export function isTeamTiersSetting(value: unknown): boolean {
  try {
    teamTiersFrom(value);
    return true;
  } catch {
    return false;
  }
}

/**
 * The Directory's team tables (ENG-189), exported here so slice 1b can spread them into
 * DirectoryObject's schema list. A team is one owner, a tier and a seat count; a member holds one
 * open seat at a time (the partial unique index), and a removed seat keeps its row for history.
 */
export const TEAM_SCHEMA: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS teams (
     id                  TEXT PRIMARY KEY,
     owner               INTEGER NOT NULL,
     tier                TEXT NOT NULL,
     seats               INTEGER NOT NULL,
     subscription_id     TEXT,
     customer_id         TEXT,
     period_end          INTEGER,
     cancel_at_period_end INTEGER NOT NULL DEFAULT 0,
     past_due            INTEGER NOT NULL DEFAULT 0,
     pending_seats       INTEGER,
     pending_seats_at    INTEGER,
     tier_pending        TEXT,
     tier_pending_at     INTEGER,
     archived_at         INTEGER,
     created_at          INTEGER NOT NULL,
     created_by          INTEGER NOT NULL,
     updated_at          INTEGER NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS team_members (
     team_id    TEXT NOT NULL,
     account    INTEGER NOT NULL,
     seat       INTEGER NOT NULL,
     role       TEXT NOT NULL,
     added_at   INTEGER NOT NULL,
     removed_at INTEGER,
     until      INTEGER,
     PRIMARY KEY (team_id, account)
   )`,
  // One open seat per account: a person is on at most one team at a time.
  `CREATE UNIQUE INDEX IF NOT EXISTS team_members_one_open_team ON team_members (account) WHERE removed_at IS NULL`,
  // An invite reserves one seat for one address; only the token's SHA-256 is stored.
  `CREATE TABLE IF NOT EXISTS team_invites (
     id               TEXT PRIMARY KEY,
     team_id          TEXT NOT NULL,
     email_norm       TEXT NOT NULL,
     token_hash       TEXT NOT NULL,
     invited_by       INTEGER NOT NULL,
     created_at       INTEGER NOT NULL,
     expires_at       INTEGER NOT NULL,
     accepted_at      INTEGER,
     accepted_account INTEGER,
     revoked_at       INTEGER
   )`,
  // One open invite per address per team: a second invite refreshes the first.
  `CREATE UNIQUE INDEX IF NOT EXISTS team_invites_one_open ON team_invites (team_id, email_norm) WHERE accepted_at IS NULL AND revoked_at IS NULL`,
  `CREATE UNIQUE INDEX IF NOT EXISTS team_invites_token ON team_invites (token_hash)`,
];

/**
 * A team row (ENG-189): one owner, a tier and a seat count, plus the Stripe link a self-serve team
 * has (manual teams have none). `pendingSeats`/`tierPending` are a scheduled decrease/downgrade,
 * applied at `pendingSeatsAt`/`tierPendingAt` (the period end) by the next renewal.
 */
export interface TeamRow {
  id: string;
  owner: number;
  tier: TeamTier;
  seats: number;
  subscriptionId: string | null;
  customerId: string | null;
  periodEnd: number | null;
  cancelAtPeriodEnd: boolean;
  pastDue: boolean;
  pendingSeats: number | null;
  pendingSeatsAt: number | null;
  tierPending: TeamTier | null;
  tierPendingAt: number | null;
  archivedAt: number | null;
  createdAt: number;
  createdBy: number;
  updatedAt: number;
}

/** A team seat (ENG-189): one account's open or removed membership of a team. */
export interface TeamMemberRow {
  teamId: string;
  account: number;
  seat: number;
  role: "owner" | "member";
  addedAt: number;
  removedAt: number | null;
  /** A scheduled seat end (a seat decrease): the member keeps the seat until then. */
  until: number | null;
}

/**
 * A team invite (ENG-189): one address, one reserved seat, and the SHA-256 of the token in the
 * emailed link. An invite is open while it is neither accepted nor revoked and has not expired.
 */
export interface TeamInviteRow {
  id: string;
  teamId: string;
  emailNorm: string;
  invitedBy: number;
  createdAt: number;
  expiresAt: number;
  acceptedAt: number | null;
  acceptedAccount: number | null;
  revokedAt: number | null;
}
