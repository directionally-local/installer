import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createService, MODEL, NOW } from "./harness.js";
import { PAID_OFF_LIST_ALERT_SHARE, paidOffListAlert } from "../src/internal-alerts.js";

const HOUR = 3_600_000;
const hourStart = Math.floor(NOW / HOUR) * HOUR;
const hourEnd = hourStart + HOUR;

describe("paidOffListAlert", () => {
  it("returns undefined at or below 2% off the paid list", () => {
    assert.equal(PAID_OFF_LIST_ALERT_SHARE, 0.02);
    assert.equal(paidOffListAlert(hourStart, hourEnd, ["inferact", "relace"], [{ upstream: "inferact", requests: 98 }, { upstream: "relace", requests: 2 }]), undefined);
    assert.equal(paidOffListAlert(hourStart, hourEnd, ["inferact", "relace"], [{ upstream: "inferact", requests: 100 }]), undefined);
  });

  it("returns undefined when there are no paid requests", () => {
    assert.equal(paidOffListAlert(hourStart, hourEnd, ["inferact"], []), undefined);
    assert.equal(paidOffListAlert(hourStart, hourEnd, ["inferact"], [{ upstream: "inferact", requests: 0 }]), undefined);
  });

  it("returns an Alert above 2% naming the hour, counts and paid list", () => {
    const alert = paidOffListAlert(hourStart, hourEnd, ["inferact", "relace"], [
      { upstream: "deepinfra", requests: 120 },
      { upstream: "inferact", requests: 300 },
      { upstream: "openrelay", requests: 3 },
    ]);
    assert.ok(alert);
    assert.equal(alert.subject, "dl router: paid DeepSeek traffic served off the paid list");
    assert.match(alert.text, new RegExp(new Date(hourStart).toISOString()));
    assert.match(alert.text, new RegExp(new Date(hourEnd).toISOString()));
    assert.match(alert.text, /123 of 423 paid DeepSeek Standard requests \(29%\)/);
    assert.match(alert.text, /tierPriority\.paid \[inferact, relace\]/);
    assert.match(alert.text, /deepinfra 120, openrelay 3/);
    assert.ok(alert.text.endsWith("No routing settings were changed."));
  });
});

describe("DirectoryObject.paidRequestsByUpstream", () => {
  it("counts only paid rows for the model in the window, grouped by upstream", async () => {
    const service = await createService({});
    const directory = service.directory();
    const at = service.clock.now;
    const record = (upstream: string, speedTier: "paid" | "free", when: number) => ({
      githubId: 100,
      isAdmin: false,
      at: when,
      model: MODEL,
      promptTokens: 100,
      completionTokens: 10,
      cachedTokens: 0,
      chargedTokens: 110,
      costUsd: 0.001,
      status: "ok",
      latencyMs: 100,
      upstream: upstream as never,
      speedTier,
    });
    await directory.recordRequest(record("inferact", "paid", at));
    await directory.recordRequest(record("inferact", "paid", at + 1));
    await directory.recordRequest(record("deepinfra", "paid", at + 2));
    await directory.recordRequest(record("openrelay", "free", at + 3));
    await directory.recordRequest(record("relace", "paid", at - HOUR));
    const rows = await directory.paidRequestsByUpstream(at - 1, at + 10, MODEL);
    assert.deepEqual(rows, [
      { upstream: "inferact", requests: 2 },
      { upstream: "deepinfra", requests: 1 },
    ]);
  });
});

describe("runPaidOffListAlert (cron wiring)", () => {
  it("posts to #product-eng once when more than 2% of paid traffic in the last UTC hour is off the paid list", async () => {
    const { runPaidOffListAlert } = await import("../src/app.js");
    const service = await createService({ TIERED_SPEED_ROUTING: "true", PRODUCT_ENG_WEBHOOK_URL: "https://hooks.test/pe" });
    const directory = service.directory();
    const at = service.clock.now;
    const hourEnd = Math.floor(at / HOUR) * HOUR;
    const when = hourEnd - 30 * 60_000;
    const record = (upstream: string, speedTier: "paid" | "free", atMs = when) => ({
      githubId: 100,
      isAdmin: false,
      at: atMs,
      model: MODEL,
      promptTokens: 100,
      completionTokens: 10,
      cachedTokens: 0,
      chargedTokens: 110,
      costUsd: 0.001,
      status: "ok",
      latencyMs: 100,
      upstream: upstream as never,
      speedTier,
    });
    for (let i = 0; i < 95; i++) await directory.recordRequest(record("inferact", "paid"));
    for (let i = 0; i < 5; i++) await directory.recordRequest(record("deepinfra", "paid"));
    await directory.recordRequest(record("deepinfra", "free"));
    const posts: string[] = [];
    const capture = (async (_input: unknown, init?: { body?: unknown }) => {
      posts.push(String(init?.body ?? ""));
      return new Response("ok");
    }) as never;
    await runPaidOffListAlert(service.env as never, capture, () => at);
    assert.equal(posts.length, 1);
    const body = JSON.parse(posts[0]!) as { text: string };
    assert.match(body.text, /paid DeepSeek traffic served off the paid list/);
    assert.match(body.text, /5 of 100 paid DeepSeek Standard requests \(5%\)/);
    assert.match(body.text, /deepinfra 5/);
    // The next tick in the same hour does not post again.
    await runPaidOffListAlert(service.env as never, capture, () => at + 60_000);
    assert.equal(posts.length, 1);
  });
});
