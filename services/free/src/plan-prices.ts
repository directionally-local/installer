/**
 * dl.new's paid plans as sold (docs/web-api-paid.md): Starter $7, Plus $20, Max $60 a month, the
 * names Stripe shows, the claim and refund windows, and the Price ids from config
 * (STRIPE_PRICE_STARTER, STRIPE_PRICE_PLUS, STRIPE_PRICE_MAX; never created by the service).
 *
 * A standard plan has ONE weekly budget (ENG-281, `plans.ts` `planBudget()`), its own
 * planBudget setting (ENG-334): DeepSeek, Hy4.1 and GLM spend it at their own rates, and each one's own cap
 * stays only as a safety net. Kimi K3.1 (Plus and Max) is outside it (ENG-310): its own weekly
 * allowance, written as "Kimi K3.1 ~1.5M/week, on top of the budget". The copy here and in the
 * emails never sums the budget models; it says the budget and the rates. The Fast plans are DeepSeek only and keep
 * their single figure. Numbers are REAL tokens at the assumed caching mix, always shown with
 * CACHING_LABEL; what is enforced is counted tokens.
 */

import { FAST_PLANS, FAST_PLANS_ON_SALE, PAID_PLANS, STANDARD_PLANS, PLAN_MIX, PLAN_MIX_LABEL, allowanceTokens, approxTokens, capacityBudget, capacityLimits, countedFactor, countedLimit, isFastPlan, isLitePlan, isBudgetModelKey, planBudget, planBudgetRealTokens, planBudgetUsed, planLimits, PLAN_MODEL_KEYS, PLAN_MODEL_RATES, rateDisplay, rateText, type Plan, type PlanCapacity, type PlanExtra, type PlanLimitsConfig, type PlanModelKey, type PlanModelLimit, type PlanSettingsConfig } from "./plans.js";
import { ULTRAFAST_MODEL } from "./models.js";
import { TEAM_TIERS, isTeamTier } from "./team-plans.js";

/** The rate helpers live in plans.ts; re-exported so every copy surface imports them from here. */
export { rateDisplay, rateText } from "./plans.js";

/**
 * The guide that explains what a low cache rate costs and how to fix it, with worked examples
 * (ENG-490, Sina 15 Dec). One constant for every surface, Free and paid: dl.new/caching the hour
 * Joe's page is live, dl.new/pricing until then, so no shipped string ever links a 404.
 */
export const PLAN_GUIDE_URL = "https://dl.new/caching";

export const PLAN_IDS = PAID_PLANS;
export const STANDARD_PLAN_IDS = STANDARD_PLANS;
export const FAST_PLAN_IDS = FAST_PLANS;
/** The Fast plans still sold (ENG-346): fast20 is retired for new buyers. */
export const FAST_PLAN_IDS_ON_SALE = FAST_PLANS_ON_SALE;
export type PlanId = (typeof PLAN_IDS)[number];
export type StandardPlanId = (typeof STANDARD_PLAN_IDS)[number];
export type FastPlanId = (typeof FAST_PLAN_IDS)[number];

export interface PlanSpec {
  id: PlanId;
  name: string;
  priceUsd: number;
}

/** In card order: the standard line cheapest first, then the Fast line (ENG-274). */
export const PLANS: Record<PlanId, PlanSpec> = {
  lite: { id: "lite", name: "dl.new Lite", priceUsd: 3 },
  starter: { id: "starter", name: "dl.new Starter", priceUsd: 7 },
  plus: { id: "plus", name: "dl.new Plus", priceUsd: 20 },
  max: { id: "max", name: "dl.new Max", priceUsd: 60 },
  fast20: { id: "fast20", name: "dl.new Ultra Fast $20", priceUsd: 20 },
  fast60: { id: "fast60", name: "dl.new Ultra Fast $60", priceUsd: 60 },
  fast129: { id: "fast129", name: "dl.new Ultra Fast $129", priceUsd: 129 },
  fast500: { id: "fast500", name: "dl.new Ultra Fast $500", priceUsd: 500 },
};

