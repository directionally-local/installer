import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { completion, createService, luminalUsage, MODEL, type Service } from "./harness.js";
import { DL, githubRoundTrip, PAID_VARS, PAGE_STATE, TEST_PKCE_BODY } from "./paid-fixtures.js";
import { adminCookie } from "./admin-web.js";
import { creditPrices, DEEPSEEK_MODEL, modelById, upstreamsOf } from "../src/models.js";
import { PLAN_MIX, usdPerMillionReal } from "../src/plans.js";
import { FREE_PLAN_DEFAULTS, FREE_PLAN_RESERVE_USD_PER_M, freePlanCapBelowReserve, freePlanNoSeat, freePlanSeatReserveUsd, freePlanWeek } from "../src/free-plan.js";
import { readFreeConfig } from "../src/config.js";
import { weekStart } from "../src/week.js";

/**
 * ENG-984: the Free pool is reserved at issuance. Every admitted Free account holds one seat each
 * week, priced at the worst eligible DeepSeek upstream at the plan mix; an existing Free account
 * is never refused for pool reasons; a new sign-in is refused only when no seat fits.
 */

const NOW = Date.UTC(2026, 10, 26, 9); // a Thursday
const WEEK = 7 * 86_400_000;
const KEYS = { OPENAI_API_KEY: "sk-openai-test", OPENRELAY_API_KEY: "sk-openrelay", OPENRELAY_STATUS: "on", DL_ONLY: "false", SPEED_PROBES: "false" };
const SMALL = { FREE_PLAN_WEEKLY_REAL_TOKENS: "5000" };

async function world(vars: Record<string, string> = {}) {
  const service = await createService({ ...PAID_VARS, ...KEYS, PAID_PLANS: "true", ...vars }, { userEmail: true, email: true });
  service.clock.now = NOW;
  service.setLuminal(() => completion(luminalUsage(4_000, 10, 3_800)));
  return service;
}

async function setConfig(service: Service, body: Record<string, unknown>): Promise<Response> {
  return service.request("POST", "/admin/config", { headers: { cookie: await adminCookie(service) }, body });
}

async function plans(service: Service): Promise<Record<string, any>> {
  const response = await service.request("GET", "/web/plans", { headers: DL });
  assert.equal(response.status, 200);
  return (await response.json()) as Record<string, any>;
}

type GithubUser = { id: number; login: string; email?: string; createdAt?: string };

async function github(service: Service, user: GithubUser, page = "/signin") {
  const fragment = await githubRoundTrip(service, user, `https://dl.new${page}`);
  assert.match(fragment, /^signin=/);
  return service.request("POST", "/web/auth/github/session", { body: { code: fragment.slice("signin=".length), state: PAGE_STATE, ...TEST_PKCE_BODY, ...(page === "/trial" ? { trial: true } : {}) }, headers: DL });
}

async function freeAccount(service: Service, user: GithubUser) {
  const response = await github(service, user);
  assert.equal(response.status, 200, await response.clone().text());
  const body = (await response.json()) as any;
  const made = await service.request("POST", "/web/api-keys", { token: body.token, body: { name: "cc" }, headers: DL });
  assert.equal(made.status, 201, await made.clone().text());
  return { token: body.token as string, key: ((await made.json()) as { key: string }).key };
}

const chat = (service: Service, key: string) => service.request("POST", "/v1/chat/completions", { token: key, body: { model: MODEL, messages: [{ role: "user", content: "hello" }] } });

