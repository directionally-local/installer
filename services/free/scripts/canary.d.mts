export const ASH_MENTION: string;
export const PROBE_USER_AGENT: string;
export const DO_CHECK_USER_AGENT: string;
export const DEFAULT_MIN_REQUESTS: number;
export const GRAPHQL_URL: string;
export const CLOUDFLARE_API_BASE: string;
export function zoneRoutesFromConfig(wranglerConfig: Record<string, unknown>): Array<{ pattern: string; zoneId: string; zoneName: string }>;
export function planZoneRouteSync(
  configuredPatterns: readonly string[],
  existingRoutes: ReadonlyArray<{ pattern?: string; script?: string | null }>,
  scriptName: string,
): {
  create: string[];
  unchanged: string[];
  conflicts: Array<{ pattern: string; script: string }>;
  removed: string[];
  ignored: string[];
};
export function syncWorkerRoutes(options: {
  config: { wranglerConfig: Record<string, any>; apiToken: string; scriptName: string };
  fetchImpl?: typeof fetch;
  log?: (line: string) => void;
}): Promise<{
  ok: boolean;
  created: string[];
  unchanged: string[];
  conflicts: Array<{ pattern: string; script: string }>;
  removed: string[];
  warnings: string[];
  error?: string;
}>;
export const TRAFFIC_QUERY: string;
export function parseArgs(argv: string[]): {
  config: string;
  apiBase?: string;
  healthBase?: string;
  siteUrl?: string;
  migrationsChanged: boolean;
  gateSeconds?: string;
  fullGateSeconds?: string;
  probeIntervalSeconds?: string;
  trafficIntervalSeconds?: string;
  skewGraceSeconds?: string;
  warmupIntervalSeconds?: string;
  doDrainSeconds?: string;
  doWarmSeconds?: string;
  minRequests?: string;
  skipSmoke: boolean;
  noSlack: boolean;
  cleanup: boolean;
  bootstrap: boolean;
  stateFile?: string;
  help: boolean;
};
export function deriveApiBase(wranglerConfig: Record<string, unknown>): string | undefined;
export function deriveHealthBase(wranglerConfig: Record<string, unknown>): string | undefined;
export function readConfig(env?: Record<string, string | undefined>, args?: ReturnType<typeof parseArgs>): {
  config: string;
  scriptName: string;
  wranglerConfig: Record<string, any>;
  staging: boolean;
  environment: string;
  apiBase: string;
  healthBase: string;
  siteUrl: string;
  migrationsChanged: boolean;
  wrangler: string;
  gateSeconds: number;
  fullGateSeconds: number;
  probeIntervalSeconds: number;
  trafficIntervalSeconds: number;
  skewGraceSeconds: number;
  warmupIntervalSeconds: number;
  doDrainSeconds: number;
  doWarmSeconds: number;
  doCheckIntervalMs: number;
  doDrainMaxLatencyMs: number;
  minRequests: number;
  probeTimeoutMs: number;
  smokeWaitProbesSeconds: number;
  skipSmoke: boolean;
  noSlack: boolean;
  cleanup: boolean;
  bootstrap: boolean;
  stateFile: string;
  accountId: string;
  apiToken: string;
  apiKey: string;
  fastApiKey: string;
  freeApiKey: string;
  claudeKey: string;
  slackWebhook: string;
  githubToken: string;
  githubRepository: string;
  githubApiUrl: string;
};
export function versionOverrideHeader(scriptName: string, versionId: string): Record<string, string>;
export function modelProbesFromPlans(body: unknown): Array<{ model: string; keyKind: "standard" | "fast" }>;
export function parseDeploymentVersions(json: unknown): Array<{ versionId: string; percentage: number }>;
export function parseDeploymentStatus(json: unknown): { versionId: string; percentage: number } | null;
export function parseUploadedVersionId(output: string): string | null;
export function parseVersionList(json: unknown): Array<{ id: string; createdOn: string; message: string; triggeredBy: string }>;
export function deploymentSourceLabel(input: unknown): string;
export function parseDeploymentProvenance(json: unknown): {
  deploymentId: string;
  source: string;
  triggeredBy: string;
  message: string;
  createdOn: string;
  versionId: string | null;
};
export function buildCanaryUploadMessage(input?: { sha?: string; runId?: string | number | null; runAttempt?: string | number | null; now?: number | string | Date }): string;
export function resolveCanarySourceSha(deps: Record<string, any> | undefined, env: Record<string, string | undefined> | undefined): string;
export function parseCanaryUploadProvenance(message: unknown): { sha: string; runId: string | null; runAttempt: number | null } | null;
export function parseCanaryUploadMessage(message: unknown): string | null;
export const WRANGLER_CONFIG_COMMITTED_PATH: string;
export function pendingMigrations(liveMigrations: unknown, targetMigrations: unknown): Array<Record<string, unknown>>;
export function resolvePendingMigrations(options?: {
  config: Record<string, any>;
  currentVersionId?: string | null;
  deps?: Record<string, any>;
  log?: (line: string) => void;
}): Promise<{
  known: boolean;
  blocked: boolean;
  tags: string[];
  reason?: string;
  liveCodeSha?: string;
  liveVersionId?: string;
  liveMigrationCount?: number;
  targetMigrationCount?: number;
}>;
export function matchesDeployFreeRun(run: unknown, sha: string, createdOn: string): boolean;
export function matchesDeployFreeJob(job: unknown, createdOn: string, runAttempt?: number | null): boolean;
export function pickNewVersionId(entries: Array<{ id: string; createdOn: string }>, excludeId: string | null): string | null;
export function rollbackCommand(config: { wrangler: string; config: string }, currentVersionId: string): string;
export function isExceptionStatus(status: unknown): boolean;
export function isTransientVersionNotFound(error: unknown): boolean;
export function summarizeTraffic(
  rows: unknown,
  versionIds?: readonly string[],
): Record<string, { requests: number; exceptions: number; serverErrors: number }>;
export function evaluateGate(input?: {
  probes?: Array<{ name: string; consecutiveFailures?: number; lastDetail?: string }>;
  newTraffic?: { requests?: number; exceptions?: number; serverErrors?: number };
  currentTraffic?: { requests?: number; exceptions?: number; serverErrors?: number };
  minRequests?: number;
  compareTraffic?: boolean;
  trafficChecks?: { polls?: number; failures?: number; consecutiveFailures?: number; lastError?: string };
  probeRequestsOk?: number;
  final?: boolean;
}): { ok: boolean; failures: Array<{ check: string; detail: string }>; notes: string[] };
export function buildSlackText(info: Record<string, any>): string;
export function queryTraffic(options: {
  accountId: string;
  apiToken: string;
  scriptName: string;
  from: number;
  to: number;
  fetchImpl?: typeof fetch;
}): Promise<unknown[]>;
export function runProbeRound(options: {
  config: ReturnType<typeof readConfig>;
  versionId: string;
  modelList?: Array<{ model: string; keyKind: "standard" | "fast" }>;
  fetchImpl?: typeof fetch;
}): Promise<{ results: Array<{ name: string; ok: boolean; detail: string }>; modelList: Array<{ model: string; keyKind: "standard" | "fast" }>; notes: string[] }>;
export function runSkewWarmup(options: {
  config: ReturnType<typeof readConfig>;
  versionId: string;
  modelList?: Array<{ model: string; keyKind: "standard" | "fast" }>;
  deps?: Record<string, any>;
  log?: (line: string) => void;
  label?: string;
  graceMs: number;
  intervalMs: number;
}): Promise<{
  passed: boolean;
  rounds: number;
  modelList: Array<{ model: string; keyKind: "standard" | "fast" }>;
  lastRound?: Array<{ name: string; ok: boolean; detail: string }> | null;
  elapsedMs?: number;
  cancelled?: boolean;
  skipped?: boolean;
}>;
export function runDirectoryDrain(options: {
  config: ReturnType<typeof readConfig>;
  deps?: Record<string, any>;
  log?: (line: string) => void;
  label?: string;
  graceMs: number;
  intervalMs?: number;
  maxLatencyMs?: number;
  requiredOk?: number;
}): Promise<{
  ok: boolean;
  attempts: number;
  elapsedMs?: number;
  cancelled?: boolean;
  skipped?: boolean;
}>;
export function runDirectoryWarm(options: {
  config: ReturnType<typeof readConfig>;
  versionId: string;
  deps?: Record<string, any>;
  log?: (line: string) => void;
  label?: string;
  graceMs: number;
  intervalMs?: number;
}): Promise<{
  ok: boolean;
  attempts: number;
  elapsedMs?: number;
  cancelled?: boolean;
  skipped?: boolean;
}>;
export function runGate(options: {
  config: ReturnType<typeof readConfig>;
  mode: "split" | "full";
  currentVersionId: string | null;
  newVersionId: string;
  deps: Record<string, any>;
  log?: (line: string) => void;
}): Promise<{
  ok: boolean;
  cancelled?: boolean;
  failures: Array<{ check: string; detail: string }>;
  notes: string[];
  probes: Array<{ name: string; consecutiveFailures: number; lastDetail: string }>;
  newTraffic: { requests: number; exceptions: number; serverErrors: number };
  currentTraffic: { requests: number; exceptions: number; serverErrors: number };
  probeRounds: number;
  trafficPolls: number;
  trafficPollFailures: number;
  probeOkRequests: number;
  probeRequestsSent: number;
  warmupRounds: number;
  warmupPassed: boolean;
  elapsedMs: number;
}>;
export function runCanary(
  config: ReturnType<typeof readConfig>,
  deps?: Record<string, any>,
): Promise<{
  ok: boolean;
  stage: string;
  mode?: string;
  currentVersionId: string | null;
  newVersionId: string | null;
  failures?: Array<{ check: string; detail: string }>;
  error?: string;
  gate?: {
    ok: boolean;
    cancelled?: boolean;
    failures: Array<{ check: string; detail: string }>;
    notes: string[];
    probes: Array<{ name: string; consecutiveFailures: number; lastDetail: string }>;
    newTraffic: { requests: number; exceptions: number; serverErrors: number };
    currentTraffic: { requests: number; exceptions: number; serverErrors: number };
    probeRounds: number;
    trafficPolls: number;
    trafficPollFailures: number;
    probeOkRequests: number;
    probeRequestsSent: number;
    warmupRounds: number;
    warmupPassed: boolean;
    elapsedMs: number;
  };
}>;
export function readStateFile(stateFile: string): Record<string, any>;
export function runCleanup(
  config: ReturnType<typeof readConfig>,
  deps?: Record<string, any>,
): Promise<{ ok: boolean; rolledBack: boolean }>;