/** The caching mix the shown numbers assume: 95.5% cached input, 3.8% fresh input, 0.7% output (plans.ts PLAN_MIX). */
export const ASSUMED_MIX = PLAN_MIX;
export const CACHING_LABEL = `(${PLAN_MIX_LABEL})`;
/**
 * The admin refund's window (POST /admin/paid/refund): within this many hours of the first payment
 * (the runtime setting `refundWindowHours`, REFUND_WINDOW_HOURS; default 24), as long as no plan
 * model's weekly meter is at 100% (refundBlock); {"force": true} overrides both. Internal only:
 * no page or email promises a refund.
 */
export const REFUND_WINDOW_HOURS = 24;
/**
 * The EU/UK statutory right to withdraw: this many days from the Checkout. Waived by the terms
 * consent at Checkout (`termsAcceptedAt`); a Checkout without it (consent off, or before it
 * existed) may withdraw for this long whatever the refund window and the weekly limits say.
 */
export const WITHDRAWAL_DAYS = 14;
/** An unclaimed paid Checkout can be claimed (and its email link works) this long. Separate from the refund window. */
export const CLAIM_DAYS = 7;

/** "24 hours", "1 hour". */
export function refundWindowText(hours: number): string {
  return hours === 1 ? "1 hour" : `${hours} hours`;
}

/**
 * The 80% warning for a plan's one weekly budget (ENG-281): the week's spending, every model at
 * its rate (or the drawn table, ENG-428), against the budget. Undefined below `warnShare`, once
 * the budget is used up, or on the Fast line (whose single DeepSeek meter keeps its own warning).
 * `text` is the in-tool notice;
 * `values` is plan_80's copy (user-emails.ts). Both show only the percentage used, like the budget
 * refusal, and name the plan's allowances as dl.new/pricing writes them (planAllowanceText), never
 * one model's cap and never a token count.
 */
export function budgetWarning(
  plan: Plan,
  counted: Readonly<Record<string, number>>,
  config: PlanSettingsConfig & { cachedTokenWeight: number },
  drawn?: number,
  warnShare = 0.8,
  extra?: PlanExtra,
  capacity?: PlanCapacity,
  now = Date.now(),
): { text: string; values: { plan: Plan; share: string; allowances: string } } | undefined {
  if (isFastPlan(plan)) return undefined;
  const capacityValue: PlanCapacity = capacity ?? { tier: plan };
  const budget = capacityBudget(capacityValue, config, extra, now);
  if (budget === undefined) return undefined;
  const limit = budget.countedUnits;
  const used = planBudgetUsed(plan, counted, config, drawn);
  if (limit <= 0 || used < limit * warnShare || used >= limit) return undefined;
  const share = String(Math.min(99, Math.max(Math.floor(warnShare * 100), Math.floor((used / limit) * 100))));
  // ENG-753: the summed allowances across the account's grants, not one plan's.
  const allowance = capacityAllowanceText(capacityValue, config, extra, now);
  return {
    text: `Weekly budget: ${share}% used. ${allowance}. Resets Mon 00:00 UTC.`,
    values: { plan, share, allowances: allowance },
  };
}

/**
 * The checkbox text on the plan Checkout (Stripe's terms-of-service consent, `checkoutTermsConsent`):
 * the EU/UK waiver of the 14-day right of withdrawal once the plan starts. No refund promise
 * anywhere a customer reads it; refunds are the owner's call (POST /admin/paid/refund).
 */
export function checkoutConsentMessage(termsUrl: string): string {
  return `I want my dl.new plan to start right away and understand I lose my 14-day right to withdraw once it starts. [Terms](${termsUrl}).`;
}

/** Why a refund isn't allowed: past the window, or a plan model's weekly limit reached this week. */
export type RefundBlock = "window_passed" | "limit_reached";

/** The reason as the refund-request answer and the admin view show it. */
export const REFUND_BLOCK_TEXT: Record<RefundBlock, string> = {
  window_passed: "refund window passed",
  limit_reached: "weekly limit reached",
};

/**
 * Whether the first payment may be refunded now: within `hours` of it, and no plan model at 100%
 * of its weekly limit (`limitsReached`, the models' names); or, without the withdrawal waiver
 * (`withdrawalFrom`: the Checkout's time when its terms consent is missing), within
 * WITHDRAWAL_DAYS of the Checkout. Undefined when it may.
 */
