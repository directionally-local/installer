import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { FakeState, MODEL, adminSignIn, completion, createService, luminalUsage, type Service } from "./harness.js";
import { STOP_LOSS_HEADROOM_USD, STOP_LOSS_STOP_USD, STOP_LOSS_WEEKS } from "../src/deepseek-test.js";
import { weekStart } from "../src/week.js";

/**
 * ENG-514 slice 2: the global $400 stop-loss of the uncapped-DeepSeek test (Sina's option B: the
 * uncapped Plus/Max cohort's incremental spend per week — the spend past the account's normal
 * DeepSeek cap). On main none of this exists. The coordinator latches once, survives restarts and
 * Mondays, and fails safe to capped. Activation is explicit, at a Monday 00:00 UTC.
 */

const DAY = 86_400_000;
const KEYS = { OPENAI_API_KEY: "sk_test_dummy", LUMINAL_API_KEY: "sk_test_dummy" };
const NOW = Date.UTC(2026, 11, 2, 12); // a Wednesday
const MONDAY = weekStart(NOW);

function coordinator() {
  return make(new FakeState("deepseek-test"), {
    GROWTH_WEBHOOK_URL: "https://hooks.slack.com/services/growth",
    PRODUCT_ENG_WEBHOOK_URL: "https://hooks.slack.com/services/eng",
  });
}

/** The Durable Object loads after the harness's cloudflare:workers stub is registered. */
async function make(state: FakeState, env: Record<string, string> = {}) {
  const { StopLossObject } = await import("../src/stop-loss-object.js");
  return new StopLossObject(state as never, env as never);
}

const nextMonday = (now: number) => now + (8 - new Date(now).getUTCDay()) * DAY;

async function world(vars: Record<string, string> = {}) {
  const service = await createService({ OPEN_ADMISSION: "true", DL_ONLY: "false", PAID_PLANS: "true", ...KEYS, ...vars });
  const token = (await service.signIn({ id: 100, login: "alice" })).access_token;
  return { service, token };
}
const chat = (service: Service, token: string) => service.request("POST", "/v1/chat/completions", { token, body: { model: MODEL, messages: [{ role: "user", content: "hello" }] } });
async function subscribe(service: Service, tier: "plus" | "max" = "plus", githubId = 100): Promise<void> {
  await service.account(githubId).applySubscription({ subscriptionId: `sub_${githubId}`, state: "active", periodEnd: service.clock.now + 60 * DAY, eventAt: 1 });
  assert.equal(await service.account(githubId).setPlanTier(tier), true);
}
/** Activates the window at this clock's Monday 00:00 UTC. */
async function activate(service: Service): Promise<void> {
  await service.stopLoss().activate({ at: weekStart(service.clock.now), now: service.clock.now });
}

