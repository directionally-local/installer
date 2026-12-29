import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { createService, MODEL, NOW, type Service } from "./harness.js";
import { adminCookie } from "./admin-web.js";

// The DO's own module is imported after the harness registers its `cloudflare:workers` stub.
const { PROVIDERS_ADMIN_CACHE_MS, PROVIDERS_ADMIN_MAX_PROBES_WINDOW_MS, PROVIDERS_ADMIN_MAX_USAGE_DAYS } = await import("../src/directory-object.js");
const { readFreeConfig } = await import("../src/config.js");
const { policyOf } = await import("../src/queue.js");

/** The policy the route passes to the DO for the service's runtime settings (env values, no overrides). */
function policyFor(service: Service) {
  const config = readFreeConfig({ ...(service.env as Record<string, unknown>), ...((service.env as Record<string, unknown>).vars as Record<string, unknown>) });
  return policyOf(config);
}

/**
 * ENG-1173: GET /admin/providers (DirectoryObject.providersAdmin) cost 12.8–15.6s CPU per call
 * on the single Directory DO, and nine calls in a burst on 28 Dec (07:07–07:10 and 10:31–10:35
 * UTC) held it long enough that every queued RPC was rejected "Durable Object is overloaded"
 * (500/1101 on api.dl.new). The view is now clamped (at most 2 UTC days of usage and 24h of
 * probes), memoised for a minute, and identical calls in the same minute share one run.
 */

const DAY = 86_400_000;
/** The minute the route buckets `now` to (ENG-1173): the memo and the reported `since` key on it. */
const minuteOf = (at: number) => Math.floor(at / PROVIDERS_ADMIN_CACHE_MS) * PROVIDERS_ADMIN_CACHE_MS;

function dbOf(service: Service): DatabaseSync {
  service.directory();
  return (service.namespaces.DIRECTORY!.instances.get("directory")!.state as unknown as { db: DatabaseSync }).db;
}

type AdminProviders = {
  hours: number;
  days: number;
  since: string;
  usageDays: number;
  providers: Array<Record<string, any>>;
  usage: Array<Record<string, any>>;
  probes: Array<Record<string, any>>;
  routing: Record<string, any>;
};

async function adminProviders(service: Service, query = ""): Promise<AdminProviders> {
  const response = await service.request("GET", `/v1/admin/providers${query}`, { headers: { cookie: await adminCookie(service) } });
  assert.equal(response.status, 200, await response.clone().text());
  return (await response.json()) as AdminProviders;
}

/** A live admin providers answer on a service with some probes and usage rows. */
async function seeded(vars: Record<string, string> = {}): Promise<Service> {
  const service = await createService({ OPENAI_API_KEY: "sk-openai-test", LUMINAL_API_KEY: "lum-test", ...vars });
  const db = dbOf(service);
  db.exec("BEGIN");
  for (let index = 0; index < 30; index++) {
    db.prepare("INSERT INTO provider_probes (at, provider, model, ok, ttft_ms, tokens_per_second, completion_tokens, cost_usd, error) VALUES (?, 'luminal', ?, 1, 400, 50, 100, 0.001, NULL)").run(NOW - index * 60_000, MODEL);
  }
  db.prepare(
    `INSERT INTO upstream_model_daily (day, upstream, model, requests, errors, prompt_tokens, cached_tokens, completion_tokens, credit_usd) VALUES (?, 'luminal', ?, 3, 0, 1000, 500, 20, 0.01)`,
  ).run(Math.floor(NOW / DAY), MODEL);
  db.exec("COMMIT");
  return service;
}

