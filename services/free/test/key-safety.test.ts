import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { completion, createService, luminalUsage, MODEL, NOW, type Service } from "./harness.js";
import { adminCookie } from "./admin-web.js";
import { networkOf } from "../src/network.js";
import {
  DAY_MS,
  KEY_SAFETY_SCHEMA,
  KEY_SAFETY_SUBJECT,
  claimKeySafetyAlert,
  keyLabel,
  keySafetyAlert,
  keySafetyAlertKey,
  millions,
  recordKeyNetwork,
} from "../src/key-safety.js";

/** A node:sqlite database with the key-safety tables, wrapped as the SQL the module takes. */
function memorySql() {
  const db = new DatabaseSync(":memory:");
  for (const statement of KEY_SAFETY_SCHEMA) db.exec(statement);
  const exec = <T = Record<string, unknown>>(query: string, ...bindings: unknown[]) => {
    const rows = db.prepare(query).all(...(bindings as never[])) as T[];
    return { toArray: () => rows };
  };
  return { db, sql: { exec } };
}

const HOUR = 3_600_000;
const DAY = 86_400_000;
// A fixed timestamp inside a UTC day: 2026-12-22T12:30:00Z.
const T = Date.UTC(2026, 11, 22, 12, 30);
const facts = { account: 100, login: "alice", key: { id: "abcdef123456", name: "cursor", hint: "a1b2", kind: "tool" as const }, plan: "Free", weekReal: 8_000_000, weekLimit: 10_000_000 };

describe("ENG-883 key-safety: new network (pure)", () => {
  it("first use records a network without firing; same network again does not; a different network fires", () => {
    const { sql } = memorySql();
    assert.equal(recordKeyNetwork(sql, "k1", "hashA", T), false, "first use only records");
    assert.equal(recordKeyNetwork(sql, "k1", "hashA", T + 1), false, "same network again does not fire");
    assert.equal(recordKeyNetwork(sql, "k1", "hashB", T + 2), true, "a different network fires");
    assert.equal(recordKeyNetwork(sql, "k1", "hashB", T + 3), false, "the new network is now the recorded last one");
    assert.equal(recordKeyNetwork(sql, "k1", "hashA", T + 4), true, "back to the first network is another change");
  });

  it("one alert per key per UTC day: the day row dedupes, the next UTC day re-arms; each key has its own row", () => {
    const { sql } = memorySql();
    assert.equal(claimKeySafetyAlert(sql, "k1", T), true);
    assert.equal(claimKeySafetyAlert(sql, "k1", T + HOUR), false, "same UTC day");
    assert.equal(claimKeySafetyAlert(sql, "k2", T), true, "another key is independent");
    assert.notEqual(keySafetyAlertKey("k1", T), keySafetyAlertKey("k1", T + DAY));
    assert.equal(keySafetyAlertKey("k1", T), `key-alert:k1:${Math.floor(T / DAY)}`);
    assert.equal(DAY_MS, DAY);
    assert.equal(claimKeySafetyAlert(sql, "k1", T + DAY), true, "the next UTC day arms it again");
  });

  it("text: names account, key label, plan and numbers; says nothing was blocked and names revoke; no provider names", () => {
    const alert = keySafetyAlert(["new_network"], facts);
    assert.ok(alert);
    assert.equal(alert.subject, "dl key safety: new network (GitHub id 100 (@alice))");
    assert.equal(alert.subject.startsWith(KEY_SAFETY_SUBJECT), true);
    assert.match(alert.text, /new network/i);
    assert.match(alert.text, /@alice/);
    assert.match(alert.text, /GitHub id 100/);
    assert.match(alert.text, /"cursor"/);
    assert.match(alert.text, /dl_sk_/);
    assert.match(alert.text, /Plan: Free/);
    assert.match(alert.text, /8M real tokens this week \(80% of the 10M weekly limit\)/);
    assert.match(alert.text, /No automatic block was applied/);
    assert.match(alert.text, /Sina/);
    assert.match(alert.text, /dl\.new\/keys/);
    assert.match(alert.text, /dl api-key revoke-all/);
    assert.doesNotMatch(alert.text + alert.subject, /openrouter|luminal|openai|deepinfra|relay|fireworks|deepseek|glm|claude|abnormal burn/i, "no provider or model names, no burn reason");
    assert.equal(keySafetyAlert([], facts), undefined, "no reason, no alert");
    assert.equal(keyLabel({ id: "x", kind: "server" }), "dlk_…");
    assert.equal(keyLabel({ id: "x", kind: "tool", hint: "a1b2" }), "dl_sk_…a1b2");
    assert.equal(keyLabel({ id: "x", kind: "tool", hint: "a1b2", name: "playground" }), '"playground" (dl_sk_…a1b2)');
    // The weekly share is shown only when a weekly limit is known.
    const noLimit = keySafetyAlert(["new_network"], { ...facts, weekLimit: undefined })!;
    assert.match(noLimit.text, /8M real tokens this week\./);
    assert.doesNotMatch(noLimit.text, /weekly limit/);
    assert.equal(millions(20_000_000), "20M");
    assert.equal(millions(38_400_000), "38.4M");
    assert.equal(millions(120_000_000), "120M");
    assert.equal(millions(300_000), "300K");
    // A dl.new account number is named as an account id.
    const paid = keySafetyAlert(["new_network"], { ...facts, account: 1_125_899_906_842_624, login: undefined })!;
    assert.match(paid.text, /account id acct_/);
  });

  it("networkOf normalises IPv4 and IPv6 /64 for the keyed network hash", () => {
    assert.equal(networkOf("203.0.113.7"), "203.0.113.7");
    assert.equal(networkOf("2001:db8:1:2:3:4:5:6"), "2001:db8:1:2::/64");
    assert.equal(networkOf("2001:db8:1:2:ffff::1"), networkOf("2001:db8:1:2::9"), "same /64 is the same network");
    assert.notEqual(networkOf("2001:db8:1:2::1"), networkOf("2001:db8:1:3::1"), "next /64 is a different network");
  });
});

