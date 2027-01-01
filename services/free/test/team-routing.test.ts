import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { createService, MODEL, servedRecently, type Service } from "./harness.js";
import { adminCookie } from "./admin-web.js";

/**
 * ENG-189 slice 3: a team seat's DeepSeek traffic is served by Luminal first, whatever the global
 * split (`firstChoicePercent.openrelay.deepseek-v4.1-flash-1214`) or the owner's `primaryUpstream`
 * pin says. The team price is costed on Luminal DeepSeek, so a seat's traffic must not ride the
 * split to Open Relay or DeepInfra. When Luminal can't serve, the team branch falls to Autoloops
 * when it is ready (the second upstream the team price is costed on) — it is an ordinary
 * first-choice upstream since ENG-1152 — and otherwise to the normal split. Everyone else keeps
 * the split, and Kimi (same family, its own provider) is unchanged.
 */

const KIMI = "moonshotai/kimi-k3.1-pro";
const KEY = "or_test_secret";
const BASE_ENV = {
  OPEN_ADMISSION: "true",
  DL_ONLY: "false",
  PAID_PLANS: "true",
  OPENAI_API_KEY: "sk-test-openai",
  LUMINAL_API_KEY: "lum-test",
};
/** Open Relay on for DeepSeek and Kimi, first for everyone on DeepSeek (the split at 100%). */
const RELAY = {
  OPENRELAY_API_KEY: KEY,
  OPENRELAY_STATUS: "on",
  OPENRELAY_MODELS: `${MODEL},${KIMI}`,
  OPENRELAY_FIRST_CHOICE_PERCENT_DEEPSEEK_V4_1_FLASH: "100",
};
/** Autoloops on and listing DeepSeek, with credit. */
const AUTOLOOPS = {
  AUTOLOOPS_API_KEY: "al_test_secret",
  AUTOLOOPS_STATUS: "on",
  AUTOLOOPS_MODELS: MODEL,
  AUTOLOOPS_CREDIT_USD: "1000",
  AUTOLOOPS_WEEKLY_CREDIT_USD: "1000",
};

let ips = 0;
const ip = () => `10.19.${Math.floor(++ips / 250) % 250}.${ips % 250}`;

async function world(vars: Record<string, string> = {}): Promise<{ service: Service; admin: string; alice: string; bob: string }> {
  const service = await createService({ ...BASE_ENV, ...vars });
  const admin = await adminCookie(service);
  const alice = (await service.signIn({ id: 100, login: "alice" })).access_token;
  const bob = (await service.signIn({ id: 101, login: "bob" })).access_token;
  // ENG-385: a share above 10 routes as written only once the upstream has served in the last 24h.
  if (Number(vars.OPENRELAY_FIRST_CHOICE_PERCENT_DEEPSEEK_V4_1_FLASH ?? NaN) > 10) servedRecently(service, "openrelay");
  return { service, admin, alice, bob };
}

/** Creates a team with `owner` on seat 1, the way /admin does (ENG-189 slice 1). */
async function teamSeat(service: Service, admin: string, owner = 100): Promise<void> {
  const created = await service.request("POST", "/admin/teams", { headers: { cookie: admin }, body: { owner, tier: "team", seats: 2 } });
  assert.equal(created.status, 201, await created.clone().text());
}

const chat = (service: Service, token: string, model: string) =>
  service.request("POST", "/v1/chat/completions", { token, ip: ip(), body: { model, messages: [{ role: "user", content: "hello" }] } });

function rows(service: Service): Array<Record<string, any>> {
  service.directory();
  const db = (service.namespaces.DIRECTORY!.instances.get("directory")!.state as unknown as { db: DatabaseSync }).db;
  return db.prepare("SELECT model, upstream, status FROM requests ORDER BY id").all() as Array<Record<string, any>>;
}

