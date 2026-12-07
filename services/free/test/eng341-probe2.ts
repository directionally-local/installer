import { ADMIN_ID, createService, MODEL } from "./harness.js";
import { DL, githubRoundTrip, PAGE_STATE, PAID_VARS } from "./paid-fixtures.js";
const DAY = 86_400_000;
for (const app of [false, true]) {
  const service: any = await createService({ ...PAID_VARS, FIREWORKS_API_KEY: "fw", FIREWORKS_STATUS: "on" });
  const admin = (await service.signIn({ id: ADMIN_ID, login: "owner" })).access_token;
  if (app) await service.request("POST", "/admin/people/100/plan", { token: admin, body: { plan: "starter", until: "2027-01-01" } });
  const token = (await service.signIn({ id: 100, login: "alice" })).access_token;
  const a = service.account(100);
  await a.applySubscription({ subscriptionId: "sub_1", state: "active", periodEnd: service.clock.now + 60 * DAY, eventAt: 1 });
  console.log(app ? "admin path" : "stripe only", "paidPlan", await a.paidPlan(service.clock.now), "tier", (await a.billing()).tier, "set", await a.setPlanTier("fast20"), "->", await a.paidPlan(service.clock.now));
  const frag = await githubRoundTrip(service, { id: 100, login: "alice" } as never, "https://dl.new/signin");
  const t = ((await (await service.request("POST", "/web/auth/github/session", { body: { code: frag.slice(7), state: PAGE_STATE }, headers: DL })).json()) as any).token;
  const acc = (await (await service.request("GET", "/web/account", { token: t })).json()) as any;
  console.log("   account", JSON.stringify({ plan: acc.plan?.id, legacy: acc.legacy, limits: (acc.limits ?? []).map((l: any) => [l.model, l.tokensPerWeek, l.countedUsed]) }));
}
