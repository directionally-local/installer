import { registerHooks } from "node:module";
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";

/**
 * A small in-process stand-in for the Workers runtime, enough to drive the free tier end to
 * end under node:test: Durable Objects get a real SQLite database (node:sqlite) behind
 * `ctx.storage.sql`, alarms are recorded rather than fired, and `cloudflare:workers` resolves
 * to a stub base class. GitHub and OpenRouter are fetch mocks.
 *
 * This file is test-only; it is not part of the Worker and is not under the portability gate.
 */

const STUB = `data:text/javascript,${encodeURIComponent(`
export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }
export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }
export const env = {};
`)}`;

/** `cloudflare:email`'s EmailMessage, keeping what it was given so a fake binding can read it. */
const EMAIL_STUB = `data:text/javascript,${encodeURIComponent(`
export class EmailMessage { constructor(from, to, raw) { this.from = from; this.to = to; this.raw = raw; } }
`)}`;

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "cloudflare:workers") return { url: STUB, format: "module", shortCircuit: true };
    if (specifier === "cloudflare:email") return { url: EMAIL_STUB, format: "module", shortCircuit: true };
    return next(specifier, context);
  },
});

// ENG-1180: loaded after the loader hooks above so the cloudflare:workers stub resolves (gate memo test drop).
const { dropGateMemoForTests: dropGateMemo } = await import("../src/directory-object.js");

type Row = Record<string, unknown>;

class FakeSql {
  constructor(private readonly db: DatabaseSync) {}

  /** Like Cloudflare's: the database's size in bytes. */
  get databaseSize(): number {
    const pages = this.db.prepare("PRAGMA page_count").get() as { page_count: number };
    const size = this.db.prepare("PRAGMA page_size").get() as { page_size: number };
    return pages.page_count * size.page_size;
  }

  exec<T = Row>(query: string, ...bindings: unknown[]) {
    const statement = this.db.prepare(query);
    const bound = bindings.map((value) => (value === undefined ? null : value)) as never[];
    // A plain INSERT/UPDATE/DELETE returns no rows: run it and report the rowid like Workers' sql
    // does. RETURNING and WITH queries still return rows through all().
    const head = query.replace(/^\s*(?:\/\*[\s\S]*?\*\/\s*|--[^\n]*\n\s*)*/, "");
    if (!/^(select|with|explain|pragma)\b/i.test(head) && !/\breturning\b/i.test(query)) {
      const info = statement.run(...bound) as { lastInsertRowid?: number | bigint; changes?: number | bigint };
      const rows: T[] = [];
      return {
        toArray: () => rows,
        one: () => {
          throw new Error("expected one row, got 0");
        },
        rowsRead: 0,
        rowsWritten: Number(info.changes ?? 0),
        lastInsertRowid: info.lastInsertRowid === undefined ? 0 : Number(info.lastInsertRowid),
        [Symbol.iterator]: () => rows[Symbol.iterator](),
      };
    }
    const rows = statement.all(...bound) as T[];
    return {
      toArray: () => rows,
      one: () => {
        if (rows.length !== 1) throw new Error(`expected one row, got ${rows.length}`);
        return rows[0]!;
      },
      rowsRead: rows.length,
      rowsWritten: 0,
      lastInsertRowid: 0,
      [Symbol.iterator]: () => rows[Symbol.iterator](),
    };
  }
}

export class FakeState {
  readonly db = new DatabaseSync(":memory:");
  alarm: number | null = null;
  readonly storage;
  /** Promises passed to blockConcurrencyWhile, so tests can await constructor migrations. */
  readonly pending = new Set<Promise<unknown>>();

  constructor(readonly name: string) {
    const db = this.db;
    const sql = new FakeSql(db);
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const state = this;
    this.storage = {
      sql,
      async getAlarm() {
        return state.alarm;
      },
      async setAlarm(at: number | Date) {
        state.alarm = typeof at === "number" ? at : at.getTime();
      },
      async deleteAlarm() {
        state.alarm = null;
      },
      transactionSync<T>(callback: () => T): T {
        db.exec("BEGIN");
        try {
          const result = callback();
          db.exec("COMMIT");
          return result;
        } catch (error) {
          db.exec("ROLLBACK");
          throw error;
        }
      },
    };
  }

  get id() {
    return { toString: () => this.name, name: this.name };
  }

  async blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T> {
    const promise = callback();
    this.pending.add(promise);
    // Keep an unawaited rejection from surfacing as unhandled before settle() awaits it.
    promise.catch(() => {});
    try {
      return await promise;
    } finally {
      this.pending.delete(promise);
    }
  }

  /** Await every blockConcurrencyWhile callback started so far (constructor migrations). */
  async settle(): Promise<void> {
    while (this.pending.size > 0) await Promise.all([...this.pending]);
  }
}

export class FakeNamespace<T> {
  readonly instances = new Map<string, { object: T; state: FakeState }>();

  constructor(
    private readonly Class: new (ctx: never, env: never) => T,
    private readonly envRef: { env: unknown },
  ) {}

  getByName(name: string): T {
    let entry = this.instances.get(name);
    if (!entry) {
      const state = new FakeState(name);
      entry = { object: new this.Class(state as never, this.envRef.env as never), state };
      this.instances.set(name, entry);
    }
    return entry.object;
  }

  idFromName(name: string) {
    return { toString: () => name, name };
  }

  get(id: { name?: string }): T {
    return this.getByName(id.name ?? String(id));
  }
}

export const SIGNING_KEY = "test-signing-key-test-signing-key-0123456789";
export const NOW = Date.parse("2026-11-04T12:00:00.000Z"); // a Wednesday
export const MODEL = "deepseek/deepseek-v4.1-flash-1214";
export const ADMIN_ID = 1;

export interface GitHubUserFixture {
  id: number;
  login: string;
  /** The primary verified email /user/emails reports (default `<login>@example.com`; null: none). */
  email?: string | null;
  createdAt?: string;
  /** `public_repos` on GitHub's /user (default 3: a Full account). */
  publicRepos?: number;
  /** Followers on the GraphQL viewer (default 0). */
  followers?: number;
  /** Private contributions the person shows (default 0). */
  restrictedContributions?: number;
  /**
   * What GitHub's GraphQL API answers for the last year's contributions (default 0):
   * a count, "error" (HTTP 502) or "throw" (the fetch itself fails).
   */
  contributions?: number | "error" | "throw";
  /** Weeks of the contribution calendar with a contribution (default 0). */
  activeWeeks?: number;
  /** Pull requests opened in the last year, counted as contributions to others' work (default 0). */
  pullRequests?: number;
  /** Commits to repositories other accounts own (default 0). */
  outsideCommits?: number;
  /**
   * When the oldest owned repository was created: default the account's creation, when it has
   * public repositories (so an old account passes this check); null for none.
   */
  repoCreatedAt?: string | null;
  /** The oldest owned repository is a fork (default false). */
  repoIsFork?: boolean;
  /** Accounts followed plus repositories starred (default 10). */
  social?: number;
}

