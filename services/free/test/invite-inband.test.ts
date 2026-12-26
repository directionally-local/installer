import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { ADMIN_ID, allowServerKeys, authorize, completion, createService, finishGitHub, MODEL, sse, submitDetails, usage, type Service, type Tokens } from "./harness.js";
import { adminCookie } from "./admin-web.js";
import { WEEK_MS, weekStart } from "../src/week.js";
import { realisticPromptTokens } from "../src/quota.js";

/**
 * ENG-1136: the invite line is never put in a 200 answer (ENG-687's in-answer line, both as the
 * first content of a JSON answer and as a leading SSE chunk, is gone). It stays on the Free
 * cap-hit refusal, which is a 402 message, not a model answer.
 */

const OLD = "2015-01-01T00:00:00Z";
const REWARD = 10_000_000;

type Request = Service["request"];
const from = (service: Service, ip: string): Request => (method, path, options = {}) => service.request(method, path, { ...options, ip });

let keys = 0;

/** Device sign-in from one network, then a server key (from referral-reward.test.ts). */
async function signUp(service: Service, who: { id: number; login: string; ip?: string }): Promise<{ token: string }> {
  const { ip, ...user } = who;
  const request = from(service, ip ?? `198.51.100.${user.id % 250}`);
  const issued = (await (await request("POST", "/v1/device/code", { body: {} })).json()) as { device_code: string; user_code: string };
  const { state, cookie } = await authorize(request, issued.user_code);
  let page = (await finishGitHub(request, { createdAt: OLD, ...user }, state, cookie)).page;
  if (page.includes('action="/device/details"')) ({ page } = await submitDetails(request, page));
  const token = await request("POST", "/v1/device/token", { body: { device_code: issued.device_code } });
  assert.equal(token.status, 200, `${user.login}: ${page}`);
  const tokens = (await token.json()) as Tokens;
  allowServerKeys(service, user.id);
  const key = await request("POST", "/v1/keys", { token: tokens.access_token, body: { name: `inband-${user.id}-${++keys}` } });
  assert.equal(key.status, 201, await key.clone().text());
  return { token: ((await key.json()) as { key: string }).key };
}

async function openService(vars: Record<string, string> = {}): Promise<{ service: Service; admin: string }> {
  const service = await createService({ OPEN_ADMISSION: "true", OPENROUTER_API_KEY: "k", GLOBAL_WEEKLY_USD_CAP: "250", GLOBAL_TOTAL_USD_CAP: "1000", ...vars });
  service.setOpenRouter(() => completion(usage(10, 10)));
  const admin = await adminCookie(service);
  return { service, admin };
}

async function setConfig(service: Service, admin: string, body: Record<string, unknown>): Promise<void> {
  const response = await service.request("POST", "/admin/config", { headers: { cookie: await adminCookie(service) }, body });
  assert.equal(response.status, 200, await response.clone().text());
}

const chat = (service: Service, key: string, extra: Record<string, unknown> = {}) =>
  service.request("POST", "/v1/chat/completions", { token: key, body: { model: MODEL, messages: [{ role: "user", content: "hello" }], ...extra } });

/** The Free cap-hit refusal (402) is not a model answer: it still carries the invite line (ENG-1136). */
const freeChat = (service: Service, key: string) =>
  service.request("POST", "/v1/chat/completions", { token: key, body: { model: MODEL, messages: [{ role: "user", content: "hello" }] } });

function db(service: Service): DatabaseSync {
  service.directory();
  return (service.namespaces.DIRECTORY!.instances.get("directory")!.state as unknown as { db: DatabaseSync }).db;
}

/** The first SSE data chunk's delta.content. */
function firstStreamContent(text: string): string {
  for (const block of text.split("\n\n")) {
    if (!block.startsWith("data: ")) continue;
    const data = block.slice("data: ".length);
    if (data === "[DONE]") break;
    const chunk = JSON.parse(data) as { choices?: Array<{ delta?: { content?: string } }> };
    return chunk.choices?.[0]?.delta?.content ?? "";
  }
  return "";
}

