import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { ADMIN_ID, createService, MODEL, NOW, SIGNING_KEY, sse, type Service } from "./harness.js";
import { readFreeConfig, type Upstream } from "../src/config.js";
import { modelById, onUpstream } from "../src/models.js";
import { isUpstreamFailure } from "../src/routing-safety.js";
import { applyOverrides } from "../src/runtime-config.js";
import { adminCookie } from "./admin-web.js";
import { FIRST_CHOICE_CANARY_PERCENT, firstChoicePercent, firstChoicePercentCapped, splitBucket, type ProviderId } from "../src/providers.js";
import { autoPauseDecisions, upstreamFailureCounts, userErrorDecisions, userErrorRollup, type UpstreamFailureRow } from "../src/routing-safety.js";

function decode(raw: string): { subject: string; body: string } {
  const [head, body] = raw.split("\r\n\r\n") as [string, string];
  const subject = /\r\nSubject: ([^\r\n]*)\r\n/.exec(head)![1]!;
  const text = new TextDecoder().decode(Uint8Array.from(atob(body.replace(/\r\n/g, "")), (char) => char.charCodeAt(0)));
  return { subject, body: text.replace(/\r\n/g, "\n") };
}

/**
 * ENG-385 routing safety: the canary cap on a first-choice upstream's share, empty 200s and
 * broken streams counted as failures and retried on the next upstream, the 2-minute per-upstream
 * auto-rollback ("auto: error rate") and the alert for it. ENG-571: the model alert counts only
 * requests where the client got an error, not upstream failures a failover covered. After the
 * 7 Dec outage, one config change must not be able to take a model down.
 */

// After the harness, which stubs the cloudflare: modules app.ts imports.
const { avoidProviderForClient, routeServing, runUpstreamSafety } = await import("../src/app.js");

const PERCENT_KEY = "firstChoicePercent.openrelay.deepseek-v4.1-flash-1214";
const FORCE_KEY = "percent.force.openrelay.deepseek-v4.1-flash-1214";
const deepseek = modelById(MODEL)!;
const NO_SPEND = { usedUsd: {}, weekUsd: {} };
const BASE_ENV = {
  OPENROUTER_API_KEY: "k",
  GITHUB_CLIENT_ID: "c",
  GITHUB_CLIENT_SECRET: "s",
  TOKEN_SIGNING_KEY: "x".repeat(32),
  LUMINAL_API_KEY: "lum-test",
  OPENRELAY_API_KEY: "or-test",
  OPENRELAY_STATUS: "on",
  OPENRELAY_MODELS: MODEL,
};

function db(service: Service): DatabaseSync {
  service.directory();
  return (service.namespaces.DIRECTORY!.instances.get("directory")!.state as unknown as { db: DatabaseSync }).db;
}

function insertMinutes(service: Service, minute: number, upstream: string, model: string, requests: number, failures: number): void {
  db(service).prepare("INSERT INTO upstream_failure_minutes (minute, upstream, model, requests, failures) VALUES (?, ?, ?, ?, ?)").run(minute, upstream, model, requests, failures);
}

/** A share set through the config, as an env value would. */
const configWith = (percent: number) => readFreeConfig({ ...BASE_ENV, OPENRELAY_FIRST_CHOICE_PERCENT_DEEPSEEK_V4_1_FLASH: String(percent) });

/** A person whose place in Open Relay's DeepSeek split is at or above `at` and under `under`. */
const bucketBetween = (at: number, under: number): number =>
  Array.from({ length: 100_000 }, (_, i) => i + 1).find((id) => splitBucket(id, "openrelay", MODEL) >= at && splitBucket(id, "openrelay", MODEL) < under)!;

const routeProvider = (config: ReturnType<typeof readFreeConfig>, personId: number, recentlyOk?: readonly ProviderId[]) =>
  routeServing(deepseek, { creditUsedUsd: 0, openaiCreditUsedUsd: 0, providerSpend: NO_SPEND }, config, personId, false, recentlyOk)?.provider as string | undefined;

/** A service with Open Relay on and first for everyone (forced: 100% is above the canary cap). */
async function relayFirst(vars: Record<string, string> = {}): Promise<{ service: Service; token: string; owner: string }> {
  const service = await createService({ OPEN_ADMISSION: "true", OPENAI_API_KEY: "sk-openai-test", ...BASE_ENV, GITHUB_CLIENT_ID: "gh-client", GITHUB_CLIENT_SECRET: "gh-secret", TOKEN_SIGNING_KEY: SIGNING_KEY, ...vars });
  const owner = await adminCookie(service);
  // A fresh config sets at most 50: Open Relay first for its half of people, Luminal for the rest.
  const set = await service.request("POST", "/admin/config", { headers: { cookie: owner }, body: { [PERCENT_KEY]: 50, force: true } });
  assert.equal(set.status, 200, await set.clone().text());
  // A person whose place in Open Relay's 50% split is inside it (the bucket depends on the model id).
  const person = Array.from({ length: 1_000 }, (_, i) => i + 1).find((id) => splitBucket(id, "openrelay", MODEL) < 50)!;
  const token = (await service.signIn({ id: person, login: "alice" })).access_token;
  return { service, token, owner };
}