describe("team routing: DeepSeek on Luminal (ENG-189)", () => {
  it("serves a team seat's DeepSeek on Luminal even when the split sends everyone to Open Relay", async () => {
    const { service, admin, alice } = await world(RELAY);
    await teamSeat(service, admin);
    const response = await chat(service, alice, MODEL);
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal(service.calls.luminal.length, 1);
    assert.equal(service.calls.openrelay.length, 0);
    assert.deepEqual(rows(service).map((row) => [row.model, row.upstream, row.status]), [[MODEL, "luminal", "ok"]]);
  });

  it("still sends a non-team paid account to Open Relay: the split applies to everyone else", async () => {
    const { service, admin, bob } = await world(RELAY);
    const until = new Date(service.clock.now + 30 * 86_400_000).toISOString().slice(0, 10);
    assert.equal((await service.request("POST", "/admin/people/101/plan", { headers: { cookie: admin }, body: { plan: "plus", until } })).status, 200);
    const response = await chat(service, bob, MODEL);
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal(service.calls.openrelay.length, 1);
    assert.equal(service.calls.luminal.length, 0);
    assert.deepEqual(rows(service).map((row) => [row.model, row.upstream, row.status]), [[MODEL, "openrelay", "ok"]]);
  });

  it("uses Autoloops when Luminal has no key: a team seat is costed on Luminal then Autoloops (ENG-1152)", async () => {
    const { service, admin, alice } = await world({ ...RELAY, ...AUTOLOOPS, LUMINAL_API_KEY: "" });
    await teamSeat(service, admin);
    const response = await chat(service, alice, MODEL);
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal(service.calls.autoloops.length, 1);
    assert.equal(service.calls.openrelay.length, 0);
    assert.deepEqual(rows(service).map((row) => [row.model, row.upstream, row.status]), [[MODEL, "autoloops", "ok"]]);
  });

  it("uses Autoloops once Luminal's weekly budget is spent: a team seat falls through to Autoloops (ENG-1152)", async () => {
    // Real spend, not a zero budget: a free account's DeepSeek request on Luminal settles a
    // Luminal cost, and that free credit is what the weekly budget counts (spend_weeks
    // free_credit_usd, read as providerSpend.weekUsd.luminal). The split is turned off for that
    // one request so it lands on Luminal, then back to RELAY's 100% for the team seat.
    const { service, admin, alice, bob } = await world({ ...RELAY, ...AUTOLOOPS, LUMINAL_WEEKLY_CREDIT_USD: "0.000001" });
    await teamSeat(service, admin);
    const split = "firstChoicePercent.openrelay.deepseek-v4.1-flash-1214";
    assert.equal((await service.request("POST", "/admin/config", { headers: { cookie: admin }, body: { [split]: 0 } })).status, 200);
    assert.equal((await chat(service, bob, MODEL)).status, 200);
    await service.settle();
    assert.equal(service.calls.luminal.length, 1, "the setup request spends Luminal's weekly budget");
    assert.equal((await service.request("POST", "/admin/config", { headers: { cookie: admin }, body: { [split]: 100 } })).status, 200);
    // ENG-1180: gate() memoises the provider spend for 2 s (GATE_MEMO_TTL_MS); the Luminal spend
    // above is seen by the next gate() after that window.
    service.clock.now += 2_000;
    const response = await chat(service, alice, MODEL);
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal(service.calls.autoloops.length, 1);
    assert.equal(service.calls.openrelay.length, 0);
    assert.deepEqual(rows(service).map((row) => [row.model, row.upstream, row.status]).at(-1), [MODEL, "autoloops", "ok"]);
  });

  it("falls through to the normal split when Luminal can't serve", async () => {
    const { service, admin, alice } = await world({ ...RELAY, LUMINAL_API_KEY: "" });
    await teamSeat(service, admin);
    const response = await chat(service, alice, MODEL);
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal(service.calls.openrelay.length, 1);
    assert.deepEqual(rows(service).map((row) => [row.model, row.upstream, row.status]), [[MODEL, "openrelay", "ok"]]);
  });

  it("serves a team seat's DeepSeek on Luminal even with PRIMARY_UPSTREAM=openrouter", async () => {
    const { service, admin, alice } = await world({ ...RELAY, PRIMARY_UPSTREAM: "openrouter" });
    await teamSeat(service, admin);
    const response = await chat(service, alice, MODEL);
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal(service.calls.luminal.length, 1);
    assert.equal(service.calls.openRouter.length, 0);
    assert.equal(service.calls.openrelay.length, 0);
  });

  it("leaves Kimi on a team seat alone: the split still sends it to Open Relay", async () => {
    const { service, admin, alice } = await world(RELAY);
    await teamSeat(service, admin);
    const response = await chat(service, alice, KIMI);
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal(service.calls.openrelay.length, 1);
    assert.equal(service.calls.luminal.length, 0);
    assert.equal(service.calls.openrelay[0]!.body.model, "openrelay/kimi-k3.1-pro");
    assert.deepEqual(rows(service).map((row) => [row.model, row.upstream, row.status]), [[KIMI, "openrelay", "ok"]]);
  });
});
