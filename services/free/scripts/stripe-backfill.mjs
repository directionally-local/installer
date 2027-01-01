#!/usr/bin/env node
/**
 * ENG-1228: CLI for the one-off `stripe_*` history backfill (logic in ../src/stripe-backfill.ts).
 * Node-only, never bundled in the Worker, not run by CI or deploys.
 *
 *   STRIPE_SECRET_KEY=... POSTHOG_TOKEN=... npx tsx services/free/scripts/stripe-backfill.mjs \
 *     --prices=/root/work/secrets/stripe-plan-prices.json --customers=<customers.json> \
 *     --cutover=2027-01-01T02:30:00Z --state=/root/work/secrets/stripe-backfill-state.json [--dry-run] [--skip-disputes]
 *
 * `--customers` is the Directory customer→account mapping as JSON: `{"cus_xxx": <account number>}`
 * or `{"cus_xxx": "acct_…"}` (an object/array export works too: {customer_id, github_id|account}).
 * Every customer with a mapping gets that account as distinct_id; only customers with no mapping
 * stay `stripe:<cus>` + account_unresolved=true (Ash, 1 Jan).
 *
 * `--cutover` is the moment the outbox went live; only objects whose event time is before it are
 * included. `--state` records what was sent so a re-run posts 0 new events. Never prints the keys.
 * Disputes-list HTTP 403 automatically skips unread dispute history; earlier pages are retained.
 * `--skip-disputes` explicitly omits all dispute history without requesting it. All other HTTP,
 * network and JSON errors fail. JSON `omissions` reports skipped endpoint count/reason and recordsRead;
 * disputesSkippedRecordCount is null when unknown, 0 when fully read. No denied totals are inferred;
 * Reconcile the inaccessible dispute total separately with an authorized read-only key.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { runBackfill } from "../src/stripe-backfill.ts";

const arg = (name) => {
  const prefix = `--${name}=`;
  const hit = process.argv.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : undefined;
};
const dryRun = process.argv.includes("--dry-run");
const skipDisputes = process.argv.includes("--skip-disputes");
const cutover = Date.parse(arg("cutover") ?? "");
const pricesFile = arg("prices");
const customersFile = arg("customers");
const stateFile = arg("state");
const key = process.env.STRIPE_SECRET_KEY ?? "";
const posthogKey = process.env.POSTHOG_TOKEN ?? "";
if (!Number.isFinite(cutover)) throw new Error("--cutover=<ISO time the outbox went live> is required");
if (!pricesFile) throw new Error("--prices=<stripe-plan-prices.json> is required");
if (!key) throw new Error("STRIPE_SECRET_KEY must be set");
if (!dryRun && !posthogKey) throw new Error("POSTHOG_TOKEN must be set (or pass --dry-run)");
const prices = JSON.parse(readFileSync(pricesFile, "utf8"));
// customerId -> "acct_<base36>" from the Directory customer→account mapping (--customers).
const customers = new Map();
if (customersFile) {
  const raw = JSON.parse(readFileSync(customersFile, "utf8"));
  const entries = Array.isArray(raw) ? raw : Object.entries(raw).map(([k, v]) => ({ customer_id: k, ...(typeof v === "object" && v !== null ? v : { github_id: v }) }));
  for (const e of entries) {
    const cid = e.customer_id ?? e.customer ?? e.customerId;
    if (typeof cid !== "string") continue;
    if (typeof e.account === "string" && /^acct_[0-9a-z]+$/.test(e.account)) { customers.set(cid, e.account); continue; }
    const n = typeof e.github_id === "number" ? e.github_id : typeof e.account === "number" ? e.account : typeof e.githubId === "number" ? e.githubId : undefined;
    if (Number.isSafeInteger(n) && n > 0) customers.set(cid, `acct_${n.toString(36)}`);
  }
}
const state = stateFile && existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : undefined;
if (state && state.cutoverMs !== cutover) throw new Error("state file cutover differs from --cutover; refusing to mix runs");
// Ash, 1 Jan: the state file pins the one uuid rule (stripe:<object id>:<event name>). A resend
// reuses the same uuid and only adds --resend-reason; it never gets a namespace of its own.
const UUID_RULE = "stripe-v5-object";
if (state && state.uuidRule !== undefined && state.uuidRule !== UUID_RULE) throw new Error(`state file uuidRule ${state.uuidRule} differs from ${UUID_RULE}; refusing to mix rules`);
const resendReason = arg("resend-reason");
let posts = 0;
const result = await runBackfill(
  {
    fetcher: fetch,
    key,
    postBatch: async (batch, historical) => {
      const response = await fetch("https://us.i.posthog.com/batch/", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ api_key: posthogKey, historical_migration: historical, batch }),
      });
      if (!response.ok) throw new Error(`PostHog answered ${response.status}`);
      posts++;
    },
    // Account from the Directory customer→account mapping (--customers). Only a customer with no
    // mapping falls back to `stripe:<cus>` + account_unresolved=true (Ash, 1 Jan).
    accountOf: (customerId) => (customerId ? customers.get(customerId) : undefined),
  },
  { prices, cutoverMs: cutover, ...(state ? { state: { ...state, ...(resendReason ? { resendReason } : {}) } } : {}), dryRun, skipDisputes },
);
if (!dryRun && stateFile) {
  const merged = { cutoverMs: cutover, uuidRule: UUID_RULE, sent: { uuids: [...new Set([...(state?.sent.uuids ?? []), ...result.rows.map((r) => r.uuid)])] } };
  writeFileSync(stateFile, JSON.stringify(merged), { mode: 0o600 });
}
const byEvent = {};
// Per event and whether the row carries its subscription id: what the dry run would send, for the counts-against-Stripe
// check before any real send (Ash, 1 Jan). Never prints properties (no customer ids).
const byKind = {};
for (const row of result.rows) {
  byEvent[row.event] = (byEvent[row.event] ?? 0) + 1;
  const sub = row.properties.stripe_subscription ? "with_subscription" : "no_subscription";
  const key = `${row.event}:${sub}`;
  byKind[key] = (byKind[key] ?? 0) + 1;
}
const unresolved = result.rows.filter((r) => r.properties.account_unresolved === true).length;
console.log(JSON.stringify({ cutover: new Date(cutover).toISOString(), dryRun, uuidRule: UUID_RULE, customersMapped: customers.size, rows: result.rows.length, unresolved, skippedFromState: result.skipped, sentNow: result.sentNow, posts, omissions: result.omissions, byEvent: Object.fromEntries(Object.entries(byEvent).sort()), byKind: Object.fromEntries(Object.entries(byKind).sort()) }, null, 2));
