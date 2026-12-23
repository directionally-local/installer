import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { ADMIN_ID, completion, createInvite, createService, luminalUsage, MODEL, type OpenRouterHandler, type Service } from "./harness.js";

const MINUTE = 60_000;
const SLOW = /^dl free tier: Luminal is slowing people down \((\d+)% of requests in 10 min\)$/;
const BACK = "dl free tier: Luminal back to normal";

function decodeEmail(raw: string): { subject: string; body: string } {
  const [head, body] = raw.split("\r\n\r\n") as [string, string];
  const subject = /\r\nSubject: ([^\r\n]*)\r\n/.exec(head)![1]!;
  const text = new TextDecoder().decode(Uint8Array.from(atob(body.replace(/\r\n/g, "")), (char) => char.charCodeAt(0)));
  return { subject, body: text.replace(/\r\n/g, "\n") };
}

const emails = (service: Service) => service.calls.emails.map((email) => decodeEmail(email.raw));
const slowEmails = (service: Service) => emails(service).filter((email) => SLOW.test(email.subject));
const luminalEmails = (service: Service) => emails(service).filter((email) => email.subject.includes("Luminal") && !email.subject.includes("credit"));

async function setup(vars: Record<string, string> = {}) {
  const service = await createService({ LUMINAL_API_KEY: "lum-test-key", PRIMARY_UPSTREAM: "luminal", ALERT_EMAIL_TO: "owner@example.com", LUMINAL_FIRST_BYTE_TIMEOUT_SECONDS: "0.05", ...vars }, { email: true });
  // `admin` is the owner's own sign-in token (the admin is counted in the alert's traffic); the
  // dashboard session is for /admin.
  const admin = (await service.signIn({ id: ADMIN_ID, login: "owner" })).access_token;
  const people: string[] = [];
  // Three: sign-ups from one address are limited to three.
  for (let id = 100; id < 103; id++) people.push((await service.signIn({ id, login: `person${id}` }, { invite: await createInvite(service) })).access_token);
  return { service, admin, people };
}

let ips = 0;
/** One chat request, 10 s after the last, from a fresh address. */
async function chat(service: Service, token: string): Promise<Response> {
  service.clock.now += 10_000;
  const response = await service.request("POST", "/v1/chat/completions", { token, ip: `10.9.${Math.floor(++ips / 250) % 250}.${ips % 250}`, body: { model: MODEL, messages: [{ role: "user", content: "hi" }] } });
  await response.text();
  return response;
}

const ok = () => completion(luminalUsage(10, 10));
const busy = () => new Response(JSON.stringify({ error: { message: "slow down" } }), { status: 429, headers: { "retry-after": "2" } });
const down = () => new Response("down", { status: 503 });
const hang = (_body: unknown, init: RequestInit) => new Promise<Response>((_resolve, reject) => init.signal?.addEventListener("abort", () => reject(new Error("aborted"))));

/** Luminal answers from `script` in order, then `ok`. */
function script(service: Service, answers: OpenRouterHandler[]): void {
  const queue = [...answers];
  service.setLuminal((body, init) => (queue.shift() ?? ok)(body, init));
}

function db(service: Service): DatabaseSync {
  service.directory();
  return (service.namespaces.DIRECTORY!.instances.get("directory")!.state as unknown as { db: DatabaseSync }).db;
}

async function adminCookie(service: Service): Promise<string> {
  const start = await service.request("GET", "/admin/signin");
  const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
  const oauth = start.headers.get("set-cookie")!.split(";")[0]!;
  const done = await service.request("GET", `/device/callback?code=${encodeURIComponent(JSON.stringify({ id: ADMIN_ID, login: "owner" }))}&state=${encodeURIComponent(state)}`, { headers: { cookie: oauth, origin: "null", "sec-fetch-site": "same-origin" } });
  return done.headers.getSetCookie().find((value) => value.startsWith("__Host-dl_admin="))!;
}

const csrfOf = (html: string) => /name="csrf" value="([0-9a-f]{64})"/.exec(html)![1]!;

describe("Luminal slowing people down", () => {
  it("counts a Luminal 429 as rate_limited, apart from errors and timeouts", async () => {
    const { service, people } = await setup();
    script(service, [busy, down, hang, ok]);
    assert.equal((await chat(service, people[0]!)).status, 503);
    assert.equal((await chat(service, people[0]!)).status, 503);
    assert.equal((await chat(service, people[0]!)).status, 503);
    assert.equal((await chat(service, people[0]!)).status, 200);
    const rows = db(service).prepare("SELECT status, upstream_error, upstream_outcome FROM requests WHERE upstream = 'luminal' ORDER BY id").all();
    assert.deepEqual(
      rows.map((row) => ({ ...row })),
      [
        { status: "upstream_busy", upstream_error: 1, upstream_outcome: "rate_limited" },
        { status: "upstream_error", upstream_error: 1, upstream_outcome: "error" },
        { status: "upstream_timeout", upstream_error: 1, upstream_outcome: "timeout" },
        { status: "ok", upstream_error: 0, upstream_outcome: "ok" },
      ],
    );
  });

  it("retires stale Luminal slowdown and recovery emails", async () => {
    const { service, people } = await setup();
    service.setLuminal(busy);
    for (let index = 0; index < 10; index++) await chat(service, people[index % 3]!);
    assert.deepEqual(slowEmails(service), []);
    service.clock.now += 40 * MINUTE;
    service.setLuminal(ok);
    await chat(service, people[0]!);
    assert.deepEqual(luminalEmails(service), []);
  });
});