const chat = (service: Service, token: string, body: Record<string, unknown> = {}) =>
  service.request("POST", "/v1/chat/completions", { token, body: { model: MODEL, messages: [{ role: "user", content: "hello" }], ...body } });

function requestRows(service: Service): Array<{ upstream: string; status: string; upstream_error: number }> {
  return db(service).prepare("SELECT upstream, status, upstream_error FROM requests ORDER BY id").all() as Array<{ upstream: string; status: string; upstream_error: number }>;
}

describe("ENG-385 canary: one change can't take a model down", () => {
  it("counts a share above 10 as 10 until the upstream served in 24h, or is forced", () => {
    assert.equal(FIRST_CHOICE_CANARY_PERCENT, 10);
    const config = configWith(25);
    assert.equal(firstChoicePercent(config, deepseek, "openrelay"), 25, "the setting itself is unchanged");
    assert.equal(firstChoicePercentCapped(config, deepseek, "openrelay"), 10);
    assert.equal(firstChoicePercentCapped(config, deepseek, "openrelay", "openrelay"), 25, "served in the last 24h");
    assert.equal(firstChoicePercentCapped(config, deepseek, "openrelay", ["deepinfra", "openrelay"]), 25);
    assert.equal(firstChoicePercentCapped(config, deepseek, "openrelay", ["deepinfra"]), 10, "another upstream's success doesn't count");
    assert.equal(firstChoicePercentCapped(applyOverrides(config, { [FORCE_KEY]: true }), deepseek, "openrelay"), 25, "forced");
    assert.equal(firstChoicePercentCapped(applyOverrides(config, { [FORCE_KEY]: false }), deepseek, "openrelay"), 10);
    // A share at or under the canary is never capped: the default 0, and 10 set on purpose.
    assert.equal(firstChoicePercentCapped(configWith(10), deepseek, "openrelay"), 10);
    assert.equal(firstChoicePercentCapped(configWith(7), deepseek, "openrelay"), 7);
    assert.equal(firstChoicePercentCapped(configWith(0), deepseek, "openrelay"), 0);
    assert.equal(firstChoicePercentCapped(configWith(100), deepseek, "openrelay"), 10);
    assert.equal(firstChoicePercentCapped(applyOverrides(configWith(100), { [FORCE_KEY]: true }), deepseek, "openrelay"), 100, "forced, as written at any value");
  });

  it("routes a person in buckets 10..24 to Open Relay only once it served or is forced", () => {
    const person = bucketBetween(10, 25);
    assert.ok(person !== undefined);
    const config = configWith(25);
    assert.equal(routeProvider(config, person), "luminal");
    assert.equal(routeProvider(config, person, ["openrelay"]), "openrelay");
    assert.equal(routeProvider(applyOverrides(config, { [FORCE_KEY]: true }), person), "openrelay");
    // Someone under 10% always gets Open Relay first.
    const under = Array.from({ length: 500 }, (_, i) => i + 1).find((id) => splitBucket(id, "openrelay", MODEL) < 10)!;
    assert.equal(routeProvider(config, under), "openrelay");
  });

  it("routes a share at or under the canary as written: 10 is never capped", () => {
    const people = Array.from({ length: 2_000 }, (_, i) => i + 1_000_000);
    const share = people.filter((id) => routeProvider(configWith(10), id) === "openrelay").length / people.length;
    assert.ok(Math.abs(share - 0.1) < 0.02, "10%: " + share);
    assert.equal(people.filter((id) => routeProvider(configWith(0), id) === "openrelay").length, 0);
  });

  it("/admin/config stores a share as sent and says when it routes as a canary", async () => {
    const { service, owner } = await relayFirst();
    const post = (body: Record<string, unknown>) => service.request("POST", "/admin/config", { headers: { cookie: owner }, body });
    const view = async () => (await (await service.request("GET", "/admin/config", { headers: { cookie: owner } })).json()) as { effective: Record<string, unknown>; log: Array<{ changedByLogin: string }> };
    // Start from no force: relayFirst forced its 50% share.
    assert.equal((await post({ [FORCE_KEY]: null })).status, 200);
    // 60 without force: stored as sent, and the reply says it routes as a canary.
    const capped = await post({ [PERCENT_KEY]: 60 });
    assert.equal(capped.status, 200, await capped.clone().text());
    assert.deepEqual(((await capped.json()) as { canaryCapped?: string[] }).canaryCapped, [PERCENT_KEY]);
    assert.equal((await view()).effective[PERCENT_KEY], 60);
    assert.equal((await view()).effective[FORCE_KEY] ?? undefined, undefined);
    // 100 without force is stored as sent too: there is no ceiling.
    assert.equal((await post({ [PERCENT_KEY]: 100 })).status, 200);
    assert.equal((await view()).effective[PERCENT_KEY], 100);
    // Forced: routes as written, so nothing is canary-capped, and the force is logged.
    const forced = await post({ [PERCENT_KEY]: 60, force: true });
    assert.equal(forced.status, 200, await forced.clone().text());
    assert.equal(((await forced.json()) as { canaryCapped?: string[] }).canaryCapped, undefined);
    assert.equal((await view()).effective[FORCE_KEY], true);
    assert.ok((await view()).log.some((entry) => entry.changedByLogin === "auto: first-choice share forced"));
  });
});

