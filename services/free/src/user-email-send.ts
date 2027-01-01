import { base64urlDecode, base64urlEncode } from "../../shared/src/auth.js";
import type { FreeConfig } from "./config.js";
import { renderUserEmail, resetsText, trackEmailLinks, type CancelWhyValues, type LowCacheValues, type PlanCapValues, type PlanResetValues, type PlanWarningValues, type PlanWelcomeValues, type RenewalEmailValues, type TipsEmailValues, type TrialEmailValues, type UserEmailKind, type WeeklyResetValues } from "./user-emails.js";
import { classOfKind, emailBudgetOf, type EmailBudget, type EmailClass } from "./email-budget.js";
import { DAY_MS, weekEnd, weekStart } from "./week.js";

/**
 * Emails to the people on the free tier (the copy is in user-emails.ts). Two providers, picked
 * by `userEmailTransport`: Resend's HTTP API with RESEND_API_KEY when it is set, else Cloudflare
 * Email Service through the optional `send_email` binding USER_EMAIL (since ENG-675 Resend comes
 * first: the binding only delivers to verified destination addresses and silently refuses the
 * rest, so codes and the claim email never reached customers through it). With neither, nothing
 * is sent and nothing fails; the runtime setting `userEmails` turns them all off without a deploy.
 * With both, `userEmailRoutes` sends every email to a user through Resend so opens and clicks can
 * be tracked there; sign-in codes and the claim email use the same Resend-first order through
 * `userEmailVia` (app.ts, paid-web.ts). Bulk mail it sends is counted as `resend_bulk` (its own
 * `resendBulkDailyMax`, never the binding's budget); transactional mail keeps the
 * `transactional` class, so a busy broadcast day can never hold back a paid welcome or a plan
 * warning. Broadcasts follow `broadcastEmailProvider` as before. A failed Resend send is never
 * retried through the binding.
 * Every dl.new link carries `utm_source=email&utm_medium=email&utm_campaign=<kind>`
 * (user-emails.ts trackEmailLinks) and each send its Resend `kind` tag.
 *
 *   welcome      right after a new sign-up gives their email on the details step (app.ts)
 *   welcome_paid dl.new: right after a payment is claimed onto an account (paid-web.ts)
 *   plan_reset   dl.new: Mondays, paying accounts, once free tokens ended (app.ts scheduledPlanReset)
 *   didnt_start  daily cron: admitted 24 to 72 hours ago, no request yet
 *   plan_80      a paid plan's model at 80% of its weekly limit, once per model per week (app.ts chat)
 *   welcome_free dl.new: right after a GitHub sign-in made a Free plan account (trial-web.ts)
 *   free_80      the Free plan at 80% of its week, once per week (app.ts chat)
 *   free_100     the Free plan's week used up, once per week, at the first refused request (app.ts chat)
 *   week_80      when a request's settlement takes the week's usage to 80% of a pool's tokens
 *                or of the weekly dollar cap (once per week)
 *   gone_quiet   daily cron: requests on 2 or more days, none in the last 7 days
 *   weekly_reset Mondays from 01:00 UTC (the daily run, then the 10-minute ticks, through
 *                Tuesday when the daily limit leaves some for the next day): "{tokens} tokens,
 *                reset." to active free-allowance people who used dl in the last 28 days
 *                (weeklyResetTokens; app.ts scheduledWeeklyReset), once per week
 *   tips_d0      every 10-minute tick: new dl.new accounts 60 to 240 minutes old, once per
 *                person, from Nicole (USER_EMAIL_SENDERS) and through Resend when it is set,
 *                with the plan line of the plan the account is on at send time (app.ts
 *                scheduledTips); not held by the one-a-day rule
 *   nudge_30     experiment A1: every 10-minute tick, dl.new accounts 30 to 40 minutes old with
 *                no first request, treatment arm only (app.ts scheduledNudge); not held by the
 *                one-a-day rule
 *   nudge_d1     ENG-951: every 10-minute tick, dl.new accounts 24 to 48 hours old with no first
 *                request yet, once per person (app.ts scheduledD1Nudge); off until
 *                `onboardingNudgeD1` is switched on
 *   c1_low_cache experiment C1: the daily run, Free and Starter accounts whose week's cache-miss
 *                cost is at least a fifth of their weekly budget, email arm only (app.ts
 *                scheduledLowCache); once per account, with a 4-week cooldown
 *   cancel_why   dl.new: right after a subscription is set to cancel at its period end, or ends
 *                (paid-web.ts); once per subscription, and not held by the one-a-day rule
 *   renewal_payment_failed dl.new: right after a renewal payment fails (paid-web.ts), once per
 *                invoice; off until `renewalEmails` is switched on
 *   renewal_downgrade_soon dl.new: day 2 before a past_due plan moves to Free (renewal-emails.ts
 *                scheduledRenewalDowngradeEmails), once per subscription and grace end; off until
 *                `renewalEmails` is switched on
 *   renewal_paid dl.new: right after a failed renewal's payment lands and the plan is active
 *                again (paid-web.ts), once per invoice; off until `renewalEmails` is switched on
 *
 * Only to people with an email who haven't pressed stop, never to admins (unless
 * USER_EMAILS_TO_ADMINS, for testing), at most one a day per person, each kind once per person
 * (week_80 once per week). The free tier's lifecycle kinds never go to accounts made on dl.new.
 * Every send takes from the day's email budget (email-budget.ts): bulk and lifecycle mail can
 * never use the share kept for transactional mail. Every send is claimed in the Directory's `user_emails` table before
 * the provider is called and marked after it, so nothing double-sends across retries or deploys;
 * with Resend, its Idempotency-Key also covers a crash between the two. A failed send is retried
 * once, on the next daily run. Failures are logged as counts, never with an address or the key.
 */

