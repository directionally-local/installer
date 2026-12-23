/** ENG-821: observational alerts only; never changes routing or auto-pause policy. */
import type { Sql } from "./dashboard-data.js";
import { crossed, dollars, percentOf, type Alert } from "./alerts.js";
import { FREE_MODELS, upstreamsOf } from "./models.js";
import { isProviderId, modelKey, modelSpendKey, modelWeeklyCap, PROVIDERS, providerSettings, type ProviderConfig, type ProviderSpend } from "./providers.js";
import { weekStart } from "./week.js";

/** No keys or caller identity cross the Directory RPC boundary. */
export interface ModelAvailability {
  model: string;
  name: string;
  usable: boolean;
  detail: string;
}
export interface WeeklyBudget {
  key: string;
  name: string;
  capUsd: number;
  usedUsd: number;
}

/** Exactly the spend and caps upstreamBlock uses, never a person's weekly ration. */
export function weeklyBudgets(config: ProviderConfig, spend: ProviderSpend): WeeklyBudget[] {
  const out: WeeklyBudget[] = [];
  for (const provider of PROVIDERS) {
    const cap = providerSettings(config, provider.id).weeklyCreditUsd;
    if (cap !== undefined) out.push({ key: provider.id, name: provider.name, capUsd: cap, usedUsd: spend.weekUsd[provider.id] ?? 0 });
  }
  for (const model of FREE_MODELS) {
    for (const { provider } of upstreamsOf(model)) {
      if (!isProviderId(provider)) continue;
      const cap = modelWeeklyCap(config, model, provider);
      if (cap !== undefined) out.push({ key: provider + ":" + modelKey(model), name: PROVIDERS.find((p) => p.id === provider)!.name + " / " + model.name, capUsd: cap, usedUsd: spend.modelWeekUsd?.[modelSpendKey(provider, model.id)] ?? 0 });
    }
  }
  return out;
}

/** Atomic claims in the caller's Directory transaction. One incident until usable again. */
export function internalAlerts(sql: Sql, now: number, models: readonly ModelAvailability[], budgets: readonly WeeklyBudget[]): Alert[] {
  const out: Alert[] = [];
  // Disabling a model silently retires its incident; re-enabling starts a fresh observation.
  const enabled = new Set(models.map((m) => "model-unusable:" + m.model));
  for (const row of sql.exec<{ key: string }>("SELECT key FROM alerts_sent WHERE key LIKE 'model-unusable:%'").toArray()) {
    if (!enabled.has(row.key)) sql.exec("DELETE FROM alerts_sent WHERE key = ?", row.key);
  }
  for (const model of models) {
    const key = "model-unusable:" + model.model;
    const open = sql.exec("SELECT 1 FROM alerts_sent WHERE key = ?", key).toArray().length > 0;
    if (!model.usable && !open) {
      sql.exec("INSERT INTO alerts_sent (key, at) VALUES (?, ?)", key, now);
      out.push({ subject: "dl router: zero usable providers for " + model.name, text: model.name + " (" + model.model + ") has zero usable providers, including eligible fallbacks. " + model.detail + " Caller-specific plans, caps, trust and opt-in are not part of this check. No routing settings were changed.", footer: "Sent once per model incident, then once on recovery." });
    } else if (model.usable && open) {
      sql.exec("DELETE FROM alerts_sent WHERE key = ?", key);
      out.push({ subject: "dl router: usable provider restored for " + model.name, text: model.name + " (" + model.model + ") has a usable route again. " + model.detail + " This checks routing eligibility, not upstream health.", footer: "Sent once when a model's routing eligibility recovers." });
    }
  }
  for (const budget of budgets) {
    if (!(budget.capUsd > 0)) continue;
    const prefix = "weekly-credit:" + weekStart(now) + ":" + budget.key + ":" + budget.capUsd + ":";
    const sent = new Set(sql.exec<{ key: string }>("SELECT key FROM alerts_sent WHERE key LIKE ?", prefix + "%").toArray().map((r) => Number(r.key.slice(prefix.length))));
    const hit = crossed(budget.usedUsd / budget.capUsd, sent, [0.8, 1]);
    if (!hit) continue;
    for (const threshold of hit.mark) sql.exec("INSERT OR IGNORE INTO alerts_sent (key, at) VALUES (?, ?)", prefix + threshold, now);
    out.push({ subject: "dl router: " + budget.name + " weekly credit budget " + percentOf(hit.threshold) + " used", text: budget.name + ": " + dollars(budget.usedUsd) + " of the " + dollars(budget.capUsd) + " weekly credit budget used (" + percentOf(hit.threshold) + "). At 100% the weekly allocation is exhausted. Other upstreams and fallbacks are evaluated independently; see model eligibility alerts for availability. Resets Monday 00:00 UTC." });
  }
  return out;
}

/** ENG-1035: alert when more than 2% of paid DeepSeek Standard traffic in a UTC hour is off the paid list. */
export const PAID_OFF_LIST_ALERT_SHARE = 0.02;

export function paidOffListAlert(hourStart: number, hourEnd: number, paidList: readonly string[], rows: readonly { upstream: string; requests: number }[]): Alert | undefined {
  let total = 0;
  let offList = 0;
  const off: Array<{ upstream: string; requests: number }> = [];
  for (const row of rows) {
    total += row.requests;
    if (!paidList.includes(row.upstream)) {
      offList += row.requests;
      off.push(row);
    }
  }
  if (total === 0 || offList / total <= PAID_OFF_LIST_ALERT_SHARE) return undefined;
  const counts = off
    .slice()
    .sort((a, b) => b.requests - a.requests)
    .map((row) => `${row.upstream} ${row.requests}`)
    .join(", ");
  return {
    subject: "dl router: paid DeepSeek traffic served off the paid list",
    text: `${new Date(hourStart).toISOString()}..${new Date(hourEnd).toISOString()}: ${offList} of ${total} paid DeepSeek Standard requests (${percentOf(offList / total)}) were served by providers outside tierPriority.paid [${paidList.join(", ")}]: ${counts}. No routing settings were changed.`,
  };
}
