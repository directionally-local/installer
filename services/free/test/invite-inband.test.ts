import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { ADMIN_ID, allowServerKeys, authorize, completion, createService, finishGitHub, MODEL, sse, submitDetails, usage, type Service, type Tokens } from "./harness.js";
import { adminCookie } from "./admin-web.js";
import { WEEK_MS, weekStart } from "../src/week.js";
import { realisticPromptTokens } from "../src/quota.js";

/**
 * ENG-687: old dl clients never call POST /v1/invite/shown, so the router puts the invite line
 * in the answer itself, once a week per account, for every client version. Same wording as the
 * Free cap message (no days suffix), only on a 200 answer.
 */

const OLD = "2015-01-01T00:00:00Z";
const REWARD = 100_000_000;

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

const inviteLine = (login: string) => `invite a friend: https://dl.new/r/${login}. you both get 100M tokens.`;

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

describe("ENG-687: the invite line in the answer", () => {
  it("puts the invite line in a JSON 200 answer once a week, then again the next week", async () => {
    const { service, admin } = await openService();
    await setConfig(service, admin, { referralRewardRealTokens: REWARD });
    const { token } = await signUp(service, { id: 9201, login: "inband", ip: "198.51.100.201" });
    const line = inviteLine("inband");

    const first = await chat(service, token);
    assert.equal(first.status, 200, await first.clone().text());
    const firstBody = (await first.json()) as { choices: Array<{ message: { content: string } }> };
    assert.ok(firstBody.choices[0]!.message.content.startsWith(`[dl.new] ${line}\n\n`), firstBody.choices[0]!.message.content);
    assert.equal(first.headers.get("x-dl-notice"), line);

    const second = await chat(service, token);
    assert.equal(second.status, 200, await second.clone().text());
    const secondBody = (await second.json()) as { choices: Array<{ message: { content: string } }> };
    assert.equal(secondBody.choices[0]!.message.content, "hi");
    assert.ok(!secondBody.choices[0]!.message.content.includes("invite a friend"));
    assert.ok(!(second.headers.get("x-dl-notice") ?? "").includes("invite a friend"));

    service.clock.now = weekStart(service.clock.now) + WEEK_MS;
    const nextWeek = await chat(service, token);
    assert.equal(nextWeek.status, 200, await nextWeek.clone().text());
    const nextBody = (await nextWeek.json()) as { choices: Array<{ message: { content: string } }> };
    assert.ok(nextBody.choices[0]!.message.content.startsWith(`[dl.new] ${line}\n\n`), nextBody.choices[0]!.message.content);
    assert.equal(nextWeek.headers.get("x-dl-notice"), line);
  });

  it("puts the invite line in the first SSE chunk of a stream 200 answer, once a week", async () => {
    const { service, admin } = await openService();
    await setConfig(service, admin, { referralRewardRealTokens: REWARD });
    const { token } = await signUp(service, { id: 9211, login: "streaminvite", ip: "198.51.100.211" });
    const line = inviteLine("streaminvite");
    service.setOpenRouter(() =>
      sse([
        JSON.stringify({ choices: [{ index: 0, delta: { content: "hi" } }] }),
        JSON.stringify({ choices: [], usage: usage(10, 10) }),
      ]),
    );

    const first = await chat(service, token, { stream: true });
    assert.equal(first.status, 200, await first.clone().text());
    assert.match(first.headers.get("content-type") ?? "", /text\/event-stream/);
    assert.equal(first.headers.get("x-dl-notice"), line);
    const firstText = await first.text();
    assert.equal(firstStreamContent(firstText), `[dl.new] ${line}\n\n`);

    const second = await chat(service, token, { stream: true });
    assert.equal(second.status, 200, await second.clone().text());
    const secondText = await second.text();
    assert.equal(firstStreamContent(secondText), "hi");
    assert.ok(!secondText.includes("invite a friend"));
    assert.ok(!(second.headers.get("x-dl-notice") ?? "").includes("invite a friend"));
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

  it("does not put the invite line on a non-200 answer and does not consume the weekly claim", async () => {
    const { service, admin } = await openService();
    await setConfig(service, admin, { referralRewardRealTokens: REWARD });
    const { token } = await signUp(service, { id: 9231, login: "upstreamfail", ip: "198.51.100.241" });
    const line = inviteLine("upstreamfail");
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
    assert.ok(body.choices[0]!.message.content.startsWith(`[dl.new] ${line}\n\n`), body.choices[0]!.message.content);
    assert.equal(served.headers.get("x-dl-notice"), line);
  });

  it("settles and bills the prompt estimate when a notice-wrapped stream is cancelled after headers (ENG-1098)", async () => {
    const { service, admin } = await openService();
    await setConfig(service, admin, { referralRewardRealTokens: REWARD });
    const { token } = await signUp(service, { id: 9241, login: "cancelinvite", ip: "198.51.100.251" });
    const line = inviteLine("cancelinvite");
    const encoder = new TextEncoder();
    service.setOpenRouter(() =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: "assistant", content: "" } }] })}\n\n`));
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      ),
    );
    const body = { model: MODEL, messages: [{ role: "user", content: "x".repeat(40000) }], stream: true };
    const response = await service.request("POST", "/v1/chat/completions", { token, body });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("x-dl-notice"), line);
    const reader = response.body!.getReader();
    const first = await reader.read();
    assert.equal(first.done, false);
    const firstText = new TextDecoder().decode(first.value);
    assert.ok(firstText.includes("[dl.new] invite a friend"), firstText);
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
