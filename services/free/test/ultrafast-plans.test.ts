import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { completion, createService, luminalUsage, MODEL, type Service } from "./harness.js";
import { adminCookie } from "./admin-web.js";
import { readFreeConfig } from "../src/config.js";
import { ULTRAFAST_MODEL } from "../src/models.js";
import { capacityCounted, capacityLimits, fastPlanOf, planLimits, standardPlanOf, ultrafastCounted } from "../src/plans.js";
import { planAllowanceText } from "../src/plan-prices.js";

/**
 * ENG-751: Ultra Fast and Standard at once.
 * A. A mid-period Standard↔Fast switch keeps the plan being left until the end of the period
 *    already paid (billing.kept_tier / kept_until): capacity = current tier + kept plan, both ways.
 * B. Two DeepSeek entries: the Standard id (standard route, standard allowance) and the Ultra
 *    Fast id (Fireworks ultra-fast route only, the Fast plan's weekly allowance, its own counter).
 *    Standard-only lists unchanged; Fast-only lists Ultra Fast (old id back-compat); an account
 *    with both lists both and uses both at once.
 */

const DAY = 86_400_000;
const BASE = { TOKEN_SIGNING_KEY: "x".repeat(32), OPENROUTER_API_KEY: "k", GITHUB_CLIENT_ID: "i", GITHUB_CLIENT_SECRET: "s" };
const config = (vars: Record<string, string> = {}) => readFreeConfig({ ...BASE, ...vars });

let ips = 0;
const ip = () => `10.41.${Math.floor(++ips / 250) % 250}.${ips % 250}`;

async function world(vars: Record<string, string> = {}) {
  const service = await createService({ OPEN_ADMISSION: "true", DL_ONLY: "false", PAID_PLANS: "true", LUMINAL_API_KEY: "lum-test", FIREWORKS_API_KEY: "fw_test", ...vars });
  const token = (await service.signIn({ id: 100, login: "alice" })).access_token;
  return { service, token };
}

const chat = (service: Service, token: string, model: string) =>
  service.request("POST", "/v1/chat/completions", { token, ip: ip(), body: { model, messages: [{ role: "user", content: "hello" }] } });

function rows(service: Service): Array<Record<string, any>> {
  service.directory();
  const db = (service.namespaces.DIRECTORY!.instances.get("directory")!.state as unknown as { db: DatabaseSync }).db;
  return db.prepare("SELECT model, upstream, status FROM requests ORDER BY id").all() as Array<Record<string, any>>;
}

/** Makes account 100 a paying subscriber on `tier` until `periodEnd`. */
async function subscribe(service: Service, tier: "plus" | "fast60" | "fast129", periodEnd = service.clock.now + 30 * DAY): Promise<void> {
  await service.account(100).applySubscription({ subscriptionId: "sub_100", state: "active", periodEnd, eventAt: 1, tier, paymentFailed: false });
}

