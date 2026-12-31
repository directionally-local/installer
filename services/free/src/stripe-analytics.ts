import { isPlanId, PLANS, planOfPrice, type PlanId } from "./plan-prices.js";
import { invoiceAmount, invoiceChargedPrices, invoiceSubscription, type StripeEvent } from "./stripe.js";

/**
 * ENG-1228: Stripe events for analytics (shared/analytics-events.md, the `stripe_*` rows).
 * Ids and amounts only: no email, name, address, login, GitHub id or card data beyond the card
 * brand, country and cvc_check. There is NO direct send: the de-duplicated webhook handler writes
 * these as outbox rows once ENG-1226 lands (same canary), and the outbox sender ships them to
 * PostHog and our R2 copy. Until then nothing is emitted from the webhook.
 */

/** A fixed namespace for the stripe_* event uuids (any constant works; never change it). */
const STRIPE_NAMESPACE = "6f1c2a4e-9b7d-4e3a-8c51-0d2f7a9b6e14";

/**
 * The uuid of a stripe_* event: UUIDv5 of `stripe:<Stripe object id>:<event name>` (Ash, 30 Dec).
 * Derived from the object, not the Stripe event id, so the live webhook and the one-off history
 * backfill (which rebuilds events from objects) produce the same uuid for the same event; the
 * backfill stops at the outbox-live cutover, so the shared uuid is only a backstop.
 */
export function stripeAnalyticsUuid(objectId: string, eventName: string): Promise<string> {
  return uuidV5(STRIPE_NAMESPACE, `stripe:${objectId}:${eventName}`);
}

/** The Stripe object id a stripe_* event is about (disputes/EFWs: their own id; refunds: the refund id when given). */
export function stripeAnalyticsObjectId(event: StripeEvent, eventName: string): string {
  const object = (event.data?.object ?? {}) as Record<string, any>;
  if (eventName === "stripe_refund" && event.type === "charge.refunded") {
    const refundId = str(object.refunds?.data?.[0]?.id);
    if (refundId) return refundId;
  }
  // charge.refunded carries the charge (object.id) plus refunds.data[0].id; a /v1/refunds object IS the refund.
  if (event.type === "charge.refunded") return str(object.refunds?.data?.[0]?.id) ?? str(object.charge) ?? str(object.id) ?? event.id;
  return str(object.id) ?? str(object.charge) ?? str(object.invoice?.id) ?? str(object.payment_intent) ?? event.id;
}

export type AccountType = "real" | "internal" | "test";

export interface StripeAnalyticsIds {
  /** Configured Stripe price id per plan (c.config.stripe.prices). */
  prices: Partial<Record<PlanId, string>>;
  /** `acct_…` of the account, when the event names one. */
  accountId?: string;
  accountType?: AccountType;
}

export interface AnalyticsEvent {
  event: string;
  uuid: string;
  distinctId: string;
  timestamp: string;
  properties: Record<string, unknown>;
}

