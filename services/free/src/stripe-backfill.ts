/**
 * ENG-1228: one-off history backfill of the `stripe_*` analytics events from the Stripe API.
 *
 * Stripe's `/v1/events` only reaches back 30 days and history starts at the first charge, so the
 * events are rebuilt from the objects themselves: subscriptions, invoices, refunds, disputes,
 * early fraud warnings (a plan checkout's money is its first invoice, so checkouts are not
 * rebuilt). Backfill rows use object-derived uuids
 * (`stripeAnalyticsUuid(objectId, eventName)` = v5 of `stripe:<object id>:<event name>`); live
 * rows use the Stripe event id, so the two sets do NOT collapse in PostHog. One exception
 * (ENG-1294): `stripe_subscription_started` is keyed per subscription in both sets
 * (`stripe:<sub id>:stripe_subscription_started`), so a late live checkout row for a pre-cutover
 * subscription collapses with its backfill row. The cutover instant
 * is the only guard: only objects whose event time (Ash, 30 Dec: invoices paid_at, subscriptions
 * created/canceled_at, refunds/disputes/EFW created) is strictly before it are included, and live
 * events own everything at or after it.
 *
 * Every row carries `backfill: true`, `fidelity: "complete" | "partial"` and
 * `historical_migration: true` (the outbox drain lifts it to the event top level). Ids and
 * amounts only, built by the same `stripeEvent` builder the webhook uses.
 *
 * CLI (Node-only): services/free/scripts/stripe-backfill.mjs.
 */
import { planOfPrice, type PlanId } from "./plan-prices.js";
import { stripeAnalyticsUuid, stripeEvent, type AnalyticsEvent, type StripeAnalyticsIds } from "./stripe-analytics.js";
import { invoiceSubscription, STRIPE_API, type StripeEvent } from "./stripe.js";

export const BACKFILL_BATCH_MAX = 100;

/**
 * The one uuid rule every backfill row follows (Ash, 1 Jan): v5 of `stripe:<object id>:<event name>`,
 * the same rule the live webhook's backfill path uses. No resend may mint a new namespace: a
 * deliberate re-send carries `resend_reason` and reuses the uuid, so PostHog collapses it. The
 * state file records this rule and a run with another one is refused.
 */
export const BACKFILL_UUID_RULE = "stripe-v5-object";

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
  // ENG-1249: only a canceled subscription has ended. A cancel-at-period-end subscription keeps
  // status "active" and has canceled_at set (when the cancel was requested), so canceled_at alone
  // is the scheduled-cancel time, not an end time (Ash's webhook uses the same rule).
  const endedAt = typeof sub.ended_at === "number" && sub.ended_at > 0 ? sub.ended_at : typeof sub.canceled_at === "number" && sub.canceled_at > 0 ? sub.canceled_at : undefined;
  return {
    started: typeof sub.created === "number" ? sub.created : undefined,
    ended: sub.status === "canceled" ? endedAt : undefined,
  };
}
export function objectBackfillTime(object: Record<string, any>): number | undefined {
  return typeof object.created === "number" ? object.created : undefined;
}

/** Before the cutover: the object belongs to the backfill. At or after it: the live webhook owns it. */
export function beforeCutover(atSec: number | undefined, cutoverMs: number): boolean {
  return typeof atSec === "number" && atSec * 1000 < cutoverMs;
}

/**
 * Wrap one Stripe object as the event shape `stripeEvent` takes (same builder as the webhook).
 * The object id is passed explicitly so the row's uuid is the object-keyed backfill uuid
 * (`stripeAnalyticsUuid(objectId, eventName)`), not the live event-id rule.
 */
