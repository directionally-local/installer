import type { Ctx, Env } from "./app.js";
import { directoryFor } from "./directory-rpc.js";
import { accountIdOf, accountObjectName } from "./accounts.js";
import { PLANS, type PlanId } from "./plan-prices.js";
import { NICOLE_SLACK_MENTION, postSlackText } from "./slack-feedback.js";

/**
 * ENG-1054: #support lines to Nicole about a new paid subscription: one when it is claimed (her
 * 1:1 note within the hour) and one at 24h when the account still has 0 requests (her personal
 * follow-up). SUPPORT_WEBHOOK_URL is a Slack Incoming Webhook for #support (by reference only;
 * never logged; nothing posted when unset). The text carries only the public acct_<...> id and
 * the plan, never an email address or a name.
 */
export const SUPPORT_WEBHOOK_ENV = "SUPPORT_WEBHOOK_URL";
export const SUPPORT_SLACK_TIMEOUT_MS = 3000;
/** ENG-1054: the second #support line goes out 24h after a new paid sub with no request yet, inside this window. */
export const PAID_FOLLOWUP_AFTER_MS = 24 * 60 * 60_000;
export const PAID_FOLLOWUP_WINDOW_MS = 60 * 60_000;

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

/** "dl.new Plus" for a plan id; the raw id when unknown. */
export function supportPlanLabel(plan: string): string {
  const known = PLANS[plan as PlanId] as { name: string } | undefined;
  return known?.name ?? plan;
}

/** ENG-1054: the new-paid-sub line for #support (one line, Nicole mentioned, acct id + plan). */
export function newPaidSubSupportText(input: { accountId: string; plan: string }): string {
  return `${NICOLE_SLACK_MENTION} new paid sub: ${input.accountId} on ${input.plan} — send your 1:1 note within the hour.`;
}

/** ENG-1054: the 24h follow-up line for #support when a new paid account still has 0 requests. */
export function paidNoRequestSupportText(input: { accountId: string; plan: string }): string {
  return `${NICOLE_SLACK_MENTION} paid sub 24h ago, 0 requests yet: ${input.accountId} on ${input.plan} — follow up.`;
}

/** Posts one line to #support; never throws; false when SUPPORT_WEBHOOK_URL is unset or the post failed. */
export async function postSupportText(env: Pick<Env, "SUPPORT_WEBHOOK_URL">, text: string, fetcher: Fetch): Promise<boolean> {
  const webhookUrl = env.SUPPORT_WEBHOOK_URL;
  if (!webhookUrl) return false;
  try {
    return await postSlackText(webhookUrl, text, fetcher, SUPPORT_SLACK_TIMEOUT_MS, "support slack");
  } catch (error) {
    console.error("support slack failed", error instanceof Error ? error.name : "error");
    return false;
  }
}

/**
 * ENG-1054: posts the new-paid-sub #support line once per Checkout, from the welcome_paid
 * trigger (paid-web.ts sendPlanWelcome). The marker lives on the account DO, so a repeated
 * claim (or a retried background task) never posts twice; a failure never fails the claim.
 */
export async function notifyNewPaidSub(c: Ctx, accountNumber: number, plan: PlanId, sessionId: string): Promise<boolean> {
  try {
    if (!c.env.SUPPORT_WEBHOOK_URL) return false;
    const person = c.env.ACCOUNT.getByName(accountObjectName(accountNumber));
    if (!(await person.markPaidNotice(`new:${sessionId}`, c.now()))) return false;
    return await postSupportText(c.env, newPaidSubSupportText({ accountId: accountIdOf(accountNumber), plan: supportPlanLabel(plan) }), c.fetch);
  } catch (error) {
    console.error("support slack (new paid sub) failed", error instanceof Error ? error.name : "error");
    return false;
  }
}

/**
 * ENG-1054: from the 10-minute tick, at 24h after a new paid sub whose account still has 0
 * requests, posts the second #support line to Nicole (once per Checkout). Only Checkouts that
 * got the new-paid-sub line (the welcome_paid trigger; no trials, seat merges, renewals or
 * top-ups) are considered. Nothing when SUPPORT_WEBHOOK_URL is unset; never throws.
 */
export async function scheduledPaidSupport(env: Env, fetcher: Fetch, now: number): Promise<void> {
  if (!env.SUPPORT_WEBHOOK_URL) return;
  const store = directoryFor(env, "cron:paid-support", () => now);
  const rows = await store.paidCheckouts("claimed");
  for (const row of rows) {
    if (row.claimed_by === null || row.claimed_at === null || row.trial !== 0 || row.amount_cents <= 0) continue;
    const age = now - row.claimed_at;
    if (age < PAID_FOLLOWUP_AFTER_MS || age > PAID_FOLLOWUP_AFTER_MS + PAID_FOLLOWUP_WINDOW_MS) continue;
    try {
      const person = env.ACCOUNT.getByName(accountObjectName(row.claimed_by));
      if (!(await person.paidNoticeSent(`new:${row.session_id}`))) continue;
      if ((await store.firstRequestAt(row.claimed_by)) !== null) continue;
      if (!(await person.markPaidNotice(`followup:${row.session_id}`, now))) continue;
      await postSupportText(env, paidNoRequestSupportText({ accountId: accountIdOf(row.claimed_by), plan: supportPlanLabel(row.plan) }), fetcher);
    } catch (error) {
      console.error("support slack (paid follow-up) failed", error instanceof Error ? error.name : "error");
    }
  }
}
