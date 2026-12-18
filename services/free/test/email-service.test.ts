import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ADMIN_ID, createService, NOW, startBrowserFlow, type Service } from "./harness.js";
import { PAID_ACCOUNT_BASE } from "../src/accounts.js";
import { policyOf } from "../src/queue.js";
import { readFreeConfig } from "../src/config.js";
import { broadcastCopyProblem, broadcastHtml, broadcastId, hasCapitals, MAX_BROADCAST_HTML, parseBroadcast } from "../src/broadcast.js";
import { bindingSender, userEmailRoute, userEmailRoutes, userEmailTransport } from "../src/user-email-send.js";
import { adminCookie } from "./admin-web.js";
import { escapeHtml } from "../../shared/src/html.js";

// After the harness: app.js loads cloudflare:workers, which the harness resolves.
const { DIGEST_CRON } = await import("../src/app.js");

/**
 * Emails to users through Cloudflare Email Service (the USER_EMAIL send_email binding), the
 * admin's test email, and broadcasts. The binding is a fake that records each message.
 */

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const RUN = Date.parse("2026-11-05T01:00:00Z");

async function scheduled(s: Service, at: number): Promise<void> {
  s.clock.now = at;
  await (s.handler as unknown as { scheduled(controller: { cron: string; scheduledTime: number }, env: never): Promise<void> }).scheduled({ cron: DIGEST_CRON, scheduledTime: at }, s.env as never);
}

async function admit(s: Service, githubId: number, login: string, at: number, email: string | null = `${login}@example.com`): Promise<void> {
  const result = await s.directory().admit({
    githubId,
    login,
    isAdmin: githubId === ADMIN_ID,
    inviteCode: undefined,
    clientDeviceId: null,
    accountTooNew: false,
    openAdmission: true,
    inviteOnly: false,
    maxActive: 50,
    policy: policyOf(readFreeConfig(s.env)),
    now: at,
  });
  assert.equal(result.ok, true);
  if (email) await s.directory().setEmail(githubId, email, false, at);
}

function rows(s: Service): Array<Record<string, unknown>> {
  return [...s.namespaces.DIRECTORY!.instances.get("directory")!.state.db.prepare("SELECT * FROM user_emails ORDER BY claimed_at").all()] as Array<Record<string, unknown>>;
}

const sentTo = (s: Service) => s.calls.userEmail.map((message) => String(message.to));

function refusal(code: string): Error {
  return Object.assign(new Error("refused"), { code });
}

describe("emails to users through Cloudflare Email Service", () => {
  it("picks the binding first, then Resend, then nothing", () => {
    const binding = { send: async () => ({ messageId: "x" }) };
    const fetcher = async () => new Response();
    assert.equal(userEmailTransport(binding, { resendApiKey: "re_key" }, fetcher)?.provider, "cloudflare");
    assert.equal(userEmailTransport(binding, { resendApiKey: undefined }, fetcher)?.provider, "cloudflare");
    assert.equal(userEmailTransport(undefined, { resendApiKey: "re_key" }, fetcher)?.provider, "resend");
    assert.equal(userEmailTransport(undefined, { resendApiKey: undefined }, fetcher), undefined);
  });

  it("splits the sender into the binding's {email, name}", () => {
    assert.deepEqual(bindingSender("sina <sina@directionallylocal.com>"), { email: "sina@directionallylocal.com", name: "sina" });
    assert.equal(bindingSender("sina@directionallylocal.com"), "sina@directionallylocal.com");
    assert.equal(bindingSender("<sina@directionallylocal.com>"), "sina@directionallylocal.com");
  });

  it("sends the welcome through the binding when there is no key, with the same copy, sender, reply-to and headers", async () => {
    const s = await createService({ OPEN_ADMISSION: "true", BROADCAST_EMAIL_PROVIDER: "cloudflare" }, { userEmail: true });
    const flow = await startBrowserFlow(s.request, { id: 200, login: "alice", email: "alice@work.example" });
    assert.match(flow.page, /signed in/);
    assert.equal(s.calls.resend.length, 0, "no key: the binding");
    assert.equal(s.calls.userEmail.length, 1);
    const message = s.calls.userEmail[0]!;
    assert.deepEqual(message.from, { email: "sina@directionallylocal.com", name: "sina" });
    assert.equal(message.to, "alice@work.example");
    assert.equal(message.replyTo, "contact@directionallylocal.com");
    assert.equal(message.subject, "you're in");
    assert.equal(message.html, undefined, "plain text only");
    const headers = message.headers as Record<string, string>;
    const link = /^<(https:\/\/free\.directionallylocal\.com\/email\/stop\?u=200&t=[A-Za-z0-9_-]+)>$/.exec(headers["List-Unsubscribe"]!)![1]!;
    assert.equal(headers["List-Unsubscribe-Post"], "List-Unsubscribe=One-Click");
    assert.deepEqual(Object.keys(headers).sort(), ["List-Unsubscribe", "List-Unsubscribe-Post"], "only allowlisted headers; Reply-To is the API field");
    assert.ok(String(message.text).endsWith(`\n\ndon't want these? ${link}\n`));
    assert.equal(rows(s)[0]!.status, "sent");
  });

  it("sends user mail through Resend, with the kind tag, whenever the key is set (even with broadcastEmailProvider cloudflare)", async () => {
    const s = await createService({ OPEN_ADMISSION: "true", RESEND_API_KEY: "re_test_key", BROADCAST_EMAIL_PROVIDER: "cloudflare" }, { userEmail: true });
    const flow = await startBrowserFlow(s.request, { id: 204, login: "dara", email: "dara@work.example" });
    assert.match(flow.page, /signed in/);
    assert.equal(s.calls.userEmail.length, 0, "Resend takes it, not the binding");
    assert.equal(s.calls.resend.length, 1);
    const body = s.calls.resend[0]!.body;
    assert.deepEqual(body.tags, [{ name: "kind", value: "welcome" }], "split opens and clicks per email");
    assert.equal((body.to as string[])[0], "dara@work.example");
  });

  it("sends sign-in codes through Resend when both providers are set", async () => {
    const s = await createService({ OPEN_ADMISSION: "true", RESEND_API_KEY: "re_test_key" }, { userEmail: true });
    const asked = await s.request("POST", "/web/auth/email/start", { body: { email: "cody@work.example" } });
    assert.equal(asked.status, 200, await asked.clone().text());
    assert.equal(s.calls.resend.length, 1, "Resend sends the code");
    assert.equal((s.calls.resend[0]!.body.to as string[])[0], "cody@work.example");
    assert.equal(s.calls.userEmail.length, 0, "never the binding");
  });

  it("sends without RESEND_API_KEY when the binding exists", async () => {
    const s = await createService({ OPEN_ADMISSION: "true" }, { userEmail: true });
    await startBrowserFlow(s.request, { id: 201, login: "bea" });
    assert.equal(s.calls.userEmail.length, 1);
  });

  it("marks a refused send failed, doesn't fail the sign-in, and retries once on the next daily run", async () => {
    const s = await createService({ OPEN_ADMISSION: "true" }, { userEmail: true });
    s.setUserEmail(() => {
      throw refusal("E_INTERNAL_SERVER_ERROR");
    });
    const flow = await startBrowserFlow(s.request, { id: 202, login: "cy" });
    assert.match(flow.page, /signed in/);
    assert.equal(rows(s)[0]!.status, "failed");
    s.setUserEmail(() => ({ messageId: "ok" }));
    await scheduled(s, RUN);
    assert.equal(s.calls.userEmail.length, 2);
    assert.equal(rows(s)[0]!.status, "sent");
    await scheduled(s, RUN + DAY);
    assert.equal(s.calls.userEmail.filter((message) => message.subject === "you're in").length, 2, "retried at most once");
  });

  it("runs the daily emails through the binding", async () => {
    const s = await createService({ OPEN_ADMISSION: "true" }, { userEmail: true });
    await admit(s, 300, "dee", RUN - 30 * HOUR);
    await scheduled(s, RUN);
    assert.deepEqual(sentTo(s), ["dee@example.com"]);
    assert.equal(s.calls.userEmail[0]!.subject, "did something get in the way?");
  });
});