describe("ENG-514 stop-loss: activation, admission and the line", () => {
  it("admits nothing before the explicit Monday activation", async () => {
    const stop = await coordinator();
    assert.deepEqual(await stop.admit({ account: 1, plan: "plus", estimateUsd: 0.1, now: NOW }), { ok: false, reason: "inactive" });
    const activated = await stop.activate({ at: MONDAY, now: NOW });
    assert.equal(activated.activatedAt, MONDAY);
    assert.equal(activated.endsAt, MONDAY + STOP_LOSS_WEEKS * 7 * DAY);
    assert.equal((await stop.admit({ account: 1, plan: "plus", estimateUsd: 0.1, now: NOW })).ok, true);
  });

  it("refuses at settled + reserved >= headroom but does NOT latch; latches only at the settled stop", async () => {
    const stop = await coordinator();
    await stop.activate({ at: MONDAY, now: NOW });
    const a = await stop.admit({ account: 1, plan: "plus", estimateUsd: 0.5, now: NOW, stopUsd: 1, headroomUsd: 0.9 });
    const b = await stop.admit({ account: 2, plan: "plus", estimateUsd: 0.5, now: NOW, stopUsd: 1, headroomUsd: 0.9 });
    assert.equal(a.ok, true);
    assert.equal(b.ok, true);
    const refused = await stop.admit({ account: 3, plan: "plus", estimateUsd: 0.5, now: NOW, stopUsd: 1, headroomUsd: 0.9 });
    assert.deepEqual(refused, { ok: false, reason: "headroom" });
    let state = await stop.state(NOW);
    assert.equal(state.tripped, false, "reservations alone do not end the test");
    await stop.settle({ id: (a as { id: string }).id, incrementalUsd: 0.95, weekStart: weekStart(NOW), now: NOW, stopUsd: 1 });
    state = await stop.state(NOW);
    assert.equal(state.tripped, false, "settled below the stop still does not latch");
    await stop.settle({ id: (b as { id: string }).id, incrementalUsd: 0.1, weekStart: weekStart(NOW), now: NOW, stopUsd: 1 });
    state = await stop.state(NOW);
    assert.equal(state.settledUsd, 1.05);
    assert.equal(state.tripped, true);
  });

  it("settles one reservation once, even after its reservation expired", async () => {
    const stop = await coordinator();
    await stop.activate({ at: MONDAY, now: NOW });
    const admitted = await stop.admit({ account: 1, plan: "plus", estimateUsd: 0.2, now: NOW, stopUsd: 1 });
    const id = (admitted as { id: string }).id;
    const later = NOW + 16 * 60_000; // past the 15-minute TTL
    assert.deepEqual(await stop.settle({ id, incrementalUsd: 0.6, weekStart: weekStart(NOW), now: later, stopUsd: 1 }), { settled: true });
    assert.deepEqual(await stop.settle({ id, incrementalUsd: 0.6, weekStart: weekStart(NOW), now: later, stopUsd: 1 }), { settled: false });
    const state = await stop.state(later);
    assert.equal(state.settledUsd, 0.6);
    assert.equal(state.tripped, false);
  });
});

describe("ENG-514 stop-loss: the latch survives restarts and Mondays", () => {
  it("still refuses after a new object over the same storage", async () => {
    const state = new FakeState("deepseek-test");
    const first = await make(state);
    await first.activate({ at: MONDAY, now: NOW });
    const admitted = await first.admit({ account: 1, plan: "plus", estimateUsd: 0.5, now: NOW, stopUsd: 1 });
    await first.settle({ id: (admitted as { id: string }).id, incrementalUsd: 1.05, weekStart: weekStart(NOW), now: NOW, stopUsd: 1 });
    assert.equal((await first.state(NOW)).tripped, true);
    const second = await make(state);
    assert.deepEqual(await second.admit({ account: 1, plan: "plus", estimateUsd: 0, now: NOW }), { ok: false, reason: "tripped" });
  });

  it("still refuses on the next Monday, with the trip reason and time unchanged", async () => {
    const stop = await coordinator();
    await stop.activate({ at: MONDAY, now: NOW });
    const admitted = await stop.admit({ account: 1, plan: "plus", estimateUsd: 0.5, now: NOW, stopUsd: 1 });
    await stop.settle({ id: (admitted as { id: string }).id, incrementalUsd: 1.05, weekStart: weekStart(NOW), now: NOW, stopUsd: 1 });
    const before = await stop.state(NOW);
    const after = await stop.state(nextMonday(NOW));
    assert.equal(after.tripped, true);
    assert.equal(after.tripReason, before.tripReason);
    assert.equal(after.tripAt, before.tripAt);
  });
});

describe("ENG-514 stop-loss: rollback, end and their one line each", () => {
  it("rolls back and ends with no other request, posting once per event", async () => {
    const stop = await coordinator();
    await stop.activate({ at: MONDAY, now: NOW });
    const posted: string[] = [];
    const real = globalThis.fetch;
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      posted.push(String(init?.body));
      return new Response("ok");
    }) as typeof fetch;
    try {
      await stop.rollback({ reason: "manual test", now: NOW });
      await stop.rollback({ reason: "manual test", now: NOW + 1000 });
      assert.equal(posted.length, 2, "one post per webhook, once");
      const rolled = await stop.state(NOW);
      assert.equal(rolled.tripped, true);
      assert.equal(rolled.tripReason, "rollback");
      await stop.end(NOW + 2000);
      assert.equal(posted.length, 4, "the end posts its own line once per webhook");
      assert.ok(posted.every((body) => body.includes("ENG-514 stop-loss")));
    } finally {
      globalThis.fetch = real;
    }
  });

  it("ends itself at the 4-week mark without another request", async () => {
    const stop = await coordinator();
    const activated = await stop.activate({ at: MONDAY, now: NOW });
    const ended = await stop.admit({ account: 1, plan: "plus", estimateUsd: 0.1, now: activated.endsAt! });
    assert.deepEqual(ended, { ok: false, reason: "ended" });
    assert.equal((await stop.state(activated.endsAt!)).tripReason, "ended");
  });
});