describe("ENG-883 key-safety: through the service", () => {
  // ENG-1023: the #product-eng post is off by default; these tests turn it on to exercise it.
  async function world(vars: Record<string, string> = {}) {
    const service = await createService({ OPEN_ADMISSION: "true", LUMINAL_API_KEY: "lum-test", OPENAI_API_KEY: "sk-openai-test", ALERT_WEBHOOK_URL: "https://alerts.test/hook", KEY_SAFETY_ALERTS: "on", ...vars }, { email: true });
    const admin = await adminCookie(service);
    const alice = await service.signIn({ id: 100, login: "alice" });
    await service.request("POST", "/admin/people/100/level", { headers: { cookie: admin }, body: { level: "full" } });
    const response = await service.request("POST", "/v1/keys", { token: alice.access_token, body: { name: "hetzner-1" } });
    assert.equal(response.status, 201, await response.clone().text());
    const made = (await response.json()) as { id: string; key: string };
    return { service, admin, alice, keyId: made.id, key: made.key };
  }

  const chat = (service: Service, token: string, ip: string) =>
    service.request("POST", "/v1/chat/completions", { token, ip, headers: { "user-agent": "opencode/1.2" }, body: { model: MODEL, messages: [{ role: "user", content: "hello" }] } });

  const safetyWebhooks = (service: Service) => service.calls.webhooks.filter((call) => JSON.stringify(call.body).includes("No automatic block was applied"));

  it("first request records the network without alerting; a request from another IP alerts once to #product-eng only (never the owner alert webhook or email)", async () => {
    const { service, key, keyId } = await world({ PRODUCT_ENG_WEBHOOK_URL: "https://hooks.slack.com/services/product-eng" });
    service.setLuminal(() => completion(luminalUsage(100, 10)));
    assert.equal((await chat(service, key, "203.0.113.7")).status, 200);
    await service.settle();
    assert.equal(safetyWebhooks(service).length, 0, "first use only records the network");
    // Same network again: no alert.
    assert.equal((await chat(service, key, "203.0.113.7")).status, 200);
    await service.settle();
    assert.equal(safetyWebhooks(service).length, 0, "same network again: no alert");
    // Different network: one #product-eng post with Ash's mention and no owner alert webhook (deliver() skipped).
    assert.equal((await chat(service, key, "198.51.100.9")).status, 200);
    await service.settle();
    const hooks = safetyWebhooks(service);
    assert.equal(hooks.length, 1, "only the #product-eng Slack post");
    assert.equal(hooks.filter((call) => call.url === "https://alerts.test/hook").length, 0, "no owner alert webhook");
    const slack = hooks.find((call) => call.url === "https://hooks.slack.com/services/product-eng")!;
    assert.ok(slack);
    assert.match(String(slack.body.text), /^<@U0CM8BFKG85> dl key safety: new network/);
    assert.match(String(slack.body.text), /GitHub id 100/);
    assert.match(String(slack.body.text), /"hetzner-1"/);
    assert.match(String(slack.body.text), /dlk_/);
    assert.match(String(slack.body.text), /No automatic block was applied/);
    assert.doesNotMatch(JSON.stringify(slack.body), /abnormal burn/i);
    assert.doesNotMatch(JSON.stringify(slack.body), /203\.0\.113\.7|198\.51\.100\.9/, "never the raw IP");
    // `key` is `dlk_<github id>_<id>_<secret>` (or `dl_sk_<account>_<id>_<secret>`) and a base64url
    // secret can contain "_", so splitting on "_" and taking the last piece yields only the 1-4
    // characters after the final underscore; that fragment then matched the hint in the alert mask
    // (`…<last4>`) or a single letter in the body some of the time. Assert on the real secret — the
    // tail after the fixed prefix — as a plain string, never a RegExp.
    const prefix = key.split("_").slice(0, 3).join("_") + "_"; // dlk_<account>_<id>_
    const secret = key.slice(prefix.length);
    assert.equal(secret.length, 43, "the secret is the 43-char base64url tail");
    const body = JSON.stringify(slack.body);
    assert.equal(body.includes(secret), false, "never the secret");
    assert.equal(body.includes(key), false, "never the whole key");
    // The day is now used: another network change the same day does not alert again.
    assert.equal((await chat(service, key, "192.0.2.55")).status, 200);
    await service.settle();
    assert.equal(safetyWebhooks(service).length, 1, "one alert per key per UTC day");
    // The key's network is stored only as a keyed hash (not the IP), and the day dedupe row exists.
    const sql = (service.account(100) as any).ctx.storage.sql;
    const stored = sql.exec("SELECT net_hash FROM key_networks WHERE key_id = ?", keyId).toArray()[0] as { net_hash: string };
    assert.ok(stored, "the network was recorded");
    assert.match(stored.net_hash, /^[0-9a-f]{64}$/, "a keyed HMAC hex, never the IP");
    assert.equal(stored.net_hash.includes("192.0.2.55"), false);
    assert.equal(sql.exec("SELECT COUNT(*) AS n FROM key_safety_alerts WHERE alert_key LIKE ?", `key-alert:${keyId}:%`).toArray()[0]!.n, 1);
    // No burn table in the AccountObject any more (ENG-986 owns the burn alert).
    assert.equal(sql.exec("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'key_burn'").toArray()[0]!.n, 0);
    // No owner alert email was sent (ENG-883: internal alert to #product-eng only, same as ENG-1014).
    assert.equal(service.calls.emails.filter((mail) => /dl key safety|new network|No automatic block was applied/i.test(mail.raw)).length, 0);
  });

  it("only dlk_/dl_sk_ keys are checked: a harness key call from a new network never records a network or alerts", async () => {
    const { service } = await world({ PRODUCT_ENG_WEBHOOK_URL: "https://hooks.slack.com/services/product-eng" });
    service.setLuminal(() => completion(luminalUsage(100, 10)));
    // dl opencode mints a harness key (`dlh_`); its requests are not API-key traffic.
    const bob = await service.signIn({ id: 101, login: "bob" });
    const harness = await service.request("POST", "/v1/harness-keys", { token: bob.access_token, ip: "203.0.113.7", body: { harness: "opencode" } });
    assert.equal(harness.status, 201, await harness.clone().text());
    const { key } = (await harness.json()) as { key: string };
    assert.match(key, /^dlh_/);
    assert.equal((await chat(service, key, "203.0.113.7")).status, 200);
    assert.equal((await chat(service, key, "198.51.100.9")).status, 200);
    await service.settle();
    assert.equal(safetyWebhooks(service).length, 0, "harness keys never fire key-safety alerts");
    const sql = (service.account(101) as any).ctx.storage.sql;
    assert.equal(sql.exec("SELECT COUNT(*) AS n FROM key_networks").toArray()[0]!.n, 0, "no network row for a harness key");
  });

  it("a new UTC day re-arms the alert for the same key", async () => {
    const { service, key } = await world({ PRODUCT_ENG_WEBHOOK_URL: "https://hooks.slack.com/services/product-eng" });
    service.setLuminal(() => completion(luminalUsage(100, 10)));
    assert.equal((await chat(service, key, "203.0.113.7")).status, 200);
    assert.equal((await chat(service, key, "198.51.100.9")).status, 200);
    await service.settle();
    assert.equal(safetyWebhooks(service).length, 1);
    service.clock.now += DAY;
    assert.equal((await chat(service, key, "198.51.100.9")).status, 200);
    await service.settle();
    assert.equal(safetyWebhooks(service).length, 1, "same network on the next day: nothing new");
    assert.equal((await chat(service, key, "192.0.2.55")).status, 200);
    await service.settle();
    assert.equal(safetyWebhooks(service).length, 2, "new network on the next UTC day alerts again");
  });

  it("a network change on a settle emits one #product-eng post (no owner alert email/webhook), and revoking the key clears its state", async () => {
    const { service, key, keyId, alice } = await world({ PRODUCT_ENG_WEBHOOK_URL: "https://hooks.slack.com/services/product-eng" });
    service.setLuminal(() => completion(luminalUsage(100, 10)));
    assert.equal((await chat(service, key, "203.0.113.7")).status, 200);
    const response = await chat(service, key, "198.51.100.9");
    assert.equal(response.status, 200, await response.clone().text());
    const hooks = safetyWebhooks(service);
    assert.equal(hooks.filter((call) => call.url === "https://alerts.test/hook").length, 0, "no owner alert webhook for the settle");
    const slack = hooks.find((call) => call.url === "https://hooks.slack.com/services/product-eng")!;
    assert.ok(slack);
    assert.match(String(slack.body.text), /new network/i);
    assert.match(String(slack.body.text), /"hetzner-1"/);
    assert.match(String(slack.body.text), /8M|real tokens this week/);
    assert.equal(hooks.length, 1, "one #product-eng post for the alert");
    // Revoke the key: its key_networks and key_safety_alerts rows are gone.
    const sql = (service.account(100) as any).ctx.storage.sql;
    assert.equal((await service.request("DELETE", `/v1/keys/${keyId}`, { token: alice.access_token })).status, 200);
    assert.equal(sql.exec("SELECT COUNT(*) AS n FROM key_networks WHERE key_id = ?", keyId).toArray()[0]!.n, 0);
    assert.equal(sql.exec("SELECT COUNT(*) AS n FROM key_safety_alerts WHERE alert_key LIKE ?", `key-alert:${keyId}:%`).toArray()[0]!.n, 0);
  });

  it("posts to the product-eng alert webhook when PRODUCT_ENG_WEBHOOK_URL is unset", async () => {
    const { service, key } = await world({ SLACK_ALERT_WEBHOOK_URL: "https://hooks.slack.com/services/alerts" });
    service.setLuminal(() => completion(luminalUsage(100, 10)));
    assert.equal((await chat(service, key, "203.0.113.7")).status, 200);
    assert.equal((await chat(service, key, "198.51.100.9")).status, 200);
    await service.settle();
    const hooks = safetyWebhooks(service);
    assert.equal(hooks.filter((call) => call.url === "https://alerts.test/hook").length, 0, "no owner alert webhook");
    const slack = hooks.filter((call) => call.url === "https://hooks.slack.com/services/alerts");
    assert.equal(slack.length, 1, "falls back to SLACK_ALERT_WEBHOOK_URL (#product-eng)");
    assert.match(String(slack[0]!.body.text), /^<@U0CM8BFKG85> dl key safety: new network/);
  });

  it("no alert for repeated use on the same network", async () => {
    const { service, key } = await world({ PRODUCT_ENG_WEBHOOK_URL: "https://hooks.slack.com/services/product-eng" });
    service.setLuminal(() => completion(luminalUsage(100, 10)));
    for (let i = 0; i < 3; i++) {
      assert.equal((await chat(service, key, "203.0.113.7")).status, 200);
    }
    await service.settle();
    assert.equal(safetyWebhooks(service).length, 0);
  });

  it("ENG-1023: with keySafetyAlerts off (the default) a network change records state and claims the day row but posts nothing", async () => {
    const { service, key, keyId } = await world({ KEY_SAFETY_ALERTS: "off", PRODUCT_ENG_WEBHOOK_URL: "https://hooks.slack.com/services/product-eng" });
    service.setLuminal(() => completion(luminalUsage(100, 10)));
    assert.equal((await chat(service, key, "203.0.113.7")).status, 200);
    assert.equal((await chat(service, key, "198.51.100.9")).status, 200);
    await service.settle();
    assert.equal(safetyWebhooks(service).length, 0, "no #product-eng post while keySafetyAlerts is off");
    const sql = (service.account(100) as any).ctx.storage.sql;
    assert.equal(sql.exec("SELECT COUNT(*) AS n FROM key_safety_alerts WHERE alert_key LIKE ?", `key-alert:${keyId}:%`).toArray()[0]!.n, 1, "the day's dedupe row is still claimed");
    assert.equal(service.calls.emails.filter((mail) => /dl key safety|new network|No automatic block was applied/i.test(mail.raw)).length, 0, "still no owner email");
  });
});