describe("POST /admin/emails/test", () => {
  it("sends one email of the kind to the address, exactly as a user gets it, and touches no user record", async () => {
    const s = await createService({ OPEN_ADMISSION: "true", USER_EMAILS: "false" }, { userEmail: true });
    const admin = await adminCookie(s);
    const response = await s.request("POST", "/admin/emails/test", { headers: { cookie: await adminCookie(s) }, body: { kind: "gone_quiet", to: "me@example.org" } });
    assert.equal(response.status, 200);
    const body = (await response.json()) as { sent: boolean; provider: string; messageId: string };
    assert.deepEqual([body.sent, body.provider, body.messageId], [true, "cloudflare", "cf-1"]);
    assert.equal(s.calls.userEmail.length, 1);
    const message = s.calls.userEmail[0]!;
    assert.equal(message.to, "me@example.org");
    assert.equal(message.subject, "quick question");
    assert.match((message.headers as Record<string, string>)["List-Unsubscribe"]!, new RegExp(`/email/stop\\?u=${ADMIN_ID}&t=`));
    assert.deepEqual(rows(s), [], "no user_emails row: it counts as a send for nobody");
    // The dashboard sign-in (ENG-410) lists no person in the Directory; create none for it.
    assert.equal(await s.directory().getPerson(ADMIN_ID), undefined, "a dashboard sign-in doesn't sign the owner up");
  });

  it("sends typed copy as a broadcast would, to the admin's own address unless one is given", async () => {
    const s = await createService({ OPEN_ADMISSION: "true", USER_EMAILS: "false" }, { userEmail: true });
    // The default `to` is the admin's own contact email, so the owner is signed in (as a person).
    await s.signIn({ id: ADMIN_ID, login: "owner" });
    const admin = await adminCookie(s);
    const own = await s.request("POST", "/admin/emails/test", { headers: { cookie: await adminCookie(s) }, body: { subject: "GPT-6 is in", text: "hey,\r\n\nline two  \n\n" } });
    assert.equal(own.status, 200);
    const message = s.calls.userEmail.at(-1)!;
    assert.equal(message.to, "owner.1@example.com");
    assert.equal(message.subject, "GPT-6 is in");
    assert.match(String(message.text), /^hey,\n\nline two\n\n.*\/email\/stop\?u=1&t=/s);
    const other = await s.request("POST", "/admin/emails/test", { headers: { cookie: await adminCookie(s) }, body: { subject: "hi", text: "hey", to: "me@example.org" } });
    assert.equal(other.status, 200);
    assert.equal(s.calls.userEmail.at(-1)!.to, "me@example.org");
    assert.equal((await s.request("POST", "/admin/emails/test", { headers: { cookie: await adminCookie(s) }, body: { subject: "hi — there", text: "hey" } })).status, 400);
    assert.equal((await s.request("POST", "/admin/emails/test", { headers: { cookie: await adminCookie(s) }, body: { subject: "", text: "hey" } })).status, 400);
    assert.deepEqual(rows(s), []);
  });

  it("is for admins only and checks its input", async () => {
    const s = await createService({ OPEN_ADMISSION: "true" }, { userEmail: true });
    const admin = await adminCookie(s);
    const user = (await s.signIn({ id: 401, login: "finn" })).access_token;
    const before = s.calls.userEmail.length;
    assert.equal((await s.request("POST", "/admin/emails/test", { token: user, body: { kind: "welcome", to: "me@example.org" } })).status, 401, "ENG-410: a device-flow token is never an admin one");
    assert.equal((await s.request("POST", "/admin/emails/test", { headers: { cookie: await adminCookie(s) }, body: { kind: "nope", to: "me@example.org" } })).status, 400);
    assert.equal((await s.request("POST", "/admin/emails/test", { headers: { cookie: await adminCookie(s) }, body: { kind: "welcome", to: "me@example.org\r\nBcc: x@y.z" } })).status, 400);
    assert.equal(s.calls.userEmail.length, before);
  });

  it("reports the provider's refusal code", async () => {
    const s = await createService({ OPEN_ADMISSION: "true" }, { userEmail: true });
    const admin = await adminCookie(s);
    s.setUserEmail(() => {
      throw refusal("E_SENDER_NOT_VERIFIED");
    });
    const response = await s.request("POST", "/admin/emails/test", { headers: { cookie: await adminCookie(s) }, body: { kind: "welcome", to: "me@example.org" } });
    assert.equal(response.status, 502);
    assert.match(await response.text(), /E_SENDER_NOT_VERIFIED/);
  });

  it("says so when there is no provider", async () => {
    const s = await createService({ OPEN_ADMISSION: "true" });
    const admin = await adminCookie(s);
    assert.equal((await s.request("POST", "/admin/emails/test", { headers: { cookie: await adminCookie(s) }, body: { kind: "welcome", to: "me@example.org" } })).status, 503);
  });

  it("goes through Resend when there is no binding", async () => {
    const s = await createService({ OPEN_ADMISSION: "true", RESEND_API_KEY: "re_test_key" });
    const admin = await adminCookie(s);
    const response = await s.request("POST", "/admin/emails/test", { headers: { cookie: await adminCookie(s) }, body: { kind: "week_80", to: "me@example.org" } });
    assert.equal(response.status, 200);
    assert.equal(s.calls.resend.length, 1);
    assert.deepEqual(s.calls.resend[0]!.body.to, ["me@example.org"]);
  });
});

