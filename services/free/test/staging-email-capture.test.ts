import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { adminSignIn, createService, errorCode, type Service } from "./harness.js";
import { DL, PAID_VARS } from "./paid-fixtures.js";
import { ConfigError, readFreeConfig } from "../src/config.js";
import { SIGNIN_EMAIL_CAPTURE_TTL_MS } from "../src/paid-auth.js";

/**
 * ENG-908: staging-only sign-in email capture. On staging, sign-in codes are stored in the
 * AuthObject instead of being emailed, and an admin GET returns the latest captured email for a
 * disposable address. Production refuses the setting and never captures.
 */
const STAGING_VARS = {
  ...PAID_VARS,
  SITE_BASE_URL: "https://staging.dl.new",
  SIGNIN_EMAIL_CAPTURE: "true",
  PILOT_SIGNUP: "1",
  PILOT_EMAILS: "@staging.dl.new",
};
const EMAIL = "capture-908@staging.dl.new";

async function world(vars: Record<string, string> = STAGING_VARS, options: { userEmail?: boolean } = {}): Promise<{ service: Service; bearer: Record<string, string> }> {
  const service = await createService(vars, options);
  const cookie = await adminSignIn(service.request);
  const bearer = { authorization: `Bearer ${cookie.slice(cookie.indexOf("=") + 1)}` };
  return { service, bearer };
}

function codeIn(text: string): string {
  const match = /\b(\d{6})\b/.exec(text);
  assert.ok(match, text);
  return match[1]!;
}

async function captured(service: Service, bearer: Record<string, string>, to: string): Promise<{ emailNorm: string; to: string; subject: string; text: string; capturedAt: string; expiresAt: string }> {
  const response = await service.request("GET", `/v1/admin/email-capture?to=${encodeURIComponent(to)}`, { headers: bearer });
  assert.equal(response.status, 200, await response.clone().text());
  return (await response.json()) as { emailNorm: string; to: string; subject: string; text: string; capturedAt: string; expiresAt: string };
}

