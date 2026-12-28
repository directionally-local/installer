/**
 * ENG-1135: signed-out buyers who just failed to pay at Checkout are blocked from opening a new
 * Checkout for a day. Card testers open a fresh Checkout per card and rotate IP addresses, so the
 * per-network limit alone doesn't stop them; the block keys on what they can't rotate cheaply, the
 * Stripe customer of the failed attempt (and the email or visitor id they send along).
 *
 * Pure (rate-limit keys and windows only), so it is tested without a Worker or Stripe.
 */

/** A block after this many failed payments inside the window. */
export const CHECKOUT_FAIL_LIMIT = 3;
/** Failed payments older than this don't count. */
export const CHECKOUT_FAIL_WINDOW_MS = 60 * 60 * 1000;
/** How long a block lasts after the failed payment that tripped it. */
export const CHECKOUT_BLOCK_MS = 24 * 60 * 60 * 1000;

/** The email a failed payment's metadata carried, when it looks like an address. */
export function cleanBlockEmail(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const email = value.trim().toLowerCase();
  return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : undefined;
}

/**
 * The keys a failed payment counts under, and the keys a new signed-out Checkout is checked
 * against. The Stripe customer is what a tester keeps across Checkouts, so it's the strongest key;
 * the email and visitor id they send along are checked and counted too (a tester retrying with the
 * same email from a fresh Checkout, whose customer Stripe hasn't made yet, is refused on it).
 */
export function checkoutFailKeys(input: { customerId?: string | null; email?: string | null; visitorId?: string | null }): { fail: string[]; start: string[] } {
  const customerId = typeof input.customerId === "string" && /^cus_[A-Za-z0-9]{6,64}$/.test(input.customerId) ? input.customerId : undefined;
  const email = cleanBlockEmail(input.email);
  const visitorId = typeof input.visitorId === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{7,63}$/.test(input.visitorId) ? input.visitorId : undefined;
  return {
    fail: [...(customerId ? [`checkout-customer:${customerId}`] : []), ...(email ? [`checkout-email:${email}`] : []), ...(visitorId ? [`checkout-visitor:${visitorId}`] : [])],
    start: [...(email ? [`checkout-email:${email}`] : []), ...(visitorId ? [`checkout-visitor:${visitorId}`] : [])],
  };
}

/**
 * GET /admin/paid/checkout-blocklist: the customers and emails/visitor ids blocked from Checkout
 * right now, and how long each has left (read-only).
 */
export function blocklistView(rows: Array<{ key: string; blockedUntil: number }>, now: number): { blocked: Array<{ key: string; blockedUntil: string; secondsLeft: number }> } {
  return {
    blocked: rows
      .filter((row) => row.blockedUntil > now)
      .sort((a, b) => b.blockedUntil - a.blockedUntil)
      .map((row) => ({ key: row.key, blockedUntil: new Date(row.blockedUntil).toISOString(), secondsLeft: Math.ceil((row.blockedUntil - now) / 1000) })),
  };
}