function asEvent(type: string, object: Record<string, any>, created: number, objectId?: string): StripeEvent {
  return { id: `${type}:${String(objectId ?? object.id ?? "")}`, type, created, data: { object } } as StripeEvent;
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
      uuid: await stripeAnalyticsUuid(input.objectId, "stripe_subscription_changed"),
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
  // Stripe metadata join (Ash, 1 Jan): subscriptions carry metadata.account_id (set at claim), and an
  // invoice's parent.subscription_details.subscription names its subscription. Resolve invoices and
  // refunds through that instead of the Directory; only an object whose customer has no subscription
  // with account_id metadata stays unresolved (`stripe:<cus>` + account_unresolved=true).
  const subscriptionAccount = new Map<string, string>();
  const customerAccount = new Map<string, string>();
  for (const sub of input.subscriptions) {
    const accountId = typeof sub.metadata?.account_id === "string" && /^acct_[a-z0-9]+$/.test(sub.metadata.account_id) ? sub.metadata.account_id : undefined;
    if (!accountId) continue;
    if (typeof sub.id === "string") subscriptionAccount.set(sub.id, accountId);
    const customerId = typeof sub.customer === "string" ? sub.customer : typeof sub.customer?.id === "string" ? sub.customer.id : undefined;
    if (customerId && !customerAccount.has(customerId)) customerAccount.set(customerId, accountId);
  }
  const subscriptionOf = (object: Record<string, any>): string | undefined => {
    const sid = object.parent?.subscription_details?.subscription ?? object.subscription_details?.subscription ?? object.subscription;
    return typeof sid === "string" ? sid : typeof sid?.id === "string" ? sid.id : undefined;
  };
  const idsFor = (object: Record<string, any>): StripeAnalyticsIds => {
    const customerId = typeof object.customer === "string" ? object.customer : undefined;
    const sid = subscriptionOf(object);
    const accountId = metadataAccountId(object) ?? (sid ? subscriptionAccount.get(sid) : undefined) ?? (customerId ? customerAccount.get(customerId) : undefined) ?? accountOf(customerId);
    return { prices: input.prices, ...(accountId ? { accountId } : {}) };
  };
  // Every backfill row's uuid is the object-keyed rule (`stripe:<object id>:<event name>`), not the
  // live event-id rule; the builder is shared, only the uuid namespace differs.
  const push = async (e: AnalyticsEvent | undefined, objectId: string, fidelity: "complete" | "partial") => {
    if (e) out.push(label({ ...e, uuid: await stripeAnalyticsUuid(objectId, e.event) }, objectId, fidelity));
  };

  for (const sub of input.subscriptions) {
    const times = subscriptionBackfillTime(sub);
    const ids = idsFor(sub);
    if (beforeCutover(times.started, input.cutoverMs)) await push(await stripeEvent(ids, asEvent("customer.subscription.created", sub, times.started!)), String(sub.id), "complete");
    // A scheduled cancel: the object has cancel_at (a future date) and canceled_at (when it was
    // scheduled). Use the scheduled time, not the future cancel_at (Ash, 1 Jan).
    const scheduledAt = typeof sub.canceled_at === "number" && sub.canceled_at > 0 ? sub.canceled_at : undefined;
    const cancelScheduled = sub.status !== "canceled" && scheduledAt !== undefined && (sub.cancel_at_period_end === true || (typeof sub.cancel_at === "number" && sub.cancel_at > 0));
    if (cancelScheduled && beforeCutover(scheduledAt, input.cutoverMs)) {
      await push(await stripeEvent(ids, asEvent("customer.subscription.updated", { ...sub }, scheduledAt!)), String(sub.id), "partial");
    }
    if (beforeCutover(times.ended, input.cutoverMs)) await push(await stripeEvent(ids, asEvent("customer.subscription.deleted", sub, times.ended!)), String(sub.id), "complete");
  }
  for (const invoice of input.invoices) {
    const paidAt = invoiceBackfillTime(invoice);
    const ids = idsFor(invoice);
    // paid_at falling back to created (older API shapes) is partial fidelity.
    const paidTimeIsCreated = typeof invoice.status_transitions?.paid_at !== "number" && typeof invoice.paid_at === "number";
    if (beforeCutover(paidAt, input.cutoverMs)) {
      await push(await stripeEvent(ids, asEvent("invoice.paid", invoice, paidAt!)), String(invoice.id), paidTimeIsCreated ? "partial" : "complete");
    } else if ((invoice.status === "open" || invoice.status === "uncollectible") && (invoice.attempt_count ?? 0) > 0) {
      const at = objectBackfillTime(invoice);
      if (beforeCutover(at, input.cutoverMs)) await push(await stripeEvent(ids, asEvent("invoice.payment_failed", invoice, at!)), String(invoice.id), "complete");
    }
    // Plan changes rebuilt from the invoice's proration lines (partial: the object has no history).
    for (const row of await changedPlanRows({ invoice, ids, cutoverMs: input.cutoverMs, objectId: String(invoice.id) })) out.push(row);
  }
  // Refunds: /v1/refunds objects (expanded charge), each with its own amount and reason.
  for (const refund of input.refunds) {
    const at = objectBackfillTime(refund);
    const charge = typeof refund.charge === "object" && refund.charge ? refund.charge : { id: refund.charge };
    const refundCustomer = typeof refund.customer === "string" ? refund.customer : typeof charge.customer === "string" ? charge.customer : undefined;
    const accountId = (refundCustomer ? customerAccount.get(refundCustomer) : undefined) ?? (refundCustomer ? accountOf(refundCustomer) : undefined);
    const ids: StripeAnalyticsIds = { prices: input.prices, ...(accountId ? { accountId } : {}) };
    if (beforeCutover(at, input.cutoverMs)) {
      const e = await stripeEvent(ids, asEvent("charge.refunded", { id: charge.id ?? refund.charge, customer: refundCustomer, currency: refund.currency, refunds: { data: [{ id: refund.id, amount: refund.amount, reason: refund.reason }] } }, at!));
      if (e) out.push(label({ ...e, uuid: await stripeAnalyticsUuid(String(refund.id), e.event) }, String(refund.id), "complete"));
    }
  }
  for (const dispute of input.disputes) {
    const at = objectBackfillTime(dispute);
    const ids = idsFor(dispute);
    if (beforeCutover(at, input.cutoverMs)) await push(await stripeEvent(ids, asEvent("charge.dispute.created", dispute, at!)), String(dispute.id), "complete");
  }
  for (const efw of input.earlyFraudWarnings) {
    const at = objectBackfillTime(efw);
    const ids = idsFor(efw);
    if (beforeCutover(at, input.cutoverMs)) await push(await stripeEvent(ids, asEvent("radar.early_fraud_warning.created", efw, at!)), String(efw.id), "complete");
  }
  return out;
}

