import { directory, userEmailVia, type Ctx } from "./app.js";
import { expireUnclaimedCheckout, sendClaimEmail } from "./paid-web.js";
import { claimable, type PaidCheckoutRow } from "./paid-store.js";
import { CLAIM_DAYS, isPlanId } from "./plan-prices.js";

/** How long before a failed claim email is tried again. */
export const CLAIM_RETRY_MS = 86_400_000;
/** Most checkouts one run sends. */
const BACKFILL_MAX = 100;
/** Most expired unclaimed Checkouts one sweep cancels. */
export const CLAIM_EXPIRY_MAX = 50;

/** Whether this unclaimed Checkout's "Finish setting up" email is due (never sent, or failed a day ago). */
export function claimEmailDue(row: PaidCheckoutRow, now: number): boolean {
  if (row.claimed_by !== null || !row.email || !isPlanId(row.plan)) return false;
  if (!claimable(row, now, CLAIM_DAYS)) return false;
  if (row.claim_email_sent_at !== null) return false;
  return row.claim_email_failed_at === null || now - row.claim_email_failed_at >= CLAIM_RETRY_MS;
}

/**
 * Sends the claim email for unclaimed paid Checkouts whose first send failed or never went.
 * Called from the 10-minute tick; never throws.
 */
export async function sendDueClaimEmails(c: Ctx): Promise<number> {
  let sent = 0;
  try {
    if (!userEmailVia(c)) return 0;
    for (const row of await directory(c).paidCheckouts("unclaimed")) {
      if (sent >= BACKFILL_MAX) break;
      if (!claimEmailDue(row, c.now())) continue;
      if (await sendClaimEmail(c, row)) sent++;
    }
  } catch (error) {
    console.error("paid: claim email backfill failed", error instanceof Error ? error.name : "error");
  }
  return sent;
}

/** Whether this unclaimed Checkout's claim window has passed and its subscription still needs cancelling. */
export function claimExpired(row: PaidCheckoutRow, now: number): boolean {
  if (row.claimed_by !== null || !isPlanId(row.plan)) return false;
  if (row.expired_at !== null) return false;
  return !claimable(row, now, CLAIM_DAYS);
}

/** ENG-873: cancels never-claimed plan subscriptions after CLAIM_DAYS. Called from the 10-minute tick; never throws. */
export async function expireUnclaimedCheckouts(c: Ctx): Promise<number> {
  let expired = 0;
  try {
    for (const row of await directory(c).paidCheckouts("unclaimed")) {
      if (expired >= CLAIM_EXPIRY_MAX) break;
      if (!claimExpired(row, c.now())) continue;
      try {
        if (!(await expireUnclaimedCheckout(c, row))) continue;
        await directory(c).markCheckoutExpired(row.session_id, c.now());
        expired++;
      } catch (error) {
        console.error("paid: unclaimed checkout expiry failed", error instanceof Error ? error.name : "error");
      }
    }
  } catch (error) {
    console.error("paid: unclaimed checkout expiry failed", error instanceof Error ? error.name : "error");
  }
  return expired;
}
