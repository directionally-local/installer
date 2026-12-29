import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  ALIASES,
  DEFAULT_MAX_AGE_SECONDS,
  DEFAULT_PROD_URL,
  DEFAULT_STAGING_URL,
  STAGING_SEEDED_KEY,
  STRIP_KEYS,
  canonicalKey,
  checkStagingSeed,
  guardErrors,
  namedSetting,
  parseArgs,
  seedPlan,
  seedStaging,
  staleOverrideKeys,
  stripReason,
} from "../scripts/seed-staging-config.mjs";

/**
 * ENG-802: the prod-settings seed for staging. Its strip list is the security boundary: nothing
 * per-user or secret-like may ever be POSTed to staging, and stale staging overrides are cleared
 * so staging mirrors prod.
 */

/** A prod-shaped overrides object: routing/product settings plus every kind of per-user value. */
function prodOverrides(): Record<string, unknown> {
  return {
    weeklyTokens: 50_000_000,
    freePlan: "on",
    openAdmission: true,
    "providerModels.deepinfra": ["deepseek/deepseek-v4.1-flash-1017", "moonshotai/kimi-k3.1-pro"],
    "firstChoicePercent.openrelay.deepseek-v4.1-flash-1017": 100,
    "providerPersonWeeklyUsd.autoloops": null,
    promoEndsAt: 1797839999000,
    topupPacks: [{ id: "ds-1b", usd: 20, realDeepseekTokens: 1_000_000_000, days: 90 }],
    // ENG-1182: prod's pause state is not copied (providerStatus.deepinfra = "on" is kept)
    "providerStatus.inferact": "paused",
    "providerStatus.openrelay": "paused",
    "providerStatus.deepinfra": "on",
    // per-user / account-keyed: never copied
    blockedEmails: ["someone@example.com", "@bad.example"],
    moderationAllowlist: ["ra-co88", "1310875066593800"],
    freePlanAllowlist: ["noahfarb1027-cmd"],
    freeForever: [186923637],
    "providerAllowlist.fireworks": [12345],
    planStackedUntil: { "1158749342438678": 1799177636000 },
    tryKeyBlockedIps: ["203.0.113.0/24"],
    tryKeyInternalDevices: ["eng706-live-tor"],
    pilotEmails: ["pilot@example.com"],
    e2eAllowlist: ["e2e@example.com"],
    pilotSignup: true,
    // live Stripe object id: never copied
    promoCouponId: "dlnew-dec21-50",
  };
}

describe("strip list: secret-like and per-user settings are never copied", () => {
  it("drops every per-user setting by name with its reason", () => {
    for (const key of [
      "blockedEmails",
      "moderationAllowlist",
      "freePlanAllowlist",
      "freeForever",
      "providerAllowlist.fireworks",
      "planStackedUntil",
      "tryKeyBlockedIps",
      "tryKeyInternalDevices",
      "pilotEmails",
      "e2eAllowlist",
      "pilotSignup",
      "promoCouponId",
    ]) {
      assert.equal(typeof stripReason(key), "string", `${key} must be stripped`);
    }
    assert.equal(stripReason("blockedEmails"), "emails");
    assert.equal(stripReason("planStackedUntil"), "account ids");
    assert.equal(stripReason("providerAllowlist.fireworks"), "account ids");
    assert.equal(stripReason("promoCouponId"), "live Stripe object id");
    for (const key of Object.keys(STRIP_KEYS)) assert.equal(typeof stripReason(key), "string", key);
  });

  it("strips any setting whose name looks like a secret or an allowlist (defense in depth)", () => {
    for (const key of ["stripeSecretKey", "adminPassword", "providerCredential", "alertWebhookUrl", "someApiKey", "privateNote", "authBearer", "modelAllowlist", "x_api_key"]) {
      assert.equal(typeof stripReason(key), "string", `${key} must be stripped`);
    }
  });

  it("keeps ordinary routing and product settings", () => {
    for (const key of ["weeklyTokens", "freePlan", "openAdmission", "providerModels.deepinfra", "firstChoicePercent.openrelay.deepseek-v4.1-flash-1017", "providerPersonWeeklyUsd.autoloops", "promoEndsAt", "promoLabel", "topupPacks", "planTokens.plus.kimi", "cardTrial"]) {
      assert.equal(stripReason(key), undefined, `${key} must be kept`);
    }
  });
});

