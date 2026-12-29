/**
 * ENG-1135 (card-testing wave, 29 Dec 2026): checkout guards that do not depend on Stripe Radar.
 *
 *  1. The wave's throwaway domains are refused at Checkout. The list lives in runtime config
 *     (`checkoutBlockedDomains`), so an owner can add to it from /admin/config without a deploy.
 *  2. At most CHECKOUT_SESSIONS_PER_NETWORK_HOUR Checkout sessions per network per hour, and at
 *     most CHECKOUT_SESSIONS_PER_ACCOUNT_DAY per signed-in account per day.
 *
 * Pure helpers only (normalisation and matching), so they are tested without a Worker.
 */

/** Checkout sessions one network (c.ipNet) may open per hour. */
export const CHECKOUT_SESSIONS_PER_NETWORK_HOUR = 2;
/** Checkout sessions one signed-in account may open per day. */
export const CHECKOUT_SESSIONS_PER_ACCOUNT_DAY = 3;

/** A domain entry: a bare hostname (lower case, no scheme or path), e.g. "kryzenteam.com". */
export function isCheckoutBlockedDomain(value: unknown): value is string {
  return typeof value === "string" && value.length <= 253 && /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(value);
}

/** Normalise a list of domains from config or a request: trimmed, lower case, deduplicated. */
export function cleanDomainList(values: readonly unknown[]): string[] {
  const out: string[] = [];
  for (const raw of values) {
    if (typeof raw !== "string") continue;
    const d = raw.trim().toLowerCase().replace(/^\.+/, "");
    if (isCheckoutBlockedDomain(d) && !out.includes(d)) out.push(d);
  }
  return out;
}

/** Whether an email domain is on the blocked list (the domain itself or a parent domain). */
export function domainBlocked(email: string | null | undefined, blocked: readonly string[]): boolean {
  if (typeof email !== "string") return false;
  const at = email.lastIndexOf("@");
  if (at < 0) return false;
  const domain = email.slice(at + 1).trim().toLowerCase();
  if (!domain) return false;
  return blocked.some((entry) => domain === entry || domain.endsWith(`.${entry}`));
}

/** The rate-limit keys for the two Checkout-session caps, per network and per account. */
export function checkoutSessionKeys(input: { network: string; account?: number | null }): { networkKey: string; accountKey?: string } {
  return {
    // Must end in `:${ipNet}` so rateKey() replaces the tail with the keyed hash (no raw IP in the
    // DO name); the distinct `paid:checkout-net:ip:` prefix keeps it apart from the 20/hour
    // `paid:checkout:ip:` bucket.
    networkKey: `paid:checkout-net:ip:${input.network}`,
    ...(typeof input.account === "number" && Number.isSafeInteger(input.account) && input.account > 0 ? { accountKey: `paid:checkout:acct:${input.account}` } : {}),
  };
}