/** Only HTTP failures carry a path/status; network and JSON failures propagate unchanged. */
export class StripeListHttpError extends Error {
  constructor(readonly path: string, readonly status: number, readonly rows: Record<string, any>[]) {
    super(`Stripe ${path} answered ${status}`);
    this.name = "StripeListHttpError";
  }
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
    // URLSearchParams percent-encodes the brackets in `expand[]`, and Stripe answers 400 "Invalid
    // array" to a bare `expand=`; a bracketed key is emitted as-is (its value is still encoded).
    const params: Array<[string, string]> = [["limit", "100"], ...Object.entries(query), ...(cursor ? [["starting_after", cursor] as [string, string]] : [])];
    const qs = params.map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("&");
    const response = await fetcher(`${STRIPE_API}${path}?${qs}`, { headers: { authorization: `Bearer ${key}` } });
    if (!response.ok) throw new StripeListHttpError(path, response.status, rows);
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
  /** The uuid rule that produced `sent.uuids` (BACKFILL_UUID_RULE); a mismatch refuses the run. */
  uuidRule?: string;
  /** A deliberate re-send's reason, recorded with the rows (never a new uuid). */
  resendReason?: string;
  sent: { uuids: string[] };
}

type Listed = Omit<Parameters<typeof buildBackfill>[0], "prices" | "cutoverMs">;

export interface BackfillOmissions {
  /** Endpoints not fully read, including a denial after successful pages. */
  skippedEndpointCount: number;
  skippedEndpoints: Array<{ path: "/v1/disputes"; reason: "explicit_skip" | "http_403"; status: 403 | null; recordsRead: number }>;
  /** null = unknown (never infer denied totals); 0 = dispute history fully read. */
  disputesSkippedRecordCount: number | null;
}