describe("POST /admin/emails/broadcast", () => {
  const COPY = { subject: "a quick check-in", text: "hey,\n\nhow is dl going? reply to sina@directionallylocal.com or see https://dl.new/Docs.\n\nsina" };

  /** People signed up on different days and levels; the admin signed in. */
  async function setup(vars: Record<string, string> = {}): Promise<{ s: Service; admin: string }> {
    const s = await createService({ OPEN_ADMISSION: "true", ...vars }, { userEmail: true });
    await s.signIn({ id: ADMIN_ID, login: "owner" });
    const actor = { githubId: ADMIN_ID, login: "owner", now: NOW };
    await admit(s, 500, "gail", Date.parse("2026-10-20T10:00:00Z")); // full
    await admit(s, 501, "hal", Date.parse("2026-10-25T10:00:00Z")); // starter
    await s.directory().setLevel(501, "starter", actor);
    await admit(s, 502, "iris", Date.parse("2026-11-01T10:00:00Z")); // full
    await admit(s, 503, "jon", Date.parse("2026-10-21T10:00:00Z")); // blocked
    await s.directory().setPersonStatus(503, "blocked");
    await admit(s, 504, "kai", Date.parse("2026-10-22T10:00:00Z")); // pressed stop
    await s.directory().setEmailStop(504);
    await admit(s, 505, "lou", Date.parse("2026-10-23T10:00:00Z"), null); // no email
    s.clock.now = NOW + DAY; // a new day: no other email went today
    return { s, admin: await adminCookie(s) };
  }

  async function broadcast(s: Service, admin: string, body: Record<string, unknown>): Promise<{ status: number; body: Record<string, any> }> {
    // `admin` is an admin session cookie; anyone else's is refused.
    const response = await s.request("POST", "/admin/emails/broadcast", { headers: { cookie: admin }, body });
    return { status: response.status, body: (await response.json()) as Record<string, any> };
  }

  it("includes an account created on dl.new (email/Google sign-in) in the audience", async () => {
    const { s, admin } = await setup();
    const paid = PAID_ACCOUNT_BASE + 7;
    await admit(s, paid, "paula", Date.parse("2026-10-26T10:00:00Z"));
    const dry = await broadcast(s, admin, { ...COPY, audience: "all", dryRun: true, githubIds: [paid] });
    assert.equal(dry.status, 200);
    assert.equal(dry.body.count, 1);
    assert.deepEqual(dry.body.sample.map((person: { githubId: number }) => person.githubId), [paid]);
    assert.equal(dry.body.sample[0].address, "paula@example.com");
  });

  it("still leaves out dl.new accounts that pressed stop or are blocked", async () => {
    const { s, admin } = await setup();
    const stopped = PAID_ACCOUNT_BASE + 8;
    const blocked = PAID_ACCOUNT_BASE + 9;
    await admit(s, stopped, "quinn", Date.parse("2026-10-26T10:00:00Z"));
    await s.directory().setEmailStop(stopped);
    await admit(s, blocked, "rae", Date.parse("2026-10-26T10:00:00Z"));
    await s.directory().setPersonStatus(blocked, "blocked");
    const dry = await broadcast(s, admin, { ...COPY, audience: "all", dryRun: true, githubIds: [stopped, blocked] });
    assert.equal(dry.body.count, 0);
    assert.deepEqual(dry.body.sample, []);
  });

  it("does not send a second broadcast to a dl.new account twice", async () => {
    const { s, admin } = await setup();
    const paid = PAID_ACCOUNT_BASE + 10;
    await admit(s, paid, "sasha", Date.parse("2026-10-26T10:00:00Z"));
    const before = s.calls.userEmail.length;
    const first = await broadcast(s, admin, { ...COPY, audience: "all", dryRun: false, githubIds: [paid] });
    assert.deepEqual([first.body.sent, first.body.failed], [1, 0]);
    assert.deepEqual(s.calls.userEmail.slice(before).map((message) => message.to), ["sasha@example.com"]);
    s.clock.now += DAY;
    // A session for the new day (the first one is an hour old by now); the same admin.
    const fresh = await adminCookie(s);
    const second = await broadcast(s, fresh, { ...COPY, audience: "all", dryRun: false, githubIds: [paid] });
    assert.equal(second.body.sent, 0);
    assert.equal(s.calls.userEmail.length, before + 1);
  });

  it("dry run: counts and samples the audience, sends nothing", async () => {
    const { s, admin } = await setup();
    const before = s.calls.userEmail.length;
    const all = await broadcast(s, admin, { ...COPY, audience: "all", dryRun: true });
    assert.equal(all.status, 200);
    assert.equal(all.body.count, 3, "gail, hal, iris; never blocked, stopped, no email or the admin");
    assert.deepEqual(
      all.body.sample.map((person: { githubId: number }) => person.githubId),
      [500, 501, 502],
    );
    assert.equal(all.body.sample[0].address, "gail@example.com");
    assert.equal(s.calls.userEmail.length, before);
    assert.deepEqual(rows(s).filter((row) => row.kind === "broadcast"), []);
  });

  it("filters by level and sign-up dates", async () => {
    const { s, admin } = await setup();
    const ids = async (body: Record<string, unknown>) =>
      (await broadcast(s, admin, { ...COPY, dryRun: true, ...body })).body.sample.map((person: { githubId: number }) => person.githubId);
    assert.deepEqual(await ids({ audience: "full" }), [500, 502]);
    assert.deepEqual(await ids({ audience: "starter" }), [501]);
    assert.deepEqual(await ids({ audience: "all", signedUpFrom: "2026-10-25" }), [501, 502]);
    assert.deepEqual(await ids({ audience: "all", signedUpTo: "2026-10-25" }), [500, 501], "a plain date includes that day");
    assert.deepEqual(await ids({ audience: "full", signedUpFrom: "2026-10-21", signedUpTo: "2026-11-01T00:00:00Z" }), []);
  });

  it("skipIfSent: a reworded resend skips people who got the earlier broadcast", async () => {
    const setUp = await setup();
    const s = setUp.s;
    let admin = setUp.admin;
    const first = await broadcast(s, admin, { ...COPY, audience: "full", dryRun: false });
    assert.equal(first.body.sent, 2, "gail and iris got the first wording");
    s.clock.now += DAY;
    admin = await adminCookie(s);
    const reworded = { ...COPY, subject: "a shorter check-in" };
    const dry = await broadcast(s, admin, { ...reworded, audience: "all", dryRun: true, skipIfSent: first.body.id });
    assert.deepEqual(dry.body.sample.map((person: { githubId: number }) => person.githubId), [501], "only hal, who didn't get it");
    const before = s.calls.userEmail.length;
    const second = await broadcast(s, admin, { ...reworded, audience: "all", dryRun: false, skipIfSent: first.body.id });
    assert.equal(second.body.sent, 1);
    assert.deepEqual(s.calls.userEmail.slice(before).map((message) => message.to), ["hal@example.com"]);
    assert.equal((await broadcast(s, admin, { ...reworded, audience: "all", dryRun: true, skipIfSent: "not-an-id" })).status, 400);
  });

  it("sends to the audience with the stop link and List-Unsubscribe, and a retried call sends nothing twice", async () => {
    const { s, admin } = await setup();
    const before = s.calls.userEmail.length;
    const first = await broadcast(s, admin, { ...COPY, audience: "all", dryRun: false });
    assert.equal(first.status, 200);
    assert.deepEqual([first.body.sent, first.body.failed, first.body.remaining], [3, 0, 0]);
    const sent = s.calls.userEmail.slice(before);
    assert.deepEqual(sent.map((message) => message.to), ["gail@example.com", "hal@example.com", "iris@example.com"]);
    for (const message of sent) {
      assert.equal(message.subject, COPY.subject);
      assert.deepEqual(message.from, { email: "sina@directionallylocal.com", name: "sina" });
      assert.equal(message.replyTo, "contact@directionallylocal.com");
      const headers = message.headers as Record<string, string>;
      const link = /^<(.+)>$/.exec(headers["List-Unsubscribe"]!)![1]!;
      assert.match(link, /\/email\/stop\?u=50[0-2]&t=/);
      assert.equal(headers["List-Unsubscribe-Post"], "List-Unsubscribe=One-Click");
      assert.equal(message.text, `${COPY.text}\n\ndon't want these? ${link}\n`);
    }
    const again = await broadcast(s, admin, { ...COPY, audience: "all", dryRun: false });
    assert.deepEqual([again.body.sent, again.body.remaining], [0, 0]);
    s.clock.now += 3 * DAY;
    // Signing in again moves who "the admin" is, not which session signs in.
    const fresh = (await s.signIn({ id: ADMIN_ID, login: "owner" })) && (await adminCookie(s));
    const later = await broadcast(s, fresh, { ...COPY, audience: "full", dryRun: false });
    assert.equal(later.body.sent, 0, "the same message never goes twice, whatever the filters");
    assert.equal(s.calls.userEmail.length, before + 3);
    assert.equal(rows(s).filter((row) => row.kind === "broadcast" && row.status === "sent").length, 3);
    // The daily run doesn't pick broadcasts up.
    await scheduled(s, s.clock.now + DAY);
    assert.equal(s.calls.userEmail.length, before + 3);
  });

  it("marks a refused send failed, retries it on the next call, and stops at the provider's rate limit", async () => {
    const { s, admin } = await setup();
    const before = s.calls.userEmail.length;
    s.setUserEmail((message) => {
      if (message.to === "gail@example.com") throw refusal("E_DELIVERY_FAILED");
      if (message.to === "hal@example.com") throw refusal("E_RATE_LIMIT_EXCEEDED");
      return { messageId: "ok" };
    });
    const first = await broadcast(s, admin, { ...COPY, audience: "all", dryRun: false });
    assert.deepEqual([first.body.sent, first.body.failed, first.body.stoppedBy, first.body.remaining], [0, 2, "E_RATE_LIMIT_EXCEEDED", 3]);
    assert.equal(s.calls.userEmail.length, before + 2, "iris waits for the next call");
    s.setUserEmail(() => ({ messageId: "ok" }));
    const second = await broadcast(s, admin, { ...COPY, audience: "all", dryRun: false });
    assert.deepEqual([second.body.sent, second.body.failed, second.body.remaining], [3, 0, 0]);
    assert.equal(rows(s).filter((row) => row.kind === "broadcast" && row.status === "sent").length, 3);
  });

  it("githubIds: only listed accounts are candidates, still filtered by every other rule", async () => {
    const { s, admin } = await setup();
    // 500 gail and 502 iris qualify; 503 blocked, 504 pressed stop, 505 no email, the admin and an unknown id never do.
    const listed = [502, 500, 503, 504, 505, ADMIN_ID, 999_999, 500];
    const dry = await broadcast(s, admin, { ...COPY, audience: "all", dryRun: true, githubIds: listed });
    assert.equal(dry.status, 200);
    assert.equal(dry.body.count, 2);
    assert.deepEqual(dry.body.sample.map((person: { githubId: number }) => person.githubId), [500, 502]);
    // The level and sign-up filters still narrow the list.
    assert.equal((await broadcast(s, admin, { ...COPY, audience: "starter", dryRun: true, githubIds: listed })).body.count, 0);
    assert.equal((await broadcast(s, admin, { ...COPY, audience: "all", signedUpFrom: "2026-10-25", dryRun: true, githubIds: listed })).body.count, 1);
    const before = s.calls.userEmail.length;
    const sent = await broadcast(s, admin, { ...COPY, audience: "all", dryRun: false, githubIds: listed });
    assert.deepEqual([sent.body.sent, sent.body.failed, sent.body.remaining], [2, 0, 0]);
    assert.deepEqual(s.calls.userEmail.slice(before).map((message) => message.to).sort(), ["gail@example.com", "iris@example.com"]);
    assert.deepEqual(rows(s).filter((row) => row.kind === "broadcast" && row.status === "sent").map((row) => row.github_id).sort(), [500, 502]);
    // A retry sends nothing twice; hal, never listed, was never emailed.
    s.clock.now += DAY;
    // Signing in again moves who "the admin" is, not which session signs in.
    const fresh = (await s.signIn({ id: ADMIN_ID, login: "owner" })) && (await adminCookie(s));
    assert.equal((await broadcast(s, fresh, { ...COPY, audience: "all", dryRun: true, githubIds: listed })).body.count, 0);
    assert.equal((await broadcast(s, fresh, { ...COPY, audience: "all", dryRun: true })).body.count, 1, "hal is still waiting");
    // A reworded resend with skipIfSent skips the listed people who got the first one.
    const reworded = { subject: "a second check-in", text: COPY.text };
    assert.equal((await broadcast(s, fresh, { ...reworded, audience: "all", dryRun: true, githubIds: [500, 501], skipIfSent: sent.body.id })).body.count, 1);
  });

  it("githubIds: refuses a list that isn't 1 to 500 positive whole numbers", async () => {
    const { s, admin } = await setup();
    const before = s.calls.userEmail.length;
    for (const githubIds of [[], "500", [500, "501"], [0], [-1], [1.5], [Number.MAX_SAFE_INTEGER + 2], { 0: 500 }, Array.from({ length: 501 }, (_, i) => i + 1)]) {
      const refused = await broadcast(s, admin, { ...COPY, audience: "all", dryRun: false, githubIds });
      assert.equal(refused.status, 400, JSON.stringify(githubIds).slice(0, 40));
    }
    assert.equal(s.calls.userEmail.length, before);
    assert.equal((await broadcast(s, admin, { ...COPY, audience: "all", dryRun: true, githubIds: Array.from({ length: 500 }, (_, i) => i + 1) })).status, 200);
    assert.equal((await broadcast(s, admin, { ...COPY, audience: "all", dryRun: true, githubIds: null })).body.count, 3, "null is no list");
  });

  it("leaves people already emailed today for tomorrow", async () => {
    const { s, admin } = await setup();
    await startBrowserFlow(s.request, { id: 506, login: "max" }); // a welcome today
    const dry = await broadcast(s, admin, { ...COPY, audience: "all", dryRun: true });
    assert.deepEqual([dry.body.count, dry.body.waitingForTomorrow], [3, 1]);
    s.clock.now += DAY;
    // Signing in again moves who "the admin" is, not which session signs in.
    const fresh = (await s.signIn({ id: ADMIN_ID, login: "owner" })) && (await adminCookie(s));
    const next = await broadcast(s, fresh, { ...COPY, audience: "all", dryRun: true });
    assert.deepEqual([next.body.count, next.body.waitingForTomorrow], [4, 0]);
  });

  it("refuses em and en dashes and a missing dryRun, but allows capitals and notes them", async () => {
    const { s, admin } = await setup();
    const before = s.calls.userEmail.length;
    for (const body of [
      { subject: "a check—in", text: "hey" },
      { subject: "a check-in", text: "hey – there" },
      { subject: "a check-in\nsecond line", text: "hey" },
    ]) {
      const refused = await broadcast(s, admin, { ...body, audience: "all", dryRun: false });
      assert.equal(refused.status, 400, JSON.stringify(body));
    }
    assert.equal((await broadcast(s, admin, { ...COPY, audience: "all" })).status, 400);
    assert.equal((await broadcast(s, admin, { ...COPY, audience: "everyone", dryRun: true })).status, 400);
    assert.equal((await broadcast(s, admin, { ...COPY, audience: "all", signedUpFrom: "last week", dryRun: true })).status, 400);
    assert.equal(s.calls.userEmail.length, before);
    // Proper nouns are fine: capitals are noted, never refused.
    const named = await broadcast(s, admin, { subject: "GPT-6 is in", text: "hey, OpenAI's GPT-6 is on the free tier now.", audience: "all", dryRun: true });
    assert.equal(named.status, 200);
    assert.equal(named.body.hasCapitals, true);
    assert.equal((await broadcast(s, admin, { ...COPY, audience: "all", dryRun: true })).body.hasCapitals, false);
    assert.equal(broadcastCopyProblem("ok", "Hey"), undefined);
    assert.equal(hasCapitals("see https://Example.com/A and Sina@Example.com", "ok"), false);
    assert.equal(hasCapitals("ok", "Hey"), true);
  });

  it("sends the html body beside the text, with the stop link added to it for each recipient", async () => {
    const { s, admin } = await setup();
    const before = s.calls.userEmail.length;
    const html = "<p>hey,</p><p>how is dl going?</p>";
    const result = await broadcast(s, admin, { ...COPY, html, audience: "all", dryRun: false });
    assert.equal(result.status, 200);
    assert.deepEqual([result.body.sent, result.body.failed], [3, 0]);
    const sent = s.calls.userEmail.slice(before);
    assert.deepEqual(sent.map((message) => message.to), ["gail@example.com", "hal@example.com", "iris@example.com"]);
    for (const message of sent) {
      const headers = message.headers as Record<string, string>;
      const link = /^<(.+)>$/.exec(headers["List-Unsubscribe"]!)![1]!;
      assert.match(link, /\/email\/stop\?u=50[0-2]&t=/);
      const body = String(message.html);
      const escaped = escapeHtml(link);
      assert.ok(body.startsWith(html), "the caller's html comes first");
      assert.ok(body.endsWith(`<a href="${escaped}">${escaped}</a></p>`), "the stop link is the header's own, escaped");
      assert.match(body, /don&#39;t want these\?/);
      assert.equal(message.text, `${COPY.text}\n\ndon't want these? ${link}\n`, "the text is unchanged");
    }
    // Each recipient's own u= id, never another's.
    const ids = sent.map((message) => /u=(\d+)&/.exec(String(message.html))![1]);
    assert.deepEqual(ids, ["500", "501", "502"]);
  });

  it("dry run: hasHtml says whether there is an html body", async () => {
    const { s, admin } = await setup();
    const plain = await broadcast(s, admin, { ...COPY, audience: "all", dryRun: true });
    assert.equal(plain.body.hasHtml, false);
    const withHtml = await broadcast(s, admin, { ...COPY, html: "<p>hey</p>", audience: "all", dryRun: true });
    assert.equal(withHtml.body.hasHtml, true);
    const blank = await broadcast(s, admin, { ...COPY, html: "   ", audience: "all", dryRun: true });
    assert.equal(blank.body.hasHtml, false, "blank html is no html");
    assert.equal(blank.body.id, plain.body.id);
  });

  it("omitted or empty html behaves exactly as today: no html key, the same text and headers", async () => {
    const { s, admin } = await setup();
    const before = s.calls.userEmail.length;
    const plain = await broadcast(s, admin, { ...COPY, audience: "all", dryRun: false });
    assert.equal(plain.body.sent, 3);
    const first = s.calls.userEmail.slice(before);
    for (const message of first) {
      assert.equal("html" in message, false, "no html key at all");
      const link = /^<(.+)>$/.exec((message.headers as Record<string, string>)["List-Unsubscribe"]!)![1]!;
      assert.equal(message.text, `${COPY.text}\n\ndon't want these? ${link}\n`);
    }
    // An empty string is no html either: a fresh audience sends, with no html key and the same text and headers.
    const { s: s2, admin: admin2 } = await setup();
    const before2 = s2.calls.userEmail.length;
    const empty = await broadcast(s2, admin2, { ...COPY, html: "", audience: "all", dryRun: false });
    assert.equal(empty.body.sent, 3);
    const second = s2.calls.userEmail.slice(before2);
    assert.equal(second.length, 3);
    for (const message of second) {
      assert.equal("html" in message, false, "empty html is no html key");
      const headers = message.headers as Record<string, string>;
      const link = /^<(.+)>$/.exec(headers["List-Unsubscribe"]!)![1]!;
      assert.equal(headers["List-Unsubscribe-Post"], "List-Unsubscribe=One-Click");
      assert.equal(message.text, `${COPY.text}\n\ndon't want these? ${link}\n`);
    }
    // The same copy with an empty string is the same broadcast: nothing sent twice.
    const same = await broadcast(s2, admin2, { ...COPY, html: "", audience: "all", dryRun: false });
    assert.equal(same.body.id, plain.body.id);
    assert.equal(same.body.sent, 0);
    assert.equal(s2.calls.userEmail.length, before2 + 3);
  });

  it("the id changes with the html, and a text-only id is the one it always was", async () => {
    const { s, admin } = await setup();
    const id = async (body: Record<string, unknown>) => (await broadcast(s, admin, { ...COPY, audience: "all", dryRun: true, ...body })).body.id;
    const plain = await id({});
    assert.equal(await id({}), plain, "the same text-only call gives the same id");
    assert.equal(plain, await broadcastId(COPY.subject, COPY.text), "the hash of subject and text, as before");
    const withHtml = await id({ html: "<p>hey</p>" });
    const otherHtml = await id({ html: "<p>hey there</p>" });
    assert.notEqual(withHtml, plain, "adding html is a different email");
    assert.notEqual(otherHtml, withHtml, "changing the html is a different email");
    assert.equal(withHtml, await broadcastId(COPY.subject, COPY.text, "<p>hey</p>"));
  });

  it("refuses a dash in the html, and anything that isn't a string, with nothing sent", async () => {
    const { s, admin } = await setup();
    const before = s.calls.userEmail.length;
    const dashed = await broadcast(s, admin, { ...COPY, html: "<p>hey \u2013 there</p>", audience: "all", dryRun: false });
    assert.equal(dashed.status, 400);
    assert.match(String(dashed.body.error.message), /html/);
    const emDash = await broadcast(s, admin, { ...COPY, html: "<p>hey\u2014there</p>", audience: "all", dryRun: false });
    assert.equal(emDash.status, 400);
    assert.match(String(emDash.body.error.message), /html/);
    for (const html of [42, { p: "hey" }, ["<p>hey</p>"], "<p>" + "x".repeat(MAX_BROADCAST_HTML) + "</p>"]) {
      const refused = await broadcast(s, admin, { ...COPY, html, audience: "all", dryRun: false });
      assert.equal(refused.status, 400, String(html).slice(0, 20));
      assert.match(String(refused.body.error.message), /html/);
    }
    assert.equal(s.calls.userEmail.length, before);
    assert.equal((await broadcast(s, admin, { ...COPY, html: null, audience: "all", dryRun: true })).status, 200, "null is no html");
    assert.equal((await broadcast(s, admin, { ...COPY, html: "x".repeat(MAX_BROADCAST_HTML), audience: "all", dryRun: true })).status, 200, "the limit itself is fine");
  });

  it("adds the stop footer to the html itself, escaped, whatever the caller sent", () => {
    const html = broadcastHtml("<p>hey</p>", "https://free.directionallylocal.com/email/stop?u=500&t=abc");
    assert.ok(html.startsWith("<p>hey</p>\n\n<p "), "a blank line, then the footer paragraph");
    assert.ok(html.endsWith('<a href="https://free.directionallylocal.com/email/stop?u=500&amp;t=abc">https://free.directionallylocal.com/email/stop?u=500&amp;t=abc</a></p>'));
    assert.match(html, /don&#39;t want these\?/);
    assert.equal(broadcastCopyProblem("ok", "hey", "<p>hey</p>"), undefined);
    assert.match(String(broadcastCopyProblem("ok", "hey", "<p>a \u2013 b</p>")), /html/);
    assert.match(String(broadcastCopyProblem("ok", "hey", "<p>a \u2014 b</p>")), /html/);
    assert.match(String(broadcastCopyProblem("a \u2014 b", "hey")), /subject/);
    assert.match(String(broadcastCopyProblem("ok", "a \u2013 b")), /text/);
    const parsed = parseBroadcast({ subject: "hi", text: "hey", html: "  <p>hey</p>  ", audience: "all", dryRun: true });
    assert.equal(parsed.ok && parsed.value.html, "<p>hey</p>", "trimmed");
    const none = parseBroadcast({ subject: "hi", text: "hey", html: "  ", audience: "all", dryRun: true });
    assert.equal(none.ok && none.value.html, undefined);
    const waived = parseBroadcast({ subject: "hi", text: "hey", audience: "all", dryRun: true, waiveCap: true });
    assert.ok(waived.ok);
    assert.equal(waived.value.waiveCap, true);
    const notWaived = parseBroadcast({ subject: "hi", text: "hey", audience: "all", dryRun: true, waiveCap: false });
    assert.ok(notWaived.ok);
    assert.equal(notWaived.value.waiveCap, false);
    const absent = parseBroadcast({ subject: "hi", text: "hey", audience: "all", dryRun: true });
    assert.ok(absent.ok);
    assert.equal(absent.value.waiveCap, false, "absent defaults to false");
    const invalidWaive = parseBroadcast({ subject: "hi", text: "hey", audience: "all", dryRun: true, waiveCap: "yes" });
    assert.equal(invalidWaive.ok, false);
    assert.match(!invalidWaive.ok ? invalidWaive.message : "", /waiveCap is true or false/);
  });

  it("puts the stop footer before the last </body> in a full html document, and refuses dash entities", () => {
    const url = "https://free.directionallylocal.com/email/stop?u=500&t=abc";
    const escaped = escapeHtml(url);
    const doc = "<!doctype html><html><body><p>hey</p></BODY ></html>";
    const full = broadcastHtml(doc, url);
    assert.ok(full.includes('<p>hey</p>\n\n<p style="font-size: 12px; opacity: 0.7">'), "footer goes inside the body");
    assert.ok(full.endsWith("</p>\n</BODY ></html>"), "the closing body tag stays last");
    assert.ok(full.includes(`<a href="${escaped}">${escaped}</a></p>`), "the link is present and escaped");
    assert.match(full, /don&#39;t want these\?/);
    // The last closing body tag wins.
    const nested = broadcastHtml("<html><body><p>a</p></body><body><p>b</p></body></html>", url);
    assert.ok(nested.endsWith("</p>\n</body></html>"));
    const footerStart = nested.indexOf('<p style="font-size: 12px; opacity: 0.7">');
    assert.ok(footerStart > nested.indexOf("<p>b</p>"), "footer is in the last body");
    assert.ok(footerStart < nested.lastIndexOf("</body>"), "footer is before the last closing body");
    // A fragment with no closing body still gets the footer appended.
    const fragment = broadcastHtml("<p>hey</p>", url);
    assert.ok(fragment.startsWith('<p>hey</p>\n\n<p style="font-size: 12px; opacity: 0.7">'));
    assert.ok(fragment.endsWith(`<a href="${escaped}">${escaped}</a></p>`));
    // Dash entities are refused in every part, case-insensitively.
    for (const entity of ["&mdash;", "&ndash;", "&MDASH;", "&NdAsH;"]) {
      assert.match(String(broadcastCopyProblem("ok", "hey", `<p>a ${entity} b</p>`)), /html/);
      assert.match(String(broadcastCopyProblem("ok", `a ${entity} b`)), /text/);
      assert.match(String(broadcastCopyProblem(`a ${entity} b`, "hey")), /subject/);
    }
  });

  it("gets the same id from CRLF and LF line breaks, so a form and the API never send twice", async () => {
    const { s, admin } = await setup();
    const lf = await broadcast(s, admin, { ...COPY, audience: "all", dryRun: true });
    const crlf = await broadcast(s, admin, { ...COPY, text: COPY.text.replace(/\n/g, "\r\n"), audience: "all", dryRun: true });
    assert.equal(crlf.body.id, lf.body.id);
  });

  it("is for admins only, and refuses to send while user emails are off", async () => {
    const { s, admin } = await setup();
    const user = (await s.signIn({ id: 502, login: "iris" })).access_token;
    assert.equal((await broadcast(s, user, { ...COPY, audience: "all", dryRun: true })).status, 401, "ENG-410: a device-flow token is never an admin one");
    assert.equal((await s.request("POST", "/admin/config", { headers: { cookie: await adminCookie(s) }, body: { userEmails: false } })).status, 200);
    assert.equal((await broadcast(s, admin, { ...COPY, audience: "all", dryRun: false })).status, 409);
    assert.equal((await broadcast(s, admin, { ...COPY, audience: "all", dryRun: true })).status, 200);
  });
  describe("through Resend beside the binding (broadcastEmailProvider)", () => {
    const RESEND = { RESEND_API_KEY: "re_test_key" };

    function budgetRows(s: Service): Record<string, number> {
      const all = [...s.namespaces.DIRECTORY!.instances.get("directory")!.state.db.prepare("SELECT class, n FROM email_budget_daily").all()] as Array<{ class: string; n: number }>;
      return Object.fromEntries(all.map((row) => [row.class, row.n]));
    }

    it("sends broadcasts through Resend with the same stop link and List-Unsubscribe headers, counted apart from the binding's budget", async () => {
      // The binding's bulk share is 0: a broadcast through Resend doesn't need it.
      const { s, admin } = await setup({ ...RESEND, USER_EMAILS_DAILY_MAX: "0" });
      const before = s.calls.userEmail.length;
      const dry = await broadcast(s, admin, { ...COPY, audience: "all", dryRun: true });
      assert.equal(dry.body.provider, "resend");
      const result = await broadcast(s, admin, { ...COPY, audience: "all", dryRun: false });
      assert.equal(result.status, 200);
      assert.deepEqual([result.body.provider, result.body.sent, result.body.failed, result.body.remaining, result.body.stoppedBy], ["resend", 3, 0, 0, null]);
      assert.equal(s.calls.userEmail.length, before, "nothing through the binding");
      assert.deepEqual(s.calls.resend.map((call) => (call.body.to as string[])[0]), ["gail@example.com", "hal@example.com", "iris@example.com"]);
      for (const call of s.calls.resend) {
        assert.equal(call.headers.authorization, "Bearer re_test_key");
        assert.match(call.headers["idempotency-key"]!, new RegExp(`^dl-broadcast-${result.body.id}-50[0-2]$`));
        assert.equal(call.body.from, "sina <sina@directionallylocal.com>");
        assert.equal(call.body.reply_to, "contact@directionallylocal.com");
        assert.equal(call.body.subject, COPY.subject);
        const headers = call.body.headers as Record<string, string>;
        const link = /^<(.+)>$/.exec(headers["List-Unsubscribe"]!)![1]!;
        assert.match(link, /\/email\/stop\?u=50[0-2]&t=/);
        assert.equal(headers["List-Unsubscribe-Post"], "List-Unsubscribe=One-Click");
        assert.equal(call.body.text, `${COPY.text}\n\ndon't want these? ${link}\n`);
      }
      assert.deepEqual(budgetRows(s), { resend_bulk: 3 }, "the binding's bulk and transactional counts are untouched");
    });

    it("sends the html body through Resend beside the unchanged text", async () => {
      const { s, admin } = await setup(RESEND);
      const html = "<p>hey,</p><p>how is dl going?</p>";
      const result = await broadcast(s, admin, { ...COPY, html, audience: "all", dryRun: false });
      assert.deepEqual([result.body.provider, result.body.sent], ["resend", 3]);
      assert.equal(s.calls.userEmail.length, 0);
      assert.equal(s.calls.resend.length, 3);
      for (const call of s.calls.resend) {
        const link = /^<(.+)>$/.exec((call.body.headers as Record<string, string>)["List-Unsubscribe"]!)![1]!;
        assert.equal(call.body.text, `${COPY.text}\n\ndon't want these? ${link}\n`, "the text is unchanged");
        const escaped = escapeHtml(link);
        assert.ok(String(call.body.html).startsWith(html));
        assert.ok(String(call.body.html).endsWith(`<a href="${escaped}">${escaped}</a></p>`));
      }
    });

    it("stops at resendBulkDailyMax and carries on the next day", async () => {
      const { s, admin } = await setup({ ...RESEND, RESEND_BULK_DAILY_MAX: "2" });
      const first = await broadcast(s, admin, { ...COPY, audience: "all", dryRun: false });
      assert.deepEqual([first.body.sent, first.body.remaining, first.body.stoppedBy], [2, 1, "daily_budget"]);
      assert.equal(s.calls.resend.length, 2);
      assert.equal((await broadcast(s, admin, { ...COPY, audience: "all", dryRun: false })).body.sent, 0, "no room left today");
      // The setting changes at runtime like the others.
      assert.equal((await s.request("POST", "/admin/config", { headers: { cookie: await adminCookie(s) }, body: { resendBulkDailyMax: 3 } })).status, 200);
      const raised = await broadcast(s, admin, { ...COPY, audience: "all", dryRun: false });
      assert.deepEqual([raised.body.sent, raised.body.remaining], [1, 0]);
      assert.equal(budgetRows(s).resend_bulk, 3);
      assert.equal(s.calls.userEmail.length, 0);
    });

    it("counts a refused Resend send as failed, never falls back to the binding, and stops at Resend's 429", async () => {
      const { s, admin } = await setup(RESEND);
      const errors: string[] = [];
      const original = console.error;
      console.error = (...args: unknown[]) => void errors.push(args.map(String).join(" "));
      try {
        s.setResend((body) => ((body.to as string[])[0] === "gail@example.com" ? new Response("{}", { status: 403 }) : (body.to as string[])[0] === "hal@example.com" ? new Response("{}", { status: 429 }) : Response.json({ id: "ok" })));
        const first = await broadcast(s, admin, { ...COPY, audience: "all", dryRun: false });
        assert.deepEqual([first.body.provider, first.body.sent, first.body.failed, first.body.stoppedBy, first.body.remaining], ["resend", 0, 2, "http_429", 3]);
      } finally {
        console.error = original;
      }
      assert.equal(s.calls.userEmail.length, 0, "no fallback to the binding for bulk mail");
      assert.ok(errors.some((line) => line.includes("resend send failed: http_403")));
      assert.ok(errors.every((line) => !line.includes("re_test_key") && !line.includes("@example.com")), "never the key or an address");
      assert.deepEqual(
        rows(s).filter((row) => row.kind === "broadcast").map((row) => row.status),
        ["failed", "failed"],
      );
      s.setResend(() => Response.json({ id: "ok" }));
      const second = await broadcast(s, admin, { ...COPY, audience: "all", dryRun: false });
      assert.deepEqual([second.body.sent, second.body.failed, second.body.remaining], [3, 0, 0]);
    });

    it("goes back to the binding with broadcastEmailProvider cloudflare (POST /admin/config), against the binding's bulk share", async () => {
      const { s, admin } = await setup(RESEND);
      assert.equal((await s.request("POST", "/admin/config", { headers: { cookie: await adminCookie(s) }, body: { broadcastEmailProvider: "mailgun" } })).status, 400);
      assert.equal((await s.request("POST", "/admin/config", { headers: { cookie: await adminCookie(s) }, body: { broadcastEmailProvider: "cloudflare" } })).status, 200);
      const result = await broadcast(s, admin, { ...COPY, audience: "all", dryRun: false });
      assert.deepEqual([result.body.provider, result.body.sent], ["cloudflare", 3]);
      assert.equal(s.calls.resend.length, 0);
      assert.equal(s.calls.userEmail.length, 3);
      assert.deepEqual(budgetRows(s), { bulk: 3 });
    });

    it("sends every user email through Resend (lifecycle and notice alike) and keeps broadcasts on their class", async () => {
      const { s, admin } = await setup(RESEND);
      // The welcome (lifecycle) through Resend.
      await startBrowserFlow(s.request, { id: 520, login: "nia", email: "nia@example.com" });
      assert.deepEqual(s.calls.resend.map((call) => (call.body.to as string[])[0]), ["nia@example.com"]);
      assert.match((s.calls.resend[0]!.body.headers as Record<string, string>)["List-Unsubscribe"]!, /\/email\/stop\?u=520&t=/);
      assert.equal(s.calls.userEmail.length, 0);
      assert.equal(budgetRows(s).resend_bulk, 1);
      // The admin's test email takes the provider the real one would: typed copy as a broadcast, a kind like any other.
      const typed = await s.request("POST", "/admin/emails/test", { headers: { cookie: await adminCookie(s) }, body: { subject: "hi", text: "hey", to: "me@example.org" } });
      assert.equal(((await typed.json()) as { provider: string }).provider, "resend");
      const granted = await s.request("POST", "/admin/emails/test", { headers: { cookie: await adminCookie(s) }, body: { kind: "access_granted", to: "me@example.org" } });
      assert.equal(((await granted.json()) as { provider: string }).provider, "resend");
      assert.equal((s.calls.resend.at(-1)!.body.to as string[])[0], "me@example.org");
    });

    it("routes every user kind through Resend when it is set, and broadcasts by their class", () => {
      const binding = { send: async () => ({ messageId: "x" }) };
      const fetcher = async () => new Response();
      const both = userEmailRoutes(binding, { resendApiKey: "re_key", broadcastEmailProvider: "resend" }, fetcher);
      assert.deepEqual([both.transactional?.provider, both.bulk?.provider, both.bulkClass], ["cloudflare", "resend", "resend_bulk"]);
      assert.deepEqual([userEmailRoute(both, "broadcast").transport?.provider, userEmailRoute(both, "broadcast").budgetClass], ["resend", "resend_bulk"]);
      // Every user kind takes Resend for tracking; only bulk mail counts as `resend_bulk`.
      for (const kind of ["welcome", "weekly_reset", "plan_reset", "gone_quiet"] as const) {
        assert.deepEqual([userEmailRoute(both, kind).transport?.provider, userEmailRoute(both, kind).budgetClass], ["resend", "resend_bulk"], kind);
      }
      // Transactional mail keeps its own class and reserve, so a full broadcast day can't hold it back.
      for (const kind of ["welcome_paid", "plan_80", "access_granted", "trial_converted"] as const) {
        assert.deepEqual([userEmailRoute(both, kind).transport?.provider, userEmailRoute(both, kind).budgetClass], ["resend", "transactional"], kind);
      }
      // broadcastEmailProvider cloudflare moves broadcasts back, not user mail.
      const off = userEmailRoutes(binding, { resendApiKey: "re_key", broadcastEmailProvider: "cloudflare" }, fetcher);
      assert.deepEqual([off.bulk?.provider, off.bulkClass], ["cloudflare", "bulk"]);
      assert.deepEqual([userEmailRoute(off, "broadcast").transport?.provider, userEmailRoute(off, "welcome").transport?.provider], ["cloudflare", "resend"]);
      const noKey = userEmailRoutes(binding, { resendApiKey: undefined, broadcastEmailProvider: "resend" }, fetcher);
      assert.deepEqual([noKey.bulk?.provider, noKey.bulkClass], ["cloudflare", "bulk"]);
      // No key: every user kind back on the binding, by its class, as before.
      assert.deepEqual([userEmailRoute(noKey, "welcome_paid").transport?.provider, userEmailRoute(noKey, "welcome_paid").budgetClass], ["cloudflare", "transactional"]);
      assert.deepEqual([userEmailRoute(noKey, "weekly_reset").transport?.provider, userEmailRoute(noKey, "weekly_reset").budgetClass], ["cloudflare", "bulk"]);
      // Resend alone (no binding): everything through it, on the one budget, as before.
      const resendOnly = userEmailRoutes(undefined, { resendApiKey: "re_key", broadcastEmailProvider: "resend" }, fetcher);
      assert.deepEqual([resendOnly.transactional?.provider, resendOnly.bulk?.provider, resendOnly.bulkClass], ["resend", "resend", "bulk"]);
      const none = userEmailRoutes(undefined, { resendApiKey: undefined, broadcastEmailProvider: "resend" }, fetcher);
      assert.deepEqual([none.transactional, none.bulk], [undefined, undefined]);
    });
  });
});
