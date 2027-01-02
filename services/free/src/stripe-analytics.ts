import { accountIdOf, parseAccountId } from "./accounts.js";
import type { CaptureEvent } from "./funnel-posthog.js";
import { isPlanId, PLANS, planOfPrice, type PlanId } from "./plan-prices.js";
import { invoiceAmount, invoiceChargedPrices, invoiceSubscription, type StripeEvent } from "./stripe.js";

/**
 * ENG-1228: Stripe events for analytics (shared/analytics-events.md, the `stripe_*` rows).
 * Ids and amounts only: no email, name, address, login, GitHub id or card data beyond the card
 * brand, country and cvc_check. The de-duplicated webhook handler enqueues the outbox row(s) for
 * each live event (same handle as the billing_events write, never the network); the outbox alarm
 * sends them to PostHog and our R2 copy. There is no direct send. One Stripe event can yield two
 * rows: a subscription Checkout also emits `stripe_subscription_started` (ENG-1294).
 */

/** A fixed namespace for the stripe_* event uuids (any constant works; never change it). */
const STRIPE_NAMESPACE = "6f1c2a4e-9b7d-4e3a-8c51-0d2f7a9b6e14";

/**
 * The uuid of a live stripe_* event: UUIDv5 of `stripe:<Stripe event id>` (Ash, 1 Jan: keyed on
 * the event, not the object, so each subscription.updated / dispute.closed / refund stays its own
 * row and a retried delivery of the same event collapses to one). The one-off backfill builds
 * its rows from objects (no event ids exist before the cutover) and keys those on the object id;
 * live and backfill rows therefore do NOT collide in PostHog, and the cutover instant (event time)
 * is the only guard that they never overlap. One exception (ENG-1294): the live
 * `stripe_subscription_started` derived from a subscription Checkout is keyed per subscription
 * with `stripeAnalyticsUuid(subscriptionId, "stripe_subscription_started")`, so it is one row per
 * subscription and a late checkout delivery for a pre-cutover sub collapses with its backfill row.
 */
export function stripeAnalyticsEventUuid(stripeEventId: string): Promise<string> {
  return uuidV5(STRIPE_NAMESPACE, `stripe:${stripeEventId}`);
}

/** The uuid of a backfilled row rebuilt from an object: UUIDv5 of `stripe:<object id>:<event name>`. */
export function stripeAnalyticsUuid(objectId: string, eventName: string): Promise<string> {
  return uuidV5(STRIPE_NAMESPACE, `stripe:${objectId}:${eventName}`);
}

/**
 * ENG-1228: the PostHog `$identify` that stitches the `stripe:<customerId>` person to the
 * account once a Checkout is claimed. A brand-new signup checks out signed-out, so its first two
 * stripe_* events (checkout_completed, the first invoice_paid) are sent before the account exists
 * and carry `stripe:<cus>` + account_unresolved. Linking the person at claim (same stitch as the
 * funnel's visitor→account `$identify`) makes those rows resolve to the acct_ person. The uuid is
 * deterministic per customer, so a retry or a second claim collapses to one event. Ids only.
 */
export async function buildStripeIdentify(customerId: string, accountId: string, atMs: number): Promise<CaptureEvent> {
  return {
    uuid: await uuidV5(STRIPE_NAMESPACE, `stripe-identify:${customerId}`),
    event: "$identify",
    distinct_id: accountId,
    timestamp: new Date(atMs).toISOString(),
    properties: { $anon_distinct_id: `stripe:${customerId}`, $lib: "dl-server", $geoip_disable: true },
  };
}

