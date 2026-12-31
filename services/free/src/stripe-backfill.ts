/**
 * ENG-1228: one-off history backfill of the `stripe_*` analytics events from the Stripe API.
 *
 * Stripe's `/v1/events` only reaches back 30 days and history starts at the first charge, so the
 * events are rebuilt from the objects themselves: subscriptions, invoices, refunds, disputes and
 * early fraud warnings. The uuid uses the same rule as the live webhook
 * (`stripeAnalyticsUuid(objectId, eventName)` = v5 of `stripe:<object id>:<event name>`), so a
 * boundary object in both the backfill and the live webhook collapses to one row in PostHog. The
 * sets are disjoint by construction: only objects whose event time (Ash, 30 Dec: invoices paid_at,
 * subscriptions created/canceled_at, refunds/disputes/EFW created) is before the cutover (the
 * moment the outbox went live) are included.
 *
 * Every row carries `backfill: true` and `fidelity: "complete" | "partial"` and is sent with
 * `historical_migration: true` from the CLI below. Ids and amounts only, built by the same
 * `stripeEvent` builder the webhook uses.
 *
 * Usage (dl-test, read-only Stripe key from the env, never printed):
 *   node services/free/src/stripe-backfill.ts --prices=<prices.json> --posthog=$POSTHOG_TOKEN  *     --cutover=2027-01-01T02:30:00Z --state=<state.json> --dry-run
 *   same without --dry-run: sends one batch per 100 events (≤1 req/s), records the state.
 * A re-run with the same --state sends 0 new events.
 */
import { PLANS, planOfPrice, type PlanId } from "./plan-prices.js";
import { stripeAnalyticsObjectId, stripeAnalyticsUuid, stripeEvent, type AnalyticsEvent, type StripeAnalyticsIds } from "./stripe-analytics.js";
import { invoiceSubscription } from "./stripe.js";
import { STRIPE_API, type StripeEvent } from "./stripe.js";

export const BACKFILL_BATCH_MAX = 100;

export interface BackfillObject {
  /** Stripe object id (in_…, sub_…, re_…, dp_…, issfr_…). */
  id: string;
  /** The event time, Unix seconds: when the thing happened, not when its period ends. */
  at: number;
}

/** The cutover rule (Ash, 30 Dec): compare when each event HAPPENED with the cutover instant. */
export function invoiceBackfillTime(invoice: Record<string, any>): number | undefined {
  const paid = invoice.status_transitions?.paid_at ?? invoice.paid_at;
  return typeof paid === "number" && paid > 0 ? paid : undefined;
}
export function subscriptionBackfillTime(sub: Record<string, any>): { started?: number; ended?: number } {
  return {
    started: typeof sub.created === "number" ? sub.created : undefined,
    ended: typeof sub.canceled_at === "number" && sub.canceled_at > 0 ? sub.canceled_at : undefined,
  };
}
export function objectBackfillTime(object: Record<string, any>): number | undefined {
  return typeof object.created === "number" ? object.created : undefined;
}

/** Before the cutover: the object belongs to the backfill. At or after it: the live webhook owns it. */
export function beforeCutover(atSec: number | undefined, cutoverMs: number): boolean {
  return typeof atSec === "number" && atSec * 1000 < cutoverMs;
}

/** Wrap one Stripe object as the event shape `stripeEvent` takes (same builder as the webhook). */
function asEvent(type: string, object: Record<string, any>, created: number): StripeEvent {
  return { id: `${type}:${String(object.id ?? "")}`, type, created, data: { object } } as StripeEvent;
}

export interface BackfillRow {
  event: string;
  uuid: string;
  distinctId: string;
  timestamp: string;
  properties: Record<string, unknown>;
  /** The Stripe object id, so a re-run can skip it. */
  objectId: string;
}

const label = (e: AnalyticsEvent, objectId: string, fidelity: "complete" | "partial"): BackfillRow => ({
  event: e.event,
  uuid: e.uuid,
  distinctId: e.distinctId,
  timestamp: e.timestamp,
  properties: { ...e.properties, backfill: true, fidelity },
  objectId,
});

/** The account id from an object's metadata, when any (the live webhook resolves the rest from the mapping). */
function metadataAccountId(object: Record<string, any>): string | undefined {
  const candidates = [object.metadata?.account_id, object.parent?.subscription_details?.metadata?.account_id, object.subscription_details?.metadata?.account_id];
  return candidates.find((v): v is string => typeof v === "string" && /^acct_[a-z0-9]+$/.test(v));
}

