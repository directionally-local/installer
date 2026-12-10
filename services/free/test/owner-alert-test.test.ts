import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createService, errorCode } from "./harness.js";
import { adminCookie } from "./admin-web.js";

/** ENG-485: POST /admin/owner-alerts/test proves the owner-alert transport without a payment. */
describe("owner alert test endpoint", () => {
  it("sends one message through ALERT_EMAIL to ALERT_EMAIL_TO", async () => {
    const s = await createService({ OPEN_ADMISSION: "true", ALERT_EMAIL_TO: "owner@example.com" }, { email: true });
    const response = await s.request("POST", "/admin/owner-alerts/test", { headers: { cookie: await adminCookie(s) } });
    assert.equal(response.status, 200);
    const body = (await response.json()) as { sent: boolean; to: string; subject: string };
    assert.equal(body.sent, true);
    assert.equal(body.to, "owner@example.com");
    assert.equal(body.subject, "dl.new: owner alert test");
    assert.equal(s.calls.emails.length, 1);
    const mail = s.calls.emails[0]!;
    assert.equal(mail.to, "owner@example.com");
    assert.match(mail.raw, /Subject: dl\.new: owner alert test/);
  });

  it("fails loudly when ALERT_EMAIL_TO is missing", async () => {
    const s = await createService({ OPEN_ADMISSION: "true" }, { email: true });
    const response = await s.request("POST", "/admin/owner-alerts/test", { headers: { cookie: await adminCookie(s) } });
    assert.equal(response.status, 503);
    assert.equal(await errorCode(response), "owner_alerts_unconfigured");
    assert.equal(s.calls.emails.length, 0);
  });

  it("is admin-only", async () => {
    const s = await createService({ OPEN_ADMISSION: "true", ALERT_EMAIL_TO: "owner@example.com" }, { email: true });
    assert.equal((await s.request("POST", "/admin/owner-alerts/test")).status, 401);
  });

  it("shows the owner-alert configuration in GET /admin/config", async () => {
    const s = await createService({ OPEN_ADMISSION: "true", ALERT_EMAIL_TO: "owner@example.com" }, { email: true });
    const body = (await (await s.request("GET", "/admin/config", { headers: { cookie: await adminCookie(s) } })).json()) as { ownerAlerts: unknown };
    assert.deepEqual(body.ownerAlerts, { emailTo: "owner@example.com", emailFrom: "alerts@dl.new", emailBinding: true });
  });
});