describe("ENG-385 empty 200s and broken streams", () => {
  it("retries a non-stream 200 with no content, tool calls or reasoning", async () => {
    const { service, token } = await relayFirst();
    service.setOpenRelay(() => Response.json({ id: "or_1", object: "chat.completion", choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "" } }] }));
    const response = await chat(service, token);
    assert.equal(response.status, 200);
    assert.match(await response.text(), /hi/);
    assert.equal(service.calls.openrelay.length, 1);
    assert.equal(service.calls.luminal.length, 1);
    const rows = requestRows(service);
    assert.deepEqual(rows.map((row) => [row.upstream, row.status]), [["openrelay", "upstream_empty"], ["luminal", "ok"]]);
    assert.equal(rows[0]!.upstream_error, 1);
  });

  it("retries a stream that ends with [DONE] and no visible content", async () => {
    const { service, token } = await relayFirst();
    service.setOpenRelay(() => sse([JSON.stringify({ choices: [{ index: 0, delta: { role: "assistant" } }] })]));
    const response = await chat(service, token, { stream: true });
    assert.equal(response.status, 200);
    assert.match(await response.text(), /hi/);
    assert.equal(service.calls.openrelay.length, 1);
    assert.equal(service.calls.luminal.length, 1);
    assert.deepEqual(requestRows(service).map((row) => [row.upstream, row.status]), [["openrelay", "upstream_empty"], ["luminal", "ok"]]);
  });

  it("retries a stream that ends with no [DONE] and no visible content", async () => {
    const { service, token } = await relayFirst();
    service.setOpenRelay(() => sse([JSON.stringify({ choices: [{ index: 0, delta: { role: "assistant" } }] })]));
    const response = await chat(service, token, { stream: true });
    assert.equal(response.status, 200);
    assert.match(await response.text(), /hi/);
    assert.equal(service.calls.luminal.length, 1);
  });

  it("a tool call with no text is an answer, not an empty one", async () => {
    const { service, token } = await relayFirst();
    service.setOpenRelay(() =>
      Response.json({
        id: "or_2",
        object: "chat.completion",
        choices: [{ index: 0, finish_reason: "tool_calls", message: { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "ls", arguments: "{}" } }] } }],
      }),
    );
    const response = await chat(service, token);
    assert.equal(response.status, 200);
    assert.equal(service.calls.luminal.length, 0, "not retried");
    assert.deepEqual(requestRows(service).map((row) => row.upstream), ["openrelay"]);
  });

  it("does not retry an answer that has content", async () => {
    const { service, token } = await relayFirst();
    service.setOpenRelay(() => Response.json({ id: "or_1", object: "chat.completion", choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "hi" } }] }));
    const response = await chat(service, token);
    assert.equal(response.status, 200);
    assert.equal(service.calls.openrelay.length, 1);
    assert.equal(service.calls.luminal.length, 0);
  });
});