/** Lists history, automatically omitting only disputes-list HTTP 403; retains earlier pages. */
export async function listStripeHistory(deps: Pick<BackfillDeps, "fetcher" | "key" | "sleep" | "now">, options: { skipDisputes?: boolean } = {}): Promise<Listed & { omissions: BackfillOmissions }> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = deps.now ?? Date.now;
  let last = 0;
  const pace = async () => {
    const wait = last + 1000 - now();
    if (wait > 0) await sleep(wait);
    last = now();
  };
  // Refunds and disputes have no `customer` field (live Stripe 400s on that expand). Refunds'
  // charge is expanded because that is where the customer lives; EFWs carry charge.expandable.
  const subscriptions = await listAll(deps.fetcher, deps.key, "/v1/subscriptions", { status: "all" }, pace);
  const invoices = await listAll(deps.fetcher, deps.key, "/v1/invoices", {}, pace);
  const refunds = await listAll(deps.fetcher, deps.key, "/v1/refunds", { "expand[]": "data.charge" }, pace);
  const omissions: BackfillOmissions = { skippedEndpointCount: 0, skippedEndpoints: [], disputesSkippedRecordCount: 0 };
  let disputes: Listed["disputes"] = [];
  if (options.skipDisputes) {
    omissions.skippedEndpoints.push({ path: "/v1/disputes", reason: "explicit_skip", status: null, recordsRead: 0 });
  } else {
    try {
      disputes = await listAll(deps.fetcher, deps.key, "/v1/disputes", {}, pace);
    } catch (error) {
      if (!(error instanceof StripeListHttpError) || error.path !== "/v1/disputes" || error.status !== 403) throw error;
      disputes = error.rows;
      omissions.skippedEndpoints.push({ path: "/v1/disputes", reason: "http_403", status: 403, recordsRead: disputes.length });
    }
  }
  omissions.skippedEndpointCount = omissions.skippedEndpoints.length;
  if (omissions.skippedEndpointCount > 0) omissions.disputesSkippedRecordCount = null;
  const earlyFraudWarnings = await listAll(deps.fetcher, deps.key, "/v1/radar/early_fraud_warnings", { "expand[]": "data.charge" }, pace);
  return { subscriptions, invoices, refunds, disputes, earlyFraudWarnings, omissions };
}

/** Rows not yet sent in a previous run (state), and sends the new ones in batches for the PostHog `/batch` endpoint. */
export async function runBackfill(deps: BackfillDeps, input: { prices: Partial<Record<PlanId, string>>; cutoverMs: number; state?: BackfillState; dryRun?: boolean; skipDisputes?: boolean }): Promise<{ rows: BackfillRow[]; sentNow: number; skipped: number; omissions: BackfillOmissions }> {
  // Ash, 1 Jan: the state file pins the uuid rule; a state written under another rule (or none)
  // refuses the run before any read, so a second namespace can never go out on a resumed state.
  if (input.state && input.state.uuidRule !== undefined && input.state.uuidRule !== BACKFILL_UUID_RULE) {
    throw new Error(`state file uuidRule ${String(input.state.uuidRule)} differs from ${BACKFILL_UUID_RULE}; refusing to mix rules`);
  }
  const history = await listStripeHistory(deps, { skipDisputes: input.skipDisputes });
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
  const built = await buildBackfill({ prices: input.prices, cutoverMs: input.cutoverMs, ...history }, (customerId) => (customerId ? accounts.get(customerId) : undefined));
  // Every row keeps the one object-keyed uuid rule; a deliberate re-send reuses that uuid and only
  // adds `resend_reason`, so PostHog folds it onto the original row (Ash, 1 Jan).
  const rows = built.map((row) => (input.state?.resendReason ? { ...row, properties: { ...row.properties, resend_reason: input.state.resendReason } } : row));
  const already = new Set(input.state?.sent.uuids ?? []);
  const fresh = rows.filter((row) => !already.has(row.uuid));
  if (input.dryRun) return { rows: fresh, sentNow: 0, skipped: rows.length - fresh.length, omissions: history.omissions };
  let sentNow = 0;
  for (let i = 0; i < fresh.length; i += BACKFILL_BATCH_MAX) {
    // Ash, 1 Jan: at most one PostHog batch per second too, not just the Stripe reads.
    if (i > 0) await (deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))))(1000);
    const chunk = fresh.slice(i, i + BACKFILL_BATCH_MAX);
    await deps.postBatch(chunk.map((row) => ({ event: row.event, uuid: row.uuid, distinct_id: row.distinctId, timestamp: row.timestamp, properties: row.properties })), true);
    sentNow += chunk.length;
  }
  return { rows: fresh, sentNow, skipped: rows.length - fresh.length, omissions: history.omissions };
}
