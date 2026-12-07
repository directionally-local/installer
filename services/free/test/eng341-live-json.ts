// Strip: writes real service JSON (/web/account + /web/usage) for the ENG-341 before/after screenshots.
import { writeFileSync } from "node:fs";
import { ADMIN_ID, completion, createService, luminalUsage, MODEL, type Service } from "./harness.js";
import { DL, githubRoundTrip, PAGE_STATE } from "./paid-fixtures.js";

const NOW = Date.UTC(2026, 11, 8, 12);
const DAY = 86_400_000;

const BASE = { TOKEN_SIGNING_KEY: "x".repeat(32), OPENROUTER_API_KEY: "k", GITHUB_CLIENT_ID: "i", GITHUB_CLIENT_SECRET: "gh-secret" };
const KEYS = { OPENAI_API_KEY: "sk-openai-test", LUMINAL_API_KEY: "lum-test" };

async function account(vars: Record<string, string>) {
  const service = await createService({ OPEN_ADMISSION: "true", DL_ONLY: "false", PAID_PLANS: "true", ...BASE, ...KEYS, ...vars });
  service.clock.now = NOW;
  const admin = (await service.signIn({ id: ADMIN_ID, login: "owner" })).access_token;
  const token = (await service.signIn({ id: 100, login: "alice" })).access_token;
  return { service, admin, token };
}

async function subscribe(service: Service, tier: "starter" | "plus" | "max") {
  await service.account(100).applySubscription({ subscriptionId: "sub_100", state: "active", periodEnd: service.clock.now + 60 * DAY, eventAt: 1 });
  await service.account(100).setPlanTier(tier);
}

const chat = (service: Service, token: string, body: Record<string, unknown>) => service.request("POST", "/v1/chat/completions", { token, ip: "10.44.9.9", body: { messages: [{ role: "user", content: "hello" }], ...body } });

const out: Record<string, unknown> = {};
// A Fast $20 account on its first request: 32 counted tokens on the week (the churn report's numbers),
// on the plan's 40M DeepSeek week served by the Ultra-fast route.
{
  let { service, admin, token } = await account({ FIREWORKS_API_KEY: "fw-test", FIREWORKS_STATUS: "on" });
  console.log("fast on", (await service.request("GET", "/admin/config", { token: admin })).status);
  await service.request("POST", "/admin/people/100/plan", { token: admin, body: { plan: "starter", until: "2027-01-01" } });
  await service.account(100).applySubscription({ subscriptionId: "sub_f", state: "active", periodEnd: NOW + 60 * DAY, eventAt: 1 });
  await service.account(100).setPlanTier("fast20");
  console.log("tier after", (await service.account(100).billing()).tier, (await service.account(100).plan(service.clock.now)));
  await service.account(100).setPlanTier("fast20");
  // A web sign-in (not the /v1 token): what dl.new/usage reads with.
  const fragment = await githubRoundTrip(service, { id: 100, login: "alice" } as never, "https://dl.new/signin");
  token = ((await (await service.request("POST", "/web/auth/github/session", { body: { code: fragment.slice("signin=".length), state: PAGE_STATE }, headers: DL })).json()) as any).token;
  // Ultra-fast serves (Fireworks), a 30-token prompt and 2 out: counted at the plan mix.
  for (const set of [() => service.setFireworks(() => completion(luminalUsage(30, 2)))]) set();
  const r = await chat(service, token, { model: MODEL, max_tokens: 20 });
  await service.settle();
  out.fastStatus = r.status;
  out.fast = { account: await (await service.request("GET", "/web/account", { token })).json(), usage: await (await service.request("GET", "/web/usage", { token })).json() };
}
writeFileSync(process.argv[2]!, JSON.stringify(out));
const a = (out.fast as any).account;
console.log("fast plan", a.plan?.id, "limits", JSON.stringify(a.limits));