/**
 * Rebuilds the backfill rows for a set of Stripe objects, all strictly before the cutover.
 * `prices`: c.config.stripe.prices, to map price → plan exactly as the webhook does.
 */
/** Proration plan changes rebuilt from paid invoices: to_plan from the charged line, from_plan from the credit line, partial. */
async function changedPlanRows(input: { invoice: Record<string, any>; ids: StripeAnalyticsIds; cutoverMs: number; objectId: string }): Promise<BackfillRow[]> {
  const { invoice, ids, cutoverMs } = input;
  const lines = (invoice.lines?.data ?? []) as Array<Record<string, any>>;
  const charged = lines.filter((l) => typeof l.amount === "number" && l.amount > 0 && l.price?.id);
  const credited = lines.filter((l) => typeof l.amount === "number" && l.amount < 0 && l.price?.id && l.proration !== false);
  if (credited.length === 0 || charged.length === 0) return [];
  const subscriptionId = invoiceSubscription(invoice).subscriptionId;
  if (!subscriptionId) return [];
  const to = planOfPrice(ids.prices, charged[0]?.price?.id);
  const from = planOfPrice(ids.prices, credited[0]?.price?.id);
  if (!from || !to || from === to) return [];
  const at = invoiceBackfillTime(invoice);
  if (!beforeCutover(at, cutoverMs)) return [];
  const proration = lines.filter((l) => l.proration === true && typeof l.amount === "number").reduce((sum, l) => sum + Math.max(0, l.amount), 0);
  return [
    {
      event: "stripe_subscription_changed",
      uuid: await stripeAnalyticsUuid(String(subscriptionId), "stripe_subscription_changed"),
      distinctId: ids.accountId ?? `stripe:${typeof invoice.customer === "string" ? invoice.customer : "unknown"}`,
      timestamp: new Date(at! * 1000).toISOString(),
      properties: {
        stripe_customer: typeof invoice.customer === "string" ? invoice.customer : null,
        stripe_subscription: subscriptionId,
        plan: to,
        interval: "month",
        currency: typeof invoice.currency === "string" ? invoice.currency.toLowerCase() : "usd",
        from_plan: from,
        to_plan: to,
        proration_cents: proration,
        backfill: true,
        fidelity: "partial",
        ...(ids.accountId ? {} : { account_unresolved: true }),
      },
      objectId: input.objectId,
    },
  ];
}

/**
 * Rebuilds the backfill rows for a set of Stripe objects, all strictly before the cutover.
 * `prices`: c.config.stripe.prices, to map price → plan exactly as the webhook does.
 */