export type OpenRouterHandler = (body: Record<string, unknown>, init: RequestInit) => Response | Promise<Response>;

export interface Service {
  env: Record<string, unknown>;
  clock: { now: number };
  handler: { fetch(request: Request, env: never): Promise<Response> };
  calls: {
    openRouter: Array<{ body: Record<string, unknown>; headers: Record<string, string> }>;
    /** Calls to Luminal's chat completions (a fake: nothing leaves the process). */
    luminal: Array<{ body: Record<string, unknown>; headers: Record<string, string> }>;
    /** Calls to Open Relay's chat completions (a fake: nothing leaves the process). */
    openrelay: Array<{ body: Record<string, unknown>; headers: Record<string, string> }>;
    /** Calls to DeepInfra's chat completions (a fake: nothing leaves the process). */
    deepinfra: Array<{ body: Record<string, unknown>; headers: Record<string, string> }>;
    /** Calls to Relace's chat completions (a fake: nothing leaves the process). */
    relace: Array<{ body: Record<string, unknown>; headers: Record<string, string> }>;
    /** Calls to Inferact's chat completions (a fake: nothing leaves the process). */
    inferact: Array<{ body: Record<string, unknown>; headers: Record<string, string> }>;
    /** Calls to Fireworks' chat completions (a fake: nothing leaves the process). */
    fireworks: Array<{ body: Record<string, unknown>; headers: Record<string, string> }>;
    /** Calls to Autoloops' chat completions (a fake: nothing leaves the process). */
    autoloops: Array<{ body: Record<string, unknown>; headers: Record<string, string> }>;
    /** Calls to OpenAI's Responses API (a fake: nothing leaves the process). */
    openai: Array<{ body: Record<string, unknown>; headers: Record<string, string> }>;
    /** Calls to OpenAI's Moderation API (a fake: nothing leaves the process). */
    moderations: Array<{ body: Record<string, unknown>; headers: Record<string, string> }>;
    githubTokens: Array<{ code: string; redirect_uri?: string }>;
    /** Contribution lookups on GitHub's GraphQL API, by login. */
    githubGraphql: string[];
    /** Unauthenticated profile reads (GET https://api.github.com/users/<login>): login and headers. */
    githubProfiles: Array<{ login: string; headers: Record<string, string> }>;
    /** Posts to ALERT_WEBHOOK_URL (any URL on alerts.test, discord.com, hooks.slack.com or api.telegram.org). */
    webhooks: Array<{ url: string; body: Record<string, unknown> }>;
    /** Messages sent through the fake ALERT_EMAIL binding (with `email: true`). */
    emails: Array<{ from: string; to: string; raw: string }>;
    /** Calls to api.stripe.com: path, form body (decoded) and headers. */
    stripe: Array<{ path: string; form: URLSearchParams; headers: Record<string, string>; method: string; body: string }>;
    /** Calls to Resend (https://api.resend.com/emails): JSON body and headers. Nothing leaves the process. */
    resend: Array<{ body: Record<string, unknown>; headers: Record<string, string> }>;
    /** Messages sent through the fake USER_EMAIL binding (Cloudflare Email Service, with `userEmail: true`). */
    userEmail: Array<Record<string, unknown>>;
    /** Calls to the status probe's public chat completions (api.dl.new or free.play.test): body and headers. */
    statusProbes: Array<{ body: Record<string, unknown>; headers: Record<string, string> }>;
    /** PostHog /batch posts from the analytics outbox (ENG-1226): the parsed body and the status answered. */
    posthog: Array<{ body: Record<string, unknown>; status: number }>;
  };
  /** Answers sends through the fake USER_EMAIL binding (default: `{messageId}`); throw to refuse one. */
  setUserEmail(handler: (message: Record<string, unknown>) => { messageId: string } | Promise<{ messageId: string }>): void;
  /** Answers calls to Resend (default: 200 with an id). */
  setResend(handler: (body: Record<string, unknown>) => Response | Promise<Response>): void;
  /** Answers calls to Google's OAuth endpoints (oauth2.googleapis.com, www.googleapis.com/oauth2): google-fixtures.ts's FakeGoogle. */
  setGoogle(handler: (url: string, init: RequestInit) => Response | Promise<Response>): void;
  /** Answers calls to api.stripe.com (default: a Checkout or portal session with a URL). */
  setStripe(handler: (path: string, form: URLSearchParams, method: string, rawBody: string) => Response | Promise<Response>): void;
  setOpenRouter(handler: OpenRouterHandler): void;
  /** Answers GET https://api.github.com/users/<login> (default: a profile with no public email). */
  setGithubProfile(handler: (login: string) => Response | Promise<Response>): void;
  /** Answers calls to Luminal (default: a completion with Luminal-shaped usage, no cost). */
  setLuminal(handler: OpenRouterHandler): void;
  /** Answers calls to Open Relay (default: a GLM 5.3 Flash completion with usage and `openrelay.cost_nano_usd`, streamed when asked). */
  setOpenRelay(handler: OpenRouterHandler): void;
  /** Answers calls to DeepInfra (default: a completion with Luminal-shaped usage, no cost). */
  setDeepInfra(handler: OpenRouterHandler): void;
  /** Answers calls to Relace (default: a completion with Luminal-shaped usage, no cost). */
  setRelace(handler: OpenRouterHandler): void;
  /** Answers calls to Inferact (default: a completion with Luminal-shaped usage, no cost). */
  setInferact(handler: OpenRouterHandler): void;
  /** Answers calls to Fireworks (default: a completion with Luminal-shaped usage, no cost). */
  setFireworks(handler: OpenRouterHandler): void;
  /** Answers calls to Autoloops (default: a completion with Luminal-shaped usage, no cost). */
  setAutoloops(handler: OpenRouterHandler): void;
  /** Answers calls to OpenAI's Responses API (default: a "hi" response, streamed when asked, with Responses usage). */
  setOpenAI(handler: OpenRouterHandler): void;
  /** Answers calls to OpenAI's Moderation API (default: nothing flagged). */
  setModerations(handler: OpenRouterHandler): void;
  /** Answers the status probe's calls to the public chat completions (default: a completion saying "ok"). */
  setStatusProbe(handler: OpenRouterHandler): void;
  /** Answers any other outbound fetch (Cloudflare Access certs and GraphQL, directionallylocal.com). */
  setExternalFetch(handler: (url: string, init: RequestInit) => Response | Promise<Response>): void;
  /** ENG-1226: the same fake fetch, for a DO method that takes a fetcher as an argument (the outbox cron). */
  handlerFetcher: (input: string, init?: RequestInit) => Promise<Response>;
  /** `origin`: the request's own scheme and host (default https://free.test), e.g. https://api.dl.new. */
  request(method: string, path: string, options?: { body?: unknown; token?: string; headers?: Record<string, string>; form?: Record<string, string>; ip?: string; origin?: string; cf?: Record<string, unknown> }): Promise<Response>;
  signIn(user: GitHubUserFixture, options?: { invite?: string; deviceId?: string }): Promise<Tokens>;
  directory(): any;
  account(githubId: number): any;
  stopLoss(): any;
  /** ENG-1230: the fraud classification ledger, its own DO (fraud-levels-object.ts). */
  fraudLevels(): any;
  /** ENG-514: activates the stop-loss window at this clock's Monday 00:00 UTC (required for uncapped). */
  activateStopLoss(): Promise<void>;
  namespaces: Record<string, FakeNamespace<unknown>>;
  /** Work started beside requests (HandlerOptions.background), not yet waited for. */
  background: Array<Promise<unknown>>;
  /** Waits for every piece of background work started so far. */
  settle(): Promise<void>;
}