describe("ENG-984: Free pool reserved at issuance (free-plan.ts)", () => {
  it("prices a seat at the worst eligible (non-Fireworks) DeepSeek upstream at the plan mix", () => {
    const model = modelById(DEEPSEEK_MODEL)!;
    const expected = Math.max(
      ...upstreamsOf(model)
        .filter((upstream) => upstream.provider !== "fireworks")
        .map((upstream) => usdPerMillionReal(upstream.creditPrices ?? creditPrices(model))),
    );
    assert.equal(FREE_PLAN_RESERVE_USD_PER_M, expected);
    // DeepInfra (0.20 / 0.006 / 0.60) is the worst eligible route in this price table:
    // 0.955 x 0.006 + 0.038 x 0.20 + 0.007 x 0.60 = 0.01753 per 1M real tokens.
    assert.ok(Math.abs(FREE_PLAN_RESERVE_USD_PER_M - 0.01753) < 1e-5, `got ${FREE_PLAN_RESERVE_USD_PER_M}`);
    assert.ok(Math.abs(PLAN_MIX.cached * 0.006 + PLAN_MIX.fresh * 0.2 + PLAN_MIX.output * 0.6 - FREE_PLAN_RESERVE_USD_PER_M) < 1e-9);
    // One 10M real-token seat: ~$0.1753.
    const seat = freePlanSeatReserveUsd(FREE_PLAN_DEFAULTS);
    assert.ok(Math.abs(seat - 0.1753) < 1e-3, `got ${seat}`);
    assert.ok(Math.abs(seat - FREE_PLAN_RESERVE_USD_PER_M * 10) < 1e-9);
    // 855 seats at the default $150 cap: 855 x 0.1753 = $149.88 fits, 856 does not.
    assert.ok(855 * seat <= 150 && 856 * seat > 150);
  });

  it("refuses a cap below one seat while the Free plan is on, and accepts the defaults", () => {
    assert.equal(freePlanCapBelowReserve(FREE_PLAN_DEFAULTS), null);
    const tiny = { freePlanWeeklyUsdCap: 0.0000001, freePlanWeeklyRealTokens: FREE_PLAN_DEFAULTS.freePlanWeeklyRealTokens };
    assert.match(freePlanCapBelowReserve(tiny) ?? "", /below one Free seat/);
    const oneSeatCap = { freePlanWeeklyUsdCap: freePlanSeatReserveUsd(FREE_PLAN_DEFAULTS), freePlanWeeklyRealTokens: 10_000_000 };
    assert.equal(freePlanCapBelowReserve(oneSeatCap), null, "exactly one seat is allowed");
    // The single seat predicate: a seat that lands exactly on the cap fits; the next one does not.
    assert.equal(freePlanNoSeat({ usd: 0, accounts: 0 }, oneSeatCap), false, "the first seat at exact equality fits");
    assert.equal(freePlanNoSeat({ usd: 0, accounts: 1 }, oneSeatCap), true, "the second seat is over");
    assert.equal(freePlanNoSeat({ usd: oneSeatCap.freePlanWeeklyUsdCap, accounts: 0 }, oneSeatCap), false, "committed exactly on the cap fits");
    // Config load: on with a cap below one seat fails; off with any cap loads.
    const base = { TOKEN_SIGNING_KEY: "x".repeat(32), OPENROUTER_API_KEY: "k", GITHUB_CLIENT_ID: "i", GITHUB_CLIENT_SECRET: "s" };
    assert.throws(() => readFreeConfig({ ...base, FREE_PLAN: "on", FREE_PLAN_WEEKLY_USD_CAP: "0.01" }), /below one Free seat/);
    assert.equal(readFreeConfig({ ...base, FREE_PLAN: "off", FREE_PLAN_WEEKLY_USD_CAP: "0.01" }).freePlan, "off");
    assert.equal(readFreeConfig({ ...base, FREE_PLAN: "on", FREE_PLAN_WEEKLY_USD_CAP: "150" }).freePlanWeeklyUsdCap, 150);
  });

  it("freePlanWeek: reserved = seats x seat cost; committed = max(actual spend, reserved)", () => {
    const makeSql = (usd: number, accounts: number) => ({
      exec<T = Record<string, unknown>>(query: string) {
        if (query.includes("FROM free_plan_spend")) return { toArray: () => [{ usd, counted: 100, requests: 7 }] as T[] };
        if (query.includes("FROM free_plans")) return { toArray: () => [{ n: accounts }] as T[] };
        return { toArray: () => [] as T[] };
      },
    });
    const seat = freePlanSeatReserveUsd({ freePlanWeeklyRealTokens: 10_000_000 });
    const spentBind = freePlanWeek(makeSql(3, 10) as any, NOW, { freePlanWeeklyRealTokens: 10_000_000 });
    assert.equal(spentBind.usd, 3);
    assert.equal(spentBind.accounts, 10);
    assert.ok(Math.abs(spentBind.reservedUsd - 10 * seat) < 1e-9);
    assert.equal(spentBind.committedUsd, 3, "actual spend above the seats' reserve binds");
    const reservedBind = freePlanWeek(makeSql(0.5, 10) as any, NOW, { freePlanWeeklyRealTokens: 10_000_000 });
    assert.equal(reservedBind.committedUsd, reservedBind.reservedUsd, "reserves above actual spend bind");
    assert.ok(Math.abs(reservedBind.committedUsd - 10 * seat) < 1e-9);
  });
});