describe("ENG-751 A: a Standard↔Fast switch keeps the plan being left", () => {
  it("Fast → Standard keeps the Fast plan until the period already paid ends", async () => {
    const { service } = await world();
    const periodEnd = service.clock.now + 30 * DAY;
    await subscribe(service, "fast60", periodEnd);
    let state = await service.account(100).planState(service.clock.now, [], config());
    assert.equal(state.tier, "fast60");
    assert.equal(state.kept, undefined);
    // The portal switch: same subscription, new price, same paid period end.
    await service.account(100).applySubscription({ subscriptionId: "sub_100", state: "active", periodEnd, eventAt: 2, tier: "plus", paymentFailed: false });
    state = await service.account(100).planState(service.clock.now, [], config());
    assert.equal(state.tier, "plus");
    assert.deepEqual(state.kept, { tier: "fast60", until: periodEnd });
    // Capacity = both plans: Plus's models and the Ultra Fast entry.
    assert.deepEqual(
      capacityLimits(state, config()).map((limit) => [limit.model, limit.realTokens]),
      [...planLimits("plus", config()).map((limit) => [limit.model, limit.realTokens]), [ULTRAFAST_MODEL, 120_000_000]],
    );
    assert.equal(standardPlanOf(state), "plus");
    assert.equal(fastPlanOf(state), "fast60");
    // A cancel-at-period-end arriving after the switch keeps the kept plan to period end (the
    // customer paid through the period and keeps both capacities until then).
    await service.account(100).applySubscription({ subscriptionId: "sub_100", state: "active", periodEnd, eventAt: 3, tier: "plus", cancelAtPeriodEnd: true, paymentFailed: false });
    state = await service.account(100).planState(service.clock.now, [], config());
    assert.equal(state.tier, "plus");
    assert.deepEqual(state.kept, { tier: "fast60", until: periodEnd });
    // Past the kept plan's end it is gone (and the row cleared).
    const later = periodEnd + 1;
    state = await service.account(100).planState(later, [], config());
    assert.equal(state.kept, undefined);
    const billing = await service.account(100).billing();
    assert.equal(billing.keptTier, null);
    assert.equal(billing.keptUntil, null);
  });

  it("Standard → Fast keeps the Standard plan until the period already paid ends", async () => {
    const { service } = await world();
    const periodEnd = service.clock.now + 30 * DAY;
    await subscribe(service, "plus", periodEnd);
    await service.account(100).applySubscription({ subscriptionId: "sub_100", state: "active", periodEnd, eventAt: 2, tier: "fast60", paymentFailed: false });
    const state = await service.account(100).planState(service.clock.now, [], config());
    assert.equal(state.tier, "fast60");
    assert.deepEqual(state.kept, { tier: "plus", until: periodEnd });
    assert.equal(standardPlanOf(state), "plus");
    assert.equal(fastPlanOf(state), "fast60");
    assert.deepEqual(
      capacityLimits(state, config()).map((limit) => limit.model),
      [...planLimits("plus", config()).map((limit) => limit.model), ULTRAFAST_MODEL],
    );
  });

  it("a same-line change keeps the other line's kept plan; a cross-line switch replaces it; a cancel clears it", async () => {
    const { service } = await world();
    const periodEnd = service.clock.now + 30 * DAY;
    await subscribe(service, "fast60", periodEnd);
    await service.account(100).applySubscription({ subscriptionId: "sub_100", state: "active", periodEnd, eventAt: 2, tier: "plus", paymentFailed: false });
    // Plus → Max (same line): the kept fast60 stays.
    await service.account(100).applySubscription({ subscriptionId: "sub_100", state: "active", periodEnd, eventAt: 3, tier: "max", paymentFailed: false });
    let state = await service.account(100).planState(service.clock.now, [], config());
    assert.equal(state.tier, "max");
    assert.deepEqual(state.kept, { tier: "fast60", until: periodEnd });
    // Max → Fast $129 (cross-line): the plan being left (Max) is kept now; fast60 is superseded.
    await service.account(100).applySubscription({ subscriptionId: "sub_100", state: "active", periodEnd, eventAt: 4, tier: "fast129", paymentFailed: false });
    state = await service.account(100).planState(service.clock.now, [], config());
    assert.equal(state.tier, "fast129");
    assert.deepEqual(state.kept, { tier: "max", until: periodEnd });
    // A canceled subscription keeps nothing.
    await service.account(100).applySubscription({ subscriptionId: "sub_100", state: "canceled", periodEnd: null, eventAt: 5 });
    state = await service.account(100).planState(service.clock.now, [], config());
    assert.equal(state.kept, undefined);
  });

  it("the admin kept-plan route sets and clears a kept plan", async () => {
    const { service } = await world();
    const until = service.clock.now + 60 * DAY;
    await subscribe(service, "plus");
    const cookie = await adminCookie(service);
    const set = await service.request("POST", "/admin/people/100/kept-plan", { headers: { cookie }, body: { tier: "fast60", until: new Date(until).toISOString() } });
    assert.equal(set.status, 200, await set.clone().text());
    assert.deepEqual(((await set.json()) as any).keptPlan, { tier: "fast60", until: new Date(until).toISOString() });
    let state = await service.account(100).planState(service.clock.now, [], config());
    assert.deepEqual(state.kept, { tier: "fast60", until });
    const cleared = await service.request("POST", "/admin/people/100/kept-plan", { headers: { cookie }, body: { tier: null } });
    assert.equal(cleared.status, 200);
    state = await service.account(100).planState(service.clock.now, [], config());
    assert.equal(state.kept, undefined);
    // Validation.
    assert.equal((await service.request("POST", "/admin/people/100/kept-plan", { headers: { cookie }, body: { tier: "gold", until: new Date(until).toISOString() } })).status, 400);
    assert.equal((await service.request("POST", "/admin/people/100/kept-plan", { headers: { cookie }, body: { tier: "fast60", until: "2020-01-01" } })).status, 400);
  });

  it("the Fast line's allowance line names its one model, never the raw Ultra Fast id", () => {
    const cfg = config();
    assert.equal(planAllowanceText("fast60", cfg), "DeepSeek V4.1 Flash Ultra Fast ~120M/week");
    assert.equal(planAllowanceText("fast20", cfg), "DeepSeek V4.1 Flash Ultra Fast ~40M/week");
    assert.equal(planAllowanceText("fast60", cfg).includes("deepseek/deepseek-v4.1-flash-ultrafast"), false);
    // The Standard plans' line is unchanged.
    assert.match(planAllowanceText("plus", cfg), /^300M DeepSeek, or 450M Hy4.1, or 90M GLM a week, plus 1\.5M Kimi on top$/);
  });

  it("transition-week count: a Fast-only account's usage under the old id adds to the Ultra Fast counter; a mixed account's does not", () => {
    const counted = { [MODEL]: 500, [ULTRAFAST_MODEL]: 100 };
    assert.equal(ultrafastCounted({ tier: "fast60" }, counted), 600);
    assert.equal(ultrafastCounted({ tier: "plus", kept: { tier: "fast60", until: 1 } }, counted), 100);
    assert.equal(ultrafastCounted({ tier: "fast60", kept: { tier: "plus", until: 1 } }, counted), 100);
    assert.equal(capacityCounted({ tier: "fast60" }, ULTRAFAST_MODEL, counted), 600);
    assert.equal(capacityCounted({ tier: "fast60" }, MODEL, counted), 500);
  });
});