export interface Tokens {
  access_token: string;
  refresh_token: string;
  token_type: string;
  expires_in: number;
}

/** A usage object the way OpenRouter reports it. */
export function usage(prompt: number, completion: number, cached = 0, cost = 0.001): Record<string, unknown> {
  return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion, cost, prompt_tokens_details: { cached_tokens: cached } };
}

/** A usage object the way Luminal reports it: cached tokens, but no cost. */
export function luminalUsage(prompt: number, completion: number, cached = 0): Record<string, unknown> {
  return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion, prompt_tokens_details: { cached_tokens: cached } };
}

/** A usage object the way OpenAI's Responses API reports it: cached and reasoning tokens, no cost. */
export function responsesUsage(input: number, output: number, cached = 0, reasoning = 0): Record<string, unknown> {
  return {
    input_tokens: input,
    input_tokens_details: { cache_write_tokens: 0, cached_tokens: cached },
    output_tokens: output,
    output_tokens_details: { reasoning_tokens: reasoning },
    total_tokens: input + output,
  };
}

/** A Responses `response` object; `output` defaults to one "hi" message. */
export function responseObject(usageObject: Record<string, unknown> | undefined, options: { output?: unknown[]; status?: string; incompleteReason?: string; model?: string } = {}): Record<string, unknown> {
  return {
    id: "resp_1",
    object: "response",
    created_at: 1_790_000_000,
    status: options.status ?? "completed",
    error: null,
    incomplete_details: options.incompleteReason ? { reason: options.incompleteReason } : null,
    model: options.model ?? "gpt-6-luna",
    output: options.output ?? [messageItem("hi")],
    ...(usageObject ? { usage: usageObject } : {}),
  };
}

/** A Responses output message with one output_text part. */
export function messageItem(text: string): Record<string, unknown> {
  return { type: "message", id: "msg_1", status: "completed", role: "assistant", content: [{ type: "output_text", text, annotations: [] }] };
}

/** A Responses function_call output item. */
export function functionCallItem(callId: string, name: string, args: string): Record<string, unknown> {
  return { type: "function_call", id: `fc_${callId}`, call_id: callId, name, arguments: args, status: "completed" };
}

/** A non-streaming Responses answer. */
export function openaiResponse(usageObject: Record<string, unknown> | undefined, options: Parameters<typeof responseObject>[1] = {}): Response {
  return Response.json(responseObject(usageObject, options));
}