describe("ENG-514 stop-loss: concurrency near the line (the bound)", () => {
  it("admits three $130 reservations before the $390 headroom and records their settled spend", async () => {
    // The bound, in real terms: overshoot <= (attempts in flight at the line) x (actual - estimate),
    // where the reservation's estimate is prompt + max output at list price. This run is the bound's
    // arithmetic, not a measurement of production traffic.
    const stop = await make(new FakeState("deepseek-test"));
    await stop.activate({ at: MONDAY, now: NOW });
    const ids: string[] = [];
    for (let index = 0; index < 4; index++) {
      const verdict = await stop.admit({ account: index + 1, plan: "plus", estimateUsd: 130, now: NOW, stopUsd: STOP_LOSS_STOP_USD, headroomUsd: STOP_LOSS_HEADROOM_USD });
      if (verdict.ok) ids.push(verdict.id);
      else assert.deepEqual(verdict, { ok: false, reason: "headroom" });
    }
    assert.equal(ids.length, 3, "the fourth sees 390 >= 390 and is refused");
    for (const id of ids) await stop.settle({ id, incrementalUsd: 150, weekStart: weekStart(NOW), now: NOW, stopUsd: STOP_LOSS_STOP_USD });
    const state = await stop.state(NOW);
    assert.ok(Math.abs(state.settledUsd - 450) < 1e-9, String(state.settledUsd));
    assert.equal(state.tripped, true, "settled past the stop latches");
  });
});

describe("ENG-514 stop-loss: the app serves capped when the coordinator says so", () => {
  it("the feature off never touches the coordinator", async () => {
    const { service, token } = await world();
    await subscribe(service);
    service.setLuminal(() => completion(luminalUsage(1_000, 100)));
    const response = await chat(service, token);
    assert.equal(response.status, 200, await response.clone().text());
    await service.settle();
    assert.equal(service.namespaces.STOPLOSS!.instances.size, 0);
  });

  it("before activation, serves capped", async () => {
    const { service, token } = await world({ DEEPSEEK_UNCAPPED_TEST: "true" });
    await subscribe(service);
    service.setLuminal(() => completion(luminalUsage(1_000, 100)));
    const served = await chat(service, token);
    assert.equal(served.status, 200, await served.clone().text());
    await service.settle();
    assert.equal((await service.account(100).planState(service.clock.now, [MODEL])).deepseekTestSpendUsd, 0);
  });

  it("coordinator unavailable: serves capped, never uncapped", async () => {
    const { service, token } = await world({ DEEPSEEK_UNCAPPED_TEST: "true" });
    await subscribe(service);
    await activate(service);
    service.namespaces.STOPLOSS!.getByName = () => {
      throw new Error("coordinator down");
    };
    service.setLuminal(() => completion(luminalUsage(1_000, 100)));
    const served = await chat(service, token);
    assert.equal(served.status, 200, await served.clone().text());
    await service.settle();
    assert.equal((await service.account(100).planState(service.clock.now, [MODEL])).deepseekTestSpendUsd, 0);
    // With the shadow meter used up, the same request is the normal 402.
    service.setLuminal(() => completion(luminalUsage(400_000_000, 2_000_000, 382_000_000)));
    const over = await chat(service, token);
    assert.equal(over.status, 200, await over.clone().text());
    await service.settle();
    const refused = await chat(service, token);
    assert.equal(refused.status, 402);
  });

  it("stale heartbeat with work in flight: serves capped", async () => {
    const { service, token } = await world({ DEEPSEEK_UNCAPPED_TEST: "true" });
    await subscribe(service);
    await activate(service);
    await service.stopLoss().admit({ account: 100, plan: "plus", estimateUsd: 1, now: service.clock.now });
    service.clock.now += 6 * 60_000;
    service.setLuminal(() => completion(luminalUsage(1_000, 100)));
    const served = await chat(service, token);
    assert.equal(served.status, 200, await served.clone().text());
    await service.settle();
    assert.equal((await service.account(100).planState(service.clock.now, [MODEL])).deepseekTestSpendUsd, 0);
  });

  it("a latched coordinator (manual rollback) serves the next request capped", async () => {
    const { service, token } = await world({ DEEPSEEK_UNCAPPED_TEST: "true" });
    await subscribe(service);
    await activate(service);
    await service.stopLoss().rollback({ reason: "manual test", now: service.clock.now });
    service.setLuminal(() => completion(luminalUsage(1_000, 100)));
    const served = await chat(service, token);
    assert.equal(served.status, 200, await served.clone().text());
    await service.settle();
    assert.equal((await service.account(100).planState(service.clock.now, [MODEL])).deepseekTestSpendUsd, 0);
  });
});

