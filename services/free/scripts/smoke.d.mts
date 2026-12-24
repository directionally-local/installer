export const DEEPSEEK: string;
export const ULTRAFAST: string;
export const KIMI: string;
export const HY4: string;
export const GLM: string;
export const EXPECTED_PLANS: ReadonlyArray<{
  id: string;
  name: string;
  priceUsd: number;
  budgetRealUnits: number;
  rates: Record<string, number>;
  models: Record<string, number>;
}>;
export const EXPECTED_FAST_PLANS: ReadonlyArray<{ id: string; name: string; budgetRealUnits: number; models: Record<string, number> }>;
export const REQUIRED_PROBE_TARGETS: readonly string[];
export const PROD_HOSTS: readonly string[];
export function hostOf(value: string): string;
export function isProdHost(value: string): boolean;
export function stagingGuardErrors(config: { staging: boolean; apiBase: string; siteUrl: string }): string[];

export function planCatalogErrors(body: unknown): string[];
export function probeFreshnessErrors(body: unknown, now: number, maxAgeHours?: number): string[];
export function stagingTargetErrors(body: unknown): string[];
export function planModelIds(catalog: unknown): Array<{ model: string; fast: boolean }>;
export function waitForFreshProbes(
  config: ReturnType<typeof readConfig>,
  options?: { fetchImpl?: typeof fetch; clock?: () => number; sleep?: (ms: number) => Promise<void>; maxMs?: number },
): Promise<boolean>;
export function parseArgs(argv: string[]): { staging: boolean; json: boolean; help: boolean; apiBase?: string; siteUrl?: string; waitProbes: number };
export function readConfig(env?: Record<string, string | undefined>, args?: ReturnType<typeof parseArgs>): {
  apiBase: string;
  siteUrl: string;
  staging: boolean;
  expectBuild: string;
  probeMaxAgeHours: number;
  timeoutMs: number;
  waitProbesSeconds: number;
  apiKey: string;
  fastApiKey: string;
  freeApiKey: string;
  adminToken: string;
  adminRefreshToken: string;
  statusReadKey: string;
  stripeTestKey: string;
};
export function runSmoke(
  config: ReturnType<typeof readConfig>,
  options?: { fetchImpl?: typeof fetch; now?: number; clock?: () => number; sleep?: (ms: number) => Promise<void> },
): Promise<{
  ok: boolean;
  checks: Array<{ name: string; ok: boolean; detail: string; model?: string; route?: string; status?: number; latency_ms?: number; retried?: number }>;
  skipped: Array<{ name: string; detail: string }>;
}>;