export const RESEND_URL = "https://api.resend.com/emails";
/** Where the unsubscribe link points when PUBLIC_URL isn't set. */
export const EMAIL_STOP_BASE = "https://free.directionallylocal.com";
/** The share of a weekly allowance that sends week_80. */
export const WEEK_EMAIL_SHARE = 0.8;
const RESEND_TIMEOUT_MS = 5000;
/** How long a send through the Email Service binding may take before it counts as failed. */
const BINDING_TIMEOUT_MS = 10_000;
/** tips_d0 goes to an account 60 minutes after it was made (TIPS_AFTER_MS), inside a 4-hour window. */
export const TIPS_AFTER_MS = 60 * 60_000;
export const TIPS_WINDOW_MS = 4 * 60 * 60_000;
/** ENG-951: nudge_d1 goes to an account 24 hours after it was made (NUDGE_D1_AFTER_MS), inside a 24-hour window (so 24 to 48 hours old). */
export const NUDGE_D1_AFTER_MS = 24 * 60 * 60_000;
export const NUDGE_D1_WINDOW_MS = 24 * 60 * 60_000;

/**
 * Per-kind sender overrides, beside config.emailFrom/emailReplyTo: tips_d0 comes from Nicole (its
 * copy signs her name) and its replies go to her inbox. directionallylocal.com is verified on
 * Resend, which is where tips_d0 goes whenever it is set (userEmailRoute). The two welcome emails
 * and experiment A1's nudge come from Sina (their copy signs his name), replies to him. All of
 * them are the same domain the service already sends transactional mail from (config.emailFrom),
 * so the binding carries them.
 */
const SINA_SENDER = { from: "Sina <sina.m@directionallylocal.com>", replyTo: "sina.m@directionallylocal.com" };