export function refundBlock(input: { firstPaidAt: number | null; now: number; hours: number; limitsReached: readonly string[]; withdrawalFrom?: number | null }): RefundBlock | undefined {
  if (withdrawalOpen(input.withdrawalFrom ?? null, input.now)) return undefined;
  if (input.firstPaidAt === null || input.now > input.firstPaidAt + input.hours * 3_600_000) return "window_passed";
  if (input.limitsReached.length > 0) return "limit_reached";
  return undefined;
}

/** Whether a Checkout without the withdrawal waiver (made at `from`) is still inside the 14-day withdrawal period. */
export function withdrawalOpen(from: number | null, now: number): boolean {
  return from !== null && now <= withdrawalDeadline(from);
}

export function withdrawalDeadline(from: number): number {
  return from + WITHDRAWAL_DAYS * 86_400_000;
}

/** Counted tokens per real token at the assumed mix: cached × weight + fresh + output (0.0641 at weight 0.02). */
export function realToCounted(cachedTokenWeight: number): number {
  return countedFactor(cachedTokenWeight);
}

export function countedTokens(realTokens: number, cachedTokenWeight: number): number {
  return Math.round(realTokens * realToCounted(cachedTokenWeight));
}

export function isPlanId(value: unknown): value is PlanId {
  return typeof value === "string" && (PLAN_IDS as readonly string[]).includes(value);
}

/**
 * Whether `to` is a higher plan than `from`, on the same product line. Standard and Fast are
 * separate lines (ENG-274): moving between them isn't an "upgrade" and never shows in the
 * upgrade list; the bigger Fast plan is an upgrade of a smaller one.
 */
export function isUpgrade(from: Plan, to: Plan): boolean {
  // A team tier's line is the team tiers alone (ENG-189): never a Standard or Fast plan.
  if (isTeamTier(from) || isTeamTier(to)) {
    if (!isTeamTier(from) || !isTeamTier(to)) return false;
    return TEAM_TIERS.indexOf(to) > TEAM_TIERS.indexOf(from);
  }
  if (isFastPlan(from) !== isFastPlan(to)) return false;
  const line: readonly Plan[] = isFastPlan(from) ? FAST_PLAN_IDS : STANDARD_PLAN_IDS;
  return line.indexOf(to) > line.indexOf(from);
}

/**
 * ENG-1130: whether moving from one plan to another raises the monthly price (so Stripe will
 * charge a prorated difference for it). Covers every line, including a Standard↔Fast move that
 * costs more; a same-price or cheaper move is not an upgrade that has to be paid for first.
 */
export function isPriceUpgrade(from: PlanId, to: PlanId): boolean {
  return PLANS[to].priceUsd > PLANS[from].priceUsd;
}

/** The plan model key behind a model id, for its budget rate. */
function keyOf(model: string): PlanModelKey | undefined {
  return (Object.keys(PLAN_MODEL_KEYS) as PlanModelKey[]).find((key) => PLAN_MODEL_KEYS[key] === model);
}

/**
 * What one token of a model spends from the week's budget: DeepSeek 1, Hy4.1 0.667, GLM 3.33.
 * Undefined for Kimi K3.1, which is its own weekly allowance outside the budget (ENG-310), and
 * for any model that isn't a plan model.
 */
export function rateOf(model: string): number | undefined {
  const key = keyOf(model);
  return key !== undefined && isBudgetModelKey(key) ? PLAN_MODEL_RATES[key] : undefined;
}

/** Whether a model spends the shared budget (has a rate): DeepSeek, Hy4.1, GLM. */
export function inBudget(model: string): boolean {
  return rateOf(model) !== undefined;
}

/** The short name a rate line uses, so the rates read in one glance: "DeepSeek", "Hy4.1", "GLM", "Kimi". */
export function rateName(model: string): string {
  const key = keyOf(model);
  if (key === undefined) return model;
  return key === "deepseek" ? "DeepSeek" : key === "hy4" ? "Hy4.1" : key === "glm" ? "GLM" : "Kimi";
}

/**
 * The plan's allowances as dl.new/pricing writes them, e.g. "300M DeepSeek, or 450M Hy4.1, or 90M
 * GLM a week, plus 1.5M Kimi on top": the budget models in plan order, then the models outside
 * the budget (Kimi K3.1, ENG-310) on top.
 */