/** A Responses event stream (`event:` and `data:` lines, no `[DONE]`), as OpenAI sends it. */
export function responsesSse(events: Array<Record<string, unknown>>, options: { split?: boolean } = {}): Response {
  const text = events.map((event) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`).join("");
  const bytes = new TextEncoder().encode(text);
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      if (options.split) for (let index = 0; index < bytes.length; index += 7) controller.enqueue(bytes.slice(index, index + 7));
      else controller.enqueue(bytes);
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8" } });
}

/** The events of a streamed response that says `text`, then finishes with `usageObject`. */
export function responsesTextEvents(text: string, usageObject: Record<string, unknown> | undefined, options: { status?: string; incompleteReason?: string } = {}): Array<Record<string, unknown>> {
  const done = responseObject(usageObject, { output: [messageItem(text)], ...options });
  return [
    { type: "response.created", response: { ...done, status: "in_progress", output: [], usage: null } },
    { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_1", role: "assistant", content: [] } },
    ...[...text].map((character) => ({ type: "response.output_text.delta", item_id: "msg_1", output_index: 0, content_index: 0, delta: character })),
    { type: "response.output_item.done", output_index: 0, item: messageItem(text) },
    { type: options.status === "incomplete" ? "response.incomplete" : "response.completed", response: done },
  ];
}

/**
 * Open Relay's usage and cost, in the shape seen live on 2026-11-24: reasoning tokens inside
 * `completion_tokens`, `prompt_tokens_details` null, and `openrelay.cost_nano_usd` beside it.
 */
export function openRelayUsage(prompt: number, completionTokens: number, reasoning = 0): Record<string, unknown> {
  return { prompt_tokens: prompt, completion_tokens: completionTokens, total_tokens: prompt + completionTokens, completion_tokens_details: { reasoning_tokens: reasoning }, prompt_tokens_details: null };
}

/** A non-streaming Open Relay completion; `costNanoUsd` undefined leaves the cost out. */
export function openRelayCompletion(usageObject: Record<string, unknown> | undefined, costNanoUsd: number | undefined = 23_355): Response {
  const body = { id: "or_1", object: "chat.completion", model: "openrelay/glm-5.3-flash", choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "hi", reasoning_content: "Greeting." } }], ...(usageObject ? { usage: usageObject } : {}), ...(costNanoUsd !== undefined ? { openrelay: { cost_nano_usd: costNanoUsd, priced_at: "online" } } : {}) };
  return Response.json(body, { headers: costNanoUsd !== undefined ? { "OpenRelay-Cost-Nano-USD": String(costNanoUsd) } : {} });
}

/** An Open Relay stream: reasoning, then text, then an empty-choices chunk with usage and `openrelay`. */
export function openRelayStream(usageObject: Record<string, unknown> | undefined, costNanoUsd: number | undefined = 23_355): Response {
  const chunks = [
    { choices: [{ index: 0, delta: { role: "assistant", content: "", reasoning_content: "Counting." }, finish_reason: null }] },
    { choices: [{ index: 0, delta: { content: "1, 2, 3", reasoning_content: null }, finish_reason: null }] },
    { choices: [{ index: 0, delta: { reasoning_content: null }, finish_reason: "stop" }] },
    { choices: [], ...(usageObject ? { usage: usageObject } : {}), ...(costNanoUsd !== undefined ? { openrelay: { cost_nano_usd: costNanoUsd, priced_at: "online" } } : {}) },
  ];
  return sse(chunks.map((chunk) => JSON.stringify(chunk)));
}

export function completion(usageObject: Record<string, unknown> | undefined): Response {
  return new Response(
    JSON.stringify({ id: "gen-1", object: "chat.completion", model: MODEL, choices: [{ index: 0, message: { role: "assistant", content: "hi" } }], ...(usageObject ? { usage: usageObject } : {}) }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

export function sse(chunks: string[], options: { split?: boolean } = {}): Response {
  const text = chunks.map((chunk) => `data: ${chunk}\n\n`).join("") + "data: [DONE]\n\n";
  const bytes = new TextEncoder().encode(text);
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      if (options.split) {
        // Deliver in awkward 7-byte pieces so lines and UTF-8 straddle chunk boundaries.
        for (let index = 0; index < bytes.length; index += 7) controller.enqueue(bytes.slice(index, index + 7));
      } else {
        controller.enqueue(bytes);
      }
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
}

/**
 * ENG-385: record that `upstream` has served `model` successfully in the last 24h, the exemption
 * from the canary cap that reads a first-choice share as written. In production an upstream
 * already carrying traffic has this row; a suite about routing — not the canary — starts with it.
 */
export function servedRecently(service: Service, upstream: string, model: string = MODEL, at: number = NOW): void {
  const dir = service.directory();
  const db = (service.namespaces.DIRECTORY!.instances.get("directory")!.state as unknown as { db: DatabaseSync }).db;
  db.prepare("INSERT INTO upstream_last_ok (upstream, model, at) VALUES (?, ?, ?) ON CONFLICT(upstream, model) DO UPDATE SET at = MAX(upstream_last_ok.at, excluded.at)").run(upstream, model, at);
  // ENG-1180: gate() memoises its recentlyOk read for 2 s; a fixture writing the row straight into
  // the storage (as if it existed before the test) must drop the memo so the next gate() sees it.
  dropGateMemo(dir);
}

export async function createService(vars: Record<string, string> = {}, options: { email?: boolean; userEmail?: boolean; executionContext?: boolean; runtimeCache?: unknown; progressHeartbeatMs?: number } = {}): Promise<Service> {  const [{ createHandler }, { accountObjectName }, { AuthObject }, { DirectoryObject }, { AccountObject }, { RateLimiterObject }, { StatusObject }, { StopLossObject }, { HeartbeatObject }, { VitalsObject }, { FraudLevelObject }] = await Promise.all([
    import("../src/app.js"),
    import("../src/accounts.js"),
    import("../src/auth-object.js"),
    import("../src/directory-object.js"),
    import("../src/account-object.js"),
    import("../src/rate-limit-object.js"),
    import("../src/status-object.js"),
    import("../src/stop-loss-object.js"),
    import("../src/heartbeat-object.js"),
    import("../src/vitals-object.js"),
    import("../src/fraud-levels-object.js"),
  ]);
  const envRef: { env: Record<string, unknown> } = { env: {} };
  const namespaces = {
    AUTH: new FakeNamespace(AuthObject as never, envRef),
    DIRECTORY: new FakeNamespace(DirectoryObject as never, envRef),
    ACCOUNT: new FakeNamespace(AccountObject as never, envRef),
    RATE_LIMITER: new FakeNamespace(RateLimiterObject as never, envRef),
    STATUS: new FakeNamespace(StatusObject as never, envRef),
    STOPLOSS: new FakeNamespace(StopLossObject as never, envRef),
    HEARTBEAT: new FakeNamespace(HeartbeatObject as never, envRef),
    VITALS: new FakeNamespace(VitalsObject as never, envRef),
    FRAUD_LEVELS: new FakeNamespace(FraudLevelObject as never, envRef),
  };
  envRef.env = {
    OPENROUTER_API_KEY: "sk-or-test",
    GITHUB_CLIENT_ID: "gh-client",
    GITHUB_CLIENT_SECRET: "gh-secret",
    TOKEN_SIGNING_KEY: SIGNING_KEY,
    ADMIN_GITHUB_IDS: String(ADMIN_ID),
    // Tests sign many accounts up from @example.com; the per-domain daily cap has its own tests.
    DOMAIN_SIGNUPS_PER_DAY: "100000",
    // Use descriptions make their own model calls; off unless a test turns them on (use-description.test.ts).
    USE_DESCRIPTIONS: "false",
    // The token allocator raises allowances and makes its own model calls; off unless a test turns it on (allocator.test.ts).
    ALLOCATOR: "off",
    // GPT-6's pre-send checks make their own calls; off unless a test turns them on (gpt6-guard.test.ts).
    GPT6_PRESEND_GUARD: "off",
    ...vars,
    ...namespaces,
  };
  const clock = { now: NOW };
  const calls: Service["calls"] = { openRouter: [], luminal: [], openrelay: [], deepinfra: [], relace: [], inferact: [], fireworks: [], autoloops: [], openai: [], moderations: [], githubTokens: [], githubGraphql: [], githubProfiles: [], webhooks: [], emails: [], stripe: [], resend: [], userEmail: [], statusProbes: [], posthog: [] };
  let resend = (_body: Record<string, unknown>): Response | Promise<Response> => Response.json({ id: `email-${calls.resend.length}` });
  let stripe = (path: string, _form?: URLSearchParams, _method?: string, _rawBody?: string): Response | Promise<Response> =>
    path === "/v1/checkout/sessions"
      ? Response.json({ id: `cs_test_${calls.stripe.length}`, url: `https://checkout.stripe.com/c/pay/cs_test_${calls.stripe.length}` })
      : Response.json({ id: "bps_test_1", url: "https://billing.stripe.com/p/session/test_1" });
  let google = (url: string, _init: RequestInit): Response | Promise<Response> => {
    throw new Error(`unexpected fetch ${url} (no FakeGoogle)`);
  };
  let userEmail = (_message: Record<string, unknown>): { messageId: string } | Promise<{ messageId: string }> => ({ messageId: `cf-${calls.userEmail.length}` });
  if (options.userEmail) {
    envRef.env.USER_EMAIL = {
      async send(message: Record<string, unknown>) {
        calls.userEmail.push(structuredClone(message));
        return userEmail(message);
      },
    };
  }
  if (options.email) {
    envRef.env.ALERT_EMAIL = {
      async send(message: { from: string; to: string; raw: string }) {
        calls.emails.push({ from: message.from, to: message.to, raw: message.raw });
      },
    };
  }
  let openRouter: OpenRouterHandler = () => completion(usage(100, 10));
  let githubProfile = (login: string): Response | Promise<Response> => Response.json({ login, email: null });
  let luminal: OpenRouterHandler = () => completion(luminalUsage(100, 10));
  let openrelay: OpenRouterHandler = (body) => (body.stream ? openRelayStream(openRelayUsage(100, 10)) : openRelayCompletion(openRelayUsage(100, 10)));
  let deepinfra: OpenRouterHandler = () => completion(luminalUsage(100, 10));
  let relace: OpenRouterHandler = () => completion(luminalUsage(100, 10));
  let inferact: OpenRouterHandler = () => completion(luminalUsage(100, 10));
  let fireworks: OpenRouterHandler = () => completion(luminalUsage(100, 10));
  let autoloops: OpenRouterHandler = () => completion(luminalUsage(100, 10));
  let moderations: OpenRouterHandler = () => Response.json({ id: "modr-1", model: "omni-moderation-latest", results: [{ flagged: false, categories: {}, category_scores: {} }] });
  let statusProbe: OpenRouterHandler = () => Response.json({ choices: [{ index: 0, message: { role: "assistant", content: "ok" } }] });
  let externalFetch: ((url: string, init: RequestInit) => Response | Promise<Response>) | undefined;
  let openai: OpenRouterHandler = (body) => (body.stream ? responsesSse(responsesTextEvents("hi", responsesUsage(100, 10))) : openaiResponse(responsesUsage(100, 10)));

  const fetcher = async (input: string, init: RequestInit = {}): Promise<Response> => {
    const url = String(input);
    if (url === "https://github.com/login/oauth/access_token") {
      const body = JSON.parse(String(init.body)) as { code: string; client_secret: string; redirect_uri?: string };
      calls.githubTokens.push({ code: body.code, ...(body.redirect_uri !== undefined ? { redirect_uri: body.redirect_uri } : {}) });
      if (body.client_secret !== "gh-secret" || body.code === "bad") return Response.json({ error: "bad_verification_code" });
      return Response.json({ access_token: `token-for-${body.code}`, token_type: "bearer" });
    }
    if (url === "https://api.github.com/user") {
      const token = new Headers(init.headers).get("authorization")?.replace("Bearer token-for-", "") ?? "";
      const user = JSON.parse(decodeURIComponent(token)) as GitHubUserFixture;
      return Response.json({ id: user.id, login: user.login, created_at: user.createdAt ?? "2015-01-01T00:00:00Z", public_repos: user.publicRepos ?? 3, followers: 0 });
    }
    if (url === "https://api.github.com/user/emails") {
      const token = new Headers(init.headers).get("authorization")?.replace("Bearer token-for-", "") ?? "";
      const user = JSON.parse(decodeURIComponent(token)) as GitHubUserFixture;
      // One inbox per test account (the sign-up refuses a second account on the same inbox).
      const email = user.email === undefined ? `${user.login.toLowerCase()}.${user.id}@example.com` : user.email;
      return Response.json(email === null ? [] : [{ email, primary: true, verified: true, visibility: "private" }]);
    }
    if (url.startsWith("https://api.github.com/users/")) {
      const login = decodeURIComponent(url.slice("https://api.github.com/users/".length));
      calls.githubProfiles.push({ login, headers: Object.fromEntries(new Headers(init.headers).entries()) });
      return githubProfile(login);
    }
    if (url === "https://api.github.com/graphql") {
      const token = new Headers(init.headers).get("authorization")?.replace("Bearer token-for-", "") ?? "";
      const user = JSON.parse(decodeURIComponent(token)) as GitHubUserFixture;
      calls.githubGraphql.push(user.login);
      assert.match(String(init.body), /viewer \{ login followers \{ totalCount \} following \{ totalCount \} starredRepositories \{ totalCount \}/);
      assert.match(String(init.body), /repositories\(ownerAffiliations: OWNER, first: 5, orderBy: \{ field: CREATED_AT, direction: ASC \}\)/);
      assert.match(String(init.body), /commitContributionsByRepository\(maxRepositories: 25\)/);
      assert.match(String(init.body), /contributionCalendar \{ totalContributions weeks \{ contributionDays \{ contributionCount/);
      if (user.contributions === "throw") throw new TypeError("fetch failed");
      if (user.contributions === "error") return Response.json({ message: "Server Error" }, { status: 502 });
      const repoAt = user.repoCreatedAt !== undefined ? user.repoCreatedAt : (user.publicRepos ?? 3) > 0 ? (user.createdAt ?? "2015-01-01T00:00:00Z") : null;
      const social = user.social ?? 10;
      return Response.json({
        data: {
          viewer: {
            login: user.login,
            followers: { totalCount: user.followers ?? 0 },
            following: { totalCount: Math.floor(social / 2) },
            starredRepositories: { totalCount: social - Math.floor(social / 2) },
            repositories: { nodes: repoAt === null ? [] : [{ createdAt: repoAt, isFork: user.repoIsFork ?? false }] },
            contributionsCollection: {
              restrictedContributionsCount: user.restrictedContributions ?? 0,
              totalPullRequestContributions: user.pullRequests ?? 0,
              totalIssueContributions: 0,
              totalPullRequestReviewContributions: 0,
              commitContributionsByRepository: [
                { repository: { owner: { login: user.login } }, contributions: { totalCount: 40 } },
                ...((user.outsideCommits ?? 0) > 0 ? [{ repository: { owner: { login: "someone-else" } }, contributions: { totalCount: user.outsideCommits } }] : []),
              ],
              contributionCalendar: {
                totalContributions: user.contributions ?? 0,
                weeks: Array.from({ length: 53 }, (_, week) => ({ contributionDays: Array.from({ length: 7 }, (_, d) => ({ contributionCount: week < (user.activeWeeks ?? 0) && d === 0 ? 1 : 0 })) })),
              },
            },
          },
        },
      });
    }
    if (new URL(url).pathname === "/v1/chat/completions" && /^https:\/\/(api\.dl\.new|free\.play\.test)$/.test(new URL(url).origin)) {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      calls.statusProbes.push({ body, headers: Object.fromEntries(new Headers(init.headers).entries()) });
      return statusProbe(body, init);
    }
    if (url === "https://openrouter.ai/api/v1/chat/completions") {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      calls.openRouter.push({ body, headers: Object.fromEntries(new Headers(init.headers).entries()) });
      return openRouter(body, init);
    }
    if (url === "https://flash.luminal.cloud/v1/chat/completions") {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      calls.luminal.push({ body, headers: Object.fromEntries(new Headers(init.headers).entries()) });
      return luminal(body, init);
    }
    if (url === "https://inference.openrelay.inc/v1/chat/completions") {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      calls.openrelay.push({ body, headers: Object.fromEntries(new Headers(init.headers).entries()) });
      return openrelay(body, init);
    }
    if (url === "https://api.deepinfra.com/v1/openai/chat/completions") {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      calls.deepinfra.push({ body, headers: Object.fromEntries(new Headers(init.headers).entries()) });
      return deepinfra(body, init);
    }
    if (url === "https://models.relace.ai/v1/chat/completions") {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      calls.relace.push({ body, headers: Object.fromEntries(new Headers(init.headers).entries()) });
      return relace(body, init);
    }
    if (url === "https://us.api.inferact.ai/v1/chat/completions") {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      calls.inferact.push({ body, headers: Object.fromEntries(new Headers(init.headers).entries()) });
      return inferact(body, init);
    }
    if (url === "https://api.fireworks.ai/inference/v1/chat/completions") {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      calls.fireworks.push({ body, headers: Object.fromEntries(new Headers(init.headers).entries()) });
      return fireworks(body, init);
    }
    if (url === "https://api.autoloops.ai/v1/chat/completions") {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      calls.autoloops.push({ body, headers: Object.fromEntries(new Headers(init.headers).entries()) });
      return autoloops(body, init);
    }
    if (url === "https://api.openai.com/v1/responses") {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      calls.openai.push({ body, headers: Object.fromEntries(new Headers(init.headers).entries()) });
      return openai(body, init);
    }
    if (url === "https://api.openai.com/v1/moderations") {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      calls.moderations.push({ body, headers: Object.fromEntries(new Headers(init.headers).entries()) });
      return moderations(body, init);
    }
    if (url === "https://api.resend.com/emails") {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      calls.resend.push({ body, headers: Object.fromEntries(new Headers(init.headers).entries()) });
      return resend(body);
    }
    if (url.startsWith("https://oauth2.googleapis.com/") || url.startsWith("https://www.googleapis.com/oauth2/")) return google(url, init);
    if (url.startsWith("https://api.stripe.com/")) {
      const path = new URL(url).pathname;
      const method = init.method ?? "GET";
      const rawBody = init.body === undefined || init.body === null ? "" : String(init.body);
      const form = method === "POST" ? new URLSearchParams(rawBody) : new URL(url).searchParams;
      calls.stripe.push({ path, form, headers: Object.fromEntries(new Headers(init.headers).entries()), method, body: rawBody });
      return stripe(path, form, method, rawBody);
    }
    if (/^https:\/\/(alerts\.test|discord\.com|hooks\.slack\.com|api\.telegram\.org)\//.test(url)) {
      calls.webhooks.push({ url, body: JSON.parse(String(init.body)) as Record<string, unknown> });
      return new Response("ok");
    }
    if (externalFetch) return externalFetch(url, init);
    // ENG-1226: the analytics outbox's PostHog batch posts (never the network in tests).
    if (url === "https://us.i.posthog.com/batch/" && JSON.stringify(init.headers ?? {}).includes("dl-analytics-outbox/1")) {
      calls.posthog.push({ body: JSON.parse(String(init.body)) as Record<string, unknown>, status: 200 });
      return Response.json({ status: 1 });
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  // ENG-1226: DO alarms run outside createHandler, so the Directory reaches this same fake
  // through env.ANALYTICS_FETCH (undefined on Workers: the platform's global fetch is used).
  envRef.env.ANALYTICS_FETCH = fetcher;

  const background: Array<Promise<unknown>> = [];
  // As on Workers (`executionContext`): no background option, so background work is handed to the
  // request's execution context (its waitUntil), which collects it the same way.
  const handler = options.executionContext
    ? createHandler({ now: () => clock.now, fetch: fetcher as never, emailGapMs: 0, ...(options.runtimeCache ? { runtimeCache: options.runtimeCache as never } : {}), ...(options.progressHeartbeatMs !== undefined ? { progressHeartbeatMs: options.progressHeartbeatMs } : {}) })
    : createHandler({ now: () => clock.now, fetch: fetcher as never, emailGapMs: 0, background: (task) => void background.push(task), ...(options.runtimeCache ? { runtimeCache: options.runtimeCache as never } : {}), ...(options.progressHeartbeatMs !== undefined ? { progressHeartbeatMs: options.progressHeartbeatMs } : {}) });
  const execution = options.executionContext ? { waitUntil: (task: Promise<unknown>) => void background.push(task) } : undefined;

  const request: Service["request"] = async (method, path, options = {}) => {
    const headers = new Headers(options.headers);
    headers.set("cf-connecting-ip", options.ip ?? "203.0.113.7");
    if (options.token) headers.set("authorization", `Bearer ${options.token}`);
    // ENG-1066: a dashboard request that carries the admin cookie and names no origin is
    // same-origin by default (as the dashboard's own page sends it). Cross-origin tests set
    // `origin` or `sec-fetch-site` explicitly.
    if ((path.startsWith("/admin/") || path.startsWith("/v1/admin/")) && headers.get("cookie") !== null && !headers.has("origin") && !headers.has("sec-fetch-site")) {
      headers.set("origin", new URL(options.origin ?? "https://free.test").origin);
    }
    let body: string | undefined;
    if (options.form) {
      headers.set("content-type", "application/x-www-form-urlencoded");
      body = new URLSearchParams(options.form).toString();
    } else if (options.body !== undefined) {
      headers.set("content-type", "application/json");
      body = typeof options.body === "string" ? options.body : JSON.stringify(options.body);
    }
    const built = new Request(`${options.origin ?? "https://free.test"}${path}`, { method, headers, body });
    // Workers put Cloudflare's request metadata on `request.cf` (the AS name, country …); tests
    // that read it pass `cf` (e.g. a datacenter network for the try keys, ENG-706).
    if (options.cf !== undefined) Object.defineProperty(built, "cf", { value: options.cf, enumerable: false });
    return handler.fetch(built, envRef.env as never, execution);
  };

  const signIn: Service["signIn"] = async (user, options = {}) => {
    const flow = await startBrowserFlow(request, user, options.deviceId, options.invite ? { invite: options.invite } : {});
    if (flow.page.includes('name="invite_code"')) {
      if (!options.invite) throw new Error(`${user.login} needs an invite`);
      const ticket = /name="ticket" value="([^"]+)"/.exec(flow.page)![1]!;
      const page = await (await request("POST", "/device/invite", { form: { ticket, invite_code: options.invite } })).text();
      if (!page.includes("signed in")) throw new Error(`invite failed: ${page}`);
    } else if (!flow.page.includes("signed in")) {
      throw new Error(`sign-in failed: ${flow.page}`);
    }
    const response = await request("POST", "/v1/device/token", { body: { device_code: flow.deviceCode } });
    if (response.status !== 200) throw new Error(`token failed: ${await response.text()}`);
    return (await response.json()) as Tokens;
  };

  const service: Service = {
    env: envRef.env,
    clock,
    background,
    handlerFetcher: fetcher,
    settle: async () => {
      while (background.length > 0) await Promise.allSettled(background.splice(0));
    },
    handler: handler as never,
    calls,
    setOpenRouter: (next) => {
      openRouter = next;
    },
    setGithubProfile: (next) => {
      githubProfile = next;
    },
    setLuminal: (next) => {
      luminal = next;
    },
    setOpenRelay: (next) => {
      openrelay = next;
    },
    setDeepInfra: (next) => {
      deepinfra = next;
    },
    setRelace: (next) => {
      relace = next;
    },
    setInferact: (next) => {
      inferact = next;
    },
    setFireworks: (next) => {
      fireworks = next;
    },
    setAutoloops: (next) => {
      autoloops = next;
    },
    setOpenAI: (next) => {
      openai = next;
    },
    setModerations: (next) => {
      moderations = next;
    },
    setStatusProbe: (next) => {
      statusProbe = next;
    },
    setExternalFetch: (next) => {
      externalFetch = next;
    },
    setGoogle: (next) => {
      google = next;
    },
    setStripe: (next) => {
      stripe = next as never;
    },
    setResend: (next) => {
      resend = next;
    },
    setUserEmail: (next) => {
      userEmail = next;
    },
    request,
    signIn,
    directory: () => namespaces.DIRECTORY.getByName("directory"),
    account: (githubId) => namespaces.ACCOUNT.getByName(accountObjectName(githubId)),
    stopLoss: () => namespaces.STOPLOSS!.getByName("deepseek-test"),
    fraudLevels: () => namespaces.FRAUD_LEVELS!.getByName("classification"),
    activateStopLoss: async () => {
      const { weekStart } = await import("../src/week.js");
      const stopLoss = namespaces.STOPLOSS!.getByName("deepseek-test") as { activate(input: { at: number; now: number }): Promise<unknown> };
      await stopLoss.activate({ at: weekStart(clock.now), now: clock.now });
    },
    namespaces: namespaces as never,
  };
  requestsOf.set(request, service);
  return service;
}

/**
 * Runs the CLI's code request and the browser up to the page after GitHub. The details step
 * (email, and an invite code for Starter) is filled in and sent unless `stopAtDetails`: the
 * prefilled email, the updates box as given, and `invite` when the page has an invite field.
 */
export async function startBrowserFlow(
  request: Service["request"],
  user: GitHubUserFixture,
  deviceId?: string,
  options: { stopAtDetails?: boolean; invite?: string; email?: string; updates?: boolean } = {},
): Promise<{ deviceCode: string; userCode: string; page: string; status: number }> {
  const codeResponse = await request("POST", "/v1/device/code", { body: deviceId ? { device_id: deviceId } : {} });
  const issued = (await codeResponse.json()) as { device_code: string; user_code: string };
  const { state, cookie } = await authorize(request, issued.user_code);
  const callback = await request("GET", `/device/callback?code=${encodeURIComponent(JSON.stringify(user))}&state=${encodeURIComponent(state)}`, {
    headers: { cookie },
  });
  let page = await callback.text();
  // ENG-410: the person sees the consent page after GitHub and approves the terminal before
  // anything else happens (the details step stays after it, for its callers).
  if (consentTicket(page)) page = (await approveTerminal(request, page, "approve", cookie)).page;
  let status = callback.status;
  if (!options.stopAtDetails && page.includes('action="/device/details"')) {
    const done = await submitDetails(request, page, options);
    page = done.page;
    status = done.status;
  }
  return { deviceCode: issued.device_code, userCode: issued.user_code, page, status };
}

/** Sends the details step's form from its page: the prefilled email unless `email` is given. */
export async function submitDetails(
  request: Service["request"],
  page: string,
  options: { invite?: string; email?: string; updates?: boolean } = {},
): Promise<{ page: string; status: number }> {
  const ticket = /name="ticket" value="([^"]+)"/.exec(page)![1]!;
  const prefilled = /name="email"[^>]*value="([^"]*)"/.exec(page)?.[1] ?? "";
  const form: Record<string, string> = { ticket, email: options.email ?? (prefilled || "someone@example.com") };
  if (options.updates) form.updates = "1";
  if (options.invite && page.includes('name="invite_code"')) form.invite_code = options.invite;
  const response = await request("POST", "/device/details", { form });
  return { page: await response.text(), status: response.status };
}

/**
 * The confirm page's own form (ENG-410): GET /device for the code sets the browser's confirm
 * cookie, then POST /device/authorize from this origin spends it and answers with the GitHub
 * redirect. A fresh browser by default: the confirm cookie it sets is what the POST spends.
 */
export async function authorize(request: Service["request"], userCode: string): Promise<{ state: string; cookie: string; confirmCookie: string; location: string }> {
  const page = await request("GET", `/device?user_code=${userCode}`);
  if (page.status !== 200) throw new Error(`confirm page: ${page.status} ${await page.text()}`);
  const confirmCookie = page.headers.getSetCookie().find((value) => value.startsWith("__Host-dl_confirm="))?.split(";")[0];
  if (!confirmCookie) throw new Error("confirm page: no confirm cookie");
  return authorizeWith(request, userCode, confirmCookie);
}

/** POST /device/authorize with the given confirm cookie (the other browser's cookie fails it). */
export async function authorizeWith(request: Service["request"], userCode: string, confirmCookie: string | undefined): Promise<{ state: string; cookie: string; confirmCookie: string; location: string }> {
  const response = await request("POST", "/device/authorize", {
    form: { user_code: userCode },
    headers: { origin: "https://free.test", ...(confirmCookie ? { cookie: confirmCookie } : {}) },
  });
  if (response.status !== 302) throw new Error(`authorize: ${response.status} ${await response.text()}`);
  const location = response.headers.get("location")!;
  const state = new URL(location).searchParams.get("state")!;
  const cookie = response.headers.get("set-cookie")!.split(";")[0]!;
  return { state, cookie, confirmCookie: confirmCookie ?? "", location };
}

/**
 * A request's Cookie header from `key=value` pairs (each from a Set-Cookie), joined with "; ". A
 * page made with `new Response` can carry several (an admin round trip's), so tests that present
 * two cookies should use this rather than one string.
 */
export function cookieHeader(...pairs: Array<string | undefined>): string {
  return pairs.filter((pair): pair is string => pair !== undefined && pair !== "").join("; ");
}

/** `?code=<user JSON>&state=`: the fake GitHub app's callback query. */
export function ghCallbackQuery(user: GitHubUserFixture, state: string): string {
  return `code=${encodeURIComponent(JSON.stringify(user))}&state=${encodeURIComponent(state)}`;
}

/**
 * GET /device/callback for a finished GitHub sign-in, then, when the answer is the consent page
 * (ENG-410: the CLI's device flow), "Approve this terminal", as the person would. A web sign-in
 * (`/web/signin`) needs no consent: it is the server's own round trip. `stopAtConsent` returns
 * the consent page as it is.
 */
export async function finishGitHub(
  request: Service["request"],
  user: GitHubUserFixture,
  state: string,
  oauthCookie: string,
  options: { stopAtConsent?: boolean; ip?: string } = {},
): Promise<{ page: string; status: number }> {
  const callback = await request("GET", `/device/callback?${ghCallbackQuery(user, state)}`, { headers: { cookie: oauthCookie }, ...(options.ip ? { ip: options.ip } : {}) });
  const page = await callback.text();
  if (options.stopAtConsent || !consentTicket(page)) return { page, status: callback.status };
  return approveTerminal(request, page, "approve", oauthCookie);
}

/** The consent page's ticket after GitHub, if the page is the consent step (ENG-410). */
export function consentTicket(page: string): string | undefined {
  return /action="\/device\/consent"/.test(page) ? /name="ticket" value="([^"]+)"/.exec(page)![1]! : undefined;
}

