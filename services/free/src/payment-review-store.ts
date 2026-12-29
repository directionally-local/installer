/**
 * ENG-1135: the storage behind the payment-review hold (payment-review.ts): one evidence row per
 * subscription held at its first paid invoice. One small SQLite table in the directory Durable
 * Object, so a hold survives deploys and restarts.
 */

import type { Sql } from "./dashboard-data.js";

export const PAYMENT_REVIEW_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS payment_review (
     subscription_id TEXT PRIMARY KEY,
     charge_id       TEXT,
     invoice_id      TEXT,
     customer_id     TEXT,
     github_id       INTEGER,
     signals         TEXT NOT NULL,
     held            INTEGER NOT NULL DEFAULT 0,
     at              INTEGER NOT NULL,
     released_at     INTEGER
   )`,
];

export interface PaymentReviewRow {
  subscription_id: string;
  charge_id: string | null;
  invoice_id: string | null;
  customer_id: string | null;
  github_id: number | null;
  /** JSON array of the signal codes that fired (e.g. ["cvc_fail"]). */
  signals: string;
  held: number;
  at: number;
  released_at: number | null;
}

export function paymentReviewRow(sql: Sql, subscriptionId: string): PaymentReviewRow | undefined {
  return sql.exec<PaymentReviewRow>("SELECT * FROM payment_review WHERE subscription_id = ?", subscriptionId).toArray()[0];
}

/** Inserts the evidence row once per subscription; a repeat delivery keeps the first one. Returns true when this call wrote it. */
export function putPaymentReview(
  sql: Sql,
  input: { subscriptionId: string; chargeId: string | null; invoiceId: string | null; customerId: string | null; githubId: number | null; signals: string[]; hold: boolean; at: number },
): boolean {
  const inserted = sql
    .exec(
      "INSERT INTO payment_review (subscription_id, charge_id, invoice_id, customer_id, github_id, signals, held, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(subscription_id) DO NOTHING RETURNING subscription_id",
      input.subscriptionId,
      input.chargeId,
      input.invoiceId,
      input.customerId,
      input.githubId,
      JSON.stringify(input.signals),
      input.hold ? 1 : 0,
      input.at,
    )
    .toArray().length;
  return inserted > 0;
}

/** ENG-1135: records the account that claimed a subscription whose verdict was taken before any account existed. */
export function bindPaymentReviewAccount(sql: Sql, subscriptionId: string, githubId: number): void {
  sql.exec("UPDATE payment_review SET github_id = ? WHERE subscription_id = ? AND github_id IS NULL", githubId, subscriptionId);
}

/** Whether `subscriptionId` is on a payment-review hold right now (the Account Object's plan-grant gate). */
export function reviewHeld(sql: Sql, subscriptionId: string): boolean {
  return (paymentReviewRow(sql, subscriptionId)?.held ?? 0) === 1;
}

export function listPaymentReview(sql: Sql, heldOnly: boolean): PaymentReviewRow[] {
  return sql.exec<PaymentReviewRow>(`SELECT * FROM payment_review${heldOnly ? " WHERE held = 1" : ""} ORDER BY at DESC, subscription_id ASC`).toArray();
}

export function releasePaymentReview(sql: Sql, subscriptionId: string, now: number): boolean {
  return (
    sql.exec("UPDATE payment_review SET held = 0, released_at = ? WHERE subscription_id = ? AND held = 1 RETURNING subscription_id", now, subscriptionId).toArray().length > 0
  );
}

/** ENG-1135: the hold decision for a payment's card signals (payment-review.ts re-exports it). Pure. */
export type ReviewDecision = { hold: boolean; signals: string[]; notify: boolean };
const norm = (value: unknown): string | null => (typeof value === "string" && value.trim() ? value.trim().toLowerCase() : null);
export function reviewDecision(card: { cvcCheck: string | null; cardCountry: string | null; billingCountry: string | null }): ReviewDecision {
  const signals: string[] = [];
  const cvc = norm(card.cvcCheck);
  if (cvc === "fail") signals.push("cvc_fail");
  else if (cvc === "unchecked") signals.push("cvc_unchecked");
  const cardCountry = norm(card.cardCountry);
  const billingCountry = norm(card.billingCountry);
  if (cardCountry !== null && billingCountry !== null && cardCountry !== billingCountry) signals.push("country_mismatch");
  const hold = signals.includes("cvc_fail") || signals.includes("country_mismatch");
  return { hold, signals, notify: signals.length > 0 };
}