export const USER_EMAIL_SENDERS: Partial<Record<UserEmailKind, { from: string; replyTo: string }>> = {
  tips_d0: { from: "Nicole <nicole.l@directionallylocal.com>", replyTo: "nicole.l@directionallylocal.com" },
  welcome_paid: SINA_SENDER,
  welcome_free: SINA_SENDER,
  nudge_30: SINA_SENDER,
  // ENG-951's activation nudge signs sina too; replies go to his inbox.
  nudge_d1: SINA_SENDER,
  // Experiment C1's warning signs sina too.
  c1_low_cache: SINA_SENDER,
  // The founder follow-up after a cancellation: replies go to sina's inbox.
  cancel_why: SINA_SENDER,
};

/** The sender for one kind: its own override, else the service's (config.emailFrom/emailReplyTo). */
export function userEmailSender(config: Pick<FreeConfig, "emailFrom" | "emailReplyTo">, kind: UserEmailKind): { from: string; replyTo: string } {
  return USER_EMAIL_SENDERS[kind] ?? { from: config.emailFrom, replyTo: config.emailReplyTo };
}

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

/** What the Directory hands back for a send it has reserved. */
export interface UserEmailClaim {
  githubId: number;
  email: string;
  kind: UserEmailKind;
  period: string;
}

/** The same for a broadcast: `period` is the broadcast's id. */
export type BroadcastClaim = Omit<UserEmailClaim, "kind"> & { kind: "broadcast" };

/** The Directory's side (directory-object.ts). */
export interface UserEmailStore {
  claimUserEmail(input: { githubId: number; kind: UserEmailKind; period: string; now: number; adminIds: number[]; includeAdmins: boolean; retry?: boolean; dailyLimit?: number; budget?: EmailBudget; budgetClass?: EmailClass; noFirstRequest?: boolean; cooldownDays?: number }): Promise<UserEmailClaim | undefined>;
  finishUserEmail(input: { githubId: number; kind: UserEmailKind; period: string; ok: boolean; now: number }): Promise<void>;
  /** ENG-951: the optional shared-log write of a sent automatic email (directory-object.ts). */
  logEmailEntry?(githubId: number, email: string, kind: string, period: string, subject: string, sender: string, at: number, messageId: string): Promise<void>;
}

/**
 * Cloudflare Email Service's `send_email` binding, the builder form of `send()`
 * (https://developers.cloudflare.com/email-service/api/send-emails/workers-api/). It resolves to
 * `{messageId}` and throws an Error with a `code` such as E_RATE_LIMIT_EXCEEDED. No import is
 * needed, so this stays portable: off Cloudflare the binding is simply absent.
 */
export interface UserEmailBinding {
  send(message: {
    from: string | { email: string; name?: string };
    to: string;
    subject: string;
    text: string;
    /** The html body beside the text; left out for a plain-text-only email. */
    html?: string;
    replyTo?: string;
    headers?: Record<string, string>;
  }): Promise<{ messageId: string }>;
}

/** Where emails to users go: the Email Service binding, or Resend. */
export type UserEmailTransport = { provider: "cloudflare"; binding: UserEmailBinding } | { provider: "resend"; apiKey: string; fetch: Fetch };

/** The binding when it exists, else Resend when RESEND_API_KEY is set, else none (nothing is sent). */
export function userEmailTransport(binding: UserEmailBinding | undefined, config: Pick<FreeConfig, "resendApiKey">, fetcher: Fetch): UserEmailTransport | undefined {
  if (binding && typeof binding.send === "function") return { provider: "cloudflare", binding };
  if (config.resendApiKey !== undefined) return { provider: "resend", apiKey: config.resendApiKey, fetch: fetcher };
  return undefined;
}

/**
 * The provider per class of email. `transactional` carries codes and transactional mail (and
 * everything when there is one provider); `bulk` carries lifecycle mail and broadcasts, and
 * `bulkClass` is the budget class bulk mail takes: "resend_bulk" when it goes through Resend
 * beside the binding, else "bulk" (the binding's own budget, or Resend alone as before).
 */