describe("seedPlan: split prod's overrides", () => {
  it("keeps the settings, strips the rest, and sends null as none", () => {
    const overrides = prodOverrides();
    const before = JSON.stringify(overrides);
    const { kept, stripped } = seedPlan(overrides);
    assert.equal(JSON.stringify(overrides), before, "seedPlan must not mutate prod's overrides");
    assert.equal(kept.weeklyTokens, 50_000_000);
    assert.equal(kept["providerModels.deepinfra"], overrides["providerModels.deepinfra"]);
    assert.equal(kept["providerPersonWeeklyUsd.autoloops"], "none", "a stored null becomes none (null would clear the override)");
    assert.equal("blockedEmails" in kept, false);
    assert.equal("promoCouponId" in kept, false);
    assert.equal("planStackedUntil" in kept, false);
    const strippedKeys = stripped.map((s) => s.key).sort();
    assert.deepEqual(strippedKeys, [
      "blockedEmails",
      "e2eAllowlist",
      "freeForever",
      "freePlanAllowlist",
      "moderationAllowlist",
      "pilotEmails",
      "pilotSignup",
      "planStackedUntil",
      "promoCouponId",
      "providerAllowlist.fireworks",
      "providerStatus.inferact",
      "providerStatus.openrelay",
      "tryKeyBlockedIps",
      "tryKeyInternalDevices",
    ]);
    // ENG-1182: prod's pause state never reaches staging; an "on" provider stays copied.
    assert.equal(kept["providerStatus.deepinfra"], "on");
    assert.equal(kept["providerStatus.inferact"], undefined);
    assert.equal(kept["providerStatus.openrelay"], undefined);
    assert.equal(stripped.find((s) => s.key === "providerStatus.inferact")?.reason, "prod provider pause state (ENG-1182)");
    for (const s of stripped) assert.equal(typeof s.reason, "string");
  });

  it("handles a missing or non-object overrides field", () => {
    assert.deepEqual(seedPlan(undefined), { kept: {}, stripped: [] });
    assert.deepEqual(seedPlan([]), { kept: {}, stripped: [] });
  });
});

describe("staleOverrideKeys: staging mirrors prod exactly", () => {
  it("clears staging overrides prod does not have", () => {
    const { kept } = seedPlan(prodOverrides());
    const staging = { weeklyTokens: 1, "providerStatus.deepinfra": "on", "providerStatus.inferact": "paused", blockedEmails: ["x@example.com"] };
    // ENG-1182: prod's paused inferact is not copied, so a staging pause of it is stale and cleared;
    // deepinfra is kept (on in prod), blockedEmails is stripped; weeklyTokens is kept.
    assert.deepEqual(staleOverrideKeys(staging, Object.keys(kept)).sort(), ["blockedEmails", "providerStatus.inferact"]);
  });

  it("treats old setting aliases as their canonical setting on both sides", () => {
    assert.equal(ALIASES["firstChoicePercent.openrelay.deepseek-v4.1-flash-1017"], "firstChoicePercent.openrelay.deepseek-v4.1-flash-1214");
    assert.equal(canonicalKey("firstChoicePercent.openrelay.deepseek-v4.1-flash-1017"), "firstChoicePercent.openrelay.deepseek-v4.1-flash-1214");
    // Prod keeps the old 1017 alias; staging stores the canonical 1214 setting: not stale.
    assert.deepEqual(staleOverrideKeys({ "firstChoicePercent.openrelay.deepseek-v4.1-flash-1214": 100 }, ["firstChoicePercent.openrelay.deepseek-v4.1-flash-1017"]), []);
    // And the other way round.
    assert.deepEqual(staleOverrideKeys({ "firstChoicePercent.openrelay.deepseek-v4.1-flash-1017": 100 }, ["firstChoicePercent.openrelay.deepseek-v4.1-flash-1214"]), []);
  });
});

