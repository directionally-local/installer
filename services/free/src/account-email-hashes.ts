/**
 * ENG-769: admin read-only query returning SHA-256 hashes of every email tied to a dl.new
 * account, for the January outbound exclusion list. Joe matches his contact CSV locally; the
 * response carries hashes only, never plaintext.
 */

import { normalizeEmail } from "./email-guard.js";
import { sha256Hex } from "../../shared/src/auth.js";
import { json } from "./errors.js";
import type { Ctx } from "./app.js";
import { directory } from "./directory-rpc.js";

export const EMAIL_HASH_ALGORITHM = "sha256";

export const EMAIL_HASH_NORMALIZATION =
  "lowercased, trimmed address; also the normalized inbox form (email-guard normalizeEmail: everything after + dropped, dots dropped on gmail.com, googlemail.com -> gmail.com)";

/** The address forms to hash: the lowercased address and, when different, its normalized inbox. */
export function emailHashInputs(address: string): string[] {
  const lower = address.trim().toLowerCase();
  if (lower === "") return [];
  const norm = normalizeEmail(lower);
  return norm === lower ? [lower] : [lower, norm];
}

/** SHA-256 hex digests of every address form, deduped and sorted. Never returns plaintext. */
export async function accountEmailHashes(addresses: Iterable<string | null | undefined>): Promise<string[]> {
  const inputs = new Set<string>();
  for (const address of addresses) {
    if (typeof address !== "string" || address.trim() === "") continue;
    for (const input of emailHashInputs(address)) inputs.add(input);
  }
  const hashes = await Promise.all([...inputs].map((input) => sha256Hex(input)));
  return [...new Set(hashes)].sort();
}

/** GET /admin/queries/account-email-hashes: hashes of every email tied to a dl.new account. */
export async function adminAccountEmailHashes(c: Ctx, now: number): Promise<Response> {
  const addresses = await directory(c).accountEmailAddresses();
  const hashes = await accountEmailHashes(addresses);
  return json({
    query: "account-email-hashes",
    fetchedAt: new Date(now).toISOString(),
    source:
      "services/free /admin/queries: directory people contact emails, email/Google identities, free_plans, trials and paid checkouts (all account statuses)",
    algorithm: EMAIL_HASH_ALGORITHM,
    input: EMAIL_HASH_NORMALIZATION,
    total: hashes.length,
    hashes,
  });
}