export interface UserEmailRoutes {
  transactional: UserEmailTransport | undefined;
  bulk: UserEmailTransport | undefined;
  bulkClass: "bulk" | "resend_bulk";
  /** The Resend transport when RESEND_API_KEY is set, whatever class bulk mail takes (tips_d0's sender is known there). */
  resend: UserEmailTransport | undefined;
}

/** Bulk mail goes through Resend when the key is set beside the binding and `broadcastEmailProvider` is "resend". */
export function userEmailRoutes(binding: UserEmailBinding | undefined, config: Pick<FreeConfig, "resendApiKey" | "broadcastEmailProvider">, fetcher: Fetch): UserEmailRoutes {
  const transactional = userEmailTransport(binding, config, fetcher);
  const resend: UserEmailTransport | undefined = config.resendApiKey !== undefined ? { provider: "resend", apiKey: config.resendApiKey, fetch: fetcher } : undefined;
  if (transactional?.provider === "cloudflare" && resend && config.broadcastEmailProvider === "resend") return { transactional, bulk: resend, bulkClass: "resend_bulk", resend };
  return { transactional, bulk: transactional, bulkClass: "bulk", resend };
}

/**
 * The transport and budget class for one email of `kind` ("broadcast" is bulk). Every user email
 * takes Resend whenever it is set, whatever its class, so opens and clicks can be tracked there;
 * a broadcast stays on its class's transport. Sign-in codes and the claim email are a separate
 * path (paid-web.ts userEmailVia) that takes Resend first, then the USER_EMAIL binding. The budget
 * class stays the kind's own (email-budget.ts classOfKind): transactional mail keeps the
 * transactional reserve even when Resend sends it, and only bulk mail is counted as
 * `resend_bulk` (its own daily ceiling).
 */
export function userEmailRoute(routes: UserEmailRoutes | undefined, kind: UserEmailKind | "broadcast"): { transport: UserEmailTransport | undefined; budgetClass: EmailClass } {
  const emailClass = classOfKind(kind);
  const byClass = emailClass === "transactional"
    ? { transport: routes?.transactional, budgetClass: "transactional" as EmailClass }
    : { transport: routes?.bulk, budgetClass: (routes?.bulkClass ?? "bulk") as EmailClass };
  if (routes?.resend && kind !== "broadcast") {
    // Transactional mail keeps its own class and reserve; bulk mail through Resend beside the
    // binding goes on Resend's ceiling, so a busy broadcast day only ever holds back bulk mail.
    const budgetClass: EmailClass = emailClass === "transactional" ? "transactional" : routes.transactional?.provider === "cloudflare" ? "resend_bulk" : byClass.budgetClass;
    return { transport: routes.resend, budgetClass };
  }
  return byClass;
}

/** Whether user emails go out at all: a provider, and the setting on. */
export function userEmailsOn(config: Pick<FreeConfig, "userEmails">, transport: UserEmailTransport | undefined): boolean {
  return transport !== undefined && config.userEmails;
}

// ─── The unsubscribe link ────────────────────────────────────────────────────

function stopMessage(githubId: number): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(`email-stop:${githubId}`);
}

/** The link's `t`: an HMAC of the person's id with the unsubscribe key. */
export async function stopToken(key: CryptoKey, githubId: number): Promise<string> {
  return base64urlEncode(new Uint8Array(await crypto.subtle.sign("HMAC", key, stopMessage(githubId))));
}

/**
 * Whether `token` is the link's HMAC for `githubId` under any of `keys` (constant-time each):
 * the current unsubscribe key, then the key links in emails already sent were signed with.
 */
export async function verifyStopToken(keys: CryptoKey | readonly CryptoKey[], githubId: number, token: string): Promise<boolean> {
  if (!/^[A-Za-z0-9_-]{20,100}$/.test(token)) return false;
  try {
    const mac = base64urlDecode(token);
    for (const key of (Array.isArray(keys) ? keys : [keys]) as readonly CryptoKey[]) {
      if (await crypto.subtle.verify("HMAC", key, mac, stopMessage(githubId))) return true;
    }
    return false;
  } catch {
    return false;
  }
}