describe("guardErrors and namedSetting", () => {
  it("refuses a prod host as the staging URL and identical URLs", () => {
    assert.deepEqual(guardErrors({ prodUrl: DEFAULT_PROD_URL, stagingUrl: DEFAULT_STAGING_URL }), []);
    assert.match(guardErrors({ prodUrl: DEFAULT_PROD_URL, stagingUrl: "https://api.dl.new" }).join("; "), /production host/);
    assert.match(guardErrors({ prodUrl: DEFAULT_PROD_URL, stagingUrl: "https://free.directionallylocal.com" }).join("; "), /production host/);
    assert.match(guardErrors({ prodUrl: DEFAULT_STAGING_URL, stagingUrl: DEFAULT_STAGING_URL }).join("; "), /same/);
  });

  it("parses the setting name out of an admin config error", () => {
    assert.equal(namedSetting('"someOldSetting" isn\'t a runtime setting. Use weeklyTokens, ...'), "someOldSetting");
    assert.equal(namedSetting("weeklyTokens must be a whole number of tokens, 0 to 9000000000000000 (or null to go back to the env value)."), "weeklyTokens");
    assert.equal(namedSetting("Something else went wrong."), undefined);
  });
});

interface Recorded {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: any;
}

interface AdminConfig {
  overrides: Record<string, unknown>;
}

/** Fake prod + staging admin servers. Prod answers GET /admin/config; staging answers GET/POST. */
function fakeAdmin(prodConfig: AdminConfig, stagingConfig: AdminConfig, options: { rejectSetting?: string; stagingRequiresToken?: string; prodRequiresToken?: string; refreshToken?: string } = {}) {
  const calls: Recorded[] = [];
  const fetchImpl = async (input: any, init: any = {}) => {
    const url = new URL(String(input));
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(init.headers ?? {})) headers[k.toLowerCase()] = String(v);
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url: url.origin + url.pathname, method: init.method ?? "GET", headers, body });
    const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
    const isProd = url.hostname === "prod.test";
    const expected = isProd ? (options.prodRequiresToken ?? "prod-token") : (options.stagingRequiresToken ?? "staging-token");
    if (url.pathname === "/admin/session" && init.method === "POST") {
      if (body?.refresh_token !== (options.refreshToken ?? "refresh-123")) return json({ error: { code: "invalid_grant", message: "bad refresh" } }, 401);
      return json({ access_token: expected, token_type: "Bearer", expires_in: 3600 });
    }
    if (url.pathname === "/admin/config") {
      if (headers.authorization !== `Bearer ${expected}`) return json({ error: { code: "invalid_token", message: "Admins only: sign in at /admin." } }, 401);
      if (isProd) {
        if ((init.method ?? "GET") !== "GET") return json({ error: { code: "method_not_allowed", message: "read only" } }, 405);
        return json(prodConfig);
      }
      if (init.method === "POST") {
        if (options.rejectSetting && options.rejectSetting in (body ?? {})) {
          return json({ error: { code: "invalid_request", message: `"${options.rejectSetting}" isn't a runtime setting. Use weeklyTokens, ...` } }, 400);
        }
        for (const [key, value] of Object.entries(body ?? {})) {
          if (value === null) delete stagingConfig.overrides[key];
          else stagingConfig.overrides[key] = value;
        }
      }
      return json(stagingConfig);
    }
    return json({ error: { code: "not_found", message: url.pathname } }, 404);
  };
  return { calls, fetchImpl };
}

