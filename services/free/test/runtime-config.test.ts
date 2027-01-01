import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFreeConfig } from "../src/config.js";
import { applyOverrides, parseSettingsUpdate, readOverrides, settingsView } from "../src/runtime-config.js";
import { ADMIN_ID, adminSignIn, completion, createInvite, createService, errorCode, MODEL, usage, type Service } from "./harness.js";
import { adminCookie } from "./admin-web.js";

/** The admin dashboard's session cookie (ENG-410: admins only through the browser session). */

const BASE_ENV = { OPENROUTER_API_KEY: "k", GITHUB_CLIENT_ID: "c", GITHUB_CLIENT_SECRET: "s", TOKEN_SIGNING_KEY: "x".repeat(32) };

describe("runtime settings (units)", () => {
  it("parses updates, refusing unknown names and bad values", () => {
    assert.deepEqual(parseSettingsUpdate({ weeklyTokens: 60_000_000, globalTotalUsdCap: "none", openAdmission: true, maxActiveUsers: null }), {
      changes: [
        { key: "weeklyTokens", value: 60_000_000 },
        { key: "globalTotalUsdCap", value: null },
        { key: "openAdmission", value: true },
        { key: "maxActiveUsers", value: undefined },
      ],
    });
    for (const bad of [{}, { weeklyTokens: -1 }, { weeklyTokens: 1.5 }, { weeklyTokens: "50M" }, { perPersonWeeklyUsdCap: -5 }, { openAdmission: "yes" }, { maxActiveUsers: 2_000_000 }, { weeklyToken: 5 }, { paused: true }]) {
      assert.ok("error" in parseSettingsUpdate(bad), JSON.stringify(bad));
    }
  });

  it("takes the top-up packs as a JSON array, refusing bad packs and duplicate ids (ENG-366)", () => {
    assert.deepEqual(parseSettingsUpdate({ topupPacks: [] }), { changes: [{ key: "topupPacks", value: [] }] });
    const two = [{ id: "ds-1b", usd: 20, realDeepseekTokens: 1_000_000_000, days: 90 }, { id: "ds-500m", usd: 12, realDeepseekTokens: 500_000_000, days: 30 }];
    assert.deepEqual(parseSettingsUpdate({ topupPacks: two }), { changes: [{ key: "topupPacks", value: two }] });
    for (const bad of ["ds-1b", [{ id: "ds-1b", usd: 20, realDeepseekTokens: 1_000_000_000 }], [{ id: "DS 1B", usd: 20, realDeepseekTokens: 1_000_000_000, days: 90 }], [{ ...two[0]!, usd: 0 }], [...two, { ...two[1]! }]]) {
      assert.ok("error" in parseSettingsUpdate({ topupPacks: bad }), JSON.stringify(bad));
    }
    const config = readFreeConfig(BASE_ENV);
    assert.deepEqual(applyOverrides(config, { topupPacks: two }).topupPacks, two, "an override replaces the env list whole");
  });

  it("takes the packs' perWeek (ENG-471), refusing it unless it is a positive whole", () => {
    const two = { id: "ds-1b", usd: 20, realDeepseekTokens: 1_000_000_000, days: 90, perWeek: 2 };
    assert.deepEqual(parseSettingsUpdate({ topupPacks: [two] }), { changes: [{ key: "topupPacks", value: [two] }] });
    for (const perWeek of [0, -1, 1.5]) assert.ok("error" in parseSettingsUpdate({ topupPacks: [{ ...two, perWeek }] }), String(perWeek));
    const config = readFreeConfig(BASE_ENV);
    assert.equal(applyOverrides(config, { topupPacks: [two] }).topupPacks[0]!.perWeek, 2);
  });

  it("applies overrides over env, with null USD caps meaning no cap", () => {
    const config = readFreeConfig(BASE_ENV);
    const next = applyOverrides(config, { weeklyTokens: 10, globalWeeklyUsdCap: null, perPersonWeeklyUsdCap: 2, openAdmission: true });
    assert.equal(next.weeklyTokens, 10);
    assert.equal(next.globalWeeklyUsdCap, undefined);
    assert.equal(next.perPersonWeeklyUsdCap, 2);
    assert.equal(next.openAdmission, true);
    assert.equal(next.globalTotalUsdCap, 7000, "untouched settings keep the env value");
    assert.deepEqual(settingsView(config), {
      weeklyTokens: 50_000_000,
      trialCutoff: null,
      trialTokens: 10_000_000,
      perPersonWeeklyUsdCap: 2,
      deepseekWeeklyUsdCap: 8,
      grantWeeklyUsdCap: 20,
      globalWeeklyUsdCap: 2000,
      globalTotalUsdCap: 7000,
      maxActiveUsers: 50,
      openAdmission: false,
      planBudgetOn: true,
      "planBudget.lite": 25_000_000,
      "planBudget.starter": 66_666_667,
      "planBudget.plus": 300_000_000,
      "planBudget.max": 1_000_000_000,
      "planCost.lite": 25_000_000,
      "planCost.starter": 120_000_000,
      "planCost.plus": 343_000_000,
      "planCost.max": 1_030_000_000,
      planCostGuard: "observe",
      planCostGuardByPlan: {},
      deepseekUncappedTest: false,
      planStackedUntil: {},
      holidayBoost: null,
      requireGithubActivity: true,
      fullMinAccountAgeDays: 90,
      fullMinPublicRepos: 3,
      fullMinContributions: 50,
      humanSignalsNeeded: 2,
      minActiveWeeks: 4,
      minRepoAgeDays: 90,
      minSocial: 5,
      minFollowers: 1,
      batchWindowDays: 2,
      batchSize: 10,
      batchDensityFactor: 3,
      starterWeeklyTokens: 50_000_000,
      starterWeeklyUsdCap: 2,
      starterDeepseekWeeklyUsdCap: 8,
      basicMinAccountAgeDays: 180,
      basicWeeklyTokens: 50_000_000,
      basicWeeklyUsdCap: 2,
      basicDeepseekWeeklyUsdCap: 8,
      proOpenModelsMultiplier: 4,
      networkSignupsPerDay: 3,
      blockedEmails: [],
      customApiHosts: [],
      domainSignupsPerDay: 10,
      domainLimitRefuse: false,
      cachedTokenWeight: 0.02,
      openRouterProviderOrder: [],
      openRouterQuantizations: ["fp8", "mxfp8", "fp16", "bf16", "fp32"],
      openRouterDataCollection: "deny",
      openRouterHostCooldownMinutes: 10,
      queueThreshold: 0.8,
      queueReferralPlaces: 25,
      referralBonusTokens: 10_000_000,
      referralBonusCap: 50_000_000,
      primaryUpstream: "openai",
      performanceRouting: false,
      tieredSpeedRouting: false,
      "tierMinTokensPerSecond.internal": 300,
      "tierMinTokensPerSecond.paid": 200,
      "tierMinTokensPerSecond.free": 60,
      "tierTargetTokensPerSecond.paid": 300,
      "tierPriority.internal": ["inferact", "relace"],
      "tierPriority.paid": ["inferact", "relace"],
      "tierPriority.free": ["openrelay", "deepinfra"],
      "tierExcludeFromFirst.free": ["inferact", "relace", "fireworks"],
      tierEvaluationIntervalMs: 300_000,
      tierSwitchEvaluations: 2,
      tierSwitchSpeedMarginPercent: 25,
      tierMeasureWindowMs: 2_700_000,
      "tierMaxTtftMs.internal": 4000,
      "tierMaxTtftMs.paid": 6000,
      "tierMaxTtftMs.free": 10000,
      tierTtftBaselineRatioPercent: 200,
      ultraTargetTps: 1200,
      ultraFloorTps: 800,
      adaptiveSelectorShadow: false,
      alwaysStreamUpstream: false,
      selectorUsePerAttempt: false,
      selectorRecentWindowMs: 300_000,
      selectorBaselineWindowMs: 1_800_000,
      selectorMinRecentSamples: 3,
      selectorMinBaselineSamples: 3,
      selectorMinSuccessPercent: 80,
      selectorMinReliabilityAttempts: 5,
      selectorMaxSampleAgeMs: 1_800_000,
      selectorEvaluationIntervalMs: 60_000,
      selectorDwellEvaluations: 5,
      openaiCreditUsd: 5000,
      openaiWeeklyCreditUsd: 2000,
      openaiFirstByteTimeoutSeconds: 30,
      luminalCreditUsd: 2000,
      luminalWeeklyCreditUsd: 250,
      luminalFirstByteTimeoutSeconds: 12,
      "modelPersonWeeklyUsd.glm-5.3-flash": 0.5,
      "modelPersonWeeklyUsd.kimi-k3.1-pro": 0.25,
      "providerStatus.openrelay": "paused",
      "providerCredit.openrelay": 200,
      "providerWeeklyCredit.openrelay": 25,
      "providerPersonWeeklyUsd.openrelay": 0.5,
      "providerOptIn.openrelay": false,
      "providerPlans.openrelay": "all",
      "providerModels.openrelay": ["moonshotai/kimi-k3.1-pro", "z-ai/glm-5.3-flash"],
      "modelWeeklyCredit.openrelay.deepseek-v4.1-flash-1214": null,
      "modelWeeklyCredit.openrelay.kimi-k3.1-pro": null,
      "firstChoicePercent.openrelay.deepseek-v4.1-flash-1214": 0,
      "luminalShortPromptPercent.deepseek-v4.1-flash-1214": 0,
      "percent.force.openrelay.deepseek-v4.1-flash-1214": null,
      "providerStatus.deepinfra": "paused",
      "providerCredit.deepinfra": 1000,
      "providerWeeklyCredit.deepinfra": 25,
      "providerPersonWeeklyUsd.deepinfra": 0.5,
      "providerOptIn.deepinfra": false,
      "providerPlans.deepinfra": "all",
      "providerModels.deepinfra": ["deepseek/deepseek-v4.1-flash-1214", "moonshotai/kimi-k3.1-pro", "z-ai/glm-5.3-flash", "tencent/hy4.1-flash"],
      "modelWeeklyCredit.deepinfra.deepseek-v4.1-flash-1214": null,
      "modelWeeklyCredit.deepinfra.kimi-k3.1-pro": null,
      "firstChoicePercent.deepinfra.deepseek-v4.1-flash-1214": 0,
      "percent.force.deepinfra.deepseek-v4.1-flash-1214": null,
      "firstChoicePercent.deepinfra.kimi-k3.1-pro": 0,
      "percent.force.deepinfra.kimi-k3.1-pro": null,
      "providerStatus.relace": "paused",
      "providerCredit.relace": 0,
      "providerWeeklyCredit.relace": 0,
      "providerPersonWeeklyUsd.relace": 0.5,
      "providerOptIn.relace": false,
      "providerPlans.relace": "all",
      "providerModels.relace": [],
      "modelWeeklyCredit.relace.deepseek-v4.1-flash-1214": null,
      "firstChoicePercent.relace.deepseek-v4.1-flash-1214": 0,
      "percent.force.relace.deepseek-v4.1-flash-1214": null,
      "providerStatus.inferact": "paused",
      "providerCredit.inferact": 0,
      "providerWeeklyCredit.inferact": 0,
      "providerPersonWeeklyUsd.inferact": 0.5,
      "providerOptIn.inferact": false,
      "providerPlans.inferact": "all",
      "providerModels.inferact": [],
      "modelWeeklyCredit.inferact.deepseek-v4.1-flash-1214": null,
      "firstChoicePercent.inferact.deepseek-v4.1-flash-1214": 0,
      "percent.force.inferact.deepseek-v4.1-flash-1214": null,
      "providerStatus.fireworks": "on",
      "providerCredit.fireworks": 100000,
      "providerWeeklyCredit.fireworks": null,
      "providerPersonWeeklyUsd.fireworks": null,
      "providerOptIn.fireworks": false,
      "providerPlans.fireworks": "pro",
      "providerModels.fireworks": ["deepseek/deepseek-v4.1-flash-1214", "deepseek/deepseek-v4.1-flash-ultrafast", "tencent/hy4.1-flash"],
      "providerLowBalance.fireworks": 10,
      "providerAllowlist.fireworks": [],
      "providerStatus.openrouter": "paused",
      "providerCredit.openrouter": 0,
      "providerWeeklyCredit.openrouter": 0,
      "providerPersonWeeklyUsd.openrouter": null,
      "providerOptIn.openrouter": false,
      "providerPlans.openrouter": "all",
      "providerModels.openrouter": ["deepseek/deepseek-v4.1-flash-1214", "z-ai/glm-5.3-flash", "tencent/hy4.1-flash"],
      "providerAllowlist.openrouter": [],
      "providerAllowlistOnly.openrouter": true,
      "providerStatus.autoloops": "paused",
      "providerCredit.autoloops": 0,
      "providerWeeklyCredit.autoloops": 0,
      "providerPersonWeeklyUsd.autoloops": 0.5,
      "providerOptIn.autoloops": false,
      "providerPlans.autoloops": "all",
      "providerModels.autoloops": [],
      "providerAllowlist.autoloops": [],
      "modelWeeklyCredit.autoloops.deepseek-v4.1-flash-1017": null,
      "firstChoicePercent.autoloops.deepseek-v4.1-flash-1017": 0,
      "percent.force.autoloops.deepseek-v4.1-flash-1017": null,
      "firstChoicePercent.autoloops.deepseek-v4.1-flash-1214": 0,
      "percent.force.autoloops.deepseek-v4.1-flash-1214": null,
      speedProbes: true,
      userEmails: true,
      weeklyResetEmail: true,
      onboardingTips: false,
      onboardingNudge: false,
      onboardingNudgeD1: false,
      nudgeExperimentStartsAt: 0,
      // ENG-495: the low-cache warning, dark behind its flag.
      lowCacheWarning: false,
      adminReportsOff: false,
      renewalEmails: false,
      // ENG-1213: early-fraud-warning auto-refund, on by default.
      efwAutoRefund: true,
      // ENG-1228: live stripe_* analytics rows, dark until switched on after the deploy.
      stripeAnalyticsLive: false,
      paymentReviewAuto: "shadow",
      dlOnly: false,
      allowOtherHarnesses: true,
      otherHarnessShare: 1,
      toolKeys: true,
      toolKeysMax: 3,
      toolKeyRequestsPerMinute: 30,
      proOffered: true,
      accessRequestAlerts: "each",
      noGithubAlerts: "each",
      accessRequestEmailsPerDay: 20,
      runwayAlerts: true,
      runwayAlertDays: 7,
      runwayTotalCapShare: 0.1,
      burnAlert: true,
      burnAlertMinHourWeekShare: 0.5,
      burnAlertBaselineMultiple: 3,
      burnAlertMinHourTokens: 10_000_000,
      keySafetyAlerts: false,
      heartbeatWatch: true,
      useDescriptions: true,
      useDescriptionDailyCap: 2000,
      rawLogKeepDays: 35,
      securityOffGpt6: true,
      gpt6PresendGuard: "enforce",
      gpt6GuardTimeoutMs: 4000,
      gpt6TrustedWeeklyUsdCap: 0,
      gpt6Clients: "autopilot",
      moderation: "enforce",
      moderationBlockConfidence: 0.85,
      moderationAllowlist: [],
      moderationCooldownMinutes: 60,
      moderationDailyCap: 300,
      userEmailsDailyMax: 1500,
      userEmailsTransactionalReserve: 100,
      emailCodesDailyMax: 300,
      broadcastEmailProvider: "resend",
      resendBulkDailyMax: 2000,
      paidPlans: false,
      refundWindowHours: 24,
      checkoutTermsConsent: true,
      checkoutBlockedDomains: [],
      topupPacks: [{ id: "ds-1b", usd: 20, realDeepseekTokens: 1_000_000_000, days: 90, plans: ["starter", "plus", "max", "fast20", "fast60", "fast129", "fast500"] }],
      "planTokens.lite.deepseek": 25_000_000,
      "planTokens.starter.deepseek": 62_000_000,
      "planTokens.starter.hy4": 100_000_000,
      "planTokens.starter.glm": 20_000_000,
      "planTokens.plus.deepseek": 300_000_000,
      "planTokens.plus.kimi": 1_500_000,
      "planTokens.plus.hy4": 450_000_000,
      "planTokens.plus.glm": 90_000_000,
      "planTokens.max.deepseek": 1_000_000_000,
      "planTokens.max.kimi": 4_000_000,
      "planTokens.max.hy4": 1_500_000_000,
      "planTokens.max.glm": 300_000_000,
      "planTokens.fast20.deepseek": 40_000_000,
      "planTokens.fast60.deepseek": 120_000_000,
      "planTokens.fast129.deepseek": 260_000_000,
      "planTokens.fast500.deepseek": 1_000_000_000,
      freeEndsAt: Date.UTC(2026, 11, 8),
      freeForever: [],
      freePlan: "off",
      freePlanMinAccountAgeDays: 90,
      freePlanAllowlist: [],
      freePlanDeviceSignIn: false,
      pilotSignup: false,
      pilotEmails: [],
      e2eAllowlist: [],
      freePlanWeeklyRealTokens: 10_000_000,
      "freePlanTokens.hy4": 16_000_000,
      "freePlanTokens.glm": 3_000_000,
      freePlanWeeklyUsdCap: 150,
      freeGrantWeeklyUsdCap: 20,
      autoTopupOn: false,
      autoTopupRealTokens: 50_000_000,
      referralRewardRealTokens: 0,
      referralRewardMax: 3,
      referralMonthsMax: 3,
      referralInviterOnPromoPath: false,
      tryKeyOn: false,
      tryKeyRealTokens: 1_000_000,
      tryKeyHours: 24,
      tryKeyDailyUsd: 20,
      tryKeyPerIp: 5,
      tryKeyPerDevice: 2,
      tryKeyBlockedIps: [],
      tryKeyInternalDevices: [],
      promoCouponId: "dlnew-bf-2026",
      promoStartsAt: Date.UTC(2026, 10, 27),
      promoEndsAt: Date.UTC(2026, 11, 13, 7, 59, 59),
      promoPercentOff: 50,
      promoLabel: "first month on Standard plans, ends Sat 12 Dec PT",
      cardTrial: true,
      cardTrialTokens: 20_000_000,
      cardTrialDays: 30,
      trialBudgetUsd: 300,
      noCardTrial: true,
      noCardTrialTokens: 10_000_000,
      noCardTrialBudgetUsd: 200,
      trialUsdPerMillionCounted: 0.3,
      gpt6Bonus: false,
      gpt6BonusWeeklyUsd: 2,
      gpt6BonusEndsAt: Date.UTC(2027, 1, 1),
      gpt6BonusDelayHours: 0,
      gpt6BonusMaxOutputTokens: 16_384,
      gpt6BonusRunRateUsdPerWeek: null,
      allocator: "on",
      allocatorStartTokens: 1_000_000,
      allocatorTriggerShare: 0.8,
      allocatorTimeoutMs: 5000,
      allocatorGraceShare: 0.2,
      stagingSeededAt: null,
      // Aliases: OpenAI's and Luminal's credit settings under the generic provider names.
      "providerCredit.openai": 5000,
      "providerWeeklyCredit.openai": 2000,
      "providerCredit.luminal": 2000,
      "providerWeeklyCredit.luminal": 250,
      // ENG-785: the old 1017-named DeepSeek settings, kept as aliases of the 1214 settings.
      "modelWeeklyCredit.openrelay.deepseek-v4.1-flash-1017": null,
      "firstChoicePercent.openrelay.deepseek-v4.1-flash-1017": 0,
      "percent.force.openrelay.deepseek-v4.1-flash-1017": null,
      "modelWeeklyCredit.deepinfra.deepseek-v4.1-flash-1017": null,
      "firstChoicePercent.deepinfra.deepseek-v4.1-flash-1017": 0,
      "percent.force.deepinfra.deepseek-v4.1-flash-1017": null,
      "luminalShortPromptPercent.deepseek-v4.1-flash-1017": 0,
    });
  });

  it("parses planStackedUntil: numeric account ids to a moment, refusing bad keys and dates", () => {
    assert.deepEqual(parseSettingsUpdate({ planStackedUntil: { "1158749342438678": "2027-01-05T19:33:00Z" } }), {
      changes: [{ key: "planStackedUntil", value: { "1158749342438678": Date.parse("2027-01-05T19:33:00Z") } }],
    });
    // Unix ms is accepted too, and normalized to a number.
    assert.deepEqual(parseSettingsUpdate({ planStackedUntil: { "100": 1_800_000_000_000 } }), {
      changes: [{ key: "planStackedUntil", value: { "100": 1_800_000_000_000 } }],
    });
    for (const bad of [
      { planStackedUntil: { acct_1158749342438678: "2027-01-05T19:33:00Z" } },
      { planStackedUntil: { abc: "2027-01-05T19:33:00Z" } },
      { planStackedUntil: { "1158749342438678": "not a date" } },
      { planStackedUntil: { "1158749342438678": "none" } },
      { planStackedUntil: [] },
      { planStackedUntil: "2027-01-05T19:33:00Z" },
    ]) {
      assert.ok("error" in parseSettingsUpdate(bad), JSON.stringify(bad));
    }
  });

  it("shows planStackedUntil in the settings view and applies it over env", () => {
    const config = readFreeConfig(BASE_ENV);
    const until = Date.parse("2027-01-05T19:33:00Z");
    const next = applyOverrides(config, { planStackedUntil: { "1158749342438678": until } });
    assert.deepEqual(next.planStackedUntil, { "1158749342438678": until });
    assert.deepEqual(settingsView(next).planStackedUntil, { "1158749342438678": until });
    // The view is a copy: changing it doesn't change the config.
    const view = settingsView(next).planStackedUntil as Record<string, number>;
    view["999"] = 1;
    assert.deepEqual(next.planStackedUntil, { "1158749342438678": until });
  });

  it("parses planCostGuardByPlan: a standard plan to a mode, refusing other plans, modes and shapes (ENG-631)", () => {
    assert.deepEqual(parseSettingsUpdate({ planCostGuardByPlan: { lite: "enforce" } }), { changes: [{ key: "planCostGuardByPlan", value: { lite: "enforce" } }] });
    const all = { lite: "enforce", starter: "off", plus: "observe", max: "enforce" };
    assert.deepEqual(parseSettingsUpdate({ planCostGuardByPlan: all }), { changes: [{ key: "planCostGuardByPlan", value: all }] });
    for (const bad of [
      { planCostGuardByPlan: { free: "enforce" } },
      { planCostGuardByPlan: { fast20: "enforce" } },
      { planCostGuardByPlan: { team: "enforce" } },
      { planCostGuardByPlan: { lite: "on" } },
      { planCostGuardByPlan: { lite: 1 } },
      { planCostGuardByPlan: ["lite"] },
      { planCostGuardByPlan: "lite" },
    ]) {
      assert.ok("error" in parseSettingsUpdate(bad), JSON.stringify(bad));
    }
    // null clears the override like every other setting.
    assert.deepEqual(parseSettingsUpdate({ planCostGuardByPlan: null }), { changes: [{ key: "planCostGuardByPlan", value: undefined }] });
    // The default is no override: every plan keeps the global mode, and an override replaces the map whole.
    const config = readFreeConfig(BASE_ENV);
    assert.deepEqual(config.planCostGuardByPlan, {});
    assert.deepEqual(applyOverrides(config, { planCostGuardByPlan: { lite: "enforce" } }).planCostGuardByPlan, { lite: "enforce" });
    assert.deepEqual(settingsView(config).planCostGuardByPlan, {});
  });

  it("ignores stored overrides that no longer validate", () => {
    assert.deepEqual(
      readOverrides([
        { key: "override:weeklyTokens", value: "-3" },
        { key: "override:maxActiveUsers", value: "not json" },
        { key: "override:gone", value: "1" },
        { key: "override:openAdmission", value: "true" },
        { key: "paused", value: "1" },
      ]),
      { openAdmission: true },
    );
  });

  it("ignores stored overrides for removed settings (the country rules)", () => {
    assert.deepEqual(
      readOverrides([
        { key: "override:countryRules", value: '"off"' },
        { key: "override:gpt6Countries", value: '["US"]' },
        { key: "override:embargoedCountries", value: '["CU"]' },
        { key: "override:weeklyTokens", value: "1000" },
      ]),
      { weeklyTokens: 1000 },
    );
  });
});

