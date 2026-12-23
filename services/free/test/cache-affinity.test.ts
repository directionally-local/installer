import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { completion, createService, luminalUsage, MODEL, type Service } from "./harness.js";
import { readFreeConfig } from "../src/config.js";
import { modelById } from "../src/models.js";
import { measureKey, type SpeedMeasure } from "../src/provider-store.js";
import type { ProviderSpend } from "../src/providers.js";
import { conversationKeyFor, conversationPrefixText } from "../src/conversation-affinity.js";
import {
  tieredSpeedRules,
  tierOrder,
  tierStateKey,
  type SpeedTier,
  type TieredProviderState,
  type TieredRoutingView,
} from "../src/tiered-speed-routing.js";
import { adminCookie } from "./admin-web.js";

/**
 * ENG-815 cache-aware routing: conversation affinity (account + model + prompt prefix stays on
 * the provider that last served it), the tier switch-speed margin (default 25%), failover
 * returns home, and /admin/providers cache-hit and conversation-switch views.
 */

const { routeServing } = await import("../src/app.js");

const DEEPSEEK = "deepseek/deepseek-v4.1-flash-1214";
const BASE_ENV = { OPENROUTER_API_KEY: "k", GITHUB_CLIENT_ID: "c", GITHUB_CLIENT_SECRET: "s", TOKEN_SIGNING_KEY: "x".repeat(32), LUMINAL_API_KEY: "lum-test" };
const ALL_ON = {
  OPENRELAY_API_KEY: "or-test",
  OPENRELAY_STATUS: "on",
  OPENRELAY_MODELS: MODEL,
  DEEPINFRA_API_KEY: "di-test",
  DEEPINFRA_STATUS: "on",
  DEEPINFRA_MODELS: MODEL,
  RELACE_API_KEY: "re-test",
  RELACE_STATUS: "on",
  RELACE_MODELS: MODEL,
  RELACE_CREDIT_USD: "50",
  RELACE_WEEKLY_CREDIT_USD: "50",
  INFERACT_API_KEY: "in-test",
  INFERACT_STATUS: "on",
  INFERACT_MODELS: MODEL,
  INFERACT_CREDIT_USD: "100",
  INFERACT_WEEKLY_CREDIT_USD: "100",
  FIREWORKS_API_KEY: "fw-test",
};
const PAID_ENV = { OPEN_ADMISSION: "true", DL_ONLY: "false", PAID_PLANS: "true", TIERED_SPEED_ROUTING: "true", ...ALL_ON, LUMINAL_CREDIT_USD: "0" };
const deepseek = modelById(MODEL)!;
const NO_SPEND: ProviderSpend = { usedUsd: {}, weekUsd: {} };
const DAY = 86_400_000;

function speed(tps: number): SpeedMeasure {
  return { tokensPerSecond: tps, ttftMs: 200, sampleCount: 12, source: "traffic", measuredAt: 1_760_000_000_000, windowMs: 2_700_000 };
}

function measuresOf(entries: Record<string, number>): Record<string, SpeedMeasure> {
  const out: Record<string, SpeedMeasure> = {};
  for (const [provider, tps] of Object.entries(entries)) out[measureKey(MODEL, provider, "luminal")] = speed(tps);
  return out;
}

function statesOf(tier: SpeedTier, entries: Record<string, { below: boolean; streak?: number }>): Record<string, TieredProviderState> {
  const out: Record<string, TieredProviderState> = {};
  for (const [provider, state] of Object.entries(entries)) out[tierStateKey(MODEL, tier, provider)] = { below: state.below, streak: state.streak ?? 0 };
  return out;
}