export async function buildBackfill(
  input: {
    prices: Partial<Record<PlanId, string>>;
    cutoverMs: number;
    subscriptions: Record<string, any>[];
    invoices: Record<string, any>[];
    refunds: Record<string, any>[];
    disputes: Record<string, any>[];
    earlyFraudWarnings: Record<string, any>[];
  },
  accountOf: (customerId: string | undefined) => string | undefined,
): Promise<BackfillRow[]> {
  const out: BackfillRow[] = [];
  const idsFor = (object: Record<string, any>): StripeAnalyticsIds => {
    const customerId = typeof object.customer === "string" ? object.customer : undefined;
    const accountId = metadataAccountId(object) ?? accountOf(customerId);
    return { prices: input.prices, ...(accountId ? { accountId } : {}) };
  };
  const push = (e: AnalyticsEvent | undefined, objectId: string, fidelity: "complete" | "partial") => {
    if (e) out.push(label(e, objectId, fidelity));
  };

  for (const sub of input.subscriptions) {
    const times = subscriptionBackfillTime(sub);
    const ids = idsFor(sub);
    if (beforeCutover(times.started, input.cutoverMs)) push(await stripeEvent(ids, asEvent("customer.subscription.created", sub, times.started!)), String(sub.id), "complete");
    if (sub.cancel_at_period_end === true || (typeof sub.cancel_at === "number" && sub.cancel_at > 0 && sub.status !== "canceled")) {
      const at = typeof sub.cancel_at === "number" ? sub.cancel_at : times.started;
      if (beforeCutover(at, input.cutoverMs)) push(await stripeEvent(ids, asEvent("customer.subscription.updated", { ...sub }, at!)), String(sub.id), "partial");
    }
    if (beforeCutover(times.ended, input.cutoverMs)) push(await stripeEvent(ids, asEvent("customer.subscription.deleted", sub, times.ended!)), String(sub.id), "complete");
  }
  for (const invoice of input.invoices) {
    const paidAt = invoiceBackfillTime(invoice);
    const ids = idsFor(invoice);
    // paid_at falling back to created (older API shapes) is partial fidelity.
    const paidTimeIsCreated = typeof invoice.status_transitions?.paid_at !== "number" && typeof invoice.paid_at === "number";
    if (beforeCutover(paidAt, input.cutoverMs)) {
      push(await stripeEvent(ids, asEvent("invoice.paid", invoice, paidAt!)), String(invoice.id), paidTimeIsCreated ? "partial" : "complete");
    } else if (invoice.status === "open" || invoice.status === "uncollectible") {
      const at = objectBackfillTime(invoice);
      if (beforeCutover(at, input.cutoverMs)) push(await stripeEvent(ids, asEvent("invoice.payment_failed", invoice, at!)), String(invoice.id), "complete");
    }
    // Plan changes rebuilt from the invoice's proration lines (partial: the object has no history).
    for (const row of await changedPlanRows({ invoice, ids, cutoverMs: input.cutoverMs, objectId: String(invoice.id) })) out.push(row);
  }
  for (const refund of input.refunds) {
    const at = objectBackfillTime(refund);
    const charge = typeof refund.charge === "object" && refund.charge ? refund.charge : { id: refund.charge };
    const customerId = typeof refund.customer === "string" ? refund.customer : undefined;
    // buildBackfill's resolver is synchronous: a /v1/refunds object expands its customer.
    const refundCustomer = customerId ?? (typeof refund.charge === "object" && refund.charge ? (refund.charge.customer as string | undefined) : undefined);
    const accountId = refundCustomer ? accountOf(refundCustomer) : undefined;
    const ids: StripeAnalyticsIds = { prices: input.prices, ...(accountId ? { accountId } : {}) };
    if (beforeCutover(at, input.cutoverMs)) {
      const e = await stripeEvent(ids, asEvent("charge.refunded", { id: refund.charge, customer: refundCustomer, currency: refund.currency, amount_refunded: refund.amount, refunds: { data: [{ id: refund.id, reason: refund.reason }] }, ...(charge.id ? {} : {}) }, at!) as StripeEvent);
      if (e) out.push(label(e, String(refund.id), "complete"));
    }
  }
  for (const dispute of input.disputes) {
    const at = objectBackfillTime(dispute);
    const ids = idsFor(dispute);
    if (beforeCutover(at, input.cutoverMs)) push(await stripeEvent(ids, asEvent("charge.dispute.created", dispute, at!)), String(dispute.id), "complete");
  }
  for (const efw of input.earlyFraudWarnings) {
    const at = objectBackfillTime(efw);
    const ids = idsFor(efw);
    if (beforeCutover(at, input.cutoverMs)) push(await stripeEvent(ids, asEvent("radar.early_fraud_warning.created", efw, at!)), String(efw.id), "complete");
  }
  return out;
}

/** One page-through of a Stripe list endpoint with `starting_after`, at most 1 request per second. */
async function listAll(
  fetcher: typeof fetch,
  key: string,
  path: string,
  query: Record<string, string>,
  pace: () => Promise<void>,
): Promise<Record<string, any>[]> {
  const rows: Record<string, any>[] = [];
  let cursor: string | undefined;
  for (;;) {
    await pace();
    const qs = new URLSearchParams({ limit: "100", ...query, ...(cursor ? { starting_after: cursor } : {}) });
    const response = await fetcher(`${STRIPE_API}${path}?${qs}`, { headers: { authorization: `Bearer ${key}` } });
    if (!response.ok) throw new Error(`Stripe ${path} answered ${response.status}`);
    const page = (await response.json()) as { data?: Record<string, any>[]; has_more?: boolean };
    const data = page.data ?? [];
    rows.push(...data);
    const last = data[data.length - 1];
    if (page.has_more !== true || !last?.id) break;
    cursor = String(last.id);
  }
  return rows;
}