/**
 * ENG-753: the account's summed allowances as a refusal/warning sentence, from capacityLimits:
 * "300M DeepSeek, or 450M Hy4.1, or 90M GLM a week, plus 1.5M Kimi on top" — identical to
 * planAllowanceText for a single plan; a Fast-only account keeps its single figure.
 */
export function capacityAllowanceText(capacity: PlanCapacity, config: PlanLimitsConfig, extra?: PlanExtra, now = Date.now()): string {
  const limits = capacityLimits(capacity, config, extra, now);
  const budgetLimits = limits.filter((limit) => inBudget(limit.model));
  const ownLimits = limits.filter((limit) => !inBudget(limit.model));
  if (budgetLimits.length === 0) return limits.map((limit) => `${limit.name} ${approxTokens(limit.realTokens)}/week`).join(", ");
  const menu = budgetLimits.map((limit) => `${allowanceTokens(limit.realTokens)} ${rateName(limit.model)}`).join(", or ");
  const own = ownLimits.length > 0 ? `, plus ${ownLimits.map((limit) => `${allowanceTokens(limit.realTokens)} ${limit.model === ULTRAFAST_MODEL ? "DeepSeek Ultra Fast" : rateName(limit.model)}`).join(" and ")} on top` : "";
  return `${menu} a week${own}`;
}

export function planAllowanceText(plan: Plan, config: PlanLimitsConfig, extra?: PlanExtra, now = Date.now()): string {
  const limits = planLimits(plan, config, extra, now);
  // ENG-751: the Fast line's one model is the Ultra Fast entry (not a budget-model id), so it
  // keeps its single figure, as planBudgetLines and planDescription do for a one-model plan.
  if (isFastPlan(plan)) {
    const only = limits[0];
    return only ? `${only.name} ${approxTokens(only.realTokens)}/week` : "";
  }
  const menu = limits.filter((limit) => inBudget(limit.model)).map((limit) => `${allowanceTokens(limit.realTokens)} ${rateName(limit.model)}`).join(", or ");
  const own = limits.filter((limit) => !inBudget(limit.model)).map((limit) => `, plus ${allowanceTokens(limit.realTokens)} ${rateName(limit.model)} on top`).join("");
  return `${menu} a week${own}`;
}

/**
 * The plan's line for receipts, emails and the account page, from its limits (`planLimits()`).
 * A standard plan's allowances as dl.new/pricing writes them: "300M DeepSeek, or 450M Hy4, or
 * 90M GLM a week, plus 1.5M Kimi on top (95.5% caching applied). Weekly budget resets Mon 00:00
 * UTC." Kimi K3.1 is its own weekly allowance (ENG-310). Only the models the plan includes are
 * named. A one-model plan (the Fast line) keeps its single figure.
 */
export function planDescription(limits: readonly Pick<PlanModelLimit, "model" | "name" | "realTokens">[]): string {
  if (limits.length === 0) return `Weekly budget resets Mon 00:00 UTC.`;
  if (limits.length === 1) return `${limits[0]!.name} ${approxTokens(limits[0]!.realTokens)}/week ${CACHING_LABEL}. Weekly limit resets Mon 00:00 UTC.`;
  const menu = limits.filter((limit) => inBudget(limit.model)).map((limit) => `${allowanceTokens(limit.realTokens)} ${rateName(limit.model)}`).join(", or ");
  const own = limits.filter((limit) => !inBudget(limit.model)).map((limit) => `, plus ${allowanceTokens(limit.realTokens)} ${rateName(limit.model)} on top`).join("");
  return `${menu} a week${own} ${CACHING_LABEL}. Weekly budget resets Mon 00:00 UTC.`;
}

/**
 * A plan's allowances as the welcome and trial emails list them: the same sentence dl.new/pricing
 * writes (planAllowanceText), with the caching label. The Fast line keeps its single figure.
 */
export function planBudgetLines(plan: Plan, config: PlanLimitsConfig, now = Date.now()): string {
  if (isFastPlan(plan)) {
    const only = planLimits(plan, config, undefined, now)[0];
    return only ? `- ${only.name} ${approxTokens(only.realTokens)}/week ${CACHING_LABEL}` : "";
  }
  return `${planAllowanceText(plan, config, undefined, now)} ${CACHING_LABEL}`;
}

