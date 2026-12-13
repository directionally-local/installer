import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { FakeState, MODEL, completion, createService, luminalUsage, type Service } from "./harness.js";
import { STOP_LOSS_HEADROOM_USD, STOP_LOSS_STOP_USD, STOP_LOSS_WEEKS } from "../src/deepseek-test.js";
import { weekStart } from "../src/week.js";

/**
 * ENG-514 slice 2: the global $400 stop-loss of the uncapped-DeepSeek test (Sina's option B: the
 * uncapped Plus/Max cohort's incremental spend, actual - shadow, per week). On main none of this
 * exists. The coordinator latches once, survives restarts and Mondays, and fails safe to capped.
 */

const DAY = 86_400_000;
const KEYS = { OPENAI_API_KEY: "sk_test_dummy", LUMINAL_API_KEY: "sk_test_dummy" };
const NOW = Date.UTC(2026, 11, 2, 12); // a Wednesday

type Coordinator = Awaited<ReturnType<typeof make>>;

/** The Durable Object loads after the harness's cloudflare:workers stub is registered. */
async function make(state: FakeState, env: Record<string, string> = {}) {
  const { StopLossObject } = await import("../src/stop-loss-object.js");
  return new StopLossObject(state as never, env as never);
}
const coordinator = () =>
  make(new FakeState("deepseek-test"), {
    GROWTH_WEBHOOK_URL: "https://hooks.slack.com/services/growth",
    PRODUCT_ENG_WEBHOOK_URL: "https://hooks.slack.com/services/eng",
  });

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

describe("ENG-514 stop-loss: admission and the line", () => {
  it("stops admitting at settled + reserved >= headroom and latches", async () => {
    // On main the coordinator does not exist; any admission is impossible.
    const stop = await coordinator();
    const first = await stop.admit({ account: 1, plan: "plus", estimateUsd: 0.5, now: NOW, stopUsd: 1, headroomUsd: 0.9 });
    const second = await stop.admit({ account: 2, plan: "plus", estimateUsd: 0.5, now: NOW, stopUsd: 1, headroomUsd: 0.9 });
    assert.equal(first.ok, true);
    assert.equal(second.ok, true);
    const refused = await stop.admit({ account: 3, plan: "plus", estimateUsd: 0.5, now: NOW, stopUsd: 1, headroomUsd: 0.9 });
    assert.deepEqual(refused, { ok: false, reason: "tripped" });
    const state = await stop.state(NOW);
    assert.equal(state.tripped, true);
    assert.equal(state.tripReason, "cap");
  });

  it("admits a $0 estimate below the line and refuses it once settled reaches the line", async () => {
    const stop = await coordinator();
    assert.equal((await stop.admit({ account: 1, plan: "plus", estimateUsd: 0, now: NOW, stopUsd: 1, headroomUsd: 0.9 })).ok, true);
    const second = await stop.admit({ account: 1, plan: "plus", estimateUsd: 0.95, now: NOW, stopUsd: 1, headroomUsd: 0.9 });
    assert.equal(second.ok, true);
    await stop.settle({ id: (second as { id: string }).id, incrementalUsd: 0.95, now: NOW, stopUsd: 1 });
    const third = await stop.admit({ account: 1, plan: "plus", estimateUsd: 0, now: NOW, stopUsd: 1, headroomUsd: 0.9 });
    assert.deepEqual(third, { ok: false, reason: "tripped" });
  });

  it("settles one reservation once, and latches when the settlement reaches the stop", async () => {
    const stop = await coordinator();
    const admitted = await stop.admit({ account: 1, plan: "plus", estimateUsd: 0.2, now: NOW, stopUsd: 1 });
    assert.equal(admitted.ok, true);
    const id = (admitted as { id: string }).id;
    assert.deepEqual(await stop.settle({ id, incrementalUsd: 0.6, now: NOW, stopUsd: 1 }), { settled: true });
    assert.deepEqual(await stop.settle({ id, incrementalUsd: 0.6, now: NOW, stopUsd: 1 }), { settled: false });
    let state = await stop.state(NOW);
    assert.equal(state.settledUsd, 0.6);
    assert.equal(state.tripped, false);
    const more = await stop.admit({ account: 1, plan: "plus", estimateUsd: 0.2, now: NOW, stopUsd: 1 });
    assert.equal(more.ok, true);
    await stop.settle({ id: (more as { id: string }).id, incrementalUsd: 0.4, now: NOW, stopUsd: 1 });
    state = await stop.state(NOW);
    assert.equal(state.settledUsd, 1);
    assert.equal(state.tripped, true);
  });
});

