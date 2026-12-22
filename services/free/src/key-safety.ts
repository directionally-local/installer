/**
 * ENG-883 part 3: an internal alert when an API key (`dlk_` server keys and `dl_sk_` tool keys,
 * never harness, Autopilot or try keys) is used from a new network. Observational only: it
 * never blocks or revokes a key, and it never emails the account owner.
 *
 *   new_network   a key used from a different network (networkOf(ip)) than the last one it was
 *                 used from. The network is kept only as a keyed hash (hashNetwork label
 *                 "key-network"), never the raw IP. The first use of a key only records it.
 *                 (The abnormal-burn alert is ENG-986's, in the Directory pass on the cron.)
 *
 * At most ONE alert per key per UTC day: the next UTC day arms it again. State lives in the
 * AccountObject's SQLite:
 *
 *   key_networks (key_id PRIMARY KEY, net_hash, changed_at)   the last network per key;
 *     verifyKey({ netHash }) atomically compares and writes it, and returns networkChanged.
 *   key_safety_alerts (alert_key PRIMARY KEY, at)             the day's dedupe row,
 *     "key-alert:<keyId>:<utcDay>", claimed with INSERT OR IGNORE in settle.
 *
 * Design: verifyKey (an RPC of its own) checks and records the network and returns
 * `networkChanged`; app.ts puts it on the Caller (`keyNetworkChanged`) and passes it into the
 * request's settle call. settle reads the network flag, claims the day's key_safety_alerts row
 * and composes the alert into its `alerts` result; app.ts delivers it through the owner alert
 * channels and posts key-safety alerts to #product-eng. Key rows are cleared when the key is
 * revoked. The weekly share uses the account's pool weekly token cap when that model has one
 * (Free and Pro); paid per-model plans carry only a per-model meter, so they show the week's
 * real tokens without a percentage. Network changes are only checked on the dlk_ and dl_sk_
 * branches of authenticate().
 */

import { accountOrGithubId, type Alert } from "./alerts.js";
import { keyHint } from "./accounts.js";

export const DAY_MS = 86_400_000;

/** The subject every key-safety alert starts with, so the caller can pick them out for #product-eng. */
export const KEY_SAFETY_SUBJECT = "dl key safety: ";
export type KeySafetyReason = "new_network";
export const KEY_SAFETY_REASONS: readonly KeySafetyReason[] = ["new_network"];

/** `key_safety_alerts.alert_key` for one key's one alert a UTC day. */
export function keySafetyAlertKey(keyId: string, now: number): string {
  return `key-alert:${keyId}:${Math.floor(now / DAY_MS)}`;
}

/** What key-safety needs of the AccountObject's SQL. */
export interface KeySafetySql {
  exec<T = Record<string, unknown>>(query: string, ...bindings: unknown[]): { toArray(): T[] };
}

export const KEY_SAFETY_SCHEMA = [
  // The last network each key was used from (a keyed hash, never the IP): a change fires new_network.
  `CREATE TABLE IF NOT EXISTS key_networks (
     key_id     TEXT PRIMARY KEY,
     net_hash   TEXT NOT NULL,
     changed_at INTEGER NOT NULL
   ) WITHOUT ROWID`,
  // One key-safety alert per key per UTC day: alert_key is `keySafetyAlertKey(key_id, now)`.
  `CREATE TABLE IF NOT EXISTS key_safety_alerts (
     alert_key TEXT PRIMARY KEY,
     at        INTEGER NOT NULL
   ) WITHOUT ROWID`,
];

/**
 * Records `netHash` as the key's last network and returns whether it changed: first use stores
 * it and returns false (nothing to compare against, so no alert); the same network again false;
 * a different one true. Runs inside the caller's `transactionSync`, so two requests can't race.
 */