/** The plan a Stripe Price id is, from the configured prices; undefined for any other price. */
export function planOfPrice(prices: Partial<Record<PlanId, string>>, priceId: unknown): PlanId | undefined {
  if (typeof priceId !== "string") return undefined;
  return PLAN_IDS.find((plan) => prices[plan] === priceId);
}

/**
 * The public catalog (GET /web/plans): A's prices and names with part B's catalogue
 * (`planCatalog()`: each model's real and counted tokens a week, its `text`, the bonus offer).
 */
type PlanCatalogEntry = {
  id: string;
  /** The plan's one weekly budget (ENG-281, planBudget() in plans.ts). */
  budget?: { realUnits: number; countedUnits: number; rates: Readonly<Record<string, number>> };
  models: ReadonlyArray<{ model: string; name: string; realTokensPerWeek: number; countedTokensPerWeek: number; text: string }>;
};

export function plansView(input: {
  catalog: {
    plans: ReadonlyArray<PlanCatalogEntry>;
    /** The Fast plans (ENG-274), a separate line; [] or left out when they aren't offered. */
    fastPlans?: ReadonlyArray<PlanCatalogEntry>;
    mix: { cachedTokenWeight: number; countedFactor: number };
    bonus: unknown;
    resets: string;
  };
  available: boolean;
  /** Whether the Fast plans can be checked out (all their Stripe prices are set). */
  fastAvailable?: boolean;
  /** The launch offer now (promoView); inactive when left out. */
  promo?: PromoView;
}) {
  const { catalog } = input;
  const promo = input.promo ?? INACTIVE_PROMO;
  const card = (id: PlanId, found: PlanCatalogEntry | undefined) => {
    const plan = PLANS[id];
    const models = found?.models ?? [];
    return {
      id,
      name: plan.name,
      priceUsd: plan.priceUsd,
      /**
       * The first month's price while the offer runs (3.5 / 10 / 30 at 50%), else null. The Fast
       * plans are never discounted: their route costs ~10% of the price at full use, so 50% off
       * loses money (Sina, 6 Dec). Lite is excluded too (ENG-454): $3 is already the low price, and
       * the offer is for the Standard line.
       */
      promoPriceUsd: promo.active && promo.percentOff !== null && promoPlan(id) ? promoPrice(plan.priceUsd, promo.percentOff) : null,
      interval: "month",
      description: planDescription(models.map((model) => ({ model: model.model, name: model.name, realTokens: model.realTokensPerWeek }))),
      /** The one weekly budget the models share (ENG-281): real and counted units, and each model's rate. */
      budget: found?.budget ? { realUnits: found.budget.realUnits, countedUnits: found.budget.countedUnits } : null,
      /** What one token of each budget model spends from the budget: [{model: "<id>", rate: 3.33, rateText: "3.33x"}, …]. Never Kimi (ENG-310). */
      rates: models.filter((model) => inBudget(model.model)).map((model) => ({ model: model.model, rate: rateDisplay(rateOf(model.model)!), rateText: rateText(rateOf(model.model)!) })),
      models: models.map((model) => ({
        id: model.model,
        name: model.name,
        tokensPerWeek: model.realTokensPerWeek,
        approx: approxTokens(model.realTokensPerWeek),
        countedTokensPerWeek: model.countedTokensPerWeek,
        text: model.text,
      })),
    };
  };
  return {
    plans: STANDARD_PLAN_IDS.map((id) => card(id, catalog.plans.find((entry) => entry.id === id))),
    /** The Fast line still sold (ENG-346: no fast20), shown behind the Standard/Fast toggle (the site's job). */
    fastPlans: FAST_PLAN_IDS_ON_SALE.map((id) => card(id, catalog.fastPlans?.find((entry) => entry.id === id))),
    caching: { assumedCachedShare: ASSUMED_MIX.cached, label: CACHING_LABEL, cachedTokenWeight: catalog.mix.cachedTokenWeight, realToCounted: Math.round(catalog.mix.countedFactor * 10_000) / 10_000 },
    resets: catalog.resets,
    /** The GPT-6 launch bonus offer (plan-usage.ts bonusOffer): `fullyClaimed` shows "GPT-6 launch bonus: fully claimed". */
    gpt6Bonus: catalog.bonus,
    /** The launch offer: {active, percentOff, label, endsAt}; only `active: true` may show a discount. */
    promo,
    available: input.available,
    fastAvailable: input.fastAvailable ?? input.available,
  };
}