describe("Cache-aware routing: conversation key", () => {
  it("hashes account + model + stable prompt prefix; later turns do not change the key", async () => {
    const opening = [{ role: "system", content: "You are a coding agent." }, { role: "user", content: "fix the failing test" }];
    const turn1 = { model: MODEL, messages: [...opening] };
    const turn2 = { model: MODEL, messages: [...opening, { role: "assistant", content: "ok" }, { role: "user", content: "now run it" }] };
    const k1 = await conversationKeyFor(100, MODEL, turn1);
    const k2 = await conversationKeyFor(100, MODEL, turn2);
    assert.ok(k1 && k1.length === 64);
    assert.equal(k1, k2);
    // Different account, model or opening prompt: a different conversation.
    assert.notEqual(k1, await conversationKeyFor(101, MODEL, turn1));
    assert.notEqual(k1, await conversationKeyFor(100, "other-model", turn1));
    const other = { model: MODEL, messages: [{ role: "user", content: "a different task" }] };
    assert.notEqual(k1, await conversationKeyFor(100, MODEL, other));
    // A non-positive account or a body with no messages has no conversation key.
    assert.equal(await conversationKeyFor(0, MODEL, turn1), undefined);
    assert.equal(await conversationKeyFor(100, MODEL, { model: MODEL }), undefined);
    assert.equal(conversationPrefixText({ model: MODEL }), undefined);
  });
});

describe("Cache-aware routing: switch margin and affinity in tierOrder", () => {
  const baseRules = tieredSpeedRules(readFreeConfig(BASE_ENV));
  assert.equal(baseRules.switchSpeedMarginPercent, 25);
  const rules = { ...baseRules, priority: { internal: [], paid: [], free: [] } };
  const ready = ["inferact", "relace"] as const;

  it("keeps the incumbent first choice unless a challenger is at least 25% faster", () => {
    const states = statesOf("paid", { inferact: { below: false }, relace: { below: false } });
    const held = tierOrder({ modelId: MODEL, ownProvider: "luminal", tier: "paid", rules, ready, measures: measuresOf({ inferact: 350, relace: 420 }), states, incumbent: "inferact" });
    assert.equal(held.first, "inferact");
    assert.deepEqual(held.backups, ["relace"]);
    const switched = tierOrder({ modelId: MODEL, ownProvider: "luminal", tier: "paid", rules, ready, measures: measuresOf({ inferact: 350, relace: 440 }), states, incumbent: "inferact" });
    assert.equal(switched.first, "relace");
    assert.deepEqual(switched.backups, ["inferact"]);
    // The incumbent no longer qualifies (flagged below floor): the challenger takes over at once.
    const dropped = tierOrder({
      modelId: MODEL,
      ownProvider: "luminal",
      tier: "paid",
      rules,
      ready,
      measures: measuresOf({ inferact: 350, relace: 360 }),
      states: statesOf("paid", { inferact: { below: true }, relace: { below: false } }),
      incumbent: "inferact",
    });
    assert.equal(dropped.first, "relace");
  });

  it("a conversation's provider stays first while ready and not below floor, even when a better rank exists", () => {
    const states = statesOf("paid", { inferact: { below: false }, relace: { below: false } });
    // Relace is much faster, but the conversation's home is Inferact: it stays there.
    const pinned = tierOrder({ modelId: MODEL, ownProvider: "luminal", tier: "paid", rules, ready, measures: measuresOf({ inferact: 350, relace: 700 }), states, affinity: "inferact" });
    assert.equal(pinned.first, "inferact");
    assert.deepEqual(pinned.qualifying, ["inferact", "relace"]);
    assert.deepEqual(pinned.backups, ["relace"]);
    // Below the floor: affinity does not hold it.
    const moved = tierOrder({
      modelId: MODEL,
      ownProvider: "luminal",
      tier: "paid",
      rules,
      ready,
      measures: measuresOf({ inferact: 350, relace: 700 }),
      states: statesOf("paid", { inferact: { below: true }, relace: { below: false } }),
      affinity: "inferact",
    });
    assert.equal(moved.first, "relace");
    // An unmeasured home that is not flagged below still holds the conversation.
    const unmeasured = tierOrder({ modelId: MODEL, ownProvider: "luminal", tier: "paid", rules, ready, measures: measuresOf({ relace: 700 }), states, affinity: "inferact" });
    assert.equal(unmeasured.first, "inferact");
  });
});