describe("ENG-883 key-safety: AccountObject state directly", () => {
  it("verifyKey records the keyed network hash (never the IP) and clears it on revoke; settle with no flag emits nothing", async () => {
    const service = await createService({ OPEN_ADMISSION: "true", LUMINAL_API_KEY: "lum-test" });
    const admin = await adminCookie(service);
    const alice = await service.signIn({ id: 100, login: "alice" });
    await service.request("POST", "/admin/people/100/level", { headers: { cookie: admin }, body: { level: "full" } });
    const made = (await (await service.request("POST", "/v1/keys", { token: alice.access_token, body: { name: "box" } })).json()) as { id: string; key: string };
    const parsed = (await import("../src/account-object.js")).parseServerKey(made.key)!;
    const account = service.account(100);
    const sql = (account as any).ctx.storage.sql;
    const first = await account.verifyKey(parsed.id, parsed.secret, NOW, undefined, { netHash: "hash-one" });
    assert.equal(first?.networkChanged, undefined, "first use records, no change flag");
    assert.equal(sql.exec("SELECT net_hash FROM key_networks WHERE key_id = ?", parsed.id).toArray()[0]!.net_hash, "hash-one");
    const same = await account.verifyKey(parsed.id, parsed.secret, NOW + 1, undefined, { netHash: "hash-one" });
    assert.equal(same?.networkChanged, undefined);
    const changed = await account.verifyKey(parsed.id, parsed.secret, NOW + 2, undefined, { netHash: "hash-two" });
    assert.equal(changed?.networkChanged, true);
    assert.equal(sql.exec("SELECT net_hash FROM key_networks WHERE key_id = ?", parsed.id).toArray()[0]!.net_hash, "hash-two");
    // Without a netHash (older callers, e.g. unit tests) nothing changes.
    assert.equal((await account.verifyKey(parsed.id, parsed.secret, NOW + 3))?.networkChanged, undefined);
    // A plain settle with no network-change flag emits nothing for a key request.
    const limits = { weeklyTokens: 50_000_000, weeklyUsd: 2, deepseekWeeklyUsd: 8 };
    const reserved = await account.reserve({ pool: "deepseek", promptEstimate: 1_000, requestedMaxTokens: 100, limits, now: NOW + 4, provider: "luminal", model: MODEL, keyId: parsed.id });
    assert.equal(reserved.ok, true);
    const settled = await account.settle({
      reservationId: reserved.reservationId,
      charged: 254,
      costUsd: 0.001,
      rawTokens: 1_234,
      usage: { promptTokens: 1_200, completionTokens: 34, cachedTokens: 1_000, costUsd: undefined },
      limits,
      now: NOW + 4,
      record: { githubId: 100, isAdmin: false, at: NOW + 4, model: MODEL, status: "ok", latencyMs: 5, upstream: "luminal", ttfbMs: 40, ttftMs: 90 },
      credit: { chargeNothing: false, prices: { input: 0.035, cached: 0.006, output: 0.315 } },
    });
    assert.deepEqual(settled.alerts, [], "no key-safety alert for a normal request");
    // Revoke clears key_networks and the day dedupe rows.
    assert.equal(await account.revokeKey(parsed.id), true);
    assert.equal(sql.exec("SELECT COUNT(*) AS n FROM key_networks WHERE key_id = ?", parsed.id).toArray()[0]!.n, 0);
    assert.equal(sql.exec("SELECT COUNT(*) AS n FROM key_safety_alerts WHERE alert_key LIKE ?", `key-alert:${parsed.id}:%`).toArray()[0]!.n, 0);
  });

  it("a network change flag passed to settle produces one new-network alert, deduped the second time that day", async () => {
    const service = await createService({ OPEN_ADMISSION: "true", LUMINAL_API_KEY: "lum-test" });
    const admin = await adminCookie(service);
    const alice = await service.signIn({ id: 100, login: "alice" });
    await service.request("POST", "/admin/people/100/level", { headers: { cookie: admin }, body: { level: "full" } });
    const made = (await (await service.request("POST", "/v1/keys", { token: alice.access_token, body: { name: "box" } })).json()) as { id: string; key: string };
    const parsed = (await import("../src/account-object.js")).parseServerKey(made.key)!;
    const account = service.account(100);
    const limits = { weeklyTokens: 50_000_000, weeklyUsd: 2, deepseekWeeklyUsd: 8 };
    const settleOne = async (at: number, flag: boolean) => {
      const reserved = await account.reserve({ pool: "deepseek", promptEstimate: 1_000, requestedMaxTokens: 100, limits, now: at, provider: "luminal", model: MODEL, keyId: parsed.id });
      assert.equal(reserved.ok, true);
      return account.settle({
        reservationId: reserved.reservationId,
        charged: 100,
        costUsd: 0.001,
        usage: { promptTokens: 90, completionTokens: 10, cachedTokens: 0, costUsd: undefined },
        limits,
        now: at,
        ...(flag ? { keyNetworkChanged: true } : {}),
        record: { githubId: 100, isAdmin: false, at, model: MODEL, status: "ok", latencyMs: 5, upstream: "luminal", ttfbMs: 40, ttftMs: 90 },
        credit: { chargeNothing: false, prices: { input: 0.035, cached: 0.006, output: 0.315 } },
      });
    };
    const first = await settleOne(NOW, true);
    assert.equal(first.alerts?.length, 1);
    assert.match(first.alerts[0]!.subject, /new network/);
    assert.match(first.alerts[0]!.text, /GitHub id 100/);
    assert.match(first.alerts[0]!.text, /"box" \(dlk_…\)/);
    assert.doesNotMatch(first.alerts[0]!.text, /abnormal burn/i);
    const second = await settleOne(NOW + 60_000, true);
    assert.deepEqual(second.alerts, [], "second flag the same UTC day is deduped");
    const nextDay = await settleOne(NOW + DAY, true);
    assert.equal(nextDay.alerts?.length, 1, "next UTC day re-arms");
  });
});