describe("ENG-1173: GET /admin/providers is clamped and memoised", () => {
  it("runs the queries once for two calls 1–30s apart with the default hours=24", async () => {
    const service = await seeded();
    const object = service.directory();
    // Spy on the DO's own work: the heavy reads run inside providersAdmin, so the second call
    // answering the same memoised view must not reach the queries again. Count `providersAdmin`
    // bodies that actually did work by wrapping the SQL exec on probeHistory's table read.
    let probeReads = 0;
    const db = dbOf(service);
    const sql = object.ctx.storage.sql as { exec: (query: string, ...rest: unknown[]) => unknown };
    const originalExec = sql.exec.bind(sql);
    sql.exec = (query: string, ...rest: unknown[]) => {
      if (typeof query === "string" && /FROM provider_probes WHERE at >= \?/.test(query)) probeReads++;
      return originalExec(query, ...rest);
    };
    // First call at t0: runs the probes query once.
    const first = await adminProviders(service);
    assert.equal(probeReads, 1, "the first call runs the probes query");
    // A second call 1–30s later with the default query: same minute bucket, memo hits.
    for (const offset of [1_000, 15_000, 30_000]) {
      service.clock.now = NOW + offset;
      const again = await adminProviders(service);
      assert.deepEqual(again, first);
      assert.equal(probeReads, 1, `no new probes query at +${offset}ms`);
    }
    // The next minute recomputes.
    service.clock.now = NOW + PROVIDERS_ADMIN_CACHE_MS + 1_000;
    const next = await adminProviders(service);
    assert.equal(next.usageDays, PROVIDERS_ADMIN_MAX_USAGE_DAYS);
    assert.ok(probeReads >= 2, "the next minute runs the queries again");
  });

  it("clamps usage to 2 UTC days and probes to 24h, and reports what it read", async () => {
    const service = await seeded();
    // ?days=7 (the old default) reads 2 days: days 0 and 1 back from today; the probe window is 24h.
    const view = await adminProviders(service, "?hours=48&days=7");
    assert.equal(view.days, 7);
    assert.equal(view.hours, 48);
    assert.equal(view.usageDays, PROVIDERS_ADMIN_MAX_USAGE_DAYS);
    assert.equal(view.since, new Date(minuteOf(NOW) - PROVIDERS_ADMIN_MAX_PROBES_WINDOW_MS).toISOString());
    assert.equal(view.usage.length, 1);
    assert.equal(view.probes.length, 30);
    // No query at all: the same clamp.
    const defaults = await adminProviders(service);
    assert.equal(defaults.usageDays, PROVIDERS_ADMIN_MAX_USAGE_DAYS);
    assert.equal(defaults.since, new Date(minuteOf(NOW) - PROVIDERS_ADMIN_MAX_PROBES_WINDOW_MS).toISOString());
    // A day-2 row is outside the 2-day usage window and an older probe is outside the 24h window.
    const db = dbOf(service);
    db.prepare(
      `INSERT INTO upstream_model_daily (day, upstream, model, requests, errors, prompt_tokens, cached_tokens, completion_tokens, credit_usd) VALUES (?, 'luminal', ?, 9, 0, 9000, 0, 9, 0.09)`,
    ).run(Math.floor(NOW / DAY) - 2, MODEL);
    db.prepare("INSERT INTO provider_probes (at, provider, model, ok, ttft_ms, tokens_per_second, completion_tokens, cost_usd, error) VALUES (?, 'luminal', ?, 1, 400, 50, 100, 0.001, NULL)").run(NOW - 25 * 3_600_000, MODEL);
    service.clock.now = NOW + PROVIDERS_ADMIN_CACHE_MS;
    const later = await adminProviders(service, "?hours=48&days=7");
    assert.equal(later.usage.length, 1);
    assert.equal(later.usage[0]!.requests, 3);
    assert.equal(later.probes.length, 30);
    assert.equal((await service.request("GET", "/v1/admin/providers?days=61", { headers: { cookie: await adminCookie(service) } })).status, 400);
  });

  it("answers a burst of identical calls inside a minute from one computation", async () => {
    const service = await seeded();
    const first = await adminProviders(service);
    const second = await adminProviders(service);
    // The same answer (same window, same rows) without re-reading new rows inside the minute.
    const db = dbOf(service);
    db.prepare(
      `INSERT INTO upstream_model_daily (day, upstream, model, requests, errors, prompt_tokens, cached_tokens, completion_tokens, credit_usd) VALUES (?, 'luminal', ?, 3, 0, 100, 0, 1, 0.001)
       ON CONFLICT (day, upstream, model) DO UPDATE SET requests = requests + 3, errors = errors + 0, prompt_tokens = prompt_tokens + 100, cached_tokens = cached_tokens + 0, completion_tokens = completion_tokens + 1, credit_usd = credit_usd + 0.001`,
    ).run(Math.floor(NOW / DAY), MODEL);
    const memoised = await adminProviders(service);
    assert.deepEqual(memoised, second);
    assert.equal(first.usage[0]!.requests, 3);
    // Also the same when the DO is called directly (the memo lives on the DO, and the route
    // joins identical calls arriving while one is running).
    const direct = await service.directory().providersAdmin(service.clock.now, policyFor(service), service.clock.now - 24 * 3_600_000, 7);
    assert.equal(direct.usage[0]!.requests, 3, "within the minute the previous view is reused");
    assert.equal(direct.usageDays, PROVIDERS_ADMIN_MAX_USAGE_DAYS);
    // A minute later the view is recomputed (picks up the new row).
    service.clock.now = NOW + PROVIDERS_ADMIN_CACHE_MS;
    const fresh = await adminProviders(service);
    assert.equal(fresh.usage[0]!.requests, 6);
  });

  it("answers five identical calls fired at once with one identical view, then recomputes after the minute", async () => {
    const service = await seeded();
    const cookie = await adminCookie(service);
    const query = "?hours=48&days=7";
    const responses = await Promise.all(
      Array.from({ length: 5 }, () => service.request("GET", `/v1/admin/providers${query}`, { headers: { cookie } })),
    );
    const bodies = await Promise.all(
      responses.map(async (response) => {
        assert.equal(response.status, 200, await response.clone().text());
        return response.text();
      }),
    );
    for (const body of bodies) assert.equal(body, bodies[0]);
    const view = JSON.parse(bodies[0]!) as AdminProviders;
    assert.equal(view.since, new Date(minuteOf(NOW) - PROVIDERS_ADMIN_MAX_PROBES_WINDOW_MS).toISOString());
    assert.equal(view.usageDays, PROVIDERS_ADMIN_MAX_USAGE_DAYS);
    assert.equal(view.usage.length, 1);
    assert.equal(view.usage[0]!.requests, 3);
    assert.equal(view.probes.length, 30);
    // A row written inside the minute is not seen until the memo expires.
    const db = dbOf(service);
    db.prepare(
      `INSERT INTO upstream_model_daily (day, upstream, model, requests, errors, prompt_tokens, cached_tokens, completion_tokens, credit_usd) VALUES (?, 'luminal', ?, 4, 0, 400, 0, 4, 0.004)
       ON CONFLICT (day, upstream, model) DO UPDATE SET requests = requests + 4, errors = errors + 0, prompt_tokens = prompt_tokens + 400, cached_tokens = cached_tokens + 0, completion_tokens = completion_tokens + 4, credit_usd = credit_usd + 0.004`,
    ).run(Math.floor(NOW / DAY), MODEL);
    const memoised = await adminProviders(service, query);
    assert.equal(memoised.usage[0]!.requests, 3);
    // A minute later the next call recomputes and sees the new row.
    service.clock.now = NOW + PROVIDERS_ADMIN_CACHE_MS;
    const fresh = await adminProviders(service, query);
    assert.equal(fresh.usage[0]!.requests, 7);
    assert.equal(fresh.usageDays, PROVIDERS_ADMIN_MAX_USAGE_DAYS);
    assert.equal(fresh.since, new Date(minuteOf(NOW + PROVIDERS_ADMIN_CACHE_MS) - PROVIDERS_ADMIN_MAX_PROBES_WINDOW_MS).toISOString());
  });

  it("shows a settings change on the next call, not after a minute", async () => {
    const service = await seeded();
    const before = await adminProviders(service);
    const relayBefore = before.providers.find((provider) => provider.id === "openrelay")!;
    // Flip a registry provider on through the admin config (the same call the owner makes).
    const cookie = await adminCookie(service);
    const update = await service.request("POST", "/admin/config", { headers: { cookie }, body: { "providerStatus.openrelay": "on", force: true } });
    assert.equal(update.status, 200, await update.clone().text());
    const after = await adminProviders(service);
    const relayAfter = after.providers.find((provider) => provider.id === "openrelay")!;
    assert.notEqual(relayAfter.status, relayBefore.status);
    assert.equal(relayAfter.status, "on");
  });
});
