import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { completion, createService, liquidCompletion, luminalUsage, MODEL, type Service } from "./harness.js";
import { readFreeConfig } from "../src/config.js";
import { BUDGET_UNITS, budgetAsker, budgetRate, planBudgetUsed } from "../src/plans.js";
import { backfillBudgetUsage, budgetUsageUnits } from "../src/plan-meter.js";
import { PLAN_METER_MODELS } from "../src/plan-route.js";
import { weekStart } from "../src/week.js";

/**
 * ENG-428: the shared weekly budget charges each request at the rate of the model the person
 * ASKED for, not the model that answered after a fallback. A GLM request served by DeepSeek's
 * fallback used to land in the DeepSeek meter at rate 1; it now draws GLM's 10/3 from the week's
 * budget_usage table, while the per-model meters still record the model that served.
 */

const KIMI = "moonshotai/kimi-k3.1-pro";
const HY4 = "tencent/hy4-flash";
const GLM = "z-ai/glm-5.3-flash";
const DAY = 86_400_000;
const BASE = { TOKEN_SIGNING_KEY: "x".repeat(32), OPENROUTER_API_KEY: "k", GITHUB_CLIENT_ID: "i", GITHUB_CLIENT_SECRET: "s" };
const KEYS = { OPENAI_API_KEY: "sk-openai-test", LUMINAL_API_KEY: "lum-test", LIQUID_INFERENCE_API_KEY: "sk-liquid", LIQUID_STATUS: "on" };
/** GLM's two live upstreams on, Liquid paused: both fail, so DeepSeek's fallback serves. */
const GLM_KEYS = { ...KEYS, LIQUID_STATUS: "paused", DEEPINFRA_API_KEY: "di_test", DEEPINFRA_STATUS: "on", OPENRELAY_API_KEY: "or_test", OPENRELAY_STATUS: "on" };
const config = (vars: Record<string, string> = {}) => readFreeConfig({ ...BASE, ...KEYS, ...vars });

let ips = 0;
const ip = () => `10.9.${Math.floor(++ips / 250) % 250}.${ips % 250}`;

async function world(vars: Record<string, string> = {}) {
  const service = await createService({ OPEN_ADMISSION: "true", DL_ONLY: "false", PAID_PLANS: "true", ...KEYS, ...vars });
  const token = (await service.signIn({ id: 100, login: "alice" })).access_token;
  return { service, token };
}

/** Makes account 100 a paying subscriber on `tier`. */
async function subscribe(service: Service, tier: "starter" | "plus" | "max", githubId = 100): Promise<void> {
  await service.account(githubId).applySubscription({ subscriptionId: `sub_${githubId}`, state: "active", periodEnd: service.clock.now + 60 * DAY, eventAt: 1 });
  assert.equal(await service.account(githubId).setPlanTier(tier), true);
}

const chat = (service: Service, token: string, model: string, body: Record<string, unknown> = {}) =>
  service.request("POST", "/v1/chat/completions", { token, ip: ip(), body: { model, messages: [{ role: "user", content: "hello" }], ...body } });

const rateLimited = () => Response.json({ error: { message: "busy" } }, { status: 429, headers: { "retry-after": "3" } });

/** The account's own SQLite database (the harness's FakeState). */
function accountDb(service: Service, githubId = 100): DatabaseSync {
  service.account(githubId);
  return (service.namespaces.ACCOUNT!.instances.get(`gh:${githubId}`)!.state as unknown as { db: DatabaseSync }).db;
}

function budgetRows(service: Service, githubId = 100): Array<{ model: string; units: number }> {
  const rows = accountDb(service, githubId).prepare("SELECT model, units FROM budget_usage ORDER BY model").all() as Array<{ model: string; units: number }>;
  return rows.map((row) => ({ model: row.model, units: row.units }));
}

function meterRows(service: Service, githubId = 100): Array<{ model: string; counted: number }> {
  const rows = accountDb(service, githubId).prepare("SELECT model, counted FROM model_usage ORDER BY model").all() as Array<{ model: string; counted: number }>;
  return rows.map((row) => ({ model: row.model, counted: row.counted }));
}