export async function stopUrl(base: string, key: CryptoKey, githubId: number): Promise<string> {
  return `${base}/email/stop?u=${githubId}&t=${await stopToken(key, githubId)}`;
}

// ─── Sending ─────────────────────────────────────────────────────────────────

/** The request to Resend for one email (plain text, with an html body when there is one). */
export function resendRequest(input: {
  apiKey: string;
  from: string;
  replyTo: string;
  to: string;
  subject: string;
  text: string;
  /** The html body beside the text; left out when there is none. */
  html?: string;
  /** Left out for a transactional email (a sign-in code, a receipt link): no List-Unsubscribe headers. */
  unsubscribeUrl?: string;
  idempotencyKey: string;
  /** The email kind, as Resend's `kind` tag: opens and clicks split per email in its dashboard. */
  kind?: string;
}): RequestInit {
  return {
    method: "POST",
    headers: { authorization: `Bearer ${input.apiKey}`, "content-type": "application/json", "idempotency-key": input.idempotencyKey },
    body: JSON.stringify({
      from: input.from,
      to: [input.to],
      reply_to: input.replyTo,
      subject: input.subject,
      text: input.text,
      ...(input.html !== undefined ? { html: input.html } : {}),
      ...(input.kind ? { tags: [{ name: "kind", value: input.kind }] } : {}),
      ...(input.unsubscribeUrl ? { headers: { "List-Unsubscribe": `<${input.unsubscribeUrl}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" } } : {}),
    }),
  };
}

async function post(fetcher: Fetch, init: RequestInit): Promise<SendOutcome> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), RESEND_TIMEOUT_MS);
  try {
    const response = await fetcher(RESEND_URL, { ...init, signal: controller.signal });
    await response.body?.cancel();
    if (response.ok) return { ok: true };
    // The status only: never the key, the address or the response body.
    console.error(`resend send failed: http_${response.status}`);
    return { ok: false, code: `http_${response.status}` };
  } catch (error) {
    const name = error instanceof Error && /^[A-Za-z0-9_]{1,64}$/.test(error.name) ? error.name : "error";
    console.error(`resend send failed: ${name}`);
    return { ok: false, code: "network" };
  } finally {
    clearTimeout(timer);
  }
}

/** "sina <sina@directionallylocal.com>" as the binding's `{email, name}`; a bare address as is. */
export function bindingSender(from: string): string | { email: string; name: string } {
  const match = /^\s*([^<>]*?)\s*<([^<>\s]+)>\s*$/.exec(from);
  if (!match) return from.trim();
  return match[1] ? { email: match[2]!, name: match[1] } : match[2]!;
}

/** The binding's message for one email: the same fields and headers as Resend's (html only when there is one). */
export function bindingMessage(input: { from: string; replyTo: string; to: string; subject: string; text: string; html?: string; unsubscribeUrl?: string }): Parameters<UserEmailBinding["send"]>[0] {
  return {
    from: bindingSender(input.from),
    to: input.to,
    replyTo: input.replyTo,
    subject: input.subject,
    text: input.text,
    ...(input.html !== undefined ? { html: input.html } : {}),
    ...(input.unsubscribeUrl ? { headers: { "List-Unsubscribe": `<${input.unsubscribeUrl}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" } } : {}),
  };
}

async function sendThroughBinding(binding: UserEmailBinding, message: Parameters<UserEmailBinding["send"]>[0]): Promise<SendOutcome> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error("timed out"), { code: "timeout" })), BINDING_TIMEOUT_MS);
    });
    const result = await Promise.race([binding.send(message), timeout]);
    return { ok: true, ...(typeof result?.messageId === "string" ? { messageId: result.messageId } : {}) };
  } catch (error) {
    // The error code only (E_RATE_LIMIT_EXCEEDED and the like): never the message or address.
    const code = (error as { code?: unknown } | null)?.code;
    return { ok: false, code: typeof code === "string" && /^[A-Za-z0-9_]{1,64}$/.test(code) ? code : "error" };
  } finally {
    clearTimeout(timer);
  }
}

