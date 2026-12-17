/**
 * The admin console's canonical address (ENG-736, Sina 17 Dec 2026). The same Worker serves
 * admin.directionallylocal.com (the console) and free.directionallylocal.com (kept for old
 * clients, the GitHub OAuth callback, the Stripe webhook and unsubscribe links in sent emails).
 */
export const ADMIN_HOST = "admin.directionallylocal.com";
export const ADMIN_ORIGIN = `https://${ADMIN_HOST}`;
/** Canonical admin dashboard URL: alerts, digests and docs point here. */
export const ADMIN_URL = `${ADMIN_ORIGIN}/admin`;
/** The cookie domain shared by the admin host and the free host (admin sign-in handoff only). */
export const ADMIN_COOKIE_DOMAIN = "directionallylocal.com";
/** The GitHub OAuth app's registered callback host (the Worker's original host). */
export const OAUTH_CALLBACK_ORIGIN = "https://free.directionallylocal.com";