describe("ENG-428: the budget draws at the requested model's rate", () => {
  it("budgetAsker: the asked budget model, else DeepSeek when a non-budget model fell back to it", () => {
    assert.equal(budgetAsker(GLM, MODEL), GLM);
    assert.equal(budgetAsker(HY4, MODEL), HY4);
    assert.equal(budgetAsker(MODEL, MODEL), MODEL);
    // Kimi is outside the budget, but a Kimi request served by DeepSeek's fallback draws DeepSeek's 1.
    assert.equal(budgetAsker(KIMI, MODEL), MODEL);
    assert.equal(budgetAsker(KIMI, KIMI), undefined);
    assert.equal(budgetAsker("gpt-6.1-sol", "gpt-6.1-sol"), undefined);
  });

  it("budgetRate: the budget models' rates, undefined for Kimi and anything else", () => {
    assert.deepEqual(budgetRate(GLM), { model: GLM, rate: 10 / 3 });
    assert.deepEqual(budgetRate(HY4), { model: HY4, rate: 2 / 3 });
    assert.deepEqual(budgetRate(MODEL), { model: MODEL, rate: 1 });
    assert.equal(budgetRate(KIMI), undefined);
    assert.equal(budgetRate(undefined), undefined);
  });

  it("planBudgetUsed: a drawn value is budget units, else the per-model sum", () => {
    const cfg = config();
    assert.equal(planBudgetUsed("plus", { [GLM]: 30_000 }, cfg), 100_000);
    assert.equal(planBudgetUsed("plus", { [GLM]: 30_000 }, cfg, 100_000 * BUDGET_UNITS), 100_000);
  });

  it("Matt's numbers: the requested rates, not the served model's", () => {
    const cfg = config();
    // Matt's week (ENG-428): 3,000 DeepSeek requests counted 52,929,615; 1,400 Hy4 requests
    // counted 11,197,200 and 3 GLM requests counted 24,000, all served by DeepSeek's fallback.
    // The old reading put every one in the DeepSeek meter at rate 1: 64,150,815 (Matt's own
    // 64,151,266 with his exact counts). The new reading draws each at the rate asked for.
    const deepseek = 52_929_615;
    const hy4 = 11_197_200;
    const glm = 24_000;
    const oldWrong = planBudgetUsed("plus", { [MODEL]: deepseek + hy4 + glm }, cfg);
    assert.equal(oldWrong, 64_150_815);
    const drawn = deepseek * BUDGET_UNITS + Math.round(hy4 * (2 / 3) * BUDGET_UNITS) + Math.round(glm * (10 / 3) * BUDGET_UNITS);
    const now = planBudgetUsed("plus", {}, cfg, drawn);
    assert.equal(now, 60_474_415);
    assert.ok(now < 64_151_266, "below the old wrong 64,151,266");
  });
});