async function setup(vars: Record<string, string> = {}): Promise<{ service: Service; admin: string; token: string }> {
  const service = await createService(vars);
  const admin = await adminCookie(service);
  const token = (await service.signIn({ id: 100, login: "alice" }, { invite: await createInvite(service) })).access_token;
  return { service, admin, token };
}

const chat = (service: Service, token: string) => service.request("POST", "/v1/chat/completions", { token, body: { model: MODEL, messages: [], max_tokens: 300 } });
const allowance = async (service: Service, token: string) =>
  ((await (await service.request("GET", "/v1/me", { token })).json()) as { allowance: { tokensPerWeek: number; usdPerWeek: number | null } }).allowance;

describe("admin config", () => {
  it("is admins only", async () => {
    const { service, token } = await setup();
    // ENG-410: a person's device-flow token is never an admin credential, as a bearer or a cookie.
    assert.equal((await service.request("GET", "/admin/config", { token })).status, 401);
    assert.equal((await service.request("GET", "/admin/config", { headers: { cookie: await adminCookie(service) } })).status, 200);
    assert.equal((await service.request("POST", "/admin/config", { token, body: { weeklyTokens: 1 } })).status, 401);
  });

  it("shows the env values until something is overridden", async () => {
    const { service, admin } = await setup({ WEEKLY_TOKENS: "40000000" });
    const view = (await (await service.request("GET", "/admin/config", { headers: { cookie: await adminCookie(service) } })).json()) as Record<string, any>;
    assert.equal(view.effective.weeklyTokens, 40_000_000);
    assert.deepEqual(view.effective, view.env);
    assert.deepEqual(view.overrides, {});
    assert.deepEqual(view.log, []);
  });

  it("keeps working with a stale override of a removed setting in storage", async () => {
    const { service, admin, token } = await setup();
    // As the live store held it when the country rules were removed.
    service.directory().ctx.storage.sql.exec("INSERT INTO settings (key, value) VALUES (?, ?)", "override:countryRules", '"off"');
    const view = (await (await service.request("GET", "/admin/config", { headers: { cookie: await adminCookie(service) } })).json()) as Record<string, any>;
    assert.deepEqual(view.overrides, {});
    assert.equal("countryRules" in view.effective, false);
    assert.equal((await service.request("POST", "/admin/config", { headers: { cookie: await adminCookie(service) }, body: { weeklyTokens: 1000 } })).status, 200);
    assert.equal((await allowance(service, token)).tokensPerWeek, 1000);
    service.setOpenRouter(() => completion(usage(100, 10)));
    assert.equal((await chat(service, token)).status, 200);
    // It can't be set again.
    assert.equal(await errorCode(await service.request("POST", "/admin/config", { headers: { cookie: await adminCookie(service) }, body: { countryRules: "off" } })), "invalid_request");
  });

  it("changes the weekly token allowance and both per-person dollar budgets without a release", async () => {
    const { service, admin, token } = await setup();
    const set = await service.request("POST", "/admin/config", { headers: { cookie: await adminCookie(service) }, body: { weeklyTokens: 1000, perPersonWeeklyUsdCap: 2.5, deepseekWeeklyUsdCap: 0.0001 } });
    assert.equal(set.status, 200);
    const lowered = await allowance(service, token);
    assert.equal(lowered.tokensPerWeek, 1000);
    assert.equal(lowered.usdPerWeek, 2.5);
    // A DeepSeek request: DeepSeek's budget ($0.0001) is what stops it.
    service.setOpenRouter(() => completion(usage(800, 100)));
    assert.equal((await chat(service, token)).status, 200);
    const refused = await chat(service, token);
    assert.equal(refused.status, 402, "the lower allowance applies to the next request");
    assert.equal(await errorCode(refused), "quota_exceeded");

    await service.request("POST", "/admin/config", { headers: { cookie: await adminCookie(service) }, body: { weeklyTokens: null, perPersonWeeklyUsdCap: null, deepseekWeeklyUsdCap: null } });
    const back = await allowance(service, token);
    assert.equal(back.tokensPerWeek, 50_000_000);
    assert.equal(back.usdPerWeek, 2);
    assert.equal((await chat(service, token)).status, 200, "DeepSeek's default budget is back");
  });

  it("a per-person grant still wins over the runtime default", async () => {
    const { service, admin, token } = await setup();
    await service.request("POST", "/admin/people/100/grant", { headers: { cookie: await adminCookie(service) }, body: { tokensPerWeek: 7 } });
    await service.request("POST", "/admin/config", { headers: { cookie: await adminCookie(service) }, body: { weeklyTokens: 1000 } });
    assert.equal((await allowance(service, token)).tokensPerWeek, 7);
  });

  it("changes the global weekly and total caps, pausing and resuming free tokens", async () => {
    const { service, admin, token } = await setup();
    service.setOpenRouter(() => completion(usage(100, 10, 0, 0.03)));
    assert.equal((await chat(service, token)).status, 200);
    // ENG-1180: gate() memoises its spend rollup for 2 s, so the spend the chat above recorded is
    // seen by the next gate() only after that window (Ash, 30 Dec: up to 2 s of spend drift on
    // the global caps is accepted). Advance the clock past it before checking the caps.
    service.clock.now += 2_000;

    await service.request("POST", "/admin/config", { headers: { cookie: await adminCookie(service) }, body: { globalWeeklyUsdCap: 0.02 } });
    assert.equal(await errorCode(await chat(service, token)), "global_weekly_budget_reached");
    await service.request("POST", "/admin/config", { headers: { cookie: await adminCookie(service) }, body: { globalWeeklyUsdCap: "none" } });
    assert.equal((await chat(service, token)).status, 200);
    service.clock.now += 2_000;

    await service.request("POST", "/admin/config", { headers: { cookie: await adminCookie(service) }, body: { globalTotalUsdCap: 0.05 } });
    assert.equal(await errorCode(await chat(service, token)), "global_total_budget_reached");
    await service.request("POST", "/admin/config", { headers: { cookie: await adminCookie(service) }, body: { globalTotalUsdCap: 100 } });
    assert.equal((await chat(service, token)).status, 200);

    const spend = (await (await service.request("GET", "/admin/spend", { headers: { cookie: await adminCookie(service) } })).json()) as { caps: Record<string, number | null> };
    assert.deepEqual(spend.caps, { globalWeeklyUsd: null, globalTotalUsd: 100, perPersonWeeklyUsd: 2, deepseekWeeklyUsd: 8, weeklyTokens: 50_000_000 });
  });

  it("validates input and changes nothing on a bad request", async () => {
    const { service, admin } = await setup();
    for (const body of [{ weeklyTokens: -1 }, { weeklyTokens: 5, maxActiveUsers: "many" }, { nope: 1 }, {}, "[]"]) {
      const response = await service.request("POST", "/admin/config", { headers: { cookie: await adminCookie(service) }, body });
      assert.equal(response.status, 400, JSON.stringify(body));
      assert.equal(await errorCode(response), "invalid_request");
    }
    const view = (await (await service.request("GET", "/admin/config", { headers: { cookie: await adminCookie(service) } })).json()) as Record<string, any>;
    assert.deepEqual(view.overrides, {});
  });

  it("logs who changed what and when, including pauses", async () => {
    const { service, admin } = await setup();
    await service.request("POST", "/admin/config", { headers: { cookie: await adminCookie(service) }, body: { weeklyTokens: 60_000_000 } });
    service.clock.now += 60_000;
    await service.request("POST", "/admin/config", { headers: { cookie: await adminCookie(service) }, body: { weeklyTokens: 60_000_000 } }); // no change, no entry
    await service.request("POST", "/admin/config", { headers: { cookie: await adminCookie(service) }, body: { weeklyTokens: null, globalTotalUsdCap: "none" } });
    await service.request("POST", "/admin/pause", { headers: { cookie: await adminCookie(service) } });
    const view = (await (await service.request("GET", "/admin/config", { headers: { cookie: await adminCookie(service) } })).json()) as { log: Array<Record<string, unknown>>; paused: boolean };
    assert.equal(view.paused, true);
    assert.deepEqual(
      view.log.map(({ key, oldValue, newValue, changedBy, changedByLogin }) => ({ key, oldValue, newValue, changedBy, changedByLogin })),
      [
        { key: "paused", oldValue: false, newValue: true, changedBy: ADMIN_ID, changedByLogin: "owner" },
        { key: "globalTotalUsdCap", oldValue: "(env)", newValue: null, changedBy: ADMIN_ID, changedByLogin: "owner" },
        { key: "weeklyTokens", oldValue: 60_000_000, newValue: "(env)", changedBy: ADMIN_ID, changedByLogin: "owner" },
        { key: "weeklyTokens", oldValue: "(env)", newValue: 60_000_000, changedBy: ADMIN_ID, changedByLogin: "owner" },
      ],
    );
    assert.equal(view.log.at(-1)!.changedAt, "2026-11-04T12:00:00.000Z");
  });
});