describe("switching upstream from /admin", () => {
  it("shows who serves, and switches with the session, the CSRF token and a same-origin post, logged", async () => {
    const { service, people, admin } = await setup();
    const cookie = await adminCookie(service);
    const page = await (await service.request("GET", "/admin?view=tools", { headers: { cookie } })).text();
    assert.match(page, /<section class="card" id="upstream" aria-label="Routing">\n<h2>Routing<\/h2>/);
    assert.match(page, /<button type="button" class="btn primary" disabled aria-pressed="true">Luminal<\/button>/);
    assert.match(page, /<form method="post" action="\/admin\/dashboard\/upstream"><input type="hidden" name="csrf" value="[0-9a-f]{64}"><input type="hidden" name="upstream" value="openrouter"><button class="btn" type="submit">OpenRouter<\/button><\/form>/);
    const csrf = csrfOf(page);
    const post = (form: Record<string, string>, headers: Record<string, string> = { cookie, origin: "https://free.test" }) => service.request("POST", "/admin/dashboard/upstream", { headers, form });

    assert.equal((await post({ upstream: "openrouter" })).status, 403, "no CSRF token");
    assert.equal((await post({ upstream: "openrouter", csrf: "0".repeat(64) })).status, 403, "wrong CSRF token");
    assert.equal((await post({ upstream: "openrouter", csrf }, { cookie, origin: "https://evil.test" })).status, 403, "cross-site");
    assert.equal((await post({ upstream: "openrouter", csrf }, { origin: "https://free.test" })).status, 401, "no session");
    const member = await service.request("POST", "/admin/dashboard/upstream", { token: people[0]!, headers: { origin: "https://free.test" }, form: { upstream: "openrouter", csrf } });
    assert.equal(member.status, 401, "a bearer token isn't a dashboard session");
    assert.equal((await post({ upstream: "elsewhere", csrf })).status, 400);
    const config = async () => (await (await service.request("GET", "/admin/config", { headers: { cookie: await adminCookie(service) } })).json()) as { effective: { primaryUpstream: string }; log: Array<Record<string, unknown>> };
    assert.equal((await config()).effective.primaryUpstream, "luminal", "nothing changed yet");

    const done = await post({ upstream: "openrouter", csrf });
    assert.equal(done.status, 303);
    assert.equal(done.headers.get("location"), "/admin?view=tools#upstream");
    const after = await config();
    assert.equal(after.effective.primaryUpstream, "openrouter");
    assert.deepEqual(after.log[0], { ...after.log[0], key: "primaryUpstream", oldValue: "(env)", newValue: "openrouter", changedByLogin: "owner" });
    const luminalCalls = service.calls.luminal.length;
    assert.equal((await chat(service, people[0]!)).status, 200);
    assert.equal(service.calls.luminal.length, luminalCalls, "the next request goes to OpenRouter");
    assert.equal(service.calls.openRouter.length, 1);

    const switched = await (await service.request("GET", "/admin?view=tools", { headers: { cookie } })).text();
    assert.match(switched, /<button type="button" class="btn primary" disabled aria-pressed="true">OpenRouter<\/button>/);
    assert.match(switched, /<input type="hidden" name="upstream" value="luminal"><button class="btn" type="submit">Luminal<\/button>/);
    assert.equal((await post({ upstream: "luminal", csrf })).status, 303);
    assert.equal((await config()).effective.primaryUpstream, "luminal");
  });

  it("accepts a form post whose Origin the browser hid as null, and still refuses a cross-site one", async () => {
    const { service } = await setup();
    const cookie = await adminCookie(service);
    const csrf = csrfOf(await (await service.request("GET", "/admin?view=tools", { headers: { cookie } })).text());
    const post = (headers: Record<string, string>) =>
      service.request("POST", "/admin/dashboard/upstream", { headers: { cookie, ...headers }, form: { upstream: "openrouter", csrf } });

    const accepted = await post({ origin: "null", "sec-fetch-site": "same-origin" });
    assert.equal(accepted.status, 303);
    assert.equal(accepted.headers.get("location"), "/admin?view=tools#upstream");

    const refused = await post({ origin: "null", "sec-fetch-site": "cross-site" });
    assert.equal(refused.status, 403);
    assert.match(await refused.text(), /only from the dashboard itself/);
  });

  it("refuses OpenRouter when the service has no OpenRouter key", async () => {
    const { service } = await setup({ OPENROUTER_API_KEY: "" });
    const cookie = await adminCookie(service);
    const page = await (await service.request("GET", "/admin?view=tools", { headers: { cookie } })).text();
    assert.match(page, /<button type="button" class="btn" disabled title="No OPENROUTER_API_KEY">OpenRouter<\/button>/);
    const refused = await service.request("POST", "/admin/dashboard/upstream", { headers: { cookie, origin: "https://free.test" }, form: { upstream: "openrouter", csrf: csrfOf(page) } });
    assert.equal(refused.status, 409);
    assert.match(await refused.text(), /no OPENROUTER_API_KEY/);
  });
});