export interface StripeAnalyticsIds {
  /** Configured Stripe price id per plan (c.config.stripe.prices). */
  prices: Partial<Record<PlanId, string>>;
  /** `acct_…` of the account, when the event names one. */
  accountId?: string;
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
      // ENG-1249: a subscription object carries its own id (object.id); the view joins subscription
      // events to invoices on stripe_subscription, so it must be set here (it was null before).
      subscriptionId = idOf(object.id) ?? subscriptionId;
      extra = { status: str(object.status) ?? null };
      break;
    case "customer.subscription.deleted":
      name = "stripe_subscription_ended";
      plan = planOf(ids, object);
      subscriptionId = idOf(object.id) ?? subscriptionId;
      extra = { status: str(object.status) ?? null };
      break;
    case "customer.subscription.updated": {
      subscriptionId = idOf(object.id) ?? subscriptionId;
      plan = planOf(ids, object);
      const prevPlan = planOf(ids, { ...object, ...prev, price: prev.price, items: prev.items ?? object.items });
      const fromMeta = str(prev.items?.data?.[0]?.price?.id) ? planOfPrice(ids.prices ?? {}, prev.items.data[0].price.id) : undefined;
      const from = fromMeta ?? prevPlan;
      const changedPlan = !!(from && plan && from !== plan);
      // "Previously empty" comes in two shapes: the key absent from previous_attributes, or present
      // as null (Stripe sends previous_attributes.cancel_at: null when the sub never had a cancel_at,
      // e.g. the 12:27Z Starter cancel that was dropped; Amos, 1 Jan). Both mean cancel_at was
      // unset before, so a cancel scheduled now counts.
      const cancelWasUnset = prev.cancel_at === undefined || (prev.cancel_at === null && "cancel_at" in prev);
      const cancelSet = (object.cancel_at != null && cancelWasUnset && object.cancel_at !== (object.canceled_at ?? null)) || (object.cancel_at_period_end === true && prev.cancel_at_period_end !== true);
      if (changedPlan) {
        name = "stripe_subscription_changed";
        extra = { from_plan: from, to_plan: plan, proration_cents: 0, status: str(object.status) ?? null };
      } else if (cancelSet) {
        name = "stripe_subscription_cancel_scheduled";
        extra = { cancel_at: object.cancel_at ?? null, cancel_at_period_end: object.cancel_at_period_end === true, status: str(object.status) ?? null };
      } else {
        return undefined;
      }
      const uuid = await stripeAnalyticsEventUuid(event.id);
      return finish(name, uuid, ids, event, common(plan, subscriptionId, extra), object);
    }
    case "charge.refunded": {
      name = "stripe_refund";
      // charge.refunded carries the charge with refunds.data (this refund's own object: its own
      // amount, not the cumulative charge.amount_refunded). Older payloads without it: amount_refunded.
      const refund = object.refunds?.data?.[0];
      subscriptionId = idOf(object.subscription ?? object.invoice?.subscription);
      plan = planOf(ids, object.invoice ?? {});
      extra = { amount_cents: cents(refund?.amount ?? object.amount_refunded), reason: str(refund?.reason) ?? str(object.refund_reason) ?? null };
      break;
    }
    case "charge.dispute.created":
    case "charge.dispute.closed": {
      name = "stripe_dispute";
      const charge = object.charge ?? {};
      subscriptionId = idOf(charge.subscription ?? charge.invoice?.subscription);
      extra = { status: str(object.status) ?? null, amount_cents: cents(object.amount), dispute_event: event.type === "charge.dispute.closed" ? "closed" : "created" };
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
  // ENG-1294: stripe_subscription_started is keyed per subscription (the same object-keyed rule
  // the backfill uses for started rows), whichever event derives it: a subscription Checkout or,
  // if the webhook endpoint ever delivers it, customer.subscription.created. Two sources for one
  // subscription therefore still collapse to one row.
  const uuid = name === "stripe_subscription_started" && subscriptionId
    ? await stripeAnalyticsUuid(subscriptionId, "stripe_subscription_started")
    : await stripeAnalyticsEventUuid(event.id);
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

/**
 * ENG-1294: the `stripe_subscription_started` row for a subscription Checkout. The live Stripe
 * webhook endpoint does not deliver `customer.subscription.created` (Ash, 2 Jan), so the started
 * event is derived from `checkout.session.completed` when the session is a subscription with a
 * subscription id. The uuid is keyed on the subscription id (`stripe:<sub id>:stripe_subscription_started`,
 * the same object-keyed rule the backfill used for historical subscriptions), so a retried
 * delivery or any second checkout event for the same subscription collapses to one row.
 * `status` is null: a Checkout Session does not carry the subscription's status.
 */
export async function stripeStartedFromCheckout(ids: StripeAnalyticsIds, event: StripeEvent): Promise<AnalyticsEvent | undefined> {
  if (event.type !== "checkout.session.completed") return undefined;
  const object = (event.data?.object ?? {}) as Record<string, any>;
  if (object.mode !== "subscription") return undefined;
  const subscriptionId = subscriptionIdOf(object);
  if (!subscriptionId) return undefined;
  const product = str(object.metadata?.product);
  if (product === "topup" || product === "topup_pack") return undefined;
  const properties = {
    // Same shape as every stripe_* row (shared/analytics-events.md): ids, plan, interval, currency.
    stripe_customer: idOf(object.customer) ?? null,
    stripe_subscription: subscriptionId,
    plan: planOf(ids, object) ?? null,
    interval: intervalOf(object),
    currency: typeof object.currency === "string" ? object.currency.toLowerCase() : "usd",
    status: null,
  };
  const props = ids.accountId ? properties : { ...properties, account_unresolved: true };
  return {
    event: "stripe_subscription_started",
    uuid: await stripeAnalyticsUuid(subscriptionId, "stripe_subscription_started"),
    distinctId: distinct_idOf(ids, props),
    timestamp: new Date(num(event.created) * 1000).toISOString(),
    properties: props,
  };
}

/**
 * ENG-1294: every stripe_* row one Stripe event produces: its own row (`stripeEvent`) plus, for
 * a subscription Checkout, the `stripe_subscription_started` row (`stripeStartedFromCheckout`).
 */
export async function stripeAnalyticsEvents(ids: StripeAnalyticsIds, event: StripeEvent): Promise<AnalyticsEvent[]> {
  const out: AnalyticsEvent[] = [];
  const primary = await stripeEvent(ids, event);
  if (primary) out.push(primary);
  const started = await stripeStartedFromCheckout(ids, event);
  if (started) out.push(started);
  return out;
}

/**
 * ENG-1228: the outbox row(s) for a Stripe webhook event. Returns undefined for events that map to
 * no stripe_* row; a subscription Checkout enqueues two rows (checkout_completed, then
 * subscription_started), and the returned result is the first row's. The precomputed `uuid` is
 * passed as `uuid` (the outbox uses it verbatim, never rehashes it). A throw from `enqueue`
 * bubbles up; the webhook call site catches, logs and continues, so an analytics failure never
 * rolls back the billing write.
 */
export async function enqueueStripeAnalytics(
  enqueue: (args: { source: "stripe"; uuid: string; event: string; distinctId: string; tsMs: number; props: Record<string, unknown> }) => { uuid: string; inserted: boolean } | Promise<{ uuid: string; inserted: boolean }>,
  ids: StripeAnalyticsIds,
  event: StripeEvent,
): Promise<{ uuid: string; inserted: boolean } | undefined> {
  const built = await stripeAnalyticsEvents(ids, event);
  let first: { uuid: string; inserted: boolean } | undefined;
  let failure: unknown;
  for (const row of built) {
    // Every row is attempted even when an earlier one throws: a failed first enqueue must not
    // also drop the second row (ENG-1294). The first failure is rethrown afterwards for the
    // webhook caller's catch/log.
    try {
      const result = await enqueue({
        source: "stripe",
        uuid: row.uuid,
        event: row.event,
        distinctId: row.distinctId,
        tsMs: Date.parse(row.timestamp),
        props: row.properties,
      });
      if (!first) first = result;
    } catch (error) {
      if (failure === undefined) failure = error;
    }
  }
  if (failure !== undefined) throw failure;
  return first;
}

/**
 * The `acct_…` a Stripe event names, from the id-only fields our payloads carry (never an email
 * or login): account_id metadata on a checkout / subscription / invoice, else the customer id (the
 * caller resolves it through the Directory's customer→account mapping; undefined when unmapped).
 */
export function analyticsAccountOf(event: StripeEvent, customerOwner?: (customerId: string) => number | undefined): string | undefined {
  const object = (event.data?.object ?? {}) as Record<string, any>;
  const metas = [object.metadata, object.subscription_details?.metadata, object.parent?.subscription_details?.metadata];
  for (const meta of metas) {
    const fromMeta = parseAccountId(meta?.account_id);
    if (fromMeta !== undefined) return accountIdOf(fromMeta);
  }
  const customerId = typeof object.customer === "string" ? object.customer : typeof object.customer?.id === "string" ? object.customer.id : undefined;
  // charge / dispute payloads name the charge or invoice instead of a customer.
  const chargeCustomer = typeof object.charge === "object" && object.charge ? (object.charge.customer as unknown) : undefined;
  const fallbackCustomer = customerId ?? (typeof object.charge === "string" ? undefined : typeof chargeCustomer === "string" ? chargeCustomer : undefined);
  const owner = fallbackCustomer && customerOwner ? customerOwner(fallbackCustomer) : undefined;
  return owner !== undefined ? accountIdOf(owner) : undefined;
}
