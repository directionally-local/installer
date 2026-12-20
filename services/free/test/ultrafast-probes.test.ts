import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createService, MODEL, NOW, type Service } from "./harness.js";
import { readFreeConfig } from "../src/config.js";
import { modelById, ULTRAFAST_MODEL } from "../src/models.js";
import { PROBE_CRON, PROBE_INTERVAL_MS, PROBE_MAX_TOKENS, probeOnce, probeRequest, probeTargets } from "../src/probes.js";
import { modelSpendKey, providerSpec, type ProviderSpend } from "../src/providers.js";
import { policyOf } from "../src/queue.js";
import { adminCookie } from "./admin-web.js";

const { routeServing } = await import("../src/app.js");
const FIREWORKS = {
  FIREWORKS_API_KEY: "sk_test_dummy",
  FIREWORKS_STATUS: "on",
  FIREWORKS_CREDIT_USD: "100",
  FIREWORKS_WEEKLY_CREDIT_USD: "10",
  // Existing live lists predate the distinct Ultra Fast entry. The paid route ignores this list.
  FIREWORKS_MODELS: MODEL,
};
const BASE = { TOKEN_SIGNING_KEY: "test-signing-key-test-signing-key-0123456789", GITHUB_CLIENT_ID: "test-client", GITHUB_CLIENT_SECRET: "test-secret" };
const EMPTY: ProviderSpend = { usedUsd: {}, weekUsd: {} };
const ultra = modelById(ULTRAFAST_MODEL)!;
const ultraTarget = (config: ReturnType<typeof readFreeConfig>, spend = EMPTY, at = NOW) =>
  probeTargets(config, spend, at).filter((target) => target.model.id === ULTRAFAST_MODEL);

/** A fully local stream: 120 output tokens over generationMs, plus 100 ms to first content. */
function timedStream(clock: { now: number }, generationMs: number): Response {
  let part = 0;
  const encoder = new TextEncoder();
  return new Response(new ReadableStream<Uint8Array>({
    pull(controller) {
      if (part++ === 0) {
        clock.now += 100;
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "1, 2, 3" }, finish_reason: null }] })}\n\n`));
      } else {
        clock.now += generationMs;
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 120, total_tokens: 130 } })}\n\ndata: [DONE]\n\n`));
        controller.close();
      }
    },
  }, { highWaterMark: 0 }), { headers: { "content-type": "text/event-stream" } });
}

async function scheduled(service: Service): Promise<void> {
  await (service.handler as unknown as { scheduled(controller: { cron: string; scheduledTime: number }, env: never): Promise<void> })
    .scheduled({ cron: PROBE_CRON, scheduledTime: service.clock.now }, service.env as never);
}