describe("seedStaging: end to end against fake prod and staging", () => {
  it("copies prod's safe settings, strips per-user ones, clears stale staging overrides and never sends a secret", async () => {
    const prod: AdminConfig = { overrides: prodOverrides() };
    const staging: AdminConfig = { overrides: { weeklyTokens: 1, "providerStatus.deepinfra": "on", "providerStatus.inferact": "paused", blockedEmails: ["old@example.com"] } };
    const { calls, fetchImpl } = fakeAdmin(prod, staging);
    const summary = await seedStaging({
      prodUrl: "https://prod.test",
      stagingUrl: "https://staging.test",
      prod: { token: "prod-token" },
      staging: { token: "staging-token" },
      fetchImpl,
    });

    assert.equal(summary.prodOverrides, 23);
    // kept: weeklyTokens, freePlan, openAdmission, providerModels.deepinfra, firstChoicePercent (old alias), providerPersonWeeklyUsd.autoloops, promoEndsAt, topupPacks, providerStatus.deepinfra; the paused inferact/openrelay are stripped (ENG-1182)
    assert.equal(summary.copied, 9);
    assert.equal(summary.stripped.length, 14);
    assert.deepEqual(summary.clearedKeys.sort(), ["blockedEmails", "providerStatus.inferact"]);

    const posts = calls.filter((c) => c.url === "https://staging.test/admin/config" && c.method === "POST");
    assert.equal(posts.length, 3, "one POST for the kept settings, one to clear the stale overrides, one to stamp stagingSeededAt");
    const copied = posts[0]!.body;
    for (const key of ["blockedEmails", "moderationAllowlist", "freePlanAllowlist", "freeForever", "providerAllowlist.fireworks", "planStackedUntil", "tryKeyBlockedIps", "tryKeyInternalDevices", "pilotEmails", "e2eAllowlist", "pilotSignup", "promoCouponId", "providerStatus.inferact", "providerStatus.openrelay"]) {
      assert.equal(key in copied, false, `${key} must never be POSTed to staging`);
    }
    assert.equal(copied["providerPersonWeeklyUsd.autoloops"], "none");
    assert.equal(copied["providerModels.deepinfra"][0], "deepseek/deepseek-v4.1-flash-1017");
    assert.equal(copied["providerStatus.deepinfra"], "on", "an on provider stays copied; only prod's paused state is dropped (ENG-1182)");
    assert.deepEqual(posts[1]!.body, { blockedEmails: null, "providerStatus.inferact": null });
    assert.deepEqual(Object.keys(posts[2]!.body), [STAGING_SEEDED_KEY]);
    assert.equal(summary.stampedAt, posts[2]!.body[STAGING_SEEDED_KEY]);
    assert.equal(Number.isFinite(Date.parse(summary.stampedAt ?? "")), true, "stamps an ISO timestamp");
    assert.equal("old@example.com" in staging.overrides, false);
    // The tokens are never part of the summary.
    assert.equal(JSON.stringify(summary).includes("prod-token"), false);
    assert.equal(JSON.stringify(summary).includes("staging-token"), false);
    // Staging ends up with exactly the kept settings (plus the alias-keyed one).
    assert.equal(staging.overrides.weeklyTokens, 50_000_000);
    assert.equal(staging.overrides["providerPersonWeeklyUsd.autoloops"], "none");
    assert.equal(staging.overrides[STAGING_SEEDED_KEY], summary.stampedAt);
  });

  it("exchanges refresh tokens at /admin/session when no bearer token is given", async () => {
    const prod: AdminConfig = { overrides: { weeklyTokens: 50_000_000 } };
    const staging: AdminConfig = { overrides: {} };
    const { calls, fetchImpl } = fakeAdmin(prod, staging);
    const summary = await seedStaging({
      prodUrl: "https://prod.test",
      stagingUrl: "https://staging.test",
      prod: { refreshToken: "refresh-123" },
      staging: { refreshToken: "refresh-123" },
      fetchImpl,
    });
    assert.equal(summary.copied, 1);
    assert.equal(calls.filter((c) => c.url.endsWith("/admin/session")).length, 2);
  });

  it("drops one setting staging refuses (an old name) and copies the rest", async () => {
    const prod: AdminConfig = { overrides: { weeklyTokens: 50_000_000, someOldSetting: 1, freePlan: "on" } };
    const staging: AdminConfig = { overrides: {} };
    const { calls, fetchImpl } = fakeAdmin(prod, staging, { rejectSetting: "someOldSetting" });
    const summary = await seedStaging({
      prodUrl: "https://prod.test",
      stagingUrl: "https://staging.test",
      prod: { token: "prod-token" },
      staging: { token: "staging-token" },
      fetchImpl,
    });
    assert.equal(summary.copied, 2);
    assert.equal(summary.skipped.length, 1);
    assert.equal(summary.skipped[0]!.key, "someOldSetting");
    assert.match(summary.skipped[0]!.error, /isn't a runtime setting/);
    assert.equal(staging.overrides.weeklyTokens, 50_000_000);
    assert.equal("someOldSetting" in staging.overrides, false);
    assert.equal(calls.filter((c) => c.method === "POST").length, 3, "the failed batch, the retry, then the stamp (no clear needed)");
  });

  it("fails loudly when the prod or staging credential is missing or refused", async () => {
    const { fetchImpl } = fakeAdmin({ overrides: {} }, { overrides: {} });
    await assert.rejects(
      seedStaging({ prodUrl: "https://prod.test", stagingUrl: "https://staging.test", prod: {}, staging: { token: "staging-token" }, fetchImpl }),
      /no prod admin credential/,
    );
    await assert.rejects(
      seedStaging({ prodUrl: "https://prod.test", stagingUrl: "https://staging.test", prod: { token: "wrong" }, staging: { token: "staging-token" }, fetchImpl }),
      /GET https:\/\/prod\.test\/admin\/config 401/,
    );
    await assert.rejects(
      seedStaging({ prodUrl: "https://prod.test", stagingUrl: "https://staging.test", prod: { token: "prod-token" }, staging: { token: "wrong" }, fetchImpl }),
      /GET https:\/\/staging\.test\/admin\/config 401/,
    );
    await assert.rejects(
      seedStaging({ prodUrl: "https://prod.test", stagingUrl: "https://api.dl.new", prod: { token: "prod-token" }, staging: { token: "staging-token" }, fetchImpl }),
      /production host/,
    );
  });

  it("dry run reports what it would do without writing to staging", async () => {
    const staging: AdminConfig = { overrides: { weeklyTokens: 1, "providerStatus.deepinfra": "on", "providerStatus.relace": "paused" } };
    const { calls, fetchImpl } = fakeAdmin({ overrides: prodOverrides() }, staging);
    const summary = await seedStaging({
      prodUrl: "https://prod.test",
      stagingUrl: "https://staging.test",
      prod: { token: "prod-token" },
      staging: { token: "staging-token" },
      fetchImpl,
      dryRun: true,
    });
    assert.equal(summary.copied, 9);
    assert.deepEqual(summary.clearedKeys, ["providerStatus.relace"]);
    assert.equal(calls.some((c) => c.method === "POST"), false);
    assert.equal(staging.overrides["providerStatus.deepinfra"], "on");
  });

  it("parses its CLI flags", () => {
    assert.deepEqual(parseArgs(["--prod-url=https://p.test", "--staging-url=https://s.test", "--dry-run", "--json"]), {
      prodUrl: "https://p.test",
      stagingUrl: "https://s.test",
      dryRun: true,
      json: true,
      help: false,
      check: false,
      maxAgeSeconds: DEFAULT_MAX_AGE_SECONDS,
    });
    assert.equal(parseArgs([]).prodUrl, DEFAULT_PROD_URL);
    assert.equal(parseArgs([]).stagingUrl, DEFAULT_STAGING_URL);
    const checkArgs = parseArgs(["--check", "--staging-url=https://s.test", "--max-age-seconds=900"]);
    assert.equal(checkArgs.check, true);
    assert.equal(checkArgs.maxAgeSeconds, 900);
    assert.throws(() => parseArgs(["--max-age-seconds=0"]), /--max-age-seconds/);
    assert.throws(() => parseArgs(["--nope"]), /unknown argument/);
  });
});

describe("stagingSeededAt: the freshness marker (ENG-802)", () => {
  it("is never copied from prod and never cleared as stale", () => {
    const { kept, stripped } = seedPlan({ weeklyTokens: 1, [STAGING_SEEDED_KEY]: "2026-12-19T07:00:00Z" });
    assert.equal(STAGING_SEEDED_KEY in kept, false, "a prod stagingSeededAt must not make staging look freshly seeded");
    assert.equal(stripped.some((s) => s.key === STAGING_SEEDED_KEY), true);
    assert.deepEqual(staleOverrideKeys({ weeklyTokens: 1, [STAGING_SEEDED_KEY]: 1797660000000 }, ["weeklyTokens"]), []);
  });

  it("accepts the prod config read by the dl-test timer (no prod admin credential here)", async () => {
    const staging: AdminConfig = { overrides: { "providerStatus.deepinfra": "on" } };
    const { calls, fetchImpl } = fakeAdmin({ overrides: {} }, staging);
    const summary = await seedStaging({
      prodUrl: "https://prod.test",
      stagingUrl: "https://staging.test",
      prod: {},
      staging: { token: "staging-token" },
      prodConfig: { overrides: prodOverrides() },
      fetchImpl,
      now: Date.UTC(2026, 11, 19, 8, 0, 0),
    });
    assert.equal(calls.some((c) => c.url.startsWith("https://prod.test")), false, "no prod request when prodConfig is given");
    assert.equal(summary.copied, 9);
    assert.deepEqual(summary.clearedKeys, []);
    assert.equal(staging.overrides["providerStatus.deepinfra"], "on");
    assert.equal(summary.stampedAt, "2026-12-19T08:00:00.000Z");
  });

  it("checkStagingSeed passes a fresh marker and fails a stale, missing or future one", async () => {
    const NOW = Date.UTC(2026, 11, 19, 8, 0, 0);
    const check = async (overrides: Record<string, unknown>) => {
      const { fetchImpl } = fakeAdmin({ overrides: {} }, { overrides });
      return checkStagingSeed({ stagingUrl: "https://staging.test", staging: { token: "staging-token" }, fetchImpl, now: NOW });
    };
    const fresh = await check({ weeklyTokens: 1, [STAGING_SEEDED_KEY]: NOW - 60_000 });
    assert.equal(fresh.ok, true);
    assert.equal(fresh.ageSeconds, 60);
    assert.equal(fresh.maxAgeSeconds, 900);

    const iso = await check({ [STAGING_SEEDED_KEY]: new Date(NOW - 300_000).toISOString() });
    assert.equal(iso.ok, true, "an ISO timestamp is accepted too");

    const stale = await check({ [STAGING_SEEDED_KEY]: NOW - 16 * 60_000 });
    assert.equal(stale.ok, false);
    assert.match(stale.problems.join("; "), /more than 900s/);

    const missing = await check({ weeklyTokens: 1 });
    assert.equal(missing.ok, false);
    assert.match(missing.problems.join("; "), /no stagingSeededAt marker/);

    const future = await check({ [STAGING_SEEDED_KEY]: NOW + 10 * 60_000 });
    assert.equal(future.ok, false);
    assert.match(future.problems.join("; "), /in the future/);
  });
});