/** RFC 4122 UUIDv5 (SHA-1) of `name` in `namespace`. */
export async function uuidV5(namespace: string, name: string): Promise<string> {
  const ns = namespace.replace(/-/g, "");
  const bytes = new Uint8Array(16 + new TextEncoder().encode(name).length);
  for (let i = 0; i < 16; i++) bytes[i] = parseInt(ns.slice(i * 2, i * 2 + 2), 16);
  bytes.set(new TextEncoder().encode(name), 16);
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-1", bytes));
  hash[6] = ((hash[6] ?? 0) & 0x0f) | 0x50;
  hash[8] = ((hash[8] ?? 0) & 0x3f) | 0x80;
  const hex = Array.from(hash.slice(0, 16), (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

const num = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);
const cents = (value: unknown): number => Math.round(num(value));
const str = (value: unknown): string | undefined => (typeof value === "string" && value.length > 0 ? value : undefined);

/** Stripe `customer`/`subscription` fields are an id string or an expanded object. */
function idOf(value: unknown): string | undefined {
  if (typeof value === "string") return value || undefined;
  if (value && typeof value === "object" && typeof (value as Record<string, unknown>).id === "string") return (value as { id: string }).id;
  return undefined;
}

function subscriptionIdOf(object: Record<string, any>): string | undefined {
  return idOf(object.subscription) ?? idOf(object.parent?.subscription_details?.subscription) ?? idOf(object.subscription_details?.subscription);
}

/** Interval of a Stripe price ("month" | "year"); month when absent (plan prices are monthly). */
function intervalOf(object: Record<string, any>): "month" | "year" {
  const sub = object.items?.data?.[0]?.price?.recurring?.interval ?? object.price?.recurring?.interval ?? object.plan?.interval;
  return sub === "year" ? "year" : "month";
}

/** The plan a Stripe subscription or invoice names: the charged price first, then metadata. */
function planOf(ids: StripeAnalyticsIds, object: Record<string, any>): PlanId | undefined {
  const prices = ids.prices ?? {};
  const pricesAttempt: unknown[] = [object.items?.data?.[0]?.price?.id, object.price?.id];
  if (Array.isArray(object.lines?.data)) {
    try {
      pricesAttempt.push(...invoiceChargedPrices(object));
    } catch {
      // not an invoice shape: fall through to the fields above
    }
  }
  for (const priceId of pricesAttempt) {
    const plan = planOfPrice(prices, priceId);
    if (plan) return plan;
  }
  const meta = str(object.metadata?.plan) ?? str(invoiceSubscription(object).metadata.plan);
  return isPlanId(meta) ? meta : undefined;
}

/** The `stripe_*` event for a Stripe event, or undefined for events that map to none. */
export async function stripeEvent(ids: StripeAnalyticsIds, event: StripeEvent): Promise<AnalyticsEvent | undefined> {
  const object = (event.data?.object ?? {}) as Record<string, any>;
  const prev = (event.data?.previous_attributes ?? {}) as Record<string, any>;
  const common = (plan: PlanId | undefined, subscriptionId: string | undefined, extra: Record<string, unknown>) => ({
    // Only plain analytics properties: namespaced so they can't collide with PostHog's.
    stripe_customer: idOf(object.customer) ?? null,
    stripe_subscription: subscriptionId ?? null,
    plan: plan ?? null,
    interval: intervalOf(object),
    currency: typeof object.currency === "string" ? object.currency.toLowerCase() : "usd",
    ...(ids.accountType ? { account_type: ids.accountType } : {}),
    ...extra,
  });

  let name: string;
  let subscriptionId: string | undefined = subscriptionIdOf(object);
  let plan: PlanId | undefined;
  let extra: Record<string, unknown>;

  switch (event.type) {
    case "checkout.session.completed":
    case "checkout.session.async_payment_succeeded": {
      const product = str(object.metadata?.product);
      const metaPlan = str(object.metadata?.plan);
      plan = isPlanId(metaPlan) ? metaPlan : undefined;
      subscriptionId = subscriptionIdOf(object);
      if ((product === "topup" || product === "topup_pack") && object.payment_status === "paid") {
        name = "stripe_topup_paid";
        extra = { pack: str(object.metadata?.pack) ?? product, amount_cents: cents(object.amount_subtotal ?? object.amount_total) };
      } else {
        name = "stripe_checkout_completed";
        extra = { product: product ?? "plan", amount_cents: cents(object.amount_subtotal ?? object.amount_total) };
      }
      break;
    }
    case "invoice.paid": {
      name = "stripe_invoice_paid";
      plan = planOf(ids, object);
      const gross = invoiceAmount(object);
      const tax = cents(object.tax ?? 0);
      const period = object.lines?.data?.[0]?.period ?? {};
      const coupon = object.discount?.coupon ?? object.total_discount_amounts?.[0]?.discount?.coupon;
      const cvc = object.charge?.payment_method_details?.card?.cvc_check;
      extra = {
        amount_cents: Math.max(0, cents(gross - tax)),
        list_cents: plan ? PLANS[plan].priceUsd * 100 : null,
        coupon: str(coupon?.id) ?? null,
        period_start: num(period.start ?? object.period_start) || null,
        period_end: num(period.end ?? object.period_end) || null,
        billing_reason: str(object.billing_reason) ?? null,
        ...(cvc !== undefined ? { cvc_check: str(cvc) ?? null } : {}),
      };
      break;
    }
    case "invoice.payment_failed": {
      name = "stripe_payment_failed";
      plan = planOf(ids, object);
      const card = object.charge?.payment_method_details?.card ?? object.payment_intent?.last_payment_error?.payment_method?.card ?? {};
      extra = {
        decline_code: str(card.decline_code) ?? str(object.payment_intent?.last_payment_error?.decline_code) ?? str(object.charge?.failure_code) ?? null,
        cvc_check: str(card.cvc_check) ?? null,
        amount_cents: cents(invoiceAmount(object)),
      };
      break;
    }
    case "customer.subscription.created":
      name = "stripe_subscription_started";
      plan = planOf(ids, object);
      extra = { status: str(object.status) ?? null };
      break;
    case "customer.subscription.deleted":
      name = "stripe_subscription_ended";
      plan = planOf(ids, object);
      extra = { status: str(object.status) ?? null };
      break;
    case "customer.subscription.updated": {
      plan = planOf(ids, object);
      const prevPlan = planOf(ids, { ...object, ...prev, price: prev.price, items: prev.items ?? object.items });
      const fromMeta = str(prev.items?.data?.[0]?.price?.id) ? planOfPrice(ids.prices ?? {}, prev.items.data[0].price.id) : undefined;
      const from = fromMeta ?? prevPlan;
      const changedPlan = !!(from && plan && from !== plan);
      const cancelSet = (object.cancel_at != null && prev.cancel_at === undefined && object.cancel_at !== (object.canceled_at ?? null)) || (object.cancel_at_period_end === true && prev.cancel_at_period_end !== true);
      if (changedPlan) {
        name = "stripe_subscription_changed";
        extra = { from_plan: from, to_plan: plan, proration_cents: 0, status: str(object.status) ?? null };
      } else if (cancelSet) {
        name = "stripe_subscription_cancel_scheduled";
        extra = { cancel_at: object.cancel_at ?? null, cancel_at_period_end: object.cancel_at_period_end === true, status: str(object.status) ?? null };
      } else {
        return undefined;
      }
      const uuid = await stripeAnalyticsUuid(stripeAnalyticsObjectId(event, name), name);
      return finish(name, uuid, ids, event, common(plan, subscriptionId, extra), object);
    }
    case "charge.refunded": {
      name = "stripe_refund";
      subscriptionId = idOf(object.subscription ?? object.invoice?.subscription);
      plan = planOf(ids, object.invoice ?? {});
      extra = { amount_cents: cents(object.amount_refunded), reason: str(object.refunds?.data?.[0]?.reason) ?? str(object.refund_reason) ?? null };
      break;
    }
    case "charge.dispute.created":
    case "charge.dispute.closed": {
      name = "stripe_dispute";
      const charge = object.charge ?? {};
      subscriptionId = idOf(charge.subscription ?? charge.invoice?.subscription);
      extra = { status: str(object.status) ?? null, amount_cents: cents(object.amount) };
      break;
    }
    case "charge.refund.updated": {
      // A refund's status moving (pending -> succeeded/failed/canceled): reported as a refund with its reason.
      name = "stripe_refund";
      subscriptionId = idOf(object.subscription ?? object.invoice?.subscription ?? object.charge?.subscription);
      extra = { amount_cents: cents(object.amount), reason: str(object.reason) ?? null, status: str(object.status) ?? null };
      break;
    }
    case "radar.early_fraud_warning.created": {
      name = "stripe_efw";
      const charge = object.charge ?? {};
      subscriptionId = idOf(charge.subscription);
      extra = { fraud_type: str(object.fraud_type) ?? null, amount_cents: cents(charge.amount) };
      break;
    }
    default:
      return undefined;
  }
  const uuid = await stripeAnalyticsUuid(stripeAnalyticsObjectId(event, name), name);
  return finish(name, uuid, ids, event, common(plan, subscriptionId, extra), object);
}

function finish(name: string, uuid: string, ids: StripeAnalyticsIds, event: StripeEvent, properties: Record<string, unknown>, object: Record<string, any>): AnalyticsEvent {
  // Ash (30 Dec): rows whose account can't be resolved still go out, as `stripe:<cus>` with
  // account_unresolved=true so the views count them and never silently drop them.
  const props = ids.accountId ? properties : { ...properties, account_unresolved: true };
  return { event: name, uuid, distinctId: distinct_idOf(ids, props), timestamp: new Date(num(event.created) * 1000).toISOString(), properties: props };
}

function distinct_idOf(ids: StripeAnalyticsIds, properties: Record<string, unknown>): string {
  if (ids.accountId) return ids.accountId;
  return `stripe:${String(properties.stripe_customer ?? "unknown")}`;
}

/** The account id an event names (checkout/invoice/subscription metadata account_id), when any. */
function accountIdFromMetadata(event: StripeEvent): string | undefined {
  const object = (event.data?.object ?? {}) as Record<string, any>;
  const candidates = [object.metadata?.account_id, object.subscription_details?.metadata?.account_id, object.parent?.subscription_details?.metadata?.account_id, object.subscription_details?.metadata?.account_github_id];
  return candidates.find((v): v is string => typeof v === "string" && /^acct_[a-z0-9]+$/.test(v));
}

/** `internal` (service accounts, admins) or `test` (@synthetic.dl.new); else `real`. */

/**
 * ENG-1228: the outbox row for a Stripe webhook event (Ash, 30 Dec: no direct send, outbox only).
 * Same `sql` handle as the billing_events write, same transaction, no network. The precomputed
 * `uuid` is passed as `uuid` (the outbox uses it verbatim, never rehashes it), so the row keeps
 * exactly the uuid the builder pinned. Returns undefined for events that map to no stripe_* row;
 * a throw from `enqueue` (a malformed call) bubbles up so the caller's transaction rolls back.
 */
export async function enqueueStripeAnalytics(
  enqueue: (args: { source: "stripe"; uuid: string; event: string; distinctId: string; tsMs: number; props: Record<string, unknown> }) => { uuid: string; inserted: boolean },
  ids: StripeAnalyticsIds,
  event: StripeEvent,
): Promise<{ uuid: string; inserted: boolean } | undefined> {
  const built = await stripeEvent(ids, event);
  if (!built) return undefined;
  return enqueue({
    source: "stripe",
    uuid: built.uuid,
    event: built.event,
    distinctId: built.distinctId,
    tsMs: Date.parse(built.timestamp),
    props: built.properties,
  });
}