/** What one send came to. `code` is the provider's error code, safe to show an admin or log. */
export interface SendOutcome {
  ok: boolean;
  code?: string;
  messageId?: string;
}

/**
 * Sends one email from `input.from` (else `config.emailFrom`), Reply-To `input.replyTo`
 * (else `config.emailReplyTo`), with the List-Unsubscribe headers, through either provider. The
 * html body, when there is one, goes beside the text. Never throws.
 */
export async function sendPlainEmail(
  transport: UserEmailTransport,
  config: Pick<FreeConfig, "emailFrom" | "emailReplyTo">,
  input: { to: string; subject: string; text: string; html?: string; unsubscribeUrl?: string; idempotencyKey: string; from?: string; replyTo?: string; kind?: string },
): Promise<SendOutcome> {
  const fields = { from: input.from ?? config.emailFrom, replyTo: input.replyTo ?? config.emailReplyTo, to: input.to, subject: input.subject, text: input.text, ...(input.html !== undefined ? { html: input.html } : {}), unsubscribeUrl: input.unsubscribeUrl };
  if (transport.provider === "cloudflare") return sendThroughBinding(transport.binding, bindingMessage(fields));
  return post(transport.fetch, resendRequest({ ...fields, apiKey: transport.apiKey, idempotencyKey: input.idempotencyKey, ...(input.kind ? { kind: input.kind } : {}) }));
}

/**
 * Claims, sends and records one email. "skipped" when the Directory says no (no email, stopped,
 * an admin, already sent, already one today) or emails are off. Never throws.
 */
