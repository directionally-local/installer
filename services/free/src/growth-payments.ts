import { directory, type Ctx } from "./app.js";
import { isPlanId, PLANS, planOfPrice, type PlanId } from "./plan-prices.js";
import { postSlackText } from "./slack-feedback.js";
import { invoiceAmount, invoiceChargedPrices, invoiceSubscription, type StripeEvent } from "./stripe.js";

/**
 * #growth: a Slack post for every real payment on dl.new — a new plan subscription, a renewal,
 * a plan change, and a top-up. Plain text: the plan, the amount, and new vs renewal. Never a
 * customer's email, name or GitHub login, and never a customer id. One post per Stripe event id.
 */
/**
 * The teammate #growth money posts tag (Valerie). A payment must never be silent, and this
 * mention is the only personal detail in the post (ENG-485).
 */
export const GROWTH_MONEY_MENTION = "<@U0CN6QB1P8Q>";

export type GrowthPayment = {
  kind: "new" | "renewal" | "change" | "topup";
  plan: PlanId | null;
  chargedCents: number;
  listCents: number | null;
  currency: string;
  /** A DeepSeek top-up pack (ENG-366), not the dollar top-up: the head line names it. */
  pack?: boolean;
};

/** What an event says for #growth, or undefined when it isn't a real payment. */
export function growthPayment(event: StripeEvent, prices: Partial<Record<PlanId, string>>): GrowthPayment | undefined {
  const object = event.data.object ?? {};
  const currency = typeof object.currency === "string" ? object.currency : "usd";
  switch (event.type) {
    case "invoice.paid": {
      const chargedPlan = invoiceChargedPrices(object)
        .map((price) => planOfPrice(prices, price))
        .find((id): id is PlanId => id !== undefined);
      const metadataPlan = invoiceSubscription(object).metadata.plan;
      const plan = chargedPlan ?? (isPlanId(metadataPlan) ? metadataPlan : undefined);
      if (!plan) return undefined;
      const gross = invoiceAmount(object);
      // Pre-tax: tax is collected, not revenue, so comparing the charge with the list price means
      // "a coupon or a proration", not tax.
      const tax = cents(object.tax ?? sumAmounts(object.total_taxes));
      const chargedCents = gross - tax;
      // A $0 invoice (a card trial's first invoice) is not a payment.
      if (chargedCents <= 0) return undefined;
      const kind = object.billing_reason === "subscription_create" ? "new" : object.billing_reason === "subscription_cycle" ? "renewal" : "change";
      return { kind, plan, chargedCents, listCents: PLANS[plan].priceUsd * 100, currency };
    }
    case "checkout.session.completed":
    // A delayed payment method (Pay by Bank, Pix, some SEPA) settles later: the same post.
    case "checkout.session.async_payment_succeeded": {
      // Plan Checkouts do NOT post here: their first invoice.paid already posts the "new"
      // message, and two posts for one purchase is the bug we must avoid. Only top-ups and the
      // DeepSeek top-up pack here; the pack keeps the "topup" kind so the text path is shared.
      const product = object.metadata?.product;
      if ((product !== "topup" && product !== "topup_pack") || object.payment_status !== "paid") return undefined;
      // Pre-tax, like the invoice path above: tax is collected, not revenue.
      const chargedCents = Math.round(Number(object.amount_subtotal ?? object.amount_total ?? 0));
      if (!Number.isFinite(chargedCents) || chargedCents <= 0) return undefined;
      return { kind: "topup", plan: null, chargedCents, listCents: null, currency, ...(product === "topup_pack" ? { pack: true } : {}) };
    }
  }
  return undefined;
}

/** "$20", "$10.50" in USD; "10.50 EUR" for other currencies. */
function money(cents: number, currency: string): string {
  const value = cents / 100;
  const text = Number.isInteger(value) ? String(value) : value.toFixed(2);
  return currency.toLowerCase() === "usd" ? `$${text}` : `${text} ${currency.toUpperCase()}`;
}

function cents(value: unknown): number {
  const number = Number(value ?? 0);
  return Number.isFinite(number) ? Math.round(number) : 0;
}

function sumAmounts(list: unknown): number {
  return Array.isArray(list) ? list.reduce((sum: number, entry) => sum + cents((entry as { amount?: unknown })?.amount), 0) : 0;
}