describe("ENG-428: through the API", () => {
  it("GLM asked, DeepSeek's fallback serves: the budget draws GLM's 10/3, not DeepSeek's 1", async () => {
    const { service, token } = await world(GLM_KEYS);
    await subscribe(service, "plus");
    service.setDeepInfra(rateLimited);
    service.setOpenRelay(rateLimited);
    service.setLuminal(() => completion(luminalUsage(30_000, 0)));
    const response = await chat(service, token, GLM);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("x-dl-fallback"), MODEL, "DeepSeek answered, not the GLM asked for");
    // The request counts into the DeepSeek meter (the model that answered)...
    assert.equal(meterRows(service).find((row) => row.model === MODEL)?.counted, 30_000);
    // ...but the budget draws at the GLM rate the person asked for: 30,000 x 10/3 x 1,000.
    assert.deepEqual(budgetRows(service), [{ model: GLM, units: 100_000_000 }]);
    const state = await service.account(100).planState(service.clock.now, PLAN_METER_MODELS);
    assert.equal(state.budgetDrawnUnits, 100_000_000);
    assert.equal(planBudgetUsed("plus", state.counted, config(), state.budgetDrawnUnits), 100_000);
  });

  it("Hy4 asked, DeepSeek's fallback serves: the budget draws Hy4's 2/3", async () => {
    const { service, token } = await world({ DEEPINFRA_API_KEY: "di_test", DEEPINFRA_STATUS: "on" });
    await subscribe(service, "plus");
    service.setDeepInfra(rateLimited);
    service.setLuminal(() => completion(luminalUsage(30_000, 0)));
    const response = await chat(service, token, HY4);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("x-dl-fallback"), MODEL);
    assert.equal(meterRows(service).find((row) => row.model === MODEL)?.counted, 30_000);
    assert.deepEqual(budgetRows(service), [{ model: HY4, units: 20_000_000 }]);
    const state = await service.account(100).planState(service.clock.now, PLAN_METER_MODELS);
    assert.equal(planBudgetUsed("plus", state.counted, config(), state.budgetDrawnUnits), 20_000);
  });

  it("Kimi asked, DeepSeek's fallback serves: the budget draws DeepSeek's 1", async () => {
    const { service, token } = await world({ PLAN_TOKENS_PLUS_KIMI: "100000" });
    await subscribe(service, "plus");
    // 30,000 counted uses up Kimi's 6,410 counted allowance in one request.
    service.setLiquid(() => liquidCompletion(luminalUsage(30_000, 0), 0.3));
    assert.equal((await chat(service, token, KIMI)).status, 200);
    service.setLuminal(() => completion(luminalUsage(30_000, 0)));
    const second = await chat(service, token, KIMI);
    assert.equal(second.status, 200);
    assert.equal(second.headers.get("x-dl-fallback"), MODEL);
    assert.deepEqual(budgetRows(service), [{ model: MODEL, units: 30_000_000 }]);
    const state = await service.account(100).planState(service.clock.now, PLAN_METER_MODELS);
    assert.equal(planBudgetUsed("plus", state.counted, config(), state.budgetDrawnUnits), 30_000);
  });

  it("Kimi served by Kimi draws nothing from the budget", async () => {
    const { service, token } = await world();
    await subscribe(service, "plus");
    service.setLiquid(() => liquidCompletion(luminalUsage(30_000, 0), 0.3));
    assert.equal((await chat(service, token, KIMI)).status, 200);
    assert.deepEqual(budgetRows(service), []);
    const state = await service.account(100).planState(service.clock.now, PLAN_METER_MODELS);
    assert.equal(state.budgetDrawnUnits, undefined);
    assert.equal(planBudgetUsed("plus", state.counted, config(), state.budgetDrawnUnits), 0);
  });

  it("old weeks read as today: the backfill reproduces planBudgetUsed's old sum", async () => {
    const service = await createService({ OPEN_ADMISSION: "true", ...KEYS });
    await service.signIn({ id: 100, login: "alice" });
    const db = accountDb(service);
    const lastWeek = weekStart(service.clock.now) - 7 * DAY;
    db.prepare("INSERT INTO model_usage (week_start, model, counted, trial_counted) VALUES (?, ?, ?, 0)").run(lastWeek, MODEL, 30_000);
    db.prepare("INSERT INTO model_usage (week_start, model, counted, trial_counted) VALUES (?, ?, ?, 0)").run(lastWeek, GLM, 3_000);
    const sql = (service.namespaces.ACCOUNT!.instances.get("gh:100")!.state as unknown as { storage: { sql: Parameters<typeof backfillBudgetUsage>[0] } }).storage.sql;
    backfillBudgetUsage(sql);
    const drawn = budgetUsageUnits(sql, lastWeek + 1);
    const old = planBudgetUsed("plus", { [MODEL]: 30_000, [GLM]: 3_000 }, config());
    assert.equal(drawn, 40_000_000);
    assert.equal(planBudgetUsed("plus", {}, config(), drawn ?? undefined), old);
  });

  it("end to end: a Plus account's GLM request served by DeepSeek warns at the GLM rate", async () => {
    const { service, token } = await world(GLM_KEYS);
    await subscribe(service, "plus");
    service.setDeepInfra(rateLimited);
    service.setOpenRelay(rateLimited);
    // 4,700,000 counted at GLM's 10/3 is 15,666,666.67 of Plus's 19,230,000 budget: 81%.
    service.setLuminal(() => completion(luminalUsage(4_700_000, 0)));
    const first = await chat(service, token, GLM);
    assert.equal(first.status, 200);
    assert.equal(first.headers.get("x-dl-fallback"), MODEL);
    assert.equal(first.headers.get("x-dl-notice"), null, "0% when it was reserved");
    service.setLuminal(() => completion(luminalUsage(100, 0)));
    const second = await chat(service, token, GLM);
    assert.equal(second.status, 200);
    const notice = second.headers.get("x-dl-notice") ?? "";
    assert.match(notice, /Weekly budget: 81% used/);
    // At DeepSeek's rate the same week would read 24%, below the warning: the GLM rate is what warns.
    assert.doesNotMatch(notice, /24%/);
  });
});