/** Presses "Approve this terminal" on the consent page (or "Not me / cancel"), as that browser. */
export async function approveTerminal(request: Service["request"], page: string, decision: "approve" | "cancel" = "approve", oauthCookie?: string): Promise<{ page: string; status: number }> {
  const ticket = consentTicket(page);
  if (!ticket) throw new Error(`not a consent page: ${page}`);
  const response = await request("POST", "/device/consent", { form: { ticket, decision }, headers: { origin: "https://free.test", ...(oauthCookie ? { cookie: oauthCookie } : {}) } });
  return { page: await response.text(), status: response.status };
}

/** The admin dashboard's browser sign-in: GET /admin/signin → GitHub (fake) → the `__Host-dl_admin` cookie. */
export async function adminSignIn(request: Service["request"], user: GitHubUserFixture = { id: ADMIN_ID, login: "owner" }): Promise<string> {
  // One sign-in per fixture service: tests may ask for the session again after the clock moved,
  // but a burst of sign-ins would meet the per-network limit (LIMITS.adminSignInIp) that a real
  // dashboard never sees. From a fresh 10.250 network, so a test's own sign-in limit is its own.
  const service = requestsOf.get(request);
  if (service) {
    // A session lasts an hour (ADMIN_SESSION_TTL_S): the cached one until it would expire, then a
    // new sign-in (tests that move the clock past it get a fresh session, not a refusal).
    const cached = adminSessions.get(service);
    if (cached && service.clock.now < cached.expiresAt - 60_000) return cached.cookie;
    const made = await freshAdminSignIn(request, service, user);
    adminSessions.set(service, { cookie: made, expiresAt: service.clock.now + 3_600_000 });
    return made;
  }
  return freshAdminSignIn(request, undefined, user);
}