describe("ENG-385 auto-pause decisions", () => {
  it("pauses above 20% with at least 20 requests, strictly", () => {
    const counts = (requests: number, failures: number) => new Map([["openrelay|m", { requests, failures }]]);
    const decided = autoPauseDecisions(counts(20, 5));
    assert.equal(decided.length, 1);
    assert.equal(decided[0]!.subject, "dl free tier: auto-paused openrelay (provider-wide) after m failures");
    assert.equal(decided[0]!.text, "dl free tier: openrelay failed 5 of 20 requests for m in the last 2 minutes (25%). It is paused provider-wide now (auto: error rate): requests for every model openrelay serves go to their other upstreams.");
    assert.equal(decided[0]!.slack, "dl free tier: openrelay failed 5 of 20 requests for m in the last 2 minutes (25%). openrelay is paused provider-wide (all models) for now.");
    assert.equal(autoPauseDecisions(counts(19, 19)).length, 0, "under 20 requests");
    assert.equal(autoPauseDecisions(counts(20, 4)).length, 0, "exactly 20%");
  });

  it("counts a timeout, an error and a rate limit as a failure, not a clamped stream or an abandonment", () => {
    assert.equal(isUpstreamFailure({ upstreamError: 0, upstreamOutcome: "timeout" }), true);
    assert.equal(isUpstreamFailure({ upstreamError: 0, upstreamOutcome: "rate_limited" }), true);
    assert.equal(isUpstreamFailure({ upstreamError: 0, upstreamOutcome: "error" }), true);
    assert.equal(isUpstreamFailure({ upstreamError: 0, upstreamOutcome: "stream_error" }), false, "the content was clamped");
    assert.equal(isUpstreamFailure({ upstreamError: 0, upstreamOutcome: "ok" }), false);
  });

  it("counts attributed rows once and legacy rows to every upstream, and respects the window", () => {
    const rows: UpstreamFailureRow[] = [
      { at: 1_000, upstream: "openrelay", model: MODEL, attribute: 1, upstreamError: 1, upstreamOutcome: "error", status: "upstream_error" },
      { at: 1_000, upstream: "openrelay", model: MODEL, attribute: 1, upstreamError: 0, upstreamOutcome: "ok", status: "ok" },
      { at: 1_000, upstream: "openrelay", model: MODEL, attribute: 1, upstreamError: 0, upstreamOutcome: "ok", status: "abandoned" },
      { at: 1_000, upstream: "luminal", model: MODEL, attribute: 0, upstreamError: 1, upstreamOutcome: "timeout", status: "upstream_timeout" },
    ];
    const entries = upstreamFailureCounts(rows, 0);
    assert.deepEqual(entries.get(`openrelay|${MODEL}`), { requests: 3, failures: 2 }, "two attributed + the legacy estimate");
    assert.deepEqual(entries.get(`luminal|${MODEL}`), { requests: 1, failures: 1 });
    assert.deepEqual(entries.get(`fireworks|${MODEL}`), { requests: 1, failures: 1 }, "the legacy row counts to every upstream");
    assert.equal(upstreamFailureCounts(rows, 2_000).size, 0, "outside the window");
  });
});

describe("ENG-571 user-visible errors, not upstream failures", () => {
  const counts = (requests: number, failures: number) => new Map([["m", { requests, failures }]]);

  it("a 5%-for-5-minute wobble on the old upstream signal produces nothing", () => {
    assert.deepEqual(userErrorDecisions(counts(100, 5)), []);
  });

  it("a sustained user-visible error rate is one decision for the model", () => {
    const decisions = userErrorDecisions(counts(100, 18));
    assert.equal(decisions.length, 1);
    assert.equal(decisions[0]!.model, "m");
    assert.equal(decisions[0]!.requests, 100);
    assert.equal(decisions[0]!.failures, 18);
    assert.equal(decisions[0]!.rate, 0.18);
    assert.equal(decisions[0]!.subject, "dl free tier: m failing for users (18%)");
    assert.equal(decisions[0]!.text, "dl free tier: m failed 18 of 100 user requests in the last 15 minutes (18%). Requests the router retried on another upstream are not counted.");
    assert.equal(decisions[0]!.slack, "dl free tier: m failing for users (18%) — 18 of 100 requests in the last 15 minutes");
  });

  it("failover-covered failures are silent: only served requests are counted", () => {
    assert.deepEqual(userErrorDecisions(counts(400, 0)), []);
  });

  it("under the minimum request count is silent", () => {
    assert.deepEqual(userErrorDecisions(counts(19, 19)), []);
  });

  it("exactly at the rate line is silent, above it fires", () => {
    assert.deepEqual(userErrorDecisions(counts(100, 15)), []);
    assert.equal(userErrorDecisions(counts(100, 16)).length, 1);
  });

  it("rolls the day's notices into one line, and nothing for no rows", () => {
    assert.equal(userErrorRollup([]), "");
    assert.equal(
      userErrorRollup([
        { model: "GLM 5.3 Flash", notices: 1, worstRate: 0.225 },
        { model: "DeepSeek V4.1 Flash 1214", notices: 1, worstRate: 0.181 },
      ]),
      "dl free tier: 2 user-error notices in the last 24h — GLM 5.3 Flash 1 (worst 22.5%), DeepSeek V4.1 Flash 1214 1 (worst 18.1%)",
    );
  });

  it("records a served request once a client-visible failure (not a retried attempt, an admin row or an abandoned one)", async () => {
    const service = await createService({ OPEN_ADMISSION: "true", ...BASE_ENV });
    const directory = service.directory();
    const base = { githubId: 101, isAdmin: false, at: NOW, model: MODEL, promptTokens: 1, completionTokens: 1, cachedTokens: 0, chargedTokens: 2, costUsd: 0, latencyMs: 1, upstream: "openrelay" };
    await directory.recordRequest({ ...base, status: "ok" });
    await directory.recordRequest({ ...base, at: NOW + 1000, status: "upstream_timeout", upstreamError: true, visibleError: true });
    await directory.recordRequest({ ...base, at: NOW + 2000, status: "upstream_error", upstreamError: true });
    await directory.recordRequest({ ...base, at: NOW + 3000, status: "ok", isAdmin: true });
    await directory.recordRequest({ ...base, at: NOW + 4000, status: "abandoned" });
    const counts = db(service).prepare("SELECT SUM(requests) AS requests, SUM(failures) AS failures FROM user_error_minutes").get() as { requests: number; failures: number };
    assert.deepEqual({ requests: counts.requests, failures: counts.failures }, { requests: 2, failures: 1 });
  });

  it("notices once an hour per model and the roll-up reads the notices", async () => {
    const service = await createService({ OPEN_ADMISSION: "true", ...BASE_ENV });
    const insert = (at: number) => db(service).prepare("INSERT INTO user_error_minutes (minute, model, requests, failures) VALUES (?, ?, ?, ?)").run(Math.floor(at / 60_000), MODEL, 100, 18);
    insert(NOW);
    assert.equal((await service.directory().checkUpstreamSafety(NOW)).userErrors.length, 1, "fires");
    insert(NOW + 10 * 60_000);
    assert.equal((await service.directory().checkUpstreamSafety(NOW + 10 * 60_000)).userErrors.length, 0, "throttled to one an hour");
    insert(NOW + 61 * 60_000);
    assert.equal((await service.directory().checkUpstreamSafety(NOW + 61 * 60_000)).userErrors.length, 1, "and again an hour later");
    const rollup = await service.directory().userErrorRollupRows(NOW + 61 * 60_000);
    assert.equal(rollup.length, 1);
    assert.equal(rollup[0]!.model, MODEL);
    assert.equal(rollup[0]!.notices, 2);
    assert.equal(rollup[0]!.worstRate, 0.18);
  });
});