describe("ENG-1136: no invite line in any 200 answer", () => {
  it("never puts the invite line in a JSON 200 answer or its headers, in the first week or the next", async () => {
    const { service, admin } = await openService();
    await setConfig(service, admin, { referralRewardRealTokens: REWARD });
    const { token } = await signUp(service, { id: 9201, login: "inband", ip: "198.51.100.201" });

    for (const week of [0, 1]) {
      service.clock.now = weekStart(service.clock.now) + week * WEEK_MS + 60_000;
      const response = await chat(service, token);
      assert.equal(response.status, 200, await response.clone().text());
      const body = (await response.json()) as { choices: Array<{ message: { content: string } }> };
      assert.equal(body.choices[0]!.message.content, "hi", "the answer is the provider's own");
      assert.equal(JSON.stringify(body).includes("invite a friend"), false, JSON.stringify(body));
      assert.equal(response.headers.get("x-dl-notice"), null, "the invite line is not in a header either");
    }
  });

  it("keeps the stream answer's first chunk the provider's own, with no invite lead", async () => {
    const { service, admin } = await openService();
    await setConfig(service, admin, { referralRewardRealTokens: REWARD });
    const { token } = await signUp(service, { id: 9211, login: "streaminvite", ip: "198.51.100.211" });
    service.setOpenRouter(() =>
      sse([
        JSON.stringify({ choices: [{ index: 0, delta: { role: "assistant", content: "hi" } }] }),
        JSON.stringify({ choices: [], usage: usage(10, 10) }),
      ]),
    );

    const response = await chat(service, token, { stream: true });
    assert.equal(response.status, 200, await response.clone().text());
    assert.match(response.headers.get("content-type") ?? "", /text\/event-stream/);
    assert.equal(response.headers.get("x-dl-notice"), null);
    const text = await response.text();
    assert.equal(firstStreamContent(text), "hi");
    assert.equal(text.includes("invite a friend"), false, text);
    assert.equal(text.includes("[dl.new]"), false, text);
  });

  it("keeps the invite line on the Free cap-hit refusal (a 402, not a model answer)", async () => {
    // A Free account past its week's cap (ENG-1136): the refusal still carries the invite line,
    // and the 402 body is not a model answer, so it is the one place the line stays.
    const { service, admin } = await openService();
    await setConfig(service, admin, { freePlan: "on", freePlanWeeklyRealTokens: 5000, referralRewardRealTokens: REWARD });
    const { token } = await signUp(service, { id: 9251, login: "caprefusal", ip: "198.51.100.252" });
    assert.equal(await service.account(9251).startFreePlan(service.clock.now), true);
    // Fill the week's 321 counted tokens (5,000 real at the plan mix) directly on the account's meter.
    const account = (service.namespaces.ACCOUNT!.instances.get("gh:9251") as { state: { db: DatabaseSync } }).state;
    account.db.prepare("INSERT OR REPLACE INTO model_usage (week_start, model, counted, prompt, cached, output) VALUES (?, ?, ?, ?, ?, ?)").run(weekStart(service.clock.now), MODEL, 400, 0, 0, 0);
    const refused = await freeChat(service, token);
    assert.equal(refused.status, 402, await refused.clone().text());
    const error = ((await refused.json()) as { error: { message: string } }).error;
    assert.match(error.message, new RegExp(`invite a friend: https://dl\\.new/r/caprefusal\\. you both get 10M tokens, valid for 30 days, up to 3 friends\\.$`), error.message);
  });

  it("leaves the invite line out when the reward is off", async () => {
    const { service } = await openService();
    const { token } = await signUp(service, { id: 9221, login: "rewardoff", ip: "198.51.100.221" });
    const response = await chat(service, token);
    assert.equal(response.status, 200, await response.clone().text());
    const body = (await response.json()) as { choices: Array<{ message: { content: string } }> };
    assert.equal(body.choices[0]!.message.content, "hi");
    assert.ok(!body.choices[0]!.message.content.includes("invite a friend"));
    assert.ok(!(response.headers.get("x-dl-notice") ?? "").includes("invite a friend"));
  });

  it("leaves the invite line out for an admin (unmetered) account", async () => {
    const { service, admin } = await openService();
    await setConfig(service, admin, { referralRewardRealTokens: REWARD });
    const { token } = await signUp(service, { id: ADMIN_ID, login: "owner", ip: "198.51.100.231" });
    const response = await chat(service, token);
    assert.equal(response.status, 200, await response.clone().text());
    const body = (await response.json()) as { choices: Array<{ message: { content: string } }> };
    assert.equal(body.choices[0]!.message.content, "hi");
    assert.ok(!body.choices[0]!.message.content.includes("invite a friend"));
    assert.ok(!(response.headers.get("x-dl-notice") ?? "").includes("invite a friend"));
  });

  it("does not put the invite line on a non-200 answer and still serves the next request clean", async () => {
    const { service, admin } = await openService();
    await setConfig(service, admin, { referralRewardRealTokens: REWARD });
    const { token } = await signUp(service, { id: 9231, login: "upstreamfail", ip: "198.51.100.241" });
    service.setOpenRouter(() => new Response(JSON.stringify({ error: { message: "upstream down" } }), { status: 500, headers: { "content-type": "application/json" } }));

    const failed = await chat(service, token);
    assert.notEqual(failed.status, 200, await failed.clone().text());
    const failedText = await failed.text();
    assert.ok(!failedText.includes("invite a friend"));
    assert.ok(!(failed.headers.get("x-dl-notice") ?? "").includes("invite a friend"));

    service.setOpenRouter(() => completion(usage(10, 10)));
    const served = await chat(service, token);
    assert.equal(served.status, 200, await served.clone().text());
    const body = (await served.json()) as { choices: Array<{ message: { content: string } }> };
    assert.equal(body.choices[0]!.message.content, "hi");
    assert.equal(served.headers.get("x-dl-notice"), null);
  });

  it("settles and bills the prompt estimate when a stream is cancelled after headers, with the provider's chunk first (ENG-1098, ENG-1136)", async () => {
    const { service, admin } = await openService();
    await setConfig(service, admin, { referralRewardRealTokens: REWARD });
    const { token } = await signUp(service, { id: 9241, login: "cancelinvite", ip: "198.51.100.251" });
    const encoder = new TextEncoder();
    const providerChunk = `data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: "assistant", content: "" } }] })}\n\n`;
    service.setOpenRouter(() =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode(providerChunk));
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      ),
    );
    const body = { model: MODEL, messages: [{ role: "user", content: "x".repeat(40000) }], stream: true };
    const response = await service.request("POST", "/v1/chat/completions", { token, body });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("x-dl-notice"), null);
    const reader = response.body!.getReader();
    const first = await reader.read();
    assert.equal(first.done, false);
    const firstText = new TextDecoder().decode(first.value);
    assert.equal(firstText, providerChunk, "the first chunk is the provider's own");
    assert.equal(firstText.includes("invite a friend"), false, firstText);
    await reader.cancel();

    const promptTokens = realisticPromptTokens(Math.ceil(new TextEncoder().encode(JSON.stringify(body)).length / 2));
    const me = (await (await service.request("GET", "/v1/me", { token })).json()) as { pools: Record<string, { usedThisWeek: number }> };
    assert.equal(me.pools.deepseek!.usedThisWeek, promptTokens);
    const rows = db(service).prepare("SELECT status, charged_tokens FROM requests ORDER BY id").all() as Array<{ status: string; charged_tokens: number }>;
    assert.equal(rows.length, 1);
    assert.deepEqual([rows[0]!.status, rows[0]!.charged_tokens], ["no_usage", promptTokens]);

    service.clock.now += 31 * 60_000;
    assert.equal(await service.account(9241).sweep(service.clock.now), 0);
    const after = (await (await service.request("GET", "/v1/me", { token })).json()) as { pools: Record<string, { usedThisWeek: number }> };
    assert.equal(after.pools.deepseek!.usedThisWeek, promptTokens);
  });
});