describe("ENG-514 stop-loss: the latch survives restarts and Mondays", () => {
  it("still refuses after a new object over the same storage", async () => {
    const state = new FakeState("deepseek-test");
    const first = await make(state);
    await first.admit({ account: 1, plan: "plus", estimateUsd: 0.5, now: NOW, stopUsd: 1, headroomUsd: 0.9 });
    await first.admit({ account: 1, plan: "plus", estimateUsd: 0.5, now: NOW, stopUsd: 1, headroomUsd: 0.9 });
    assert.equal((await first.admit({ account: 1, plan: "plus", estimateUsd: 0, now: NOW, stopUsd: 1, headroomUsd: 0.9 })).ok, false);
    const second = await make(state);
    assert.deepEqual(await second.admit({ account: 1, plan: "plus", estimateUsd: 0, now: NOW }), { ok: false, reason: "tripped" });
  });

  it("still refuses on the next Monday, with the trip reason and time unchanged", async () => {
    const stop = await coordinator();
    await stop.admit({ account: 1, plan: "plus", estimateUsd: 0.5, now: NOW, stopUsd: 1, headroomUsd: 0.9 });
    await stop.admit({ account: 1, plan: "plus", estimateUsd: 0.5, now: NOW, stopUsd: 1, headroomUsd: 0.9 });
    await stop.admit({ account: 1, plan: "plus", estimateUsd: 0.5, now: NOW, stopUsd: 1, headroomUsd: 0.9 });
    const before = await stop.state(NOW);
    const after = await stop.state(nextMonday(NOW));
    assert.equal(after.tripped, true);
    assert.equal(after.tripReason, before.tripReason);
    assert.equal(after.tripAt, before.tripAt);
    assert.deepEqual(await stop.admit({ account: 1, plan: "plus", estimateUsd: 0, now: nextMonday(NOW) }), { ok: false, reason: "tripped" });
  });
});

describe("ENG-514 stop-loss: rollback, end and their one line each", () => {
  it("rolls back and ends with no other request, posting once per event", async () => {
    const stop = await coordinator();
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

  it("activates on the first admission and ends itself at the 4-week mark", async () => {
    const stop = await coordinator();
    const admitted = await stop.admit({ account: 1, plan: "plus", estimateUsd: 0.1, now: NOW });
    assert.equal(admitted.ok, true);
    const state = await stop.state(NOW);
    assert.equal(state.activatedAt, weekStart(NOW));
    assert.equal(state.endsAt, weekStart(NOW) + STOP_LOSS_WEEKS * 7 * DAY);
    const ended = await stop.admit({ account: 1, plan: "plus", estimateUsd: 0.1, now: state.endsAt! });
    assert.deepEqual(ended, { ok: false, reason: "ended" });
    assert.equal((await stop.state(state.endsAt!)).tripReason, "ended");
  });
});

describe("ENG-514 stop-loss: concurrency near the line (the overshoot figure)", () => {
  it("admits three $130 reservations at a $390 headroom and settles them at $150 each: $450 total", async () => {
    // Overshoot over the $400 stop = 50. Bound: (attempts in flight at the line) x (actual - estimate).
    const stop = await make(new FakeState("deepseek-test"));
    const ids: string[] = [];
    for (let index = 0; index < 4; index++) {
      const verdict = await stop.admit({ account: index + 1, plan: "plus", estimateUsd: 130, now: NOW, stopUsd: STOP_LOSS_STOP_USD, headroomUsd: STOP_LOSS_HEADROOM_USD });
      if (verdict.ok) ids.push(verdict.id);
    }
    assert.equal(ids.length, 3, "the fourth sees 390 >= 390 and is refused");
    for (const id of ids) await stop.settle({ id, incrementalUsd: 150, now: NOW, stopUsd: STOP_LOSS_STOP_USD });
    const state = await stop.state(NOW);
    assert.ok(Math.abs(state.settledUsd - 450) < 1e-9, String(state.settledUsd));
    assert.equal(state.tripped, true);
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

  it("coordinator unavailable: serves capped, never uncapped", async () => {
    const { service, token } = await world({ DEEPSEEK_UNCAPPED_TEST: "true" });
    await subscribe(service);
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
    await service.stopLoss().rollback({ reason: "manual test", now: service.clock.now });
    service.setLuminal(() => completion(luminalUsage(1_000, 100)));
    const served = await chat(service, token);
    assert.equal(served.status, 200, await served.clone().text());
    await service.settle();
    assert.equal((await service.account(100).planState(service.clock.now, [MODEL])).deepseekTestSpendUsd, 0);
  });
});