describe("staging sign-in email capture", () => {
  it("captures the code instead of emailing it, and the admin route returns it", async () => {
    const { service, bearer } = await world();
    const started = await service.request("POST", "/web/auth/email/start", { body: { email: EMAIL }, headers: DL });
    assert.equal(started.status, 200, await started.clone().text());
    assert.deepEqual(await started.json(), { sent: true, resendAfter: 30, expiresIn: 600 });
    assert.equal(service.calls.resend.length, 0, "nothing sent through Resend");
    assert.equal(service.calls.userEmail.length, 0, "nothing sent through the userEmail binding");

    const found = await captured(service, bearer, EMAIL);
    assert.equal(found.emailNorm, EMAIL);
    assert.equal(found.to, EMAIL);
    assert.match(found.text, /\b\d{6}\b/);
    assert.equal(found.subject.length > 0, true);
    assert.equal(Date.parse(found.expiresAt) - Date.parse(found.capturedAt), SIGNIN_EMAIL_CAPTURE_TTL_MS);
  });

  it("replaces the latest captured email after the resend window, and verify takes the latest code", async () => {
    const { service, bearer } = await world();
    assert.equal((await service.request("POST", "/web/auth/email/start", { body: { email: EMAIL }, headers: DL })).status, 200);
    const first = await captured(service, bearer, EMAIL);
    service.clock.now += 31_000;
    assert.equal((await service.request("POST", "/web/auth/email/start", { body: { email: EMAIL }, headers: DL })).status, 200);
    const second = await captured(service, bearer, EMAIL);
    assert.ok(Date.parse(second.capturedAt) > Date.parse(first.capturedAt), "the newer capture replaced the older one");
    const code = codeIn(second.text);
    const verify = await service.request("POST", "/web/auth/email/verify", { body: { email: EMAIL, code }, headers: DL });
    assert.equal(verify.status, 200, await verify.clone().text());
    const body = (await verify.json()) as { token: string; created: boolean };
    assert.equal(body.created, true);
    assert.equal(typeof body.token, "string");
  });

  it("captures per address, normalizes case, and 404s an unknown address", async () => {
    const { service, bearer } = await world();
    const other = "other-908@staging.dl.new";
    assert.equal((await service.request("POST", "/web/auth/email/start", { body: { email: EMAIL }, headers: DL })).status, 200);
    assert.equal((await service.request("POST", "/web/auth/email/start", { body: { email: other }, headers: DL })).status, 200);
    const first = await captured(service, bearer, " CAPTURE-908@Staging.DL.New ");
    assert.equal(first.emailNorm, EMAIL);
    assert.equal(first.to, EMAIL);
    const second = await captured(service, bearer, other);
    assert.equal(second.emailNorm, other);
    assert.equal(second.to, other);
    assert.notEqual(codeIn(first.text), codeIn(second.text));
    const unknown = await service.request("GET", "/v1/admin/email-capture?to=nobody-908@staging.dl.new", { headers: bearer });
    assert.equal(unknown.status, 404);
    assert.equal(await errorCode(unknown), "not_found");
  });

  it("validates the address and requires the admin", async () => {
    const { service, bearer } = await world();
    const invalid = await service.request("GET", "/v1/admin/email-capture?to=not-an-email", { headers: bearer });
    assert.equal(invalid.status, 400);
    assert.equal(await errorCode(invalid), "invalid_request");
    const anonymous = await service.request("GET", `/v1/admin/email-capture?to=${encodeURIComponent(EMAIL)}`);
    assert.equal(anonymous.status, 401);
    assert.equal((await service.request("POST", "/web/auth/email/start", { body: { email: EMAIL }, headers: DL })).status, 200);
    const code = codeIn((await captured(service, bearer, EMAIL)).text);
    const verify = await service.request("POST", "/web/auth/email/verify", { body: { email: EMAIL, code }, headers: DL });
    assert.equal(verify.status, 200, await verify.clone().text());
    const { token } = (await verify.json()) as { token: string };
    const member = await service.request("GET", `/v1/admin/email-capture?to=${encodeURIComponent(EMAIL)}`, { token });
    assert.equal(member.status, 401);
  });

  it("is off by default: the route 404s and start behaves as before", async () => {
    const { service, bearer } = await world({ ...PAID_VARS, SITE_BASE_URL: "https://staging.dl.new" });
    const route = await service.request("GET", `/v1/admin/email-capture?to=${encodeURIComponent(EMAIL)}`, { headers: bearer });
    assert.equal(route.status, 404);
    assert.equal(await errorCode(route), "not_found");
    const started = await service.request("POST", "/web/auth/email/start", { body: { email: EMAIL }, headers: DL });
    assert.equal(started.status, 503);
    assert.equal(await errorCode(started), "email_unavailable");
  });

  it("sends normally when capture is off and an email provider is configured", async () => {
    const { service } = await world({ ...PAID_VARS, SITE_BASE_URL: "https://staging.dl.new" }, { userEmail: true });
    const started = await service.request("POST", "/web/auth/email/start", { body: { email: EMAIL }, headers: DL });
    assert.equal(started.status, 200, await started.clone().text());
    assert.equal(service.calls.userEmail.length, 1);
  });

  it("expires a captured email after SIGNIN_EMAIL_CAPTURE_TTL_MS", async () => {
    const { service, bearer } = await world();
    assert.equal((await service.request("POST", "/web/auth/email/start", { body: { email: EMAIL }, headers: DL })).status, 200);
    service.clock.now += SIGNIN_EMAIL_CAPTURE_TTL_MS;
    const response = await service.request("GET", `/v1/admin/email-capture?to=${encodeURIComponent(EMAIL)}`, { headers: bearer });
    assert.equal(response.status, 404);
    assert.equal(await errorCode(response), "not_found");
  });
});

describe("production refuses sign-in email capture", () => {
  const BASE_ENV = { TOKEN_SIGNING_KEY: "x".repeat(40), GITHUB_CLIENT_ID: "a", GITHUB_CLIENT_SECRET: "b" };

  it("throws ConfigError when SIGNIN_EMAIL_CAPTURE is set outside staging", () => {
    for (const site of ["https://directionallylocal.com", undefined]) {
      assert.throws(
        () => readFreeConfig({ ...BASE_ENV, SIGNIN_EMAIL_CAPTURE: "true", ...(site ? { SITE_BASE_URL: site } : {}) }),
        (error: unknown) => error instanceof ConfigError && /staging-only/.test(error.message),
      );
    }
    assert.equal(readFreeConfig({ ...BASE_ENV, SITE_BASE_URL: "https://staging.dl.new", SIGNIN_EMAIL_CAPTURE: "true" }).signinEmailCapture, true);
    assert.equal(readFreeConfig({ ...BASE_ENV, SITE_BASE_URL: "https://staging.dl.new" }).signinEmailCapture, false);
  });

  it("prod wrangler config carries none of the staging-only vars", () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const prod = JSON.parse(readFileSync(join(here, "..", "wrangler.cloudflare.jsonc"), "utf8")) as { vars?: Record<string, unknown> };
    for (const key of ["SIGNIN_EMAIL_CAPTURE", "PILOT_SIGNUP", "PILOT_EMAILS", "E2E_ALLOWLIST"]) {
      assert.equal(Object.prototype.hasOwnProperty.call(prod.vars ?? {}, key), false, `prod must not set ${key}`);
    }
  });
});