describe("ENG-385 Directory auto-rollback", () => {
  it("queues, applies and logs a pause, once", async () => {
    const service = await createService({ OPEN_ADMISSION: "true", ...BASE_ENV });
    const minute = Math.floor(NOW / 60_000);
    insertMinutes(service, minute, "openrelay", MODEL, 20, 5);
    const result = await service.directory().checkUpstreamSafety(NOW);
    assert.equal(result.decisions.length, 1);
    assert.equal(result.decisions[0]!.upstream, "openrelay");
    const queue = await service.directory().takeAutoPauseQueue(NOW);
    assert.equal(queue.length, 1);
    assert.equal(queue[0]!.upstream, "openrelay");
    assert.equal(queue[0]!.model, MODEL);
    assert.equal(await service.directory().applyAutoPause("openrelay", MODEL, queue[0]!.queueId, NOW), true);
    const setting = db(service).prepare("SELECT value FROM settings WHERE key = 'override:providerStatus.openrelay'").get() as { value: string };
    assert.equal(JSON.parse(setting.value), "paused");
    assert.equal(await service.directory().applyAutoPause("openrelay", MODEL, queue[0]!.queueId, NOW), false, "the queue row is gone");
    const log = db(service).prepare("SELECT changed_by_login FROM config_log WHERE key = 'providerStatus.openrelay'").all() as Array<{ changed_by_login: string }>;
    assert.ok(log.some((row) => row.changed_by_login === "auto: error rate"));
  });

  it("records the minute counts and the last success from real requests", async () => {
    const { service, token } = await relayFirst();
    assert.equal((await chat(service, token)).status, 200);
    const ok = db(service).prepare("SELECT at FROM upstream_last_ok WHERE upstream = 'openrelay' AND model = ?").get(MODEL) as { at: number } | undefined;
    assert.ok(ok, "a served request is the last ok");
    const counts = db(service).prepare("SELECT requests, failures FROM upstream_failure_minutes WHERE upstream = 'openrelay' AND model = ?").all(MODEL) as Array<{ requests: number; failures: number }>;
    assert.equal(counts.length, 1);
    assert.equal(counts[0]!.requests, 1);
    assert.equal(counts[0]!.failures, 0);
  });

  it("reads only the window it is given", async () => {
    const service = await createService({ OPEN_ADMISSION: "true", ...BASE_ENV });
    const minute = Math.floor(NOW / 60_000);
    insertMinutes(service, minute - 5, "openrelay", MODEL, 20, 5);
    assert.equal((await service.directory().checkUpstreamSafety(NOW)).decisions.length, 0, "outside the default 2-minute window");
    assert.equal((await service.directory().checkUpstreamSafety(NOW, 10)).decisions.length, 1, "inside a pinned 10-minute window");
  });

  it("a lift inside the incident holds; a new burst afterwards pauses again", async () => {
    const service = await createService({ OPEN_ADMISSION: "true", ...BASE_ENV });
    const now = service.clock.now;
    const minute = Math.floor(now / 60_000);
    insertMinutes(service, minute - 1, "openrelay", MODEL, 10, 6);
    insertMinutes(service, minute, "openrelay", MODEL, 10, 4);
    assert.equal(await service.directory().liftAutoPause("openrelay", MODEL, now + 30_000), true, "lifted a moment after the burst");
    assert.equal((await service.directory().checkUpstreamSafety(now)).decisions.length, 0, "the lift holds for this incident");
    // A lift ten minutes ago doesn't cover this one: a new burst after it pauses it again.
    db(service).prepare("UPDATE auto_pause_lift SET lifted_at = ? WHERE upstream = 'openrelay'").run(now - 10 * 60_000);
    db(service).prepare("UPDATE upstream_failure_minutes SET requests = requests + 10 WHERE minute = ? AND upstream = 'openrelay'").run(minute);
    assert.equal((await service.directory().checkUpstreamSafety(now)).decisions.length, 1);
  });

  it("posts the auto-pause alert to Slack", async () => {
    const service = await createService({ OPEN_ADMISSION: "true", ...BASE_ENV, SLACK_ALERT_WEBHOOK_URL: "https://hooks.slack.com/services/test" });
    const minute = Math.floor(NOW / 60_000);
    insertMinutes(service, minute, "openrelay", MODEL, 20, 5);
    const posts: string[] = [];
    const fetcher = async (url: string): Promise<Response> => {
      posts.push(url);
      return new Response("ok");
    };
    await runUpstreamSafety(service.env as never, fetcher as never, () => NOW);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.ok(posts.some((url) => url.includes("hooks.slack.com")), "the Slack webhook was posted to");
  });

  it("records a lift, and an admin autoLift reports it", async () => {
    const service = await createService({ OPEN_ADMISSION: "true", ...BASE_ENV, GITHUB_CLIENT_ID: "gh-client", GITHUB_CLIENT_SECRET: "gh-secret", TOKEN_SIGNING_KEY: SIGNING_KEY });
    assert.equal(await service.directory().liftAutoPause("openrelay", MODEL, NOW), true);
    const row = db(service).prepare("SELECT lifted_at FROM auto_pause_lift WHERE upstream = 'openrelay' AND model = ?").get(MODEL) as { lifted_at: number };
    assert.equal(row.lifted_at, NOW);
    const admin = await adminCookie(service);
    const body = (await (await service.request("POST", "/admin/config", { headers: { cookie: admin }, body: { "providerStatus.openrelay": "on", autoLift: true } })).json()) as { lifted?: string[] };
    assert.ok(body.lifted && body.lifted.length > 0, "the other models the provider serves are lifted");
    assert.ok(body.lifted!.every((entry) => entry.startsWith("openrelay|")));
  });
});

