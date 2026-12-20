export interface ExerciseArgs {
  apiBase?: string;
  siteUrl?: string;
  email?: string;
  deviceName?: string;
  cliCmd?: string;
  stateFile?: string;
  phase?: string;
  expect?: string;
  json?: boolean;
  noCli?: boolean;
  help?: boolean;
}

export interface ExerciseConfig {
  apiBase: string;
  siteUrl: string;
  email: string;
  deviceName: string;
  cliCmd: string[];
  noCli: boolean;
  stateFile: string;
  phase: "main" | "prepare-step-d" | "poll-step-d";
  expect: "" | "expired" | "key";
  json: boolean;
  adminToken: string;
  adminRefreshToken: string;
  timeoutMs: number;
}

export interface ExerciseResult {
  name: string;
  ok: boolean;
  detail: string;
}

export interface ExerciseRunResult {
  ok: boolean;
  results: ExerciseResult[];
  skipped: ExerciseResult[];
}

export interface ExerciseRunOptions {
  fetchImpl?: typeof fetch;
  spawnImpl?: (...args: any[]) => any;
  log?: (line: string) => void;
  now?: () => number;
}

export interface CliCheckOptions {
  spawnImpl?: (...args: any[]) => any;
  log?: (line: string) => void;
  timeoutMs?: number;
}

export interface ReleasedCliCheckOptions extends CliCheckOptions {
  fetchImpl?: typeof fetch;
  sessionToken: string;
}

export interface LoginUpgradingStub {
  url: string;
  port: number;
  close: () => Promise<void>;
}

export function maskKey(key: string): string;
export function extractEmailCode(text: string): string | null;
export function deriveEmail(email: string, tag: string): string;
export function parseCliLoginCode(output: string): string | null;
export function parseArgs(argv: string[]): ExerciseArgs;
export function readExerciseConfig(env?: Record<string, string | undefined>, args?: ExerciseArgs | string[]): ExerciseConfig;
export function startLoginUpgradingStub(): Promise<LoginUpgradingStub>;
export function runLoginUpgradingCliCheck(config: ExerciseConfig, options?: CliCheckOptions): Promise<{ ok: boolean; detail: string }>;
export function runReleasedCliCheck(config: ExerciseConfig, options?: ReleasedCliCheckOptions): Promise<{ ok: boolean; detail: string }>;
export function runExercise(config: ExerciseConfig, options?: ExerciseRunOptions): Promise<ExerciseRunResult>;