/** Inputs for one backfill run. The Stripe key comes from the caller's env and is never logged. */
export interface BackfillDeps {
  fetcher: typeof fetch;
  key: string;
  postBatch: (batch: Array<{ event: string; uuid: string; distinct_id: string; timestamp: string; properties: Record<string, unknown> }>, historical: boolean) => Promise<void>;
  /** Resolves a Stripe customer id to `acct_…` from the existing customer→account mapping. */
  accountOf: (customerId: string | undefined) => string | undefined | Promise<string | undefined>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface BackfillState {
  cutoverMs: number;
  sent: { uuids: string[] };
}

type Listed = Omit<Parameters<typeof buildBackfill>[0], "prices" | "cutoverMs">;

/** Lists the objects the backfill rebuilds from, paging at most 1 request per second. */
export async function listStripeHistory(deps: Pick<BackfillDeps, "fetcher" | "key" | "sleep" | "now">): Promise<Listed> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = deps.now ?? Date.now;
  let last = 0;
  const pace = async () => {
    const wait = last + 1000 - now();
    if (wait > 0) await sleep(wait);
    last = now();
  };
  const subscriptions = await listAll(deps.fetcher, deps.key, "/v1/subscriptions", { status: "all", expand: "data.customer" }, pace);
  const invoices = await listAll(deps.fetcher, deps.key, "/v1/invoices", { expand: "data.customer,data.charge,data.subscription" }, pace);
  const refunds = await listAll(deps.fetcher, deps.key, "/v1/refunds", { expand: "data.charge,data.customer" }, pace);
  const disputes = await listAll(deps.fetcher, deps.key, "/v1/disputes", { expand: "data.customer" }, pace);
  const earlyFraudWarnings = await listAll(deps.fetcher, deps.key, "/v1/radar/early_fraud_warnings", { expand: "data.charge,data.charge.customer" }, pace);
  return { subscriptions, invoices, refunds, disputes, earlyFraudWarnings };
}

/** Rows not yet sent in a previous run (state), and sends the new ones in batches for the PostHog `/batch` endpoint. */
export async function runBackfill(deps: BackfillDeps, input: { prices: Partial<Record<PlanId, string>>; cutoverMs: number; state?: BackfillState; dryRun?: boolean }): Promise<{ rows: BackfillRow[]; sentNow: number; skipped: number }> {
  const history = await listStripeHistory(deps);
  // Resolve every customer once up front, so buildBackfill gets a synchronous lookup.
  const customers = new Set<string>();
  const addCustomer = (value: unknown) => {
    if (typeof value === "string") customers.add(value);
    else if (value && typeof value === "object" && typeof (value as { id?: unknown }).id === "string") customers.add((value as { id: string }).id);
  };
  for (const list of [history.subscriptions, history.invoices, history.refunds, history.disputes, history.earlyFraudWarnings]) {
    for (const object of list) {
      addCustomer(object.customer);
      if (typeof object.charge === "object" && object.charge) addCustomer((object.charge as Record<string, unknown>).customer);
    }
  }
  const accounts = new Map<string, string | undefined>();
  for (const customerId of customers) accounts.set(customerId, await deps.accountOf(customerId));
  const rows = await buildBackfill({ prices: input.prices, cutoverMs: input.cutoverMs, ...history }, (customerId) => (customerId ? accounts.get(customerId) : undefined));
  const already = new Set(input.state?.sent.uuids ?? []);
  const fresh = rows.filter((row) => !already.has(row.uuid));
  if (input.dryRun) return { rows: fresh, sentNow: 0, skipped: rows.length - fresh.length };
  let sentNow = 0;
  for (let i = 0; i < fresh.length; i += BACKFILL_BATCH_MAX) {
    const chunk = fresh.slice(i, i + BACKFILL_BATCH_MAX);
    await deps.postBatch(chunk.map((row) => ({ event: row.event, uuid: row.uuid, distinct_id: row.distinctId, timestamp: row.timestamp, properties: row.properties })), true);
    sentNow += chunk.length;
  }
  return { rows: fresh, sentNow, skipped: rows.length - fresh.length };
}

/** The plan a row is for: the webhook maps price → plan from c.config.stripe.prices; the backfill must too. */
export function backfillPlanFor(prices: Partial<Record<PlanId, string>>, invoiceOrSub: Record<string, any>): PlanId | undefined {
  const priceId = invoiceOrSub.items?.data?.[0]?.price?.id ?? invoiceOrSub.lines?.data?.[0]?.price?.id;
  return planOfPrice(prices, priceId);
}
export const BACKFILL_PLAN_PRICES = PLANS;
export { stripeAnalyticsObjectId, stripeAnalyticsUuid };