export function recordKeyNetwork(sql: KeySafetySql, keyId: string, netHash: string, now: number): boolean {
  const row = sql.exec<{ net_hash: string }>("SELECT net_hash FROM key_networks WHERE key_id = ?", keyId).toArray()[0];
  if (!row) {
    sql.exec("INSERT INTO key_networks (key_id, net_hash, changed_at) VALUES (?, ?, ?)", keyId, netHash, now);
    return false;
  }
  if (row.net_hash === netHash) return false;
  sql.exec("UPDATE key_networks SET net_hash = ?, changed_at = ? WHERE key_id = ?", netHash, now, keyId);
  return true;
}

/** Claims the key's one alert for this UTC day (true the first time). Idempotent. */
export function claimKeySafetyAlert(sql: KeySafetySql, keyId: string, now: number): boolean {
  const key = keySafetyAlertKey(keyId, now);
  sql.exec("INSERT OR IGNORE INTO key_safety_alerts (alert_key, at) VALUES (?, ?)", key, now);
  return (sql.exec<{ n: number }>("SELECT changes() AS n").toArray()[0]?.n ?? 0) > 0;
}

/** A human label for a key: its name (when given) and a hint (`dl_sk_…a1b2` or `dlk_…`), never its secret. */
export interface KeySafetyKey {
  id: string;
  name?: string;
  /** The last four characters of a `dl_sk_` key's secret (`server_keys.hint`). */
  hint?: string | null;
  kind?: "server" | "tool";
}

export function keyLabel(key: KeySafetyKey): string {
  const leading = key.kind === "server" ? "dlk_…" : keyHint(key.hint ?? null);
  return key.name ? `"${key.name}" (${leading})` : leading;
}

/** Facts the alert text needs beyond the reasons. */
export interface KeySafetyFacts {
  /** The account: GitHub id or dl.new account id. */
  account: number;
  login?: string;
  key: KeySafetyKey;
  plan: string;
  /** The key's settled real tokens this UTC week (key_usage), when known. */
  weekReal?: number;
  /** The plan's weekly real-token limit, when a single weekly number is known. */
  weekLimit?: number;
}

/** "38400000" → "38.4M", "20000000" → "20M", "300000" → "300K", "120" → "120". */
export function millions(tokens: number): string {
  const abs = Math.abs(tokens);
  if (abs >= 1_000_000) {
    const shown = abs >= 100_000_000 ? (tokens / 1_000_000).toFixed(0) : (tokens / 1_000_000).toFixed(1).replace(/\.0$/, "");
    return `${shown}M`;
  }
  if (abs >= 1_000) return `${(tokens / 1_000).toFixed(0)}K`;
  return `${Math.round(tokens)}`;
}

/**
 * The alert for a key-safety event, or undefined when there is nothing to say. The text names
 * the account, the key's label, the plan and the numbers, and says no automatic block was
 * applied and that blocking or revoking is Sina's call, with where to revoke.
 */
export function keySafetyAlert(reasons: readonly KeySafetyReason[], facts: KeySafetyFacts): Alert | undefined {
  const order: KeySafetyReason[] = [];
  for (const reason of KEY_SAFETY_REASONS) if (reasons.includes(reason)) order.push(reason);
  if (order.length === 0) return undefined;
  const who = `${accountOrGithubId(facts.account)}${facts.login ? ` (@${facts.login})` : ""}`;
  const key = keyLabel(facts.key);
  const lines: string[] = [
    `API key ${key} on ${who}'s account. Plan: ${facts.plan}, ${millions(facts.weekReal ?? 0)} real tokens this week${typeof facts.weekLimit === "number" && facts.weekLimit > 0 ? ` (${Math.round(((facts.weekReal ?? 0) / facts.weekLimit) * 100)}% of the ${millions(facts.weekLimit)} weekly limit)` : ""}.`,
    "Reason: new network. This key was just used from a network it has not been used from before (the last one is kept as a keyed hash, never an IP).",
  ];
  lines.push("No automatic block was applied. This is an internal alert only; blocking or revoking the key is Sina's call. To revoke: dl.new/keys or `dl api-key revoke-all`.");
  return {
    subject: `${KEY_SAFETY_SUBJECT}new network (${who})`,
    text: lines.join("\n"),
    footer: "Sent once per key per UTC day. No automatic block was applied.",
  };
}