describe("ENG-751 B: the two DeepSeek entries", () => {
  it("a Standard-only account lists no Ultra Fast entry and gets 402 not_in_plan for it", async () => {
    const { service, token } = await world();
    await subscribe(service, "plus");
    service.setLuminal(() => completion(luminalUsage(500, 10)));
    const ids = ((await (await service.request("GET", "/v1/models", { token })).json()) as any).data.map((model: any) => model.id);
    assert.ok(ids.includes(MODEL));
    assert.equal(ids.includes(ULTRAFAST_MODEL), false);
    const me = (await (await service.request("GET", "/v1/me", { token })).json()) as any;
    assert.equal(me.models.includes(ULTRAFAST_MODEL), false);
    const refused = await chat(service, token, ULTRAFAST_MODEL);
    assert.equal(refused.status, 402);
    const error = ((await refused.json()) as any).error;
    assert.equal(error.reason, "not_in_plan");
    assert.equal(service.calls.fireworks.length, 0);
  });

  it("a Fast-only account lists Ultra Fast alone; the old Standard id keeps routing ultra-fast from the Fast allowance", async () => {
    const { service, token } = await world();
    await subscribe(service, "fast60");
    service.setFireworks(() => completion(luminalUsage(500, 10)));
    service.setLuminal(() => completion(luminalUsage(500, 10)));
    const ids = ((await (await service.request("GET", "/v1/models", { token })).json()) as any).data.map((model: any) => model.id);
    assert.deepEqual(ids, [ULTRAFAST_MODEL]);
    // Old id (existing dl configs) and the new id both route to Fireworks and count under Ultra Fast.
    assert.equal((await chat(service, token, MODEL)).status, 200);
    await service.settle();
    assert.equal((await chat(service, token, ULTRAFAST_MODEL)).status, 200);
    await service.settle();
    assert.deepEqual(rows(service).map((row) => [row.model, row.upstream, row.status]), [
      [ULTRAFAST_MODEL, "fireworks", "ok"],
      [ULTRAFAST_MODEL, "fireworks", "ok"],
    ]);
    assert.equal(service.calls.luminal.length, 0);
    const usage = (await (await service.request("GET", "/v1/usage", { token })).json()) as any;
    assert.deepEqual(usage.models.map((model: any) => [model.model, model.realLimit]), [[ULTRAFAST_MODEL, 120_000_000]]);
  });

  it("an account with both lists both and uses both at once, each on its own route and counter", async () => {
    const { service, token } = await world();
    await subscribe(service, "plus");
    const cookie = await adminCookie(service);
    const until = service.clock.now + 30 * DAY;
    assert.equal((await service.request("POST", "/admin/people/100/kept-plan", { headers: { cookie }, body: { tier: "fast60", until: new Date(until).toISOString() } })).status, 200);
    service.setFireworks(() => completion(luminalUsage(500, 10)));
    service.setLuminal(() => completion(luminalUsage(500, 10)));
    const ids = ((await (await service.request("GET", "/v1/models", { token })).json()) as any).data.map((model: any) => model.id);
    assert.ok(ids.includes(MODEL));
    assert.ok(ids.includes(ULTRAFAST_MODEL));
    // Standard entry → Luminal; Ultra Fast entry → Fireworks. Both at once.
    assert.equal((await chat(service, token, MODEL)).status, 200);
    await service.settle();
    assert.equal((await chat(service, token, ULTRAFAST_MODEL)).status, 200);
    await service.settle();
    assert.deepEqual(rows(service).map((row) => [row.model, row.upstream, row.status]), [
      [MODEL, "luminal", "ok"],
      [ULTRAFAST_MODEL, "fireworks", "ok"],
    ]);
    // /v1/usage shows both bars with their own limits and counters: one request each (510
    // counted), never the Standard DeepSeek count added onto the Ultra Fast bar.
    const usage = (await (await service.request("GET", "/v1/usage", { token })).json()) as any;
    const bars = Object.fromEntries(usage.models.map((model: any) => [model.model, model]));
    assert.equal(bars[MODEL].realLimit, 300_000_000);
    assert.equal(bars[ULTRAFAST_MODEL].realLimit, 120_000_000);
    assert.equal(bars[MODEL].countedUsed, 510);
    assert.equal(bars[MODEL].requests, 1);
    assert.equal(bars[ULTRAFAST_MODEL].countedUsed, 510);
    assert.equal(bars[ULTRAFAST_MODEL].requests, 1);
    // The admin plan view carries both bars too.
    const plan = (await (await service.request("GET", "/admin/people/100/plan", { headers: { cookie } })).json()) as any;
    const barsAdmin = plan.models.map((bar: any) => bar.model);
    assert.ok(barsAdmin.includes(MODEL));
    assert.ok(barsAdmin.includes(ULTRAFAST_MODEL));
    // /v1/me lists both ids for this account; the public provider list never names Ultra Fast.
    const me = (await (await service.request("GET", "/v1/me", { token })).json()) as any;
    assert.ok(me.models.includes(MODEL));
    assert.ok(me.models.includes(ULTRAFAST_MODEL));
    assert.ok(me.pools.deepseek.models.includes(ULTRAFAST_MODEL));
    const pub = await (await service.request("GET", "/v1/providers")).text();
    assert.equal(pub.includes(ULTRAFAST_MODEL), false);
    assert.equal(pub.includes("Ultra Fast"), false);
  });

  it("Ultra Fast used up is a 402 plan_limit, never a silent Standard serve", async () => {
    const { service, token } = await world({ PLAN_TOKENS_FAST60_DEEPSEEK: "1000" });
    await subscribe(service, "plus");
    const cookie = await adminCookie(service);
    assert.equal((await service.request("POST", "/admin/people/100/kept-plan", { headers: { cookie }, body: { tier: "fast60", until: new Date(service.clock.now + 30 * DAY).toISOString() } })).status, 200);
    service.setFireworks(() => completion(luminalUsage(2000, 10)));
    service.setLuminal(() => completion(luminalUsage(500, 10)));
    assert.equal((await chat(service, token, ULTRAFAST_MODEL)).status, 200);
    await service.settle();
    const refused = await chat(service, token, ULTRAFAST_MODEL);
    assert.equal(refused.status, 402);
    const error = ((await refused.json()) as any).error;
    assert.equal(error.code, "plan_limit");
    assert.match(error.message, /DeepSeek V4\.1 Flash Ultra Fast weekly limit reached/);
    assert.equal(service.calls.luminal.length, 0, "no silent fallback to the Standard route");
    // The Standard entry still works on its own allowance.
    assert.equal((await chat(service, token, MODEL)).status, 200);
    await service.settle();
    assert.equal(service.calls.luminal.length, 1);
  });

  it("admin grants stay on the Standard entry: a new-id Ultra Fast refusal is not carried; the old id on a Fast-only account still is", async () => {
    const { service, token } = await world({ PLAN_TOKENS_FAST60_DEEPSEEK: "1000" });
    await subscribe(service, "plus");
    const cookie = await adminCookie(service);
    assert.equal((await service.request("POST", "/admin/people/100/kept-plan", { headers: { cookie }, body: { tier: "fast60", until: new Date(service.clock.now + 30 * DAY).toISOString() } })).status, 200);
    assert.equal((await service.request("POST", "/admin/people/100/grant", { headers: { cookie }, body: { id: "ultrafast-test", realTokens: 100_000, days: 30 } })).status, 200);
    service.setFireworks(() => completion(luminalUsage(2000, 10)));
    service.setLuminal(() => completion(luminalUsage(500, 10)));
    assert.equal((await chat(service, token, ULTRAFAST_MODEL)).status, 200);
    await service.settle();
    // Mixed account, Ultra Fast id: refused even though a DeepSeek grant is on the account.
    assert.equal((await chat(service, token, ULTRAFAST_MODEL)).status, 402);
    assert.equal(service.calls.luminal.length, 0);
  });
});
