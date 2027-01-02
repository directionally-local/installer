/**
 * The Stripe half of `POST /admin/people/:githubId/reset` (app.ts resetPerson): everything a
 * person ever paid, undone, so the account can be deleted as if it never existed. For every
 * Stripe customer of theirs: each subscription canceled now, each succeeded charge refunded in
 * what is left of it, then the customer deleted. Done before any data is deleted; safe to run
 * again (an already canceled subscription, a refunded charge, a deleted customer are fine).
 */

import { idOf, StripeError, stripeRequest } from "./stripe.js";

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

/** What the reset did in Stripe (the response's `stripe`). */
export interface StripeWipe {
  subscriptionsCanceled: number;
  refunds: number;
  refundedCents: number;
  customersDeleted: number;
}

/** What is known locally: customer ids, subscription ids and payment ids (invoices, Checkout Sessions). */
export interface StripeRefs {
  customers: string[];
  subscriptions: string[];
  payments: string[];
}

export function emptyWipe(): StripeWipe {
  return { subscriptionsCanceled: 0, refunds: 0, refundedCents: 0, customersDeleted: 0 };
}

/** Told about each refund as it goes through, for the funnel (funnel-events.ts). */
export type RefundedCharge = (refund: { charge: string; amountCents: number }) => Promise<void> | void;

/** ENG-1295: told before each subscription is cancelled by the reset, so cancel_why can skip it. */
export type CanceledSubscription = (subscriptionId: string) => Promise<void> | void;

/** Stripe has no such object (any more): nothing left to undo. */
function missing(error: unknown): boolean {
  return error instanceof StripeError && (error.status === 404 || error.code === "resource_missing" || /no such /i.test(error.message));
}

/**
 * Wipes the person's money in Stripe. `done` is filled as it goes, so a caller that catches a
 * StripeError still knows what happened before it. Throws StripeError on a real refusal.
 */
export async function wipeStripe(fetcher: Fetch, secretKey: string, refs: StripeRefs, done: StripeWipe, onRefund?: RefundedCharge, onCancel?: CanceledSubscription): Promise<void> {
  const get = (path: string, query: Record<string, unknown> = {}) => stripeRequest(fetcher, secretKey, "GET", path, query);
  const customers = new Set(refs.customers);
  // A payment's customer (a renewal, a top-up), in case nothing else maps it.
  for (const id of refs.payments) {
    const path = id.startsWith("in_") ? `/v1/invoices/${encodeURIComponent(id)}` : id.startsWith("cs_") ? `/v1/checkout/sessions/${encodeURIComponent(id)}` : undefined;
    if (!path) continue;
    try {
      const customer = idOf((await get(path)).customer);
      if (customer) customers.add(customer);
    } catch (error) {
      if (!missing(error)) throw error;
    }
  }

  const subscriptions = new Map<string, string | undefined>(refs.subscriptions.map((id) => [id, undefined]));
  for (const customer of customers) {
    for (const subscription of await list(get, "/v1/subscriptions", { customer, status: "all" })) {
      if (typeof subscription.id === "string") subscriptions.set(subscription.id, String(subscription.status));
    }
  }
  for (const [id, listed] of subscriptions) {
    const path = `/v1/subscriptions/${encodeURIComponent(id)}`;
    try {
      const status = listed ?? String((await get(path)).status);
      if (status === "canceled" || status === "incomplete_expired") continue;
      // Before the DELETE: Stripe's subscription webhook can arrive while the reset still runs,
      // and the marker keeps cancel_why from emailing a person whose account is being reset.
      try {
        await onCancel?.(id);
      } catch {
        // The marker only suppresses an email; the wipe goes on.
      }
      await stripeRequest(fetcher, secretKey, "DELETE", path);
      done.subscriptionsCanceled++;
    } catch (error) {
      if (missing(error) || alreadyCanceled(error)) continue;
      throw error;
    }
  }

  for (const customer of customers) {
    for (const charge of await list(get, "/v1/charges", { customer })) {
      const amount = Number(charge.amount ?? 0);
      const refunded = Number(charge.amount_refunded ?? 0);
      if (typeof charge.id !== "string" || charge.status !== "succeeded" || charge.refunded === true || amount - refunded <= 0) continue;
      try {
        const refund = await stripeRequest(
          fetcher,
          secretKey,
          "POST",
          "/v1/refunds",
          { charge: charge.id, amount: amount - refunded, reason: "requested_by_customer", metadata: { dl_reason: "admin_reset" } },
          `reset-refund-${charge.id}-${refunded}`,
        );
        done.refunds++;
        const refundedCents = typeof refund.amount === "number" ? refund.amount : amount - refunded;
        done.refundedCents += refundedCents;
        // The funnel row is the caller's; a count never fails the reset.
        try {
          await onRefund?.({ charge: charge.id, amountCents: refundedCents });
        } catch {
          // A lost funnel row is better than a half-reset person.
        }
      } catch (error) {
        if (error instanceof StripeError && error.code === "charge_already_refunded") continue;
        throw error;
      }
    }
  }

  for (const customer of customers) {
    try {
      await stripeRequest(fetcher, secretKey, "DELETE", `/v1/customers/${encodeURIComponent(customer)}`);
      done.customersDeleted++;
    } catch (error) {
      if (!missing(error)) throw error;
    }
  }
}

/** Stripe's refusal to cancel a subscription that has ended already. */
function alreadyCanceled(error: unknown): boolean {
  return error instanceof StripeError && error.status === 400 && /cancel/i.test(error.message);
}

/** Every object of a Stripe list (100 a page); a customer Stripe doesn't have lists nothing. */
async function list(get: (path: string, query?: Record<string, unknown>) => Promise<Record<string, any>>, path: string, query: Record<string, unknown>): Promise<Array<Record<string, any>>> {
  const out: Array<Record<string, any>> = [];
  let after: string | undefined;
  for (let page = 0; page < 50; page++) {
    let answer: Record<string, any>;
    try {
      answer = await get(path, { ...query, limit: 100, ...(after ? { starting_after: after } : {}) });
    } catch (error) {
      if (missing(error)) return out;
      throw error;
    }
    const data = (Array.isArray(answer.data) ? answer.data : []) as Array<Record<string, any>>;
    out.push(...data);
    after = typeof data.at(-1)?.id === "string" ? data.at(-1)!.id : undefined;
    if (answer.has_more !== true || !after) break;
  }
  return out;
}