describe("Ultra Fast recurring probes (ENG-920)", () => {
  it("probes the distinct Fireworks Ultra route every tick, even with legacy/empty model lists and no allowlist", () => {
    for (const models of [MODEL, "none", ULTRAFAST_MODEL]) {
      const config = readFreeConfig({ ...BASE, ...FIREWORKS, FIREWORKS_MODELS: models });
      for (const at of [NOW, NOW + PROBE_INTERVAL_MS, NOW + 2 * PROBE_INTERVAL_MS]) {
        const targets = ultraTarget(config, EMPTY, at);
        assert.equal(targets.length, 1);
        assert.equal(targets[0]!.provider.id, "fireworks");
        assert.equal(targets[0]!.model.upstreamModel, "accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast");
        const request = probeRequest(config, targets[0]!);
        assert.equal(request.url, "https://api.fireworks.ai/inference/v1/chat/completions");
        assert.equal(request.body.model, targets[0]!.model.upstreamModel);
        assert.equal(request.body.max_tokens, PROBE_MAX_TOKENS);
        assert.equal(request.body.stream, true);
        assert.deepEqual(request.body.stream_options, { include_usage: true });
      }
      assert.equal(probeTargets(config, EMPTY, NOW).some((target) => target.model.id === ULTRAFAST_MODEL && target.provider.id !== "fireworks"), false);
    }
  });

  it("keeps key, pause, lifetime credit, weekly budget and model-share gates", () => {
    const config = readFreeConfig({ ...BASE, ...FIREWORKS });
    for (const vars of [
      { FIREWORKS_API_KEY: "" }, { FIREWORKS_STATUS: "paused" },
      { FIREWORKS_CREDIT_USD: "0" }, { FIREWORKS_WEEKLY_CREDIT_USD: "0" },
    ]) assert.equal(ultraTarget(readFreeConfig({ ...BASE, ...FIREWORKS, ...vars })).length, 0);
    for (const spend of [
      { usedUsd: { fireworks: 100 }, weekUsd: {} },
      { usedUsd: {}, weekUsd: { fireworks: 10 } },
    ]) assert.equal(ultraTarget(config, spend).length, 0);
    // The pure availability helper accepts a model-specific cap if one is configured.
    const shareKey = "modelWeeklyCredit.fireworks.deepseek-v4.1-flash-ultrafast";
    const capped = { ...config, [shareKey]: 1 };
    assert.equal(ultraTarget(capped, { usedUsd: {}, weekUsd: {}, modelWeekUsd: { [modelSpendKey("fireworks", ULTRAFAST_MODEL)]: 1 } }).length, 0);
  });

  it("records speed and cost under Ultra Fast, without changing Standard/Fast entitlement routing", async () => {
    const config = readFreeConfig({ ...BASE, ...FIREWORKS });
    const target = ultraTarget(config)[0]!;
    const clock = { now: NOW };
    const outcome = await probeOnce(async () => timedStream(clock, 200), config, target, () => clock.now);
    assert.equal(outcome.ok, true);
    assert.equal(outcome.model, ULTRAFAST_MODEL);
    assert.equal(outcome.provider, "fireworks");
    assert.equal(outcome.tokensPerSecond, 600);
    assert.equal(outcome.ttftMs, 100);
    assert.equal(outcome.completionTokens, 120);
    assert.ok(outcome.costUsd > 0);
    const gate = { creditUsedUsd: 0, openaiCreditUsedUsd: 0, providerSpend: EMPTY };
    assert.equal(routeServing(ultra, gate, config, 100, false), undefined);
    assert.equal(routeServing(ultra, gate, config, 100, true)?.provider, "fireworks");
    assert.notEqual(routeServing(modelById(MODEL)!, gate, config, 100, false)?.provider, "fireworks");
  });

  it("rejects a stale Ultra target when Fireworks is disabled and never probes nominal Luminal", async () => {
    const config = readFreeConfig({ ...BASE, ...FIREWORKS });
    const target = ultraTarget(config)[0]!;
    let fetched = false;
    const fetcher = async () => { fetched = true; return new Response("unexpected"); };
    for (const vars of [{ FIREWORKS_STATUS: "paused" }, { FIREWORKS_API_KEY: "" }, { FIREWORKS_WEEKLY_CREDIT_USD: "0" }]) {
      const result = await probeOnce(fetcher, readFreeConfig({ ...BASE, ...FIREWORKS, ...vars }), target, () => NOW);
      assert.equal(result.error, "provider_unavailable");
    }
    const invalid = await probeOnce(fetcher, config, { provider: providerSpec("luminal"), model: ultra }, () => NOW);
    assert.equal(invalid.error, "provider_unavailable");
    assert.equal(fetched, false);
  });

  it("cron samples fill the admin Ultra reading and activate/clear its sustained 800 floor with no customer traffic", async () => {
    const service = await createService({ ...FIREWORKS, FIREWORKS_MODELS: "none", TIERED_SPEED_ROUTING: "true",
      OPENAI_API_KEY: "", LUMINAL_API_KEY: "", OPENROUTER_API_KEY: "", DEEPINFRA_API_KEY: "", SPEED_PROBES: "true" });
    const config = readFreeConfig(service.env);
    const policy = policyOf(config);
    let generationMs = 200;
    service.setFireworks(() => timedStream(service.clock, generationMs));
    // Real cron execution, not hand-seeded probe rows: three samples unlock the recent median.
    for (let i = 0; i < 3; i++) {
      service.clock.now += PROBE_INTERVAL_MS;
      await scheduled(service);
    }
    assert.equal(service.calls.fireworks.length, 3);
    assert.equal(service.calls.fireworks.every((call) => call.body.model === ultra.firstChoice![0]!.upstreamModel), true);
    const db = service.namespaces.DIRECTORY!.instances.get("directory")!.state.db;
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM provider_probes WHERE model = ? AND provider = 'fireworks' AND ok = 1").get(ULTRAFAST_MODEL) as { n: number }).n, 3);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM requests").get() as { n: number }).n, 0);
    const view = async () => {
      await service.directory().gate(service.clock.now, policy);
      // The simulated cron/recovery window exceeds the admin cookie's lifetime.
      const response = await service.request("GET", "/v1/admin/providers", { headers: { cookie: await adminCookie(service) } });
      assert.equal(response.status, 200);
      const data = await response.json() as { routing: { tiered: { ultraFast: { model: string; provider: string; tokensPerSecond: number | null; source: string | null; sampleCount: number | null; floorTps: number; belowFloor: boolean } } } };
      return data.routing.tiered.ultraFast;
    };
    const first = await view();
    assert.equal(first.model, ULTRAFAST_MODEL);
    assert.equal(first.provider, "fireworks");
    assert.equal(first.tokensPerSecond, 600);
    assert.equal(first.source, "probes");
    assert.equal(first.sampleCount, 3);
    assert.equal(first.floorTps, 800);
    assert.equal(first.belowFloor, false, "one slow evaluation must not flag the route");
    service.clock.now += 301_000;
    assert.equal((await view()).belowFloor, true, "two sustained slow evaluations flag the floor");
    // A healthy rolling median recovers only after two more evaluations.
    generationMs = 100;
    for (let i = 0; i < 4; i++) {
      service.clock.now += PROBE_INTERVAL_MS;
      await scheduled(service);
    }
    const recovering = await view();
    assert.equal(recovering.tokensPerSecond, 1200);
    assert.equal(recovering.belowFloor, true);
    service.clock.now += 301_000;
    assert.equal((await view()).belowFloor, false);
    const spend = await service.directory().gate(service.clock.now, policy);
    assert.ok(spend.providerSpend.usedUsd.fireworks > 0, "probe cost is charged to provider credit");
    assert.equal(service.calls.webhooks.length, 0);
    assert.equal(service.calls.resend.length, 0);
  });
});