describe("ENG-514 stop-loss: the activation endpoint", () => {
  it("activates at the given Monday 00:00 UTC and refuses any other instant", async () => {
    const { service } = await world();
    const cookie = await adminSignIn(service.request);
    const midweek = await service.request("POST", "/admin/deepseek-test/activate", { body: { monday: new Date(NOW).toISOString() }, headers: { cookie } });
    assert.equal(midweek.status, 400, await midweek.clone().text());
    const monday = new Date(MONDAY).toISOString();
    const ok = await service.request("POST", "/admin/deepseek-test/activate", { body: { monday }, headers: { cookie } });
    assert.equal(ok.status, 200, await ok.clone().text());
    const body = (await ok.json()) as { coordinator: { activatedAt: number; endsAt: number } };
    assert.equal(body.coordinator.activatedAt, MONDAY);
    assert.equal(body.coordinator.endsAt, MONDAY + STOP_LOSS_WEEKS * 7 * DAY);
  });
});

describe("ENG-514 stop-loss: the admin report", () => {
  it("answers with the coordinator state and the ledger view (the day rows use a non-reserved alias)", async () => {
    const { service } = await world();
    const cookie = await adminSignIn(service.request);
    const response = await service.request("GET", "/admin/deepseek-test", { headers: { cookie } });
    assert.equal(response.status, 200, await response.clone().text());
    const body = (await response.json()) as Record<string, any>;
    assert.equal(body.coordinator.tripped, false);
    assert.equal(body.coordinator.activatedAt, null);
    assert.ok(body.report);
    assert.deepEqual(body.report.allPlans, { actualUsd: 0, attempts: 0 });
  });
});

describe("ENG-514 stop-loss: the #product-eng webhook falls back to SLACK_ALERT_WEBHOOK_URL", () => {
  it("posts to growth and the routing-safety webhook when PRODUCT_ENG_WEBHOOK_URL is unset", async () => {
    const stop = await make(new FakeState("deepseek-test"), { GROWTH_WEBHOOK_URL: "https://hooks.slack.com/services/growth", SLACK_ALERT_WEBHOOK_URL: "https://hooks.slack.com/services/eng" });
    await stop.activate({ at: MONDAY, now: NOW });
    const urls: string[] = [];
    const real = globalThis.fetch;
    globalThis.fetch = (async (url: string) => {
      urls.push(String(url));
      return new Response("ok");
    }) as typeof fetch;
    try {
      await stop.rollback({ reason: "fallback test", now: NOW });
      assert.deepEqual(urls, ["https://hooks.slack.com/services/growth", "https://hooks.slack.com/services/eng"]);
    } finally {
      globalThis.fetch = real;
    }
  });

  it("prefers PRODUCT_ENG_WEBHOOK_URL when it is set", async () => {
    const stop = await make(new FakeState("deepseek-test"), {
      GROWTH_WEBHOOK_URL: "https://hooks.slack.com/services/growth",
      PRODUCT_ENG_WEBHOOK_URL: "https://hooks.slack.com/services/product",
      SLACK_ALERT_WEBHOOK_URL: "https://hooks.slack.com/services/eng",
    });
    await stop.activate({ at: MONDAY, now: NOW });
    const urls: string[] = [];
    const real = globalThis.fetch;
    globalThis.fetch = (async (url: string) => {
      urls.push(String(url));
      return new Response("ok");
    }) as typeof fetch;
    try {
      await stop.rollback({ reason: "preference test", now: NOW });
      assert.deepEqual(urls, ["https://hooks.slack.com/services/growth", "https://hooks.slack.com/services/product"]);
    } finally {
      globalThis.fetch = real;
    }
  });
});