// ─── Integration through the service ─────────────────────────────────────────

function dbOf(service: Service): DatabaseSync {
  service.directory();
  return (service.namespaces.DIRECTORY!.instances.get("directory")!.state as unknown as { db: DatabaseSync }).db;
}

function setProbes(service: Service, entries: Record<string, number>): void {
  const db = dbOf(service);
  db.prepare("DELETE FROM provider_probes").run();
  const insert = db.prepare("INSERT INTO provider_probes (at, provider, model, ok, ttft_ms, tokens_per_second, completion_tokens, cost_usd, error) VALUES (?, ?, ?, ?, ?, ?, ?, 0, NULL)");
  for (const [provider, tps] of Object.entries(entries)) for (let i = 0; i < 3; i++) insert.run(service.clock.now - i * 60_000, provider, MODEL, 1, 200, tps, 50);
}

let ips = 0;
const chat = async (service: Service, githubId: number, login: string, content: string) => {
  const token = (await service.signIn({ id: githubId, login })).access_token;
  return service.request("POST", "/v1/chat/completions", { token, ip: `10.95.${Math.floor(++ips / 250) % 250}.${ips % 250}`, body: { model: MODEL, messages: [{ role: "user", content }] } });
};

function lastUpstream(service: Service): string {
  return (dbOf(service).prepare("SELECT upstream FROM requests ORDER BY id DESC LIMIT 1").get() as Record<string, any>).upstream;
}

function orderRow(service: Service, tier: string): Record<string, any> {
  return dbOf(service).prepare("SELECT first_choice, backups, evaluated_at FROM tier_speed_order WHERE model = ? AND tier = ?").get(MODEL, tier) as Record<string, any>;
}

const advance = (service: Service) => {
  service.clock.now += 300_000 + 1_000;
};

async function world(vars: Record<string, string> = {}): Promise<{ service: Service; admin: string }> {
  const service = await createService({ ...PAID_ENV, ...vars });
  const admin = await adminCookie(service);
  await service.account(100).applySubscription({ subscriptionId: "sub_100", state: "active", periodEnd: service.clock.now + 60 * DAY, eventAt: 1 });
  assert.equal(await service.account(100).setPlanTier("plus"), true);
  return { service, admin };
}

