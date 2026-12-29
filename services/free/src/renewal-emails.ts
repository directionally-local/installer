/**
 * ENG-1003: the three transactional renewal emails for dl.new plan subscriptions, modelled on
 * cancel_why (paid-web.ts sendCancelEmail) and the scheduled emails (app.ts scheduledLowCache /
 * scheduledPlanReset). A failed renewal keeps the paid plan PRO_GRACE_MS (3 days) and then the
 * account is on the Free plan while Stripe retries (past_due, up to 14 days); a later payment
 * restores it. Customers are told immediately when a renewal payment fails, on day 2 before the
 * downgrade, and when the plan is restored. Every send is gated on `config.renewalEmails`
 * (RENEWAL_EMAILS, default off until Sina approves the copy via Valerie).
 */

import { account, runtime, userEmail, userEmailVia, type Ctx, type Env } from "./app.js";
import { directoryFor } from "./directory-rpc.js";
import { accountObjectName } from "./accounts.js";
import type { FreeConfig } from "./config.js";
import type { PlanId } from "./plan-prices.js";
import { applyOverrides } from "./runtime-config.js";
import { invoiceSubscription } from "./stripe.js";
import { cancelPlanLine } from "./user-emails.js";
import { deliverUserEmail, EMAIL_STOP_BASE, logUserEmails, userEmailsOn, userEmailRoutes, type UserEmailStore } from "./user-email-send.js";
import { unsubscribeKey } from "./app.js";

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

const PST_DAY = new Intl.DateTimeFormat("en-US", { timeZone: "America/Los_Angeles", month: "short", day: "numeric" });

/** "27 dec": the day the plan moves to Free, day-first as the other user emails write dates, in PST (Sina's rule for user emails; UTC runs ahead of it). */
export function downgradeDayText(at: number): string {
  const parts = PST_DAY.formatToParts(new Date(at));
  const month = (parts.find((part) => part.type === "month")?.value ?? "").toLowerCase();
  const day = parts.find((part) => part.type === "day")?.value ?? "";
  return `${day} ${month}`;
}

/**
 * renewal_payment_failed: right after a renewal payment fails (paid-web.ts invoice.payment_failed).
 * Only a renewal (billing_reason subscription_cycle) with an invoice id; the invoice id is the
 * period, so a redelivered event never sends twice. Never throws: a failed email can't fail
 * Stripe's webhook, and only counts are logged, never an address.
 */
export async function renewalPaymentFailedEmail(c: Ctx, owner: number, invoice: Record<string, any>, tier: PlanId | undefined): Promise<void> {
  if (invoice.billing_reason !== "subscription_cycle" || typeof invoice.id !== "string") return;
  try {
    const { config } = await runtime(c);
    if (!config.renewalEmails) return;
    await userEmail(c, config, "renewal_payment_failed", owner, invoice.id, { renewal: { planline: cancelPlanLine(tier), downgrade: "" } });
  } catch {
    console.error("user emails (renewal_payment_failed): could not send");
  }
}

/**
 * renewal_paid: right after a failed renewal's payment lands and the plan is active again
 * (paid-web.ts invoice.paid). Only sends when the subscription was dunning (past_due / payment
 * failed) before this payment; a plain renewal or a trial conversion sends nothing. Only a
 * renewal (billing_reason subscription_cycle) with an invoice id, and only when the subscription
 * is not still past_due: its row must exist and be active. Free-trial invoices use billing_reason
 * subscription_create, so they never match. Never throws.
 */
export async function renewalPaidEmail(c: Ctx, owner: number, invoice: Record<string, any>, tier: PlanId | undefined, wasDunning: boolean): Promise<void> {
  if (!wasDunning) return;
  if (invoice.billing_reason !== "subscription_cycle" || typeof invoice.id !== "string") return;
  try {
    const { config } = await runtime(c);
    if (!config.renewalEmails) return;
    const person = account(c, owner);
    const subscriptionId = invoiceSubscription(invoice).subscriptionId;
    const row = (await person.listSubscriptions()).find((sub) => sub.subscriptionId === subscriptionId);
    if (!row || row.state !== "active") return;
    await userEmail(c, config, "renewal_paid", owner, invoice.id, { renewal: { planline: cancelPlanLine(tier), downgrade: "" } });
  } catch {
    console.error("user emails (renewal_paid): could not send");
  }
}

/**
 * renewal_downgrade_soon: on day 2 before a past_due plan moves to Free (grace end - 24 hours),
 * to accounts whose mirrored subscription is past_due. The Account Object is the authority
 * (renewalDowngradeNotice): the email goes only while a past_due row's 3-day or 14-day grace is
 * about to end and no other row or team seat keeps the paid plan on. The period is the past_due
 * subscription id + grace end, so a later failed renewal can email again and a redelivered tick
 * or a retry never double-sends. The three kinds are exempt from the 2/week cap.
 */
export async function scheduledRenewalDowngradeEmails(env: Env, envConfig: FreeConfig, fetcher: Fetch, now: number, gapMs: number): Promise<{ sent: number; failed: number; skipped: number }> {
  const counts = { sent: 0, failed: 0, skipped: 0 };
  const transport = userEmailVia({ env, config: envConfig, fetch: fetcher });
  if (!transport) return counts;
  const store = directoryFor(env, "cron:renewal-emails", () => now);
  const config = applyOverrides(envConfig, await store.overrides());
  if (!userEmailsOn(config, transport) || !config.renewalEmails) return counts;
  const routes = userEmailRoutes(env.USER_EMAIL, config, fetcher);
  const key = await unsubscribeKey(config);
  const outcomes: Array<"sent" | "failed" | "skipped"> = [];
  const candidates = await store.pastDueAccounts();
  for (const githubId of candidates) {
    try {
      const person = env.ACCOUNT.getByName(accountObjectName(githubId));
      const notice = await person.renewalDowngradeNotice(now);
      if (notice === null) continue;
      const { subscriptionId, downgradeAt, tier } = notice;
      const outcome = await deliverUserEmail({
        store: store as unknown as UserEmailStore,
        routes,
        config,
        unsubscribeKey: key,
        base: config.publicUrl ?? EMAIL_STOP_BASE,
        kind: "renewal_downgrade_soon",
        githubId,
        period: `${subscriptionId}:${downgradeAt}`,
        now,
        renewal: { planline: cancelPlanLine(tier ?? undefined), downgrade: downgradeDayText(downgradeAt) },
      });
      outcomes.push(outcome);
      if (outcome === "sent") counts.sent++;
      else if (outcome === "failed") counts.failed++;
      else counts.skipped++;
      if (outcome !== "skipped" && gapMs > 0) await new Promise((resolve) => setTimeout(resolve, gapMs));
    } catch {
      counts.failed++;
      outcomes.push("failed");
    }
  }
  logUserEmails("renewal_downgrade_soon", outcomes);
  return counts;
}