export async function deliverUserEmail(input: {
  store: UserEmailStore;
  /** The providers (userEmailRoutes): the kind's class picks one. */
  routes: UserEmailRoutes | undefined;
  config: FreeConfig;
  /** Signs the unsubscribe link (the "unsubscribe" subkey, app.ts unsubscribeKey). */
  unsubscribeKey: CryptoKey;
  base: string;
  kind: UserEmailKind;
  githubId: number;
  period: string;
  now: number;
  retry?: boolean;
  /** weekly_reset's values (its {tokens}, {grows} and {login}). */
  weeklyReset?: WeeklyResetValues;
  /** plan_80's values (the plan, the percentage used and its allowances). */
  planWarning?: PlanWarningValues;
  /** plan_cap's values (the plan, the model that ran out, the pack and where to buy it). */
  planCap?: PlanCapValues;
  /** welcome_paid's values (the plan, its limits, the bonus line). */
  planWelcome?: PlanWelcomeValues;
  /** plan_reset's values (last week per model). */
  planReset?: PlanResetValues;
  /** The trial emails' values (trials.ts). */
  trial?: TrialEmailValues;
  /** tips_d0's values (its plan line, app.ts scheduledTips). */
  tips?: TipsEmailValues;
  /** C1's values (the cache share and burn multiple, app.ts scheduledLowCache). */
  lowCache?: LowCacheValues;
  /** cancel_why's values (the cancelled plan's line, paid-web.ts). */
  cancelWhy?: CancelWhyValues;
  /** The renewal emails' values (the plan line and the downgrade day, renewal-emails.ts). */
  renewal?: RenewalEmailValues;
  /** Claim only while fewer than this many emails to users were claimed today (every kind). */
  dailyLimit?: number;
  /** Refuse the claim when the person has made a first request (experiment A1's nudge, ENG-951's nudge_d1). */
  noFirstRequest?: boolean;
  /** Refuse the claim when this kind went to the person in the last this many days (experiment C1). */
  cooldownDays?: number;
}): Promise<"sent" | "failed" | "skipped"> {
  const { config } = input;
  const { transport, budgetClass } = userEmailRoute(input.routes, input.kind);
  if (!transport || !userEmailsOn(config, transport)) return "skipped";
  let claim: UserEmailClaim | undefined;
  try {
    claim = await input.store.claimUserEmail({
      githubId: input.githubId,
      kind: input.kind,
      period: input.period,
      now: input.now,
      adminIds: [...config.adminGithubIds],
      includeAdmins: config.userEmailsToAdmins,
      ...(input.retry ? { retry: true } : {}),
      ...(input.dailyLimit !== undefined ? { dailyLimit: input.dailyLimit } : {}),
      ...(input.noFirstRequest ? { noFirstRequest: true } : {}),
      ...(input.cooldownDays !== undefined ? { cooldownDays: input.cooldownDays } : {}),
      budget: emailBudgetOf(config),
      budgetClass,
    });
  } catch {
    return "failed";
  }
  if (!claim) return "skipped";
  const unsubscribeUrl = await stopUrl(input.base, input.unsubscribeKey, claim.githubId);
  const email = renderUserEmail(claim.kind, { resets: resetsText(weekEnd(input.now)), unsubscribeUrl, proOffered: config.proOffered, ...(input.weeklyReset ? { weeklyReset: input.weeklyReset } : {}), ...(input.planWarning ? { planWarning: input.planWarning } : {}), ...(input.planCap ? { planCap: input.planCap } : {}), ...(input.planWelcome ? { planWelcome: input.planWelcome } : {}), ...(input.planReset ? { planReset: input.planReset } : {}), ...(input.trial ? { trial: input.trial } : {}), ...(input.tips ? { tips: input.tips } : {}), ...(input.cancelWhy ? { cancelWhy: input.cancelWhy } : {}), ...(input.lowCache ? { lowCache: input.lowCache } : {}), ...(input.renewal ? { renewal: input.renewal } : {}) });
  const sender = userEmailSender(config, claim.kind);
  const { ok, messageId } = await sendPlainEmail(transport, config, {
    to: claim.email,
    subject: email.subject,
    text: trackEmailLinks(email.body, claim.kind),
    unsubscribeUrl,
    idempotencyKey: `dl-user-email-${claim.kind}-${claim.githubId}-${claim.period || "once"}`,
    from: sender.from,
    replyTo: sender.replyTo,
    kind: claim.kind,
  });
  try {
    await input.store.finishUserEmail({ githubId: claim.githubId, kind: claim.kind, period: claim.period, ok, now: input.now });
  } catch {
    // The claim stays pending; the next daily run counts it as a failed attempt.
  }
  // ENG-951 / ENG-1220: the shared email log (email_log) gets the sent automatic emails too, so
  // the delivery record (message id, sender, time) is queryable from one place, like broadcasts.
  // nudge_d1 was the first (ENG-951); cancel_why joins it (ENG-1220): without its row, the
  // same-topic and per-person checks can't see the founder follow-up that went to a canceler.
  // Best effort: a log failure never changes the send's outcome; never log an address.
  if (ok && EMAIL_LOG_KINDS.has(claim.kind) && input.store.logEmailEntry) {
    try {
      await input.store.logEmailEntry(claim.githubId, claim.email, claim.kind, claim.period || "once", email.subject, sender.from, input.now, messageId ?? `local-${claim.kind}-${claim.githubId}-${claim.period || "once"}`);
    } catch (error) {
      console.error(`email log write failed: ${error instanceof Error ? error.name : "error"}`);
    }
  }
  return ok ? "sent" : "failed";
}

/**
 * The automatic email kinds whose sent emails are written to the shared email log (email_log,
 * source "automated"). nudge_d1 since ENG-951; cancel_why since ENG-1220.
 */
export const EMAIL_LOG_KINDS: ReadonlySet<string> = new Set(["nudge_d1", "cancel_why"]);