/** Each fixture's request function back to its Service, for the session cache above. */
const requestsOf = new WeakMap<Service["request"], Service>();
const adminSessions = new WeakMap<Service, { cookie: string; expiresAt: number }>();

async function freshAdminSignIn(request: Service["request"], service: Service | undefined, user: GitHubUserFixture): Promise<string> {
  const start = await request("GET", "/admin/signin", service ? { ip: "10.250.0.1" } : {});
  if (start.status !== 302) throw new Error(`admin signin: ${start.status}`);
  const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
  const oauthCookie = start.headers.get("set-cookie")!.split(";")[0]!;
  // GitHub's redirect carries no Origin; sameOrigin accepts `Origin: null` with the same-site
  // Fetch Metadata signal the browser sends for the navigate.
  const callback = await request("GET", `/device/callback?code=${encodeURIComponent(JSON.stringify(user))}&state=${encodeURIComponent(state)}`, { headers: { cookie: oauthCookie, origin: "null", "sec-fetch-site": "same-origin" }, ...(service ? { ip: "10.250.0.1" } : {}) });
  const cookie = callback.headers.getSetCookie().find((value) => value.startsWith("__Host-dl_admin="))?.split(";")[0];
  if (!cookie) throw new Error(`admin signin: no admin cookie (${callback.status})`);
  return cookie;
}

export async function errorCode(response: Response): Promise<string> {
  const body = (await response.json()) as { error?: { code?: string } };
  return body.error?.code ?? "";
}

/**
 * Lets an account create and use server keys as a Pro subscriber may, for tests that use a key
 * only because it outlives an access token. It changes nothing else: not the level (an admin's
 * grant would stop the weekly Starter re-check) and not the allowance (Pro would raise it).
 */
export function allowServerKeys(service: Service, githubId: number): void {
  service.account(githubId).plan = async () => "pro";
}

/** An invite code from the admin API, signing the admin in through the dashboard first (ENG-410: a session, never a device token). */
export async function createInvite(service: Service, adminToken?: string): Promise<string> {
  // An admin session cookie; a leftover device-flow access token argument is ignored.
  const cookie = (adminToken ?? "").startsWith("__Host-dl_admin=") ? adminToken! : await adminSignIn(service.request);
  const response = await service.request("POST", "/admin/invites", { headers: { cookie }, body: { count: 1 } });
  const body = (await response.json()) as { invites: Array<{ code: string }> };
  return body.invites[0]!.code;
}