describe("ENG-984: the request path never refuses an existing Free account for pool reasons", () => {
  it("200 while its own week has room even when the pool is spent past its cap; 402 free_plan_limit after", async () => {
    // SMALL seat: $0.01753 x 0.005 = ~$0.0000876. cap $5.50 fits plenty of seats.
    const service = await world({ FREE_PLAN_WEEKLY_USD_CAP: "5.5", ...SMALL });
    const on = await setConfig(service, { freePlan: "on" });
    assert.equal(on.status, 200, await on.clone().text());
    const { key } = await freeAccount(service, { id: 9101, login: "poolresident", email: "poolresident@example.com" });
    // Push the week's actual spend far past the cap: the existing account still gets 200.
    const sql = service.directory().ctx.storage.sql;
    sql.exec("INSERT INTO free_plan_spend (week_start, usd, counted, requests) VALUES (?, ?, 0, 1) ON CONFLICT(week_start) DO UPDATE SET usd = excluded.usd", weekStart(NOW), 500);
    assert.equal((await plans(service)).freePlan.capacityFull, true, "no new seat fits any more");
    // Own allowance (5,000 real tokens at 95.5% mix = 321 counted): the first two small requests are served.
    assert.equal((await chat(service, key)).status, 200);
    await service.settle();
    // Its own week limit is the only thing that refuses it: 402 free_plan_limit, never free_capacity_full.
    const statuses: Array<{ status: number; code: string | undefined }> = [];
    for (let i = 0; i < 6; i += 1) {
      const response = await chat(service, key);
      let code: string | undefined;
      if (response.status !== 200) code = ((await response.json()) as any).error?.code;
      statuses.push({ status: response.status, code });
      await service.settle();
      if (response.status !== 200) break;
    }
    const refused = statuses.find((entry) => entry.status !== 200);
    assert.ok(refused !== undefined, JSON.stringify(statuses));
    assert.equal(refused.code, "free_plan_limit", JSON.stringify(statuses));
    assert.ok(statuses.every((entry) => entry.code !== "free_capacity_full"));
    // A new sign-in cannot fit (the pool is spent past its cap).
    const trial = await github(service, { id: 9103, login: "pooltrial", email: "pooltrial@example.com" }, "/trial");
    assert.equal(trial.status, 403, await trial.clone().text());
    const error = ((await trial.json()) as any).error;
    assert.equal(error.code, "free_plan_unavailable");
    assert.equal(error.reason, "capacity_full");
  });
});

