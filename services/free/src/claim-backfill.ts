import { directory, userEmailVia, type Ctx } from "./app.js";
import { sendClaimEmail } from "./paid-web.js";
import { claimable, type PaidCheckoutRow } from "./paid-store.js";
import { CLAIM_DAYS, isPlanId } from "./plan-prices.js";

/** How long before a failed claim email is tried again. */
export const CLAIM_RETRY_MS = 86_400_000;
/** Most checkouts one run sends. */
const BACKFILL_MAX = 100;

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