/**
 * The Slack message. The first line stands alone because Slack shows only it in the notification.
 * A second line appears only when the charge differs from the plan's list price (a coupon or a
 * prorated month).
 */
export function growthPaymentText(p: GrowthPayment): string {
  const plan = p.plan ? PLANS[p.plan] : undefined;
  let head: string;
  switch (p.kind) {
    case "new": {
      const discounted = p.listCents !== null && p.chargedCents !== p.listCents;
      head = discounted
        ? `New subscription — ${plan!.name} (${money(p.chargedCents, p.currency)} first month)`
        : `New subscription — ${plan!.name} (${money(p.listCents ?? p.chargedCents, p.currency)})`;
      break;
    }
    case "renewal":
      head = `Renewal — ${plan!.name} (${money(p.chargedCents, p.currency)})`;
      break;
    case "change":
      head = `Plan change — ${plan!.name} (${money(p.chargedCents, p.currency)} charged)`;
      break;
    case "topup":
      head = p.pack ? `DeepSeek pack — ${money(p.chargedCents, p.currency)}` : `Top-up — ${money(p.chargedCents, p.currency)}`;
      break;
  }
  const lines = [head];
  if (p.kind !== "topup" && p.listCents !== null && p.chargedCents !== p.listCents) {
    lines.push(`List price ${money(p.listCents, p.currency)}/month.`);
  }
  lines.push(`cc ${GROWTH_MONEY_MENTION}`);
  return lines.join("\n");
}

/** A refund's one-line #growth post: money out, said to be not revenue (ENG-560). */
export type GrowthRefund = {
  /** Why the refund happened: "duplicate", "unclaimed", "orphan" or "owner-approved". */
  reason: string;
  /** Stripe's amount when it returned one; the line then has no amount at all. */
  amountCents: number | null;
  currency: string;
};

/**
 * The refund's #growth line. It leads with "Refund" and says in plain words that this is money
 * out, not revenue, so nobody adds it to a payment total. Like a payment line it carries no
 * email, name, login, account id or Stripe id.
 */
export function growthRefundText(r: GrowthRefund): string {
  const head = r.amountCents === null ? `Refund — ${r.reason}` : `Refund — ${money(r.amountCents, r.currency)} (${r.reason})`;
  return [head, "Money out, not revenue.", `cc ${GROWTH_MONEY_MENTION}`].join("\n");
}

/**
 * Posts a refund to #growth. Called only after Stripe has refunded, so it never announces money
 * that didn't move; like the payment notice it never throws and does nothing without the webhook.
 */
export async function sendGrowthRefundNotice(c: Ctx, refund: GrowthRefund): Promise<boolean> {
  try {
    const webhookUrl = c.env.GROWTH_WEBHOOK_URL;
    if (!webhookUrl) return false;
    return await postSlackText(webhookUrl, growthRefundText(refund), c.fetch);
  } catch (error) {
    console.error("growth refund notice failed", error instanceof Error ? error.name : "error");
    return false;
  }
}

/**
 * Posts a real payment to #growth, once per Stripe event id. Never throws, so the billing webhook
 * never fails because of it. Does nothing when GROWTH_WEBHOOK_URL is unset. The awaited post is
 * bounded by postSlackText's 3-second timeout and runs only on payment events.
 */
export async function sendGrowthPaymentNotice(c: Ctx, event: StripeEvent, outcome?: string): Promise<boolean> {
  try {
    // An orphaned renewal was just refunded and cancelled: that money is not revenue.
    if (outcome === "plan_orphan_canceled") return false;
    // ENG-874: a second pack in one week was refused and refunded (or the owner is handling it).
    if (outcome === "topup_pack_week_limit") return false;
    const webhookUrl = c.env.GROWTH_WEBHOOK_URL;
    if (!webhookUrl) return false;
    const notice = growthPayment(event, c.config.stripe.prices ?? {});
    if (!notice) return false;
    // One post per event id, so a webhook retry never double-posts.
    if (!(await directory(c).markGrowthPaymentNotice(event.id, c.now()))) return false;
    return await postSlackText(webhookUrl, growthPaymentText(notice), c.fetch);
  } catch (error) {
    console.error("growth payment notice failed", error instanceof Error ? error.name : "error");
    return false;
  }
}