describe("ENG-588 the last upstream is never paused", () => {
  const HY4 = "tencent/hy4-flash";
  // DeepInfra configured and on: it is Hy4's only upstream, so its pause is what the guard refuses.
  const WITH_DEEPINFRA = { ...BASE_ENV, DEEPINFRA_API_KEY: "di-test", DEEPINFRA_STATUS: "on" };

  const override = (service: Service, key: string) => db(service).prepare("SELECT value FROM settings WHERE key = ?").get(`override:${key}`) as { value: string } | undefined;

  /** A fetcher that keeps what the Slack posts said, for the run's alerts. */
  function slackCapture(): { posts: string[]; fetcher: (url: string, init?: RequestInit) => Promise<Response> } {
    const posts: string[] = [];
    return {
      posts,
      fetcher: async (_url: string, init?: RequestInit) => {
        posts.push(typeof init?.body === "string" ? init.body : "");
        return new Response("ok");
      },
    };
  }

  it("a Hy4 burst on DeepInfra is not a pause: it is Hy4's last upstream", async () => {
    const service = await createService({ OPEN_ADMISSION: "true", ...WITH_DEEPINFRA, SLACK_ALERT_WEBHOOK_URL: "https://hooks.slack.com/services/test" });
    insertMinutes(service, Math.floor(NOW / 60_000), "deepinfra", HY4, 20, 5);
    const { posts, fetcher } = slackCapture();
    await runUpstreamSafety(service.env as never, fetcher as never, () => NOW);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(override(service, "providerStatus.deepinfra"), undefined, "DeepInfra is still on");
    assert.equal((await service.directory().takeAutoPauseQueue(NOW)).length, 0, "the queue row is dropped");
    assert.match(posts.join("\n"), /left deepinfra on \(last upstream for .*Hy4 Flash\)/);
  });

  it("Open Relay and DeepInfra failing in the same check pause neither: it is likely our side", async () => {
    const service = await createService({ OPEN_ADMISSION: "true", ...WITH_DEEPINFRA, SLACK_ALERT_WEBHOOK_URL: "https://hooks.slack.com/services/test" });
    const minute = Math.floor(NOW / 60_000);
    insertMinutes(service, minute, "openrelay", MODEL, 20, 5);
    insertMinutes(service, minute, "deepinfra", HY4, 20, 5);
    const { posts, fetcher } = slackCapture();
    await runUpstreamSafety(service.env as never, fetcher as never, () => NOW);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(override(service, "providerStatus.openrelay"), undefined, "Open Relay is still on");
    assert.equal(override(service, "providerStatus.deepinfra"), undefined, "DeepInfra is still on");
    assert.equal((await service.directory().takeAutoPauseQueue(NOW)).length, 0, "both queue rows are dropped");
    assert.ok(posts.join("\n").includes("nothing paused"), posts.join("\n"));
  });

  it("a DeepSeek burst on Open Relay still pauses it while Luminal and DeepInfra can serve", async () => {
    const service = await createService({ OPEN_ADMISSION: "true", ...WITH_DEEPINFRA, SLACK_ALERT_WEBHOOK_URL: "https://hooks.slack.com/services/test" });
    insertMinutes(service, Math.floor(NOW / 60_000), "openrelay", MODEL, 20, 5);
    const { posts, fetcher } = slackCapture();
    await runUpstreamSafety(service.env as never, fetcher as never, () => NOW);
    await new Promise((resolve) => setTimeout(resolve, 0));
    const setting = override(service, "providerStatus.openrelay");
    assert.ok(setting, "Open Relay is paused");
    assert.equal(JSON.parse(setting!.value), "paused");
    assert.ok(posts.join("\n").includes("openrelay failed 5 of 20"), posts.join("\n"));
  });

  it("ENG-897: a DeepSeek burst on Open Relay pauses it provider-wide and names every affected model", async () => {
    const KIMI = "moonshotai/kimi-k3.1-pro";
    const service = await createService({
      OPEN_ADMISSION: "true",
      ...WITH_DEEPINFRA,
      OPENRELAY_MODELS: [MODEL, KIMI].join(","),
      DEEPINFRA_MODELS: [MODEL, KIMI].join(","),
      ALERT_EMAIL_TO: "owner@example.com",
      SLACK_ALERT_WEBHOOK_URL: "https://hooks.slack.com/services/test",
    }, { email: true });
    insertMinutes(service, Math.floor(NOW / 60_000), "openrelay", MODEL, 20, 5);
    const { posts, fetcher } = slackCapture();
    await runUpstreamSafety(service.env as never, fetcher as never, () => NOW);
    await new Promise((resolve) => setTimeout(resolve, 0));
    const setting = override(service, "providerStatus.openrelay");
    assert.ok(setting, "Open Relay is paused");
    assert.equal(JSON.parse(setting!.value), "paused");
    const slack = posts.join("\n");
    assert.match(slack, /provider-wide/);
    assert.match(slack, /Kimi K3\.1/);
    const mail = service.calls.emails.map((call) => decode(call.raw)).find((entry) => entry.subject.includes("auto-paused openrelay"));
    assert.ok(mail, "the auto-pause email was sent");
    assert.match(mail!.body, /provider-wide/);
    assert.match(mail!.body, /Kimi K3\.1/);
  });

  it("a pause applied earlier in the run cannot take a model's second-to-last upstream too", async () => {
    // Rows stay queued across runs and `config` is read once per run, so the queue can hold one
    // model on two upstreams while only one is failing now. Luminal is out of credit; the queue
    // holds DeepSeek on Open Relay from an earlier run, and this run decides DeepSeek on DeepInfra.
    // The first pause must count for the second job, or both go and DeepSeek is left dark.
    const service = await createService({ OPEN_ADMISSION: "true", ...WITH_DEEPINFRA, LUMINAL_CREDIT_USD: "0", SLACK_ALERT_WEBHOOK_URL: "https://hooks.slack.com/services/test" });
    db(service).prepare("INSERT INTO auto_pause (upstream, model, at, queue_id) VALUES ('openrelay', ?, ?, ?)").run(MODEL, NOW - 60_000, NOW - 60_000);
    insertMinutes(service, Math.floor(NOW / 60_000), "deepinfra", MODEL, 20, 5);
    const { posts, fetcher } = slackCapture();
    await runUpstreamSafety(service.env as never, fetcher as never, () => NOW);
    await new Promise((resolve) => setTimeout(resolve, 0));
    const openrelay = override(service, "providerStatus.openrelay");
    assert.ok(openrelay, "Open Relay is paused: DeepInfra can still serve DeepSeek");
    assert.equal(JSON.parse(openrelay!.value), "paused");
    assert.equal(override(service, "providerStatus.deepinfra"), undefined, "DeepInfra is left on: it is DeepSeek's last upstream now");
    assert.equal((await service.directory().takeAutoPauseQueue(NOW)).length, 0, "both queue rows are gone");
    assert.match(posts.join("\n"), /left deepinfra on \(last upstream for .*DeepSeek/);
  });

  it("POST /admin/config refuses to pause a model's last upstream without force", async () => {
    const service = await createService({ OPEN_ADMISSION: "true", ...WITH_DEEPINFRA, GITHUB_CLIENT_ID: "gh-client", GITHUB_CLIENT_SECRET: "gh-secret", TOKEN_SIGNING_KEY: SIGNING_KEY });
    const admin = await adminCookie(service);
    const post = (body: Record<string, unknown>) => service.request("POST", "/admin/config", { headers: { cookie: admin }, body });
    const refused = await post({ "providerStatus.deepinfra": "paused" });
    assert.equal(refused.status, 409);
    const body = (await refused.json()) as { error: { code: string; message: string } };
    assert.equal(body.error.code, "last_upstream");
    assert.match(body.error.message, /hy4|Hy4 Flash/);
    assert.equal(override(service, "providerStatus.deepinfra"), undefined, "nothing was written");
    // Forced: the operator means it.
    assert.equal((await post({ "providerStatus.deepinfra": "paused", force: true })).status, 200);
    const setting = override(service, "providerStatus.deepinfra");
    assert.ok(setting);
    assert.equal(JSON.parse(setting!.value), "paused");
  });

  it("with DeepInfra paused, Fireworks is Hy4 Flash's last upstream: pausing Fireworks is refused (ENG-604)", async () => {
    const service = await createService({ OPEN_ADMISSION: "true", ...WITH_DEEPINFRA, FIREWORKS_API_KEY: "fw_test_secret", GITHUB_CLIENT_ID: "gh-client", GITHUB_CLIENT_SECRET: "gh-secret", TOKEN_SIGNING_KEY: SIGNING_KEY });
    const admin = await adminCookie(service);
    const post = (body: Record<string, unknown>) => service.request("POST", "/admin/config", { headers: { cookie: admin }, body });
    // ENG-751: Fireworks is now the Ultra Fast entry's only upstream, so even while DeepInfra
    // serves Hy4 a plain pause is refused (the warning names DeepSeek V4.1 Flash Ultra Fast) and
    // an operator who means it forces it.
    const engines = await post({ "providerStatus.fireworks": "paused" });
    assert.equal(engines.status, 409);
    assert.match(((await engines.json()) as any).error.message, /DeepSeek V4\.1 Flash Ultra Fast/);
    assert.equal((await post({ "providerStatus.fireworks": "paused", force: true })).status, 200);
    assert.equal((await post({ "providerStatus.fireworks": "on" })).status, 200);
    // DeepInfra forced off: Hy4's only upstream is Fireworks now.
    assert.equal((await post({ "providerStatus.deepinfra": "paused", force: true })).status, 200);
    const refused = await post({ "providerStatus.fireworks": "paused" });
    assert.equal(refused.status, 409);
    const body = (await refused.json()) as { error: { code: string; message: string } };
    assert.equal(body.error.code, "last_upstream");
    // Hy4 Flash, and GLM 5.3 Flash too: DeepInfra is its only upstream.
    assert.match(body.error.message, /Hy4 Flash/);
    const unchanged = override(service, "providerStatus.fireworks");
    assert.ok(unchanged);
    assert.equal(JSON.parse(unchanged!.value), "on", "the refused pause wrote nothing: Fireworks is still on");
    // Forced: the operator means it.
    assert.equal((await post({ "providerStatus.fireworks": "paused", force: true })).status, 200);
    const setting = override(service, "providerStatus.fireworks");
    assert.ok(setting);
    assert.equal(JSON.parse(setting!.value), "paused");
  });
});

/**
 * ENG-1164: GitHub Copilot's requests are refused (400) by Relace. When Relace is the first
 * choice, the router starts them on the next upstream instead, so the refusal is not recorded
 * as an attempt error; with no other upstream the route stands.
 */
describe("ENG-1164 Copilot avoids Relace", () => {
  const routed = (provider: Upstream, backups?: Upstream[], fallback = false) =>
    avoidProviderForClient({ model: onUpstream(deepseek, provider), provider, fallback, backups }, deepseek, "relace");

  it("starts a Relace-first request on the next upstream and drops Relace", () => {
    const served = routed("relace", ["openrelay"])!;
    assert.equal(served.provider, "openrelay");
    assert.equal(served.model.provider, "openrelay");
    assert.equal(served.model.upstreamModel, "openrelay/deepseek-v4.1-flash");
    assert.deepEqual(served.backups, []);
  });

  it("drops Relace from the backups when another upstream is first", () => {
    const served = routed("openrelay", ["relace", "deepinfra"])!;
    assert.equal(served.provider, "openrelay");
    assert.deepEqual(served.backups, ["deepinfra"]);
  });

  it("returns a route without Relace unchanged", () => {
    const original = { model: onUpstream(deepseek, "openrelay"), provider: "openrelay" as Upstream, fallback: false, backups: ["deepinfra"] as Upstream[] };
    assert.equal(avoidProviderForClient(original, deepseek, "relace"), original);
  });

  it("keeps Relace when it is the only upstream", () => {
    const original = { model: onUpstream(deepseek, "relace"), provider: "relace" as Upstream, fallback: false };
    const served = avoidProviderForClient(original, deepseek, "relace");
    assert.equal(served, original);
    assert.equal(served!.provider, "relace");
    const withRelaceBackup = { ...original, backups: ["relace"] as Upstream[] };
    assert.equal(avoidProviderForClient(withRelaceBackup, deepseek, "relace"), withRelaceBackup, "a backup that is Relace too is no way out");
  });

  it("keeps the fallback flag", () => {
    assert.equal(routed("relace", ["openrelay"], true)!.fallback, true);
  });
});
