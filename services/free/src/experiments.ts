/**
 * Experiments (ENG-478). R1 is the first: a deterministic 50/50 split of accounts, with no
 * storage, so the same account always lands in the same arm and the split can be recomputed
 * anywhere. Admins and internal service accounts are never in it (null): they see the product
 * as it is, not the experiment.
 */

export type R1Arm = "treatment" | "control";

/**
 * The R1 arm for an account: "treatment" when the first byte of sha256("r1:" + accountId) is
 * even, "control" when it is odd, and null for an admin or an internal service account. Pure
 * and deterministic: no row is written, so a retried request or a second server agrees.
 */
export async function r1Arm(accountId: number, opts: { isAdmin: boolean; internal: boolean }): Promise<R1Arm | null> {
  if (opts.isAdmin || opts.internal) return null;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`r1:${accountId}`));
  const first = new Uint8Array(digest)[0] ?? 0;
  return first % 2 === 0 ? "treatment" : "control";
}
