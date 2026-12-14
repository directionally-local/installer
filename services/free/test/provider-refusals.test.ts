import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { createService, MODEL, NOW, servedRecently, type Service } from "./harness.js";
import { policyOf } from "../src/queue.js";
import { readFreeConfig } from "../src/config.js";
import { adminCookie } from "./admin-web.js";
import { PROVIDER_REFUSAL_ACCOUNT_THRESHOLD } from "../src/provider-refusals.js";

/**
 * ENG-615: a provider's refusal (a 4xx other than 429) is counted per UTC day, upstream, model,
 * HTTP status, sanitised reason and account. The reason is an identifier; the provider's message
 * and the request are never stored. An account at the daily threshold gets one digest line and one
 * low-risk review case, never a block.
 */

const HOUR = 3_600_000;
/** NOW is Wed 2026-11-04 12:00 UTC; the digest at 01:00 that day reports Tue 2026-11-03. */
const TUESDAY = Date.parse("2026-11-03T00:00:00Z");
const DIGEST_AT = Date.parse("2026-11-04T01:00:00Z");
const U = { role: "user", content: "hi" };

const FIRST = { OPENRELAY_API_KEY: "or_test_secret", OPENRELAY_STATUS: "on", OPENRELAY_MODELS: MODEL, OPENRELAY_FIRST_CHOICE_PERCENT_DEEPSEEK_V4_1_FLASH: "100" };
let ips = 0;
const ip = () => `10.16.${Math.floor(++ips / 250) % 250}.${ips % 250}`;

function db(service: Service): DatabaseSync {
  service.directory();
  return (service.namespaces.DIRECTORY!.instances.get("directory")!.state as unknown as { db: DatabaseSync }).db;
}

function rows(service: Service): Array<Record<string, any>> {
  return db(service).prepare("SELECT * FROM provider_refusals_daily").all() as Array<Record<string, any>>;
}

/** A service where Open Relay is first choice for DeepSeek and Luminal can serve the failover. */
async function member(vars: Record<string, string> = {}): Promise<{ service: Service; token: string }> {
  const service = await createService({ OPEN_ADMISSION: "true", LUMINAL_API_KEY: "lum-test", ...FIRST, ...vars });
  servedRecently(service, "openrelay");
  const token = (await service.signIn({ id: 100, login: "alice" })).access_token;
  return { service, token };
}

const chat = (service: Service, token: string) => service.request("POST", "/v1/chat/completions", { token, ip: ip(), body: { model: MODEL, messages: [U] } });

describe("provider refusals", () => {
  it("stores the sanitised identifier and never the provider's message", async () => {
    const { service, token } = await member();
    service.setOpenRelay(() => Response.json({ error: { code: "content_policy", type: "invalid_request_error", message: "SECRET_PROMPT_TEXT" } }, { status: 400 }));
    // The next upstream serves, so the person keeps working.
    assert.equal((await chat(service, token)).status, 200);
    const stored = rows(service);
    assert.equal(stored.length, 1);
    assert.deepEqual(
      { upstream: stored[0]!.upstream, model: stored[0]!.model, status: stored[0]!.status, reason: stored[0]!.reason, github_id: stored[0]!.github_id, n: stored[0]!.n },
      { upstream: "openrelay", model: MODEL, status: 400, reason: "content_policy", github_id: 100, n: 1 },
    );
    assert.ok(!JSON.stringify(stored).includes("SECRET_PROMPT_TEXT"));
    assert.ok(!JSON.stringify(stored).includes("invalid_request_error"));
  });

  it("adds up per day, upstream, model and account", async () => {
    const { service, token } = await member();
    service.setOpenRelay(() => Response.json({ error: { code: "invalid_request_error", message: "the request was rejected by the model" } }, { status: 400 }));
    await chat(service, token);
    await chat(service, token);
    const other = (await service.signIn({ id: 101, login: "bob" })).access_token;
    await chat(service, other);
    const stored = rows(service).map((row) => [row.github_id, row.n]);
    assert.deepEqual(stored, [
      [100, 2],
      [101, 1],
    ]);
  });

  it("puts an account at the daily threshold in the digest once and opens one low-risk case, never a block", async () => {
    const service = await createService({ OPEN_ADMISSION: "true", LUMINAL_CREDIT_USD: "2000" });
    const directory = service.directory();
    await service.signIn({ id: 100, login: "alice" });
    await service.signIn({ id: 101, login: "bob" });
    for (let i = 0; i < PROVIDER_REFUSAL_ACCOUNT_THRESHOLD; i++) {
      await directory.countProviderRefusal({ upstream: "openrelay", model: MODEL, status: 400, reason: "content_policy", githubId: 100, now: TUESDAY + 12 * HOUR });
    }
    for (let i = 0; i < PROVIDER_REFUSAL_ACCOUNT_THRESHOLD - 1; i++) {
      await directory.countProviderRefusal({ upstream: "openrelay", model: MODEL, status: 400, reason: "content_policy", githubId: 101, now: TUESDAY + 12 * HOUR });
    }
    const policy = policyOf(readFreeConfig(service.env));

    const digest = await directory.dailyDigest(DIGEST_AT, policy, false);
    assert.ok(digest);
    assert.match(digest.text, new RegExp(`Provider refusals: @alice ${PROVIDER_REFUSAL_ACCOUNT_THRESHOLD} \\(content_policy\\); review case opened`));
    assert.ok(!digest.text.includes("@bob"));

    const cases = () =>
      (db(service).prepare("SELECT github_id, category, action FROM moderation_decisions WHERE category = 'provider-refusal'").all() as Array<Record<string, any>>).map((row) => ({ ...row }));
    assert.deepEqual(cases(), [{ github_id: 100, category: "provider-refusal", action: "none" }]);

    // A second run for the same day does not open a second case.
    db(service).exec("DELETE FROM settings WHERE key = 'digest:2026-11-03'");
    await directory.dailyDigest(DIGEST_AT, policy, false);
    assert.equal(cases().length, 1);
  });

  it("shows refusals by day, upstream, model, status and reason in the health CSV and top accounts in the admin JSON", async () => {
    const service = await createService({ OPEN_ADMISSION: "true" });
    const directory = service.directory();
    await service.signIn({ id: 100, login: "alice" });
    await directory.countProviderRefusal({ upstream: "openrelay", model: MODEL, status: 400, reason: "content_policy", githubId: 100, now: NOW - HOUR });
    await directory.countProviderRefusal({ upstream: "openrelay", model: MODEL, status: 400, reason: "content_policy", githubId: 100, now: NOW - HOUR });

    const cookie = await adminCookie(service);
    const csv = await service.request("GET", "/admin/dashboard/health-refusals.csv", { headers: { cookie } });
    assert.equal(csv.status, 200);
    const [header, row] = (await csv.text()).trim().split("\r\n");
    assert.equal(header, "day,upstream,model,status,reason,requests,people");
    assert.equal(row, `${new Date(NOW).toISOString().slice(0, 10)},openrelay,${MODEL},400,content_policy,2,1`);

    const metrics = await service.request("GET", "/admin/metrics", { headers: { cookie } });
    assert.equal(metrics.status, 200);
    const body = (await metrics.json()) as { providerRefusals: Array<{ githubId: number; login: string; count: number; lastReason: string | null }> };
    assert.deepEqual(body.providerRefusals, [{ githubId: 100, login: "alice", count: 2, lastReason: "content_policy" }]);
  });
});