describe("Cache-aware routing: conversation affinity and margin (integration)", () => {
  it("keeps a conversation on its provider; margin holds the first choice; floor moves it and logs the switch", async () => {
    const { service, admin } = await world({ TIER_PRIORITY_PAID: "none" });
    setProbes(service, { inferact: 395, relace: 260 });
    assert.equal((await chat(service, 100, "alice", "conversation alpha")).status, 200);
    assert.equal(lastUpstream(service), "inferact");
    const rowsAfterFirst = (dbOf(service).prepare("SELECT provider FROM conversation_provider").all() as Array<{ provider: string }>);
    assert.equal(rowsAfterFirst.length, 1);
    assert.equal(rowsAfterFirst[0]!.provider, "inferact");

    // Relace 430 is faster than Inferact 395 but under the 25% margin (493.75): the tier first
    // choice stays Inferact and a new conversation is served by Inferact too.
    advance(service);
    setProbes(service, { inferact: 395, relace: 430 });
    assert.equal((await chat(service, 100, "alice", "conversation beta")).status, 200);
    assert.equal(lastUpstream(service), "inferact");
    assert.equal(orderRow(service, "paid").first_choice, "inferact");

    // Relace 520 clears the margin (>= 493.75): the tier first choice moves, new conversations get
    // Relace, and conversation alpha stays on Inferact (a better rank alone never moves it).
    advance(service);
    setProbes(service, { inferact: 395, relace: 520 });
    assert.equal((await chat(service, 100, "alice", "conversation gamma")).status, 200);
    assert.equal(orderRow(service, "paid").first_choice, "relace");
    assert.equal(lastUpstream(service), "relace");
    assert.equal((await chat(service, 100, "alice", "conversation alpha")).status, 200);
    assert.equal(lastUpstream(service), "inferact");

    // Inferact drops below its floor twice: the alpha conversation moves to Relace (reason floor).
    advance(service);
    setProbes(service, { inferact: 100, relace: 520 });
    assert.equal((await chat(service, 100, "alice", "conversation alpha")).status, 200);
    assert.equal(lastUpstream(service), "inferact");
    advance(service);
    assert.equal((await chat(service, 100, "alice", "conversation alpha")).status, 200);
    assert.equal(lastUpstream(service), "relace");

    const switches = dbOf(service).prepare("SELECT from_provider, to_provider, reason, tier FROM conversation_switches ORDER BY id").all() as Array<Record<string, any>>;
    assert.deepEqual(switches.map((row) => ({ from: row.from_provider, to: row.to_provider, reason: row.reason, tier: row.tier })), [{ from: "inferact", to: "relace", reason: "floor", tier: "paid" }]);

    // /admin/providers exposes the switch counts by reason and the per-tier cache hit rate.
    const view = (await (await service.request("GET", "/v1/admin/providers", { headers: { cookie: admin } })).json()) as {
      routing: {
        tiered: {
          rules: { switchSpeedMarginPercent: number };
          cacheHitRate: { model: string; tiers: Array<{ tier: string; providers: Array<{ provider: string; requests: number; cacheHitRate: number | null }> }> };
          conversationSwitches: {
            total: number;
            moved: number;
            homeKept: number;
            byReason: { cooldown: number; not_ready: number; floor: number; rank: number };
            byTier: { paid: { cooldown: number; not_ready: number; floor: number; rank: number } };
            byTransition: Array<{ tier: string; reason: string; fromProvider: string; toProvider: string; count: number }>;
          };
        };
      };
    };
    const tiered = view.routing.tiered;
    assert.equal(tiered.rules.switchSpeedMarginPercent, 25);
    assert.equal(tiered.conversationSwitches.total, 1);
    assert.equal(tiered.conversationSwitches.moved, 1);
    assert.equal(tiered.conversationSwitches.homeKept, 0);
    assert.deepEqual(tiered.conversationSwitches.byReason, { cooldown: 0, not_ready: 0, floor: 1, rank: 0 });
    assert.equal(tiered.conversationSwitches.byTier.paid.floor, 1);
    assert.deepEqual(tiered.conversationSwitches.byTransition, [{ tier: "paid", reason: "floor", fromProvider: "inferact", toProvider: "relace", count: 1 }]);
    assert.equal(tiered.cacheHitRate.model, MODEL);
    const paidTier = tiered.cacheHitRate.tiers.find((entry) => entry.tier === "paid")!;
    const inferactRow = paidTier.providers.find((entry) => entry.provider === "inferact");
    assert.ok(inferactRow && inferactRow.requests > 0);
    assert.equal(typeof inferactRow.cacheHitRate === "number" || inferactRow.cacheHitRate === null, true);
  });

  it("never 500s chat or the Anthropic route when the Directory instance has no conversationProvider yet (just after a deploy)", async () => {
    const { service } = await world();
    setProbes(service, { inferact: 395, relace: 260 });
    const object = service.directory() as unknown as { conversationProvider?: unknown };
    const saved = object.conversationProvider;
    const before = service.clock.now;
    object.conversationProvider = () => {
      throw new Error('The Durable Object does not implement the method "conversationProvider".');
    };
    try {
      const response = await chat(service, 100, "alice", "conversation during deploy skew");
      assert.equal(response.status, 200, await response.clone().text());
      assert.equal(lastUpstream(service), "inferact");
      // `{ key }` with no home is the same routing as a new conversation, and the successful
      // serve still records the provider so affinity resumes once the Directory is on new code.
      const recorded = dbOf(service).prepare("SELECT provider FROM conversation_provider").all() as Array<{ provider: string }>;
      assert.deepEqual(recorded.map((row) => row.provider), ["inferact"]);
      // The anthropic route goes through the same chat path: it stays a 200 too.
      const access = (await service.signIn({ id: 100, login: "alice" })).access_token;
      const minted = await service.request("POST", "/v1/harness-keys", { token: access, body: { harness: "claude-code" } });
      assert.equal(minted.status, 201, await minted.clone().text());
      const { key } = (await minted.json()) as { key: string };
      const anthropic = await service.request("POST", "/anthropic/v1/messages", {
        token: key,
        ip: `10.96.${++ips % 250}.1`,
        headers: { "anthropic-version": "2023-06-01" },
        body: { model: "claude-sonnet-4-5", max_tokens: 20, messages: [{ role: "user", content: "conversation during deploy skew" }] },
      });
      assert.equal(anthropic.status, 200, await anthropic.clone().text());
    } finally {
      if (saved === undefined) delete object.conversationProvider;
      else object.conversationProvider = saved;
    }
    assert.equal(service.clock.now >= before, true);
  });

  it("failover does not overwrite the conversation's provider; the next request returns home", async () => {
    const service = await createService(PAID_ENV);
    const directory = service.directory();
    const key = "a".repeat(64);
    const record = (provider: string, allowMove: boolean, reason: "cooldown" | "not_ready" | "floor" | "rank" = "not_ready") => ({
      githubId: 100,
      isAdmin: false,
      at: service.clock.now,
      model: MODEL,
      promptTokens: 100,
      completionTokens: 10,
      cachedTokens: 0,
      chargedTokens: 110,
      costUsd: 0.001,
      status: "ok",
      latencyMs: 100,
      upstream: provider as never,
      speedTier: "paid" as const,
      conversation: { key, model: MODEL, tier: "paid", provider, allowMove, reason },
    });
    await directory.recordRequest(record("inferact", true));
    assert.deepEqual(await directory.conversationProvider(key), { provider: "inferact", tier: "paid" });
    // A failover to Relace (allowMove false, not a cooldown event) leaves the home on Inferact and logs nothing.
    await directory.recordRequest(record("relace", false, "not_ready"));
    assert.deepEqual(await directory.conversationProvider(key), { provider: "inferact", tier: "paid" });
    assert.equal((dbOf(service).prepare("SELECT COUNT(*) AS n FROM conversation_switches").get() as { n: number }).n, 0);
    // A cooldown substitution (allowMove false, reason cooldown) serves Relace for that request:
    // home stays Inferact, and the cooldown event is logged once for the request timestamp.
    await directory.recordRequest(record("relace", false, "cooldown"));
    await directory.recordRequest(record("relace", false, "cooldown"));
    assert.deepEqual(await directory.conversationProvider(key), { provider: "inferact", tier: "paid" });
    const cooldownRows = dbOf(service).prepare("SELECT from_provider, to_provider, reason FROM conversation_switches").all() as Array<Record<string, any>>;
    assert.equal(cooldownRows.length, 1);
    assert.deepEqual({ ...cooldownRows[0] }, { from_provider: "inferact", to_provider: "relace", reason: "cooldown" });
    // A home genuinely not ready (allowMove true) updates it and logs one move.
    await directory.recordRequest(record("relace", true, "not_ready"));
    assert.deepEqual(await directory.conversationProvider(key), { provider: "relace", tier: "paid" });
    const switches = dbOf(service).prepare("SELECT from_provider, to_provider, reason FROM conversation_switches ORDER BY id").all() as Array<Record<string, any>>;
    assert.deepEqual(switches.map((row) => ({ from: row.from_provider, to: row.to_provider, reason: row.reason })), [
      { from: "inferact", to: "relace", reason: "cooldown" },
      { from: "inferact", to: "relace", reason: "not_ready" },
    ]);
  });

  it("a cooldown substitution serves the backup for that request only; home stays and the next request returns to it", async () => {
    const { service, admin } = await world({ TIER_PRIORITY_PAID: "none" });
    setProbes(service, { inferact: 395, relace: 260 });
    // Conversation alpha is served by Inferact, its home provider.
    assert.equal((await chat(service, 100, "alice", "conversation alpha")).status, 200);
    assert.equal(lastUpstream(service), "inferact");
    const db = dbOf(service);
    const home = (db.prepare("SELECT provider FROM conversation_provider").get() as { provider: string }).provider;
    assert.equal(home, "inferact");
    // Put the home provider (inferact) in error cooldown for a few minutes, as coolDownProvider does.
    service.directory();
    const directory = service.directory() as unknown as { coolDownProvider?: (provider: string, until: number, model?: string) => Promise<void> };
    assert.equal(typeof directory.coolDownProvider, "function");
    await directory.coolDownProvider!("inferact", service.clock.now + 120_000);
    // Next request in the same conversation: Inferact is cooled, so the backup serves it, and the
    // conversation's home stays Inferact (reason cooldown, allowMove false).
    assert.equal((await chat(service, 100, "alice", "conversation alpha")).status, 200);
    assert.equal(lastUpstream(service), "relace");
    assert.equal((db.prepare("SELECT provider FROM conversation_provider").get() as { provider: string }).provider, "inferact");
    const events = db.prepare("SELECT from_provider, to_provider, reason FROM conversation_switches").all() as Array<Record<string, any>>;
    assert.deepEqual(events.map((row) => ({ ...row })), [{ from_provider: "inferact", to_provider: "relace", reason: "cooldown" }]);
    // The cooldown ends: the conversation goes back to its home provider.
    service.clock.now += 180_000;
    setProbes(service, { inferact: 395, relace: 260 });
    assert.equal((await chat(service, 100, "alice", "conversation alpha")).status, 200);
    assert.equal(lastUpstream(service), "inferact");
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM conversation_switches").get() as { n: number }).n, 1);
    // /admin/providers splits the cooldown event from real home moves.
    const view = (await (await service.request("GET", "/v1/admin/providers", { headers: { cookie: admin } })).json()) as {
      routing: { tiered: { conversationSwitches: { total: number; moved: number; homeKept: number; byReason: Record<string, number> } } };
    };
    const counters = view.routing.tiered.conversationSwitches;
    assert.equal(counters.total, 1);
    assert.equal(counters.moved, 0);
    assert.equal(counters.homeKept, 1);
    assert.equal(counters.byReason.cooldown, 1);
  });

  it("a new conversation served by a failover or cooldown substitution stores no home", async () => {
    const service = await createService(PAID_ENV);
    const directory = service.directory();
    const key = "b".repeat(64);
    const record = (provider: string, allowMove: boolean, reason: "cooldown" | "not_ready") => ({
      githubId: 100,
      isAdmin: false,
      at: service.clock.now,
      model: MODEL,
      promptTokens: 100,
      completionTokens: 10,
      cachedTokens: 0,
      chargedTokens: 110,
      costUsd: 0.001,
      status: "ok",
      latencyMs: 100,
      upstream: provider as never,
      speedTier: "paid" as const,
      conversation: { key, model: MODEL, tier: "paid", provider, allowMove, reason },
    });
    // A new conversation served by a failover (allowMove false, not_ready) stores no home.
    await directory.recordRequest(record("relace", false, "not_ready"));
    assert.equal(await directory.conversationProvider(key), undefined);
    // A new conversation served by a cooldown substitution stores no home and logs no switch.
    await directory.recordRequest(record("relace", false, "cooldown"));
    assert.equal(await directory.conversationProvider(key), undefined);
    assert.equal((dbOf(service).prepare("SELECT COUNT(*) AS n FROM conversation_switches").get() as { n: number }).n, 0);
    // A later normal serve (allowMove true) sets the home.
    await directory.recordRequest(record("inferact", true, "not_ready"));
    assert.deepEqual(await directory.conversationProvider(key), { provider: "inferact", tier: "paid" });
  });

  it("a new conversation served by a failover is not pinned; the next request routes to the tier first choice", async () => {
    const { service } = await world({ TIER_PRIORITY_PAID: "none" });
    setProbes(service, { inferact: 395, relace: 260 });
    service.setInferact(() => Response.json({ error: { type: "api_error" } }, { status: 503 }));
    const first = await chat(service, 100, "alice", "conversation failover");
    assert.equal(first.status, 200, await first.clone().text());
    assert.equal(lastUpstream(service), "relace");
    assert.equal((dbOf(service).prepare("SELECT COUNT(*) AS n FROM conversation_provider").get() as { n: number }).n, 0);
    // Inferact recovers: the same conversation routes to the tier first choice again and sets home.
    service.setInferact(() => completion(luminalUsage(100, 10)));
    const second = await chat(service, 100, "alice", "conversation failover");
    assert.equal(second.status, 200, await second.clone().text());
    assert.equal(lastUpstream(service), "inferact");
    const rows = dbOf(service).prepare("SELECT provider FROM conversation_provider").all() as Array<{ provider: string }>;
    assert.deepEqual(rows.map((row) => row.provider), ["inferact"]);
  });

  it("a new conversation served by a cooldown substitution stores no home", async () => {
    const { service } = await world({ TIER_PRIORITY_PAID: "none" });
    setProbes(service, { inferact: 395, relace: 260 });
    const directory = service.directory() as unknown as { coolDownProvider?: (provider: string, until: number, model?: string) => Promise<void> };
    await directory.coolDownProvider!("inferact", service.clock.now + 120_000);
    const first = await chat(service, 100, "alice", "conversation new during cooldown");
    assert.equal(first.status, 200, await first.clone().text());
    assert.equal(lastUpstream(service), "relace");
    assert.equal((dbOf(service).prepare("SELECT COUNT(*) AS n FROM conversation_provider").get() as { n: number }).n, 0);
    // The cooldown ends: the same conversation routes to the tier first choice and sets home.
    service.clock.now += 180_000;
    setProbes(service, { inferact: 395, relace: 260 });
    const second = await chat(service, 100, "alice", "conversation new during cooldown");
    assert.equal(second.status, 200, await second.clone().text());
    assert.equal(lastUpstream(service), "inferact");
    const rows = dbOf(service).prepare("SELECT provider FROM conversation_provider").all() as Array<{ provider: string }>;
    assert.deepEqual(rows.map((row) => row.provider), ["inferact"]);
  });

  it("routeServing prefers the conversation's provider while it qualifies", () => {
    const config = readFreeConfig({ ...BASE_ENV, ...PAID_ENV });
    const view: TieredRoutingView = {
      measures: measuresOf({ inferact: 395, relace: 260, deepinfra: 140, openrelay: 75 }),
      states: statesOf("paid", { inferact: { below: false }, relace: { below: false }, deepinfra: { below: true }, openrelay: { below: true } }),
      orders: { [`${MODEL}|paid`]: { firstChoice: "inferact", backups: ["relace"] } },
    };
    const gate = { creditUsedUsd: 0, openaiCreditUsedUsd: 0, providerSpend: NO_SPEND, tiered: view };
    // Relace is the stored first choice? Here Inferact is stored first; hand a conversation home
    // of Relace: the conversation stays on Relace while Relace qualifies.
    const served = routeServing(deepseek, gate, config, 100, false, undefined, false, undefined, "paid", "relace")!;
    assert.equal(served.provider, "relace");
    // A conversation whose home has no ready upstream follows the tier order.
    const notReady = routeServing(deepseek, gate, readFreeConfig({ ...BASE_ENV, ...PAID_ENV, RELACE_STATUS: "paused" }), 100, false, undefined, false, undefined, "paid", "relace")!;
    assert.equal(notReady.provider, "inferact");
  });
});