// ─── The launch offer (Black Friday 2026) ──────────────────────────────────

/**
 * The offer's defaults (runtime settings `promoCouponId`, `promoStartsAt`, `promoEndsAt`,
 * `promoPercentOff`, `promoLabel`): 50% off the first month on the Standard plans (never Ultra
 * Fast, whose route costs about 10% of the price before any discount) for Checkouts started from
 * Fri 27 Nov 2026 00:00 UTC up to (not including) Sun 13 Dec 2026 07:59:59 UTC (Sat 12 Dec
 * 11:59:59 PT). The coupon is
 * Stripe's (duration "once", so renewals are full price); the owner creates it in Stripe.
 */
export const PROMO_DEFAULTS = {
  promoCouponId: "dlnew-bf-2026",
  promoStartsAt: Date.UTC(2026, 10, 27),
  promoEndsAt: Date.UTC(2026, 11, 13, 7, 59, 59),
  promoPercentOff: 50,
  promoLabel: "first month on Standard plans, ends Sat 12 Dec PT",
} as const;

export interface PromoSettingsConfig {
  /** The Stripe coupon id; undefined ("none") turns the offer off. */
  promoCouponId: string | undefined;
  /** Unix ms, inclusive; undefined: no offer. */
  promoStartsAt: number | undefined;
  /** Unix ms, exclusive; undefined ("none"): no end. */
  promoEndsAt: number | undefined;
  /** What the pages and emails say, 1 to 100 (the coupon itself decides what Stripe takes off). */
  promoPercentOff: number;
  /** "first month on Standard plans, ends Sat 12 Dec PT". */
  promoLabel: string;
}

export interface PromoView {
  active: boolean;
  percentOff: number | null;
  label: string | null;
  endsAt: string | null;
}

const INACTIVE_PROMO: PromoView = { active: false, percentOff: null, label: null, endsAt: null };

/**
 * Whether the launch offer may apply to a plan: the Standard line only. The Fast line costs ~10%
 * of its price at full use (Sina, 6 Dec), and Lite is already the low price (ENG-454), so neither
 * is ever discounted.
 */
export function promoPlan(plan: PlanId): boolean {
  return !isFastPlan(plan) && !isLitePlan(plan);
}

/** The coupon for a plan Checkout started at `now`, or undefined outside the window (or with the offer off). A missing promoEndsAt means no end. */
export function activePromoCoupon(config: PromoSettingsConfig, now: number): string | undefined {
  const { promoCouponId, promoStartsAt, promoEndsAt, promoPercentOff } = config;
  if (!promoCouponId || promoStartsAt === undefined || !(promoPercentOff > 0)) return undefined;
  if (now < promoStartsAt) return undefined;
  if (promoEndsAt !== undefined && now >= promoEndsAt) return undefined;
  return promoCouponId;
}

/** A price after `percentOff`, in dollars with cents: 7 at 50% → 3.5. */
export function promoPrice(priceUsd: number, percentOff: number): number {
  return Math.round(priceUsd * (100 - percentOff)) / 100;
}

/** /web/plans' `promo`. Inactive: everything but `active` is null, so no page can show a discount Checkout won't apply. A missing promoEndsAt means no end (`endsAt: null`). */
export function promoView(config: PromoSettingsConfig, now: number): PromoView {
  if (activePromoCoupon(config, now) === undefined) return INACTIVE_PROMO;
  return { active: true, percentOff: config.promoPercentOff, label: config.promoLabel, endsAt: config.promoEndsAt === undefined ? null : new Date(config.promoEndsAt).toISOString() };
}

/** welcome_paid's sentence for a first payment that had the discount: " Your first month was 50% off. It renews at $7/mo." */
export function welcomePromoLine(plan: PlanId, percentOff: number | null): string {
  if (percentOff === null || !(percentOff > 0)) return "";
  return ` Your first month was ${percentOff}% off. It renews at $${PLANS[plan].priceUsd}/mo.`;
}