/** Logs a run's outcome as counts only. */
export function logUserEmails(where: string, outcomes: Array<"sent" | "failed" | "skipped">): void {
  const sent = outcomes.filter((outcome) => outcome === "sent").length;
  const failed = outcomes.filter((outcome) => outcome === "failed").length;
  if (failed > 0) console.error(`user emails (${where}): ${sent} sent, ${failed} failed`);
  else if (sent > 0) console.log(`user emails (${where}): ${sent} sent`);
}

/** Whether a trial account on the free plan has used 80% of its trial tokens. */
export function trialMostlyUsed(allowance: { plan: string; trial: { tokens: number; used: number } | null }): boolean {
  const trial = allowance.trial;
  return allowance.plan === "free" && trial !== null && trial.tokens > 0 && trial.used >= trial.tokens * WEEK_EMAIL_SHARE;
}

/**
 * Whether an allowance is at or past 80% of any pool's weekly tokens or of the weekly dollar cap.
 * Free plan only: Pro and top-ups aren't "this week's free tokens".
 */
export function weekMostlyUsed(allowance: {
  plan: string;
  usdPerWeek: number | null;
  spentUsdThisWeek: number;
  pools: Record<string, { tokensPerWeek: number | null; usedThisWeek: number }>;
}): boolean {
  if (allowance.plan !== "free") return false;
  if (allowance.usdPerWeek !== null && allowance.usdPerWeek > 0 && allowance.spentUsdThisWeek >= allowance.usdPerWeek * WEEK_EMAIL_SHARE) return true;
  return Object.values(allowance.pools).some((pool) => pool.tokensPerWeek !== null && pool.tokensPerWeek > 0 && pool.usedThisWeek >= pool.tokensPerWeek * WEEK_EMAIL_SHARE);
}

// ─── weekly_reset ────────────────────────────────────────────────────────────

/** The first week weekly_reset goes out: Monday 30 Nov 2026. Nothing before it. */
export const WEEKLY_RESET_FIRST_WEEK = Date.UTC(2026, 10, 30);
/** The run starts at the daily run (01:00 UTC Monday); the 10-minute ticks join from 01:30. */
const WEEKLY_RESET_TICK_FROM_MS = 90 * 60_000;
/** It runs Monday and Tuesday (UTC) only: what Monday's daily limit left goes on Tuesday. */
const WEEKLY_RESET_DAYS = 2;

/** Why someone otherwise eligible doesn't get weekly_reset. */
export type WeeklyResetSkip = "trial" | "pro" | "no_allowance" | "not_active";

/**
 * The weekly tokens weekly_reset tells this person about: their own allowance's `tokensPerWeek`,
 * as `dl status` shows it. A skip instead when the account isn't active, is on the one-time
 * trial, on Pro (not free tokens), or has no weekly free tokens.
 */
export function weeklyResetTokens(
  allowance: { plan: string; status: string | null; tokensPerWeek: number | null; trial: unknown },
  onTrial: boolean,
): number | WeeklyResetSkip {
  if (allowance.status !== null && allowance.status !== "active") return "not_active";
  if (onTrial || allowance.trial !== null) return "trial";
  if (allowance.plan !== "free") return "pro";
  if (allowance.tokensPerWeek === null || allowance.tokensPerWeek <= 0) return "no_allowance";
  return allowance.tokensPerWeek;
}

/**
 * Whether a scheduled run at `now` may send weekly_reset: Monday from 01:00 UTC (the daily run;
 * the 10-minute ticks from 01:30) through the end of Tuesday, from WEEKLY_RESET_FIRST_WEEK on.
 */
export function weeklyResetWindow(now: number, via: "daily" | "tick"): boolean {
  const monday = weekStart(now);
  if (monday < WEEKLY_RESET_FIRST_WEEK) return false;
  const since = now - monday;
  return since >= (via === "daily" ? 60 * 60_000 : WEEKLY_RESET_TICK_FROM_MS) && since < WEEKLY_RESET_DAYS * DAY_MS;
}
