import type { readConfig } from "./smoke.mjs";

export const WATCH_DEFAULTS: { channel: string; stateFile: string; threadTs: string; ashMention: string };

export interface WatchState {
  ok: boolean | null;
  failing: string[];
  lastRun: string | null;
  lastOk: string | null;
  alerted: boolean;
  alertedAt: string | null;
  downSince: string | null;
  test: boolean;
}

export interface SmokeCheck {
  name: string;
  ok: boolean;
  detail: string;
  model?: string;
  route?: string;
  status?: number;
  latency_ms?: number;
}

export interface SmokeResult {
  ok: boolean;
  checks: SmokeCheck[];
  skipped: Array<{ name: string; detail: string }>;
}

export interface WatchMessage {
  kind: "failure" | "recovery";
  text: string;
  posted: boolean;
}

export type SlackPoster = (text: string, target: { channel: string; threadTs?: string }) => Promise<boolean>;

export function parseWatchArgs(argv: string[]): {
  stateFile?: string;
  channel?: string;
  threadTs?: string;
  slackTokenFile?: string;
  forceFailForTest: boolean;
  json: boolean;
  help: boolean;
};

export function readWatchConfig(
  env?: Record<string, string | undefined>,
  args?: ReturnType<typeof parseWatchArgs>,
): {
  stateFile: string;
  channel: string;
  threadTs: string;
  slackTokenFile: string;
  slackToken: string;
  forceFailForTest: boolean;
  prefix: string;
  smoke: ReturnType<typeof readConfig>;
};

export function defaultSlackPoster(options: { token: string; fetchImpl?: typeof fetch }): SlackPoster;

export function readState(file: string): WatchState;
export function writeState(file: string, state: WatchState): void;

export function formatCheckLines(result: {
  checks?: Array<{ name: string; ok: boolean; detail: string }>;
  skipped?: Array<{ name: string; detail: string }>;
}): string[];

export function runWatch(options?: {
  config: ReturnType<typeof readWatchConfig>;
  state?: WatchState;
  runSmokeImpl?: (
    config: ReturnType<typeof readConfig>,
    options?: { fetchImpl?: typeof fetch; now?: number; clock?: () => number },
  ) => Promise<SmokeResult>;
  fetchImpl?: typeof fetch;
  now?: () => number;
  clock?: () => number;
  slack?: SlackPoster;
}): Promise<{ result: SmokeResult; ok: boolean; state: WatchState; messages: WatchMessage[] }>;