describe("ENG-984: sign-in gate at the pool edge (Directory transaction)", () => {
  it("admits while a seat fits (exact cap equality) and refuses the next with the ENG-983 copy, writing no rows", async () => {
    // SMALL seat: ~$0.0000876. A cap of exactly 2 seats fits 2 sign-ins and not the third.
    const seat = freePlanSeatReserveUsd({ freePlanWeeklyRealTokens: 5_000 });
    const cap = String(seat * 2);
    const service = await world({ FREE_PLAN_WEEKLY_USD_CAP: cap, ...SMALL });
    const on = await setConfig(service, { freePlan: "on" });
    assert.equal(on.status, 200, await on.clone().text());
    assert.equal((await plans(service)).freePlan.capacityFull, false, "two empty seats fit");
    const dir = service.directory().ctx.storage.sql;
    const count = (table: string) => (dir.exec(`SELECT COUNT(*) AS n FROM ${table}`).toArray()[0] as { n: number }).n;
    const first = await github(service, { id: 9201, login: "seat9201", email: "seat9201@example.com" }, "/trial");
    assert.equal(first.status, 200, await first.clone().text());
    assert.equal((await plans(service)).freePlan.capacityFull, false, "the second seat at exact equality still fits");
    const second = await github(service, { id: 9202, login: "seat9202", email: "seat9202@example.com" }, "/trial");
    assert.equal(second.status, 200, await second.clone().text());
    const peopleBefore = count("people");
    const freeBefore = count("free_plans");
    const plansNow = await plans(service);
    assert.equal(plansNow.freePlan.capacityFull, true, "the third seat does not fit");
    const refused = await github(service, { id: 9203, login: "seat9203", email: "seat9203@example.com" }, "/trial");
    assert.equal(refused.status, 403, await refused.clone().text());
    const error = ((await refused.json()) as any).error;
    assert.equal(error.code, "free_plan_unavailable");
    assert.equal(error.reason, "capacity_full");
    assert.match(error.message, /^Free capacity is full this week\. It opens again Mon 00:00 UTC\. Upgrade at https:\/\/dl\.new: Starter \$7\/mo/);
    assert.equal(count("people"), peopleBefore, "no people row");
    assert.equal(count("free_plans"), freeBefore, "no free_plans row");
    assert.equal(await service.directory().resolveIdentity("github", "9203", service.clock.now), undefined);
    // Next week the same accounts keep their seats; still no third seat.
    service.clock.now += WEEK;
    assert.equal((await plans(service)).freePlan.capacityFull, true);
    assert.equal((await github(service, { id: 9201, login: "seat9201", email: "seat9201@example.com" }, "/trial")).status, 200, "existing account signs in");
  });

  it("concurrent sign-ins never oversell the pool: 6 parallel sign-ins at a 2-seat cap admit exactly 2", async () => {
    const seatSmall = freePlanSeatReserveUsd({ freePlanWeeklyRealTokens: 5_000 });
    const cap = String(seatSmall * 2.5);
    const service = await world({ FREE_PLAN_WEEKLY_USD_CAP: cap, ...SMALL });
    const on = await setConfig(service, { freePlan: "on" });
    assert.equal(on.status, 200, await on.clone().text());
    // All six round trips finish the GitHub page step first, then the six session POSTs race.
    const fragments: string[] = [];
    for (const id of [9301, 9302, 9303, 9304, 9305, 9306]) {
      const fragment = await githubRoundTrip(service, { id, login: `race${id}`, email: `race${id}@example.com` }, "https://dl.new/trial");
      assert.match(fragment, /^signin=/);
      fragments.push(fragment);
    }
    const responses = await Promise.all(
      fragments.map((fragment) => service.request("POST", "/web/auth/github/session", { body: { code: fragment.slice("signin=".length), state: PAGE_STATE, ...TEST_PKCE_BODY, trial: true }, headers: DL })),
    );
    const statuses = responses.map((response) => response.status);
    const admitted = statuses.filter((status) => status === 200).length;
    const refused = statuses.filter((status) => status === 403).length;
    assert.equal(admitted, 2, JSON.stringify(statuses));
    assert.equal(refused, 4, JSON.stringify(statuses));
    const dir = service.directory().ctx.storage.sql;
    const free = (dir.exec("SELECT COUNT(*) AS n FROM free_plans").toArray()[0] as { n: number }).n;
    assert.equal(free, 2, "no oversell: exactly the free_plans rows that fit");
    for (const response of responses) {
      if (response.status === 403) assert.equal(((await response.json()) as any).error.reason, "capacity_full");
    }
  });

  it("/admin/config refuses a cap below one seat while freePlan is on and accepts one that fits", async () => {
    const service = await world(SMALL);
    const on = await setConfig(service, { freePlan: "on" });
    assert.equal(on.status, 200, await on.clone().text());
    const below = await setConfig(service, { freePlanWeeklyUsdCap: 0.0000001 });
    assert.equal(below.status, 400, await below.clone().text());
    assert.match(((await below.json()) as any).error.message, /below one Free seat/);
    const fits = await setConfig(service, { freePlanWeeklyUsdCap: 0.01 });
    assert.equal(fits.status, 200, await fits.clone().text());
    // Turning the plan off with a below-seat cap is accepted; turning it back on is refused.
    const off = await setConfig(service, { freePlan: "off", freePlanWeeklyUsdCap: 0.0000001 });
    const offText = await off.clone().text();
    assert.equal(off.status, 200, "while off any cap is accepted: " + offText);
    const reOn = await setConfig(service, { freePlan: "on" });
    assert.equal(reOn.status, 400, "cannot switch on with a cap below one seat");
  });
});
