/**
 * The emails the free tier sends to the people who use it, all of them in one place so the copy is
 * easy to edit. Keep it lowercase everywhere (subjects too), and use no em or en dashes and no
 * other dashes as punctuation: a test checks this file.
 *
 * Never use the person's login or any name: every greeting is just "hey,". The one exception is
 * weekly_reset's invite link,
 * https://dl.new/r/{login}, which carries the person's invite code (their GitHub login, as the
 * referral link has it) inside the URL. Placeholders: {resets} is the day the week resets, like
 * "monday 10 nov"; weekly_reset's {tokens} is the person's own weekly allowance and {grows} the
 * below-Full paragraph (WEEKLY_RESET_GROWS, or nothing). Every email gets FOOTER after a blank
 * line, with {unsubscribeUrl}.
 *
 * The emails are plain text, so commands are written as they are typed, without backticks.
 *
 * dl.new's paid plans have their own: welcome_paid (on claiming a payment), plan_80 and
 * plan_reset (Mondays, paying accounts only). Its free trials (trials.ts): welcome_trial_card,
 * welcome_trial_nocard, trial_card_80 and trial_converted. Its Free plan (free-plan.ts): welcome_free,
 * free_80 and free_100 (once per week each). tips_d0 is Nicole's day-0 tips email, to every new
 * dl.new account an hour in, with one line that depends on the plan the account is on (tipsPlanLine).
 * The one capitalised line is plan_reset's subject, "Your ~62M tokens reset.", as the owner wrote it.
 * nudge_d1 (ENG-951) is the activation nudge: Joe's final text, approved by Sina (21 Dec).
 *
 * When each one goes out is in user-email-send.ts.
 */

import { allowanceTokens, approxTokens, planLimits, planName, type Plan, type PlanSettingsConfig } from "./plans.js";
import { CACHING_LABEL, planAllowanceText, PLANS, type PlanId } from "./plan-prices.js";

export type UserEmailKind =
  | "welcome"
  | "welcome_basic"
  | "welcome_starter"
  | "welcome_starter_small"
  | "welcome_trial"
  | "access_granted"
  | "access_granted_trial"
  | "didnt_start"
  | "week_80"
  | "trial_80"
  | "plan_80"
  | "plan_cap"
  | "gone_quiet"
  | "weekly_reset"
  | "welcome_paid"
  | "plan_reset"
  | "welcome_trial_card"
  | "welcome_trial_nocard"
  | "trial_card_80"
  | "trial_converted"
  | "welcome_free"
  | "free_80"
  | "free_tip"
  | "free_100"
  | "tips_d0"
  | "nudge_30"
  | "nudge_d1"
  | "c1_low_cache"
  | "cancel_why"
  | "renewal_payment_failed"
  | "renewal_downgrade_soon"
  | "renewal_paid";

/** The welcome kinds: held back while the person waits in line for free tokens. */
export const WELCOME_KINDS: readonly UserEmailKind[] = ["welcome", "welcome_basic", "welcome_starter", "welcome_starter_small", "welcome_trial"];

/**
 * The free tier's lifecycle emails: never to accounts made on dl.new (their numbers start at
 * 2^50), which get welcome_paid, plan_80 and plan_reset instead.
 */
export const FREE_TIER_KINDS: readonly UserEmailKind[] = [...WELCOME_KINDS, "access_granted", "access_granted_trial", "didnt_start", "week_80", "trial_80", "gone_quiet", "weekly_reset"];

export interface UserEmailCopy {
  subject: string;
  body: string;
}

/** The welcome email: no amounts (they are runtime settings) and no level names. */
const WELCOME_BODY = `hey,

sina here, i build dl.

you're on the free tier now. every week you get free gpt-6 and lots of deepseek, on me. it resets every monday.

three things worth trying first:
- open dl in a repo and ask it how the project fits together
- give it a small bug you've been putting off
- ask it to write tests for one file

if anything breaks or feels off, just reply to this. it comes straight to me and i read every one.

sina`;

/**
 * The low-cache tip's body, shared by free_tip (the Free plan's 80% notice, ENG-666) and
 * c1_low_cache (the mid-week warning, ENG-495/ENG-676): one copy, so the two can never drift.
 * {cache} is the week's cache share as a whole percent, truncated; {x} is how much faster than the
 * 95.5% plan mix their tokens burn, to 1 decimal. Sina's final shape (15 Dec 12:4x): the guide
 * first, their own number once, an offer to help. No name, no checklist, no "planned cache rate",
 * no plan name or price.
 */
const LOW_CACHE_TIP_BODY = `hey,

here's a visual guide and what we recommend: https://dl.new/caching

this week {cache}% of what you sent was cached. if you need help optimizing your prompt, just reply to this email.

your usage: https://dl.new/usage

sina`;

export const USER_EMAILS: Record<UserEmailKind, UserEmailCopy> = {
  // 1. Right after a new sign-up gives their email on the sign-in page.
  welcome: {
    subject: "you're in",
    body: WELCOME_BODY,
  },

  // 1b. The same moment, for a new sign-up at the basic level. Publicly there is only Free and
  // Pro, and by default every free level gets the same allowance: the same email as `welcome`.
  welcome_basic: {
    subject: "you're in",
    body: WELCOME_BODY,
  },

  // 1c. The same moment, for a new sign-up below the bar with no free tokens.
  welcome_starter: {
    subject: "you're in",
    body: `hey,

sina here, i build dl.

you're signed in. free tokens are for github accounts over a year old with 100+ contributions in the last year, and yours doesn't meet that yet, so for now you'll need your own key: run /provider in dl.

if you're a real dev building something, type /request inside dl and tell me what you're working on, and i'll sort you out with free tokens.

if /request isn't in your dl yet, email contact@directionallylocal.com with your github username instead.

sina`,
  },

  // 1d. The same moment, for a new sign-up below the bar while Starter has an allowance: the
  // same email as `welcome` (no level names; the allowance is the free one).
  welcome_starter_small: {
    subject: "you're in",
    body: WELCOME_BODY,
  },

  // 1f. The same moment, for a new sign-up on the trial (admitted at or after the trial cutoff):
  // a one-time amount, not a weekly one. No amounts: they are runtime settings.
  welcome_trial: {
    subject: "you're in",
    body: `hey,

sina here, i build dl.

you're on the free trial now: a one-time batch of free tokens to try dl, gpt-6 and deepseek included, on me. it doesn't reset, so when it's used up you can keep going with dl pro or a top up: type /upgrade in dl.

three things worth trying first:
- open dl in a repo and ask it how the project fits together
- give it a small bug you've been putting off
- ask it to write tests for one file

if anything breaks or feels off, just reply to this. it comes straight to me and i read every one.

sina`,
  },

  // 1e. An admin granted the person's access request (/request in dl).
  access_granted: {
    subject: "you're in",
    body: `hey,

you're in. you now have free tokens: every model, gpt-6 included, and more free usage each week than the standard allowance. it resets every monday.

thanks for telling me what you're building. if anything breaks or feels off, just reply to this.

sina`,
  },

  // 1g. An admin granted the access request of someone on the trial: their free tokens are the
  // trial's, not a weekly allowance.
  access_granted_trial: {
    subject: "you're in",
    body: `hey,

you're in. you now have your free trial tokens: every model, gpt-6 included. they're a one-time amount, so when they're used up you can keep going with dl pro or a top up: type /upgrade in dl.

thanks for telling me what you're building. if anything breaks or feels off, just reply to this.

sina`,
  },

  // 2. Admitted 24 to 72 hours ago and no request yet.
  didnt_start: {
    subject: "did something get in the way?",
    body: `hey,

you signed up for dl but haven't run anything yet. totally fine, but if something got in the way i'd really like to know.

the two things that trip people up most:
- the install finished but dl isn't found: open a new terminal, or run source ~/.bashrc (or ~/.zshrc)
- the sign in didn't finish in the browser: run dl again and pick free

or just reply with what happened. one line helps a lot.

sina`,
  },

  // 3. A request took this week's usage past 80% of the tokens or the dollar cap.
  week_80: {
    subject: "you've used most of this week's tokens",
    body: `hey,

you've used about 80% of this week's free tokens. honestly that's great, it means dl is doing real work for you.

they reset on {resets}. if you need more before then, you can plug in your own key with /provider and keep going.

if you're building something cool with it, reply and tell me. i'm curious.

sina`,
  },

  // 3a. A paid plan at 80% of its one weekly budget (ENG-281; once a week, plan-prices.ts budgetWarning).
  // {share} the percent used only, like the budget refusal, never a token count; {allowances} the
  // plan's allowances as dl.new/pricing writes them, "300M DeepSeek, or 450M Hy4, or 90M GLM a
  // week, plus 1.5M Kimi on top" (plan-prices.ts planAllowanceText).
  plan_80: {
    subject: "{share}% of this week's budget used",
    body: `hey,

you've used {share}% of this week's budget. it resets mon 00:00 utc.

your plan: {allowances}. your deepseek, hy4 and glm models share that one budget, each model's own bar a ceiling inside it, so one model can fill it while another stays under 100%. when the budget runs out, requests pause until monday. there are no overage charges.

need more room every week? https://dl.new/upgrade
your usage: https://dl.new/usage

sina`,
  },

  // 3a2. A paid plan's week used up at a DeepSeek cap (ENG-366; once a week, at the first refused
  // request): the pack line's email. {used} the sentence naming what ran out (the week's budget,
  // or the model's own cap), {pack} the top-up pack ("1B DeepSeek tokens for $20"), {checkoutUrl}
  // where to buy it, {upgrade} the next plan's line or nothing.
  plan_cap: {
    subject: "your dl tokens for this week are used up",
    body: `hey,

{used} (95.5% caching applied).

they come back {resets} 00:00 utc. if you don't want to wait:

1. add {pack}: {checkoutUrl}{upgrade}

reply here if anything looks off.

sina`,
  },

  // 3b. Someone on the trial used 80% of their trial tokens (once: the trial doesn't reset).
  trial_80: {
    subject: "you've used most of your free trial",
    body: `hey,

you've used about 80% of your free trial tokens. honestly that's great, it means dl is doing real work for you.

the trial doesn't reset. to keep going after it, type /upgrade in dl for dl pro or a top up, or plug in your own key with /provider.

if you're building something cool with it, reply and tell me. i'm curious.

sina`,
  },

  // 4. Used dl on at least 2 days, then nothing for 7 days.
  gone_quiet: {
    subject: "quick question",
    body: `hey,

you used dl for a bit and then stopped. no pressure at all, i'm just trying to learn.

what made you stop? one line is plenty, just hit reply.

sina`,
  },

  // 3c. dl.new: right after a payment is claimed onto an account (paid-web.ts). Sina's own copy,
  // approved 30 Nov 10:49 SGT (dl-brain: agents/joe/content/onboarding-retention-plan.md section 7),
  // used verbatim: one lowercase paragraph, no sign-off, the same for Starter, Plus and Max. It
  // names kimi only as a plus or max thing, so a Starter account is never told it has kimi. It does
  // not read {plan}, {limits}, {bonus} or {promo}; sendPlanWelcome still grants the launch bonus.
  welcome_paid: {
    subject: "thanks for backing dl",
    body: `hey,

sina here, i built dl.new. thanks for subscribing, it means a lot this early. your key is ready: if you skipped the connect step, run curl -fsSL https://dl.new | sh then dl claude and you're coding in claude code on deepseek, or on kimi if you're on plus or max. it also works in opencode, cline and other agents on the same key. one tip: keep 1 agent session running instead of starting a new one every few minutes. repeat context is cached and counts 2%, so your tokens go up to 7x further. i made a 2 min video on it: https://dl.new/caching one favour: hit reply and tell me how you found dl and what you're building. i read every reply.`,
  },

  // 3d. dl.new's card trial (trials.ts): right after a trial Checkout is claimed. {plan} the plan's
  // name, {price} "$7/mo", {promo} " (first month 50% off)" when the Checkout was in the launch
  // offer's window, else nothing, {tokens} the trial's size ("20M", real tokens at 95.5% caching),
  // {ends} the day the plan starts at the latest ("26 dec"), {limits} the plan's one weekly budget
  // and its rates (plan-prices.ts planBudgetLines).
  welcome_trial_card: {
    subject: "you're all set on dl.new",
    body: `hey,

sina here, i build dl.new. your free trial of {plan} has started.

how it works:
- your first {tokens} tokens are free (95.5% caching applied).
- during the trial you get deepseek v4.1 flash. the rest of your plan starts with the plan.
- your plan starts, and your card is charged {price}{promo}, when you've used the {tokens} or on {ends}, whichever comes first. we email you at 80%.
- don't want it? cancel before then at https://dl.new/billing and you won't be charged.

you're all set. run this once:
    curl -fsSL https://dl.new | sh
then, in a project folder:
    dl
it signs you in through your browser and opens the agent you pick (claude code, opencode, pi…). or go straight to claude code with dl claude. setup steps: https://dl.new/connect

other tools (opencode, cline, cursor, any openai sdk): use the base url https://api.dl.new/v1 and a key from https://dl.new/keys

to sign in again, go to https://dl.new/signin and use github or a code we email you.

once your plan starts, one weekly budget, any mix, reset every monday 00:00 utc:
{limits}

if anything breaks or feels off, just reply. it comes straight to me.

sina`,
  },

  // 3h. dl.new's Free plan (free-plan.ts): right after the GitHub sign-in that made the account.
  // Sina's own copy, approved 30 Nov 10:49 SGT (dl-brain section 7), verbatim. {tokens} is the live
  // weekly allowance ("10M", freePlanWeeklyRealTokens) and never a hardcoded number; {upgrade} is
  // still passed by trial-web.ts but this copy doesn't read it.
  welcome_free: {
    subject: "welcome to dl",
    body: `hey,

sina here, i built dl.new. thanks for signing up. if you skipped the connect step it's 2 commands: curl -fsSL https://dl.new | sh then dl claude, and you're coding in claude code on deepseek. it also works with opencode, cline and other agents on the same key. you get {tokens} tokens a week (95.5% caching applied) and it resets every week. one tip: keep 1 agent session running instead of starting a new one every few minutes. repeat context is cached and counts 2%, so your tokens go up to 7x further. i made a 2 min video on it: https://dl.new/caching one favour: hit reply and tell me how you found dl and what you're building. i read every reply.`,
  },

  // 3i. The Free plan at 80% of the week (once per week), in the user's own real tokens and cache
  // share (ENG-490): {realUsed} "1.21M", {cachePct} ", 59.5% cached" (the whole clause, so it can
  // be empty), {tip} one value either way: below the plan mix the guide ("how to keep your cache
  // rate high, with worked examples: https://dl.new/caching"), at or above it the plan's own
  // sentence. With no cache share known {cachePct} is empty and the clause goes with it, as
  // freePlanWarning and freePlanLimitMessage omit theirs: "8.02K real tokens." and never a made-up
  // "95.5% cached".
  free_80: {
    subject: "your free week is 80% used",
    body: `hey,

you're at 80% of your free week: {realUsed} real tokens{cachePct}.
{tip}

your usage: https://dl.new/usage

sina`,
  },

  // 3i-b. ENG-666: the Free plan at 80% of the week for an account caching badly (under 90% cached
  // this week), in place of free_80, once per week. {cache} the week's cache share as a whole
  // percent, {x} how much faster than the 95.5% mix their tokens burn (one decimal). Sina's final
  // shape (15 Dec 12:4x): shorter, the guide link first, their own number once, an offer to help.
  // No checklist, no plan name, no price, no upgrade pitch. The same body as c1_low_cache.
  free_tip: {
    subject: "your tokens are going {x}x faster than they should",
    body: LOW_CACHE_TIP_BODY,
  },

  // 3j. The Free plan's week used up (once per week, at the first refused request): {message} is the
  // exact 402 text, so the email and the tool agree at the same cap hit (ENG-490).
  free_100: {
    subject: "your free plan tokens are used for this week",
    body: `hey,

{message}

your usage: https://dl.new/usage

sina`,
  },

  // 3e. dl.new's no-card trial (trials.ts): right after the GitHub sign-in that started it.
  // {tokens} "10M" (real tokens at 95.5% caching).
  welcome_trial_nocard: {
    subject: "you're all set on dl.new",
    body: `hey,

sina here, i build dl.new. your free trial has started: {tokens} tokens of deepseek v4.1 flash (95.5% caching applied), no card needed.

it's one time and doesn't reset. when it's used up, pick a plan at https://dl.new to keep going.

you're all set. run this once:
    curl -fsSL https://dl.new | sh
then, in a project folder:
    dl
it signs you in through your browser and opens the agent you pick (claude code, opencode, pi…). or go straight to claude code with dl claude. setup steps: https://dl.new/connect

other tools (opencode, cline, cursor, any openai sdk): use the base url https://api.dl.new/v1 and a key from https://dl.new/keys

your usage: https://dl.new/usage

if anything breaks or feels off, just reply. it comes straight to me.

sina`,
  },

  // 3f. A card trial at 80% (once per trial; real tokens at 95.5% caching). {share} the percent, {used}
  // "16.2M", {tokens} "20M", {left} "~3.8M", {plan}, {price}, {promo}, {limits} as above (the
  // budget and rates the plan gives once it starts).
  trial_card_80: {
    subject: "your free trial is {share}% used",
    body: `hey,

your free trial is {share}% used ({used} of {tokens} tokens at 95.5% caching). your plan starts at {tokens}, {left} left.

when it starts, your card is charged {price}{promo} for {plan}, with one weekly budget, any mix:
{limits}

don't want it? cancel before then at https://dl.new/billing and you won't be charged.
your usage: https://dl.new/usage

sina`,
  },

  // 3g. A card trial converted: the plan started and the first real charge went through.
  // {plan}, {price} "$7/mo", {promo} " first month 50% off." when the launch offer applied, else
  // nothing, {reason} why it started now, {limits} the plan's budget and rates, {bonus} as in
  // welcome_paid.
  trial_converted: {
    subject: "your dl.new plan started",
    body: `hey,

your plan started: {plan}, {price}.{promo}

{reason}

its weekly budget, reset every monday 00:00 utc, any mix:
{limits}
{bonus}
manage or cancel: https://dl.new/billing
your usage: https://dl.new/usage

sina`,
  },

  // 3k. dl.new: about an hour after a new account is made (app.ts scheduledTips), from Nicole, with
  // the plan the account is on at send time ({planline}, tipsPlanLine): a paid account never reads
  // the Free line. Replies go to Nicole's inbox (user-email-send.ts USER_EMAIL_SENDERS).
  tips_d0: {
    subject: "getting the most out of dl",
    body: `hey,

i'm nicole, i look after dl users.

a few things that help in your first week:

- dl claude starts claude code on dl. it also works with opencode, cline and other coding agents.
- dl update keeps you on the latest version.
- keep 1 session running per task. repeated context is cached and counts 2%, so your week goes up to 7x further. 2 min video + calculator: https://dl.new/caching
- {planline}

if anything gets stuck during install or your first session, you can reply to this email directly and i'll help.

nicole / customer success at dl`,
  },

  // 6. dl.new: the founder's follow-up after a paid plan is cancelled (paid-web.ts). Nicole's
  // copy, approved by Ash: lower case, no offer, no promise. {planline} is the one line naming
  // the plan and its monthly price ("your starter plan ($7/month)"), or "your dl.new plan" with
  // no number when the price is not one of ours. Replies reach sina (USER_EMAIL_SENDERS).
  cancel_why: {
    subject: "about your dl plan",
    body: `hey,

hope you're well.

you cancelled {planline}.

i want to know 2 things: what went wrong, and what we could have done better.

you can reply to this email directly. it comes straight to me and i read every one.

sina`,
  },

  // 7. ENG-1003: the three transactional renewal emails for dl.new plan subscriptions
  // (renewal-emails.ts). {planline} is cancelPlanLine(tier) ("your plus plan ($20/month)");
  // {downgrade} is the day the plan moves to Free, day-first in PST ("27 dec"). Joe's final copy
  // (23 Dec), pending Sina's OK via Valerie; the renewalEmails flag stays off until then.
  renewal_payment_failed: {
    subject: "your payment didn't go through",
    body: `hey,

we couldn't charge the card for {planline} this month. your plan stays fully on for the next 3 days, so nothing changes while you sort it. usually it's just an expired card or a bank check.

update your card here: https://dl.new/billing

if it still hasn't gone through after 3 days, your account moves to the free plan while we keep retrying. once the payment lands your plan comes back by itself.

reply here if anything looks off, happy to help.

sina`,
  },

  renewal_downgrade_soon: {
    subject: "your plan moves to free on {downgrade}",
    body: `hey,

your payment for {planline} still hasn't gone through, so on {downgrade} your account moves to the free plan (deepseek only). we'll keep retrying, and your plan comes back by itself as soon as the payment lands.

update your card here: https://dl.new/billing

we'd love to keep you building at full speed, so reply here if anything looks off.

sina`,
  },

  renewal_paid: {
    subject: "you're all set, your plan is back",
    body: `hey,

the payment went through and {planline} is active again. anything you used on the free plan doesn't count against your week.

your usage: https://dl.new/usage

thanks for sticking with us. reply here anytime.

sina`,
  },


  // 3l. Experiment A1: the +30 minute "no first request" nudge (app.ts scheduledNudge), a 50/50
  // account holdout. Sina's copy, verbatim; no placeholders of its own.
  nudge_30: {
    subject: "did something get in the way?",
    body: `hey,
you signed up for dl.new but haven't run anything yet. if something got in the way, i'd like to know.
the 2 things that trip people up most:
- dl isn't found after the install: open a new terminal, then run dl claude (or dl opencode, dl codex)
- on windows: irm https://dl.new/install.ps1 | iex (beta)
or just reply with what happened. one line helps a lot.
sina`,
  },

  // 3l2. ENG-951 (Sina 21 Dec, #growth): the activation nudge, sent once, 24 to 48 hours after
  // sign-up, only to accounts that have made no request yet (app.ts scheduledD1Nudge). Joe's
  // final text, approved by Sina (21 Dec 17:42 SGT), verbatim. Plan-agnostic on purpose (the
  // trigger is all sign-ups with 0 requests, paid included); 50/50 holdout; signed by Sina
  // (USER_EMAIL_SENDERS).
  nudge_d1: {
    subject: "did you get dl running?",
    body: `hey,

you signed up for dl.new and haven't run anything yet. if you just got busy, no problem. if something got in the way, i'd like to know.

to get going, 2 commands in a terminal:
    curl -fsSL https://dl.new | sh
then, in a project folder:
    dl claude

dl claude starts claude code on dl. it also works with opencode, codex, t3 code and other coding agents: run dl and pick.

if dl isn't found after the install, open a new terminal and run dl claude again. on windows, run irm https://dl.new/install.ps1 | iex in powershell first.

we're getting more paying customers every day. dl is open source, the installer and router are public, and https://dl.new/trust shows who serves your requests and what they keep.

if anything breaks or feels off, just reply and tell me what happened. one line helps a lot.

sina`,
  },

  // 3m. The low-cache warning, partway through the week (app.ts scheduledLowCache, ENG-495/ENG-665).
  // {cache} is the person's cache share as a whole percent, truncated; {x} is how much faster than
  // the 95.5% plan mix their tokens burn, to 1 decimal. ENG-676: Sina's approved copy, the same
  // body as free_tip (LOW_CACHE_TIP_BODY): the guide first, their own number once, an offer to
  // help. No name, no checklist, no "planned cache rate", no plan name or price, so the same text
  // works on Free and any paid plan.
  c1_low_cache: {
    subject: "your tokens are going {x}x faster than they should",
    body: LOW_CACHE_TIP_BODY,
  },

  // 5b. dl.new: every Monday, to paying accounts only, once free tokens have ended (freeEndsAt)
  // and while weeklyResetEmail is on (app.ts scheduledPlanReset). {tokens} is the plan's weekly
  // budget ("~62M"), {plan} its name, {models} last week per model with the counted math,
  // {sessions} and {failovers} last week's counts.
  plan_reset: {
    subject: "Your {tokens} tokens reset.",
    body: `hey,

new week: your {plan} weekly budget is back to full.

last week:
{models}

counted tokens: cached input x {cachedpct}, fresh input x 100%, output x 100%.
sessions: {sessions}
failovers: {failovers} (requests a backup provider or model answered)

your usage: https://dl.new/usage
manage or cancel your plan: https://dl.new/billing

sina`,
  },

  // 5. Every Monday after the weekly allowance resets (user-email-send.ts weeklyResetEligible):
  // active free-allowance people who used dl in the last 28 days. {tokens} is their own weekly
  // allowance; {grows} adds WEEKLY_RESET_GROWS for anyone below the Full allowance.
  weekly_reset: {
    subject: "{tokens} tokens, reset.",
    body: `hey,

new week: you have {tokens} free tokens again.

{grows}to jump back in, open your terminal and type dl
- continue your last session: dl -c
- on windows: open ubuntu (wsl), not powershell, then type dl
- not installed anymore? curl -fsSL https://dl.new | sh

two small asks:
- star dl on github: https://github.com/directionally-local/autopilot
- send dl to one friend who codes: https://dl.new/r/{login}

sina`,
  },
};

/** weekly_reset's own paragraph for people below the Full allowance; {full} is Full's weekly tokens. */
export const WEEKLY_RESET_GROWS = "it grows as you use dl, up to {full} a week.";

/** The utm_campaign on a kind's links: a named one where the plan uses a name, else the kind. */
export const EMAIL_CAMPAIGNS: Partial<Record<UserEmailKind, string>> = { tips_d0: "d0-welcome" };

/** The utm_campaign one email kind's links carry. */
export function emailCampaign(kind: UserEmailKind): string {
  return EMAIL_CAMPAIGNS[kind] ?? kind;
}

/** A line that runs a command whose argument must survive the & unquoted's meaning: curl, or irm. */
const SHELL_COMMAND = /(^|\s)(curl|irm)\s/;

/** A dl.new link: not api.dl.new, not the stop link (another host). */
const DL_LINK = /https?:\/\/dl\.new(?=[/?#\s.,;:)!\]}]|$)[^\s]*/g;

/**
 * Adds `utm_source=email&utm_medium=email&utm_campaign=<campaign>` to every dl.new link in `text`,
 * so the site's funnel counts the click per email. A link that already has a utm_campaign keeps
 * it, and a link inside a shell command (curl, or PowerShell's irm on the install.ps1 line) is
 * wrapped in double quotes, so the & neither splits the command (bash) nor is pasted as an
 * error (PowerShell reads a bare & as call/reserved). The stop link (another host) and
 * api.dl.new are left alone.
 */
export function trackEmailLinks(text: string, kind: UserEmailKind): string {
  const campaign = emailCampaign(kind);
  return text
    .split("\n")
    .map((line) =>
      line.replace(DL_LINK, (url) => {
        // Trailing punctuation is not part of the link.
        const trailing = /[.,;:!]+$/.exec(url)?.[0] ?? "";
        const bare = trailing ? url.slice(0, -trailing.length) : url;
        const base = bare === "https://dl.new" || bare === "http://dl.new" ? `${bare}/` : bare;
        const tracked = /[?&]utm_campaign=/.test(base) ? base : `${base}${base.includes("?") ? "&" : "?"}utm_source=email&utm_medium=email&utm_campaign=${campaign}`;
        return `${SHELL_COMMAND.test(line) ? `"${tracked}"` : tracked}${trailing}`;
      }),
    )
    .join("\n");
}

/**
 * A token count as the weekly_reset email says it: 1000000 is "1M", 1200000 "1.2M", 50000000
 * "50M", 500000 "500K". Rounded down to one decimal, so it never shows more than the person has.
 */
export function shortTokens(tokens: number): string {
  return allowanceTokens(tokens);
}

/** tips_d0's plan: the Free plan, or one of the paid plans. */
export type TipsPlan = Plan | "free";

/** tips_d0's values (app.ts scheduledTips): its one plan line. */
export interface TipsEmailValues {
  /** The plan's weekly numbers, one line: see tipsPlanLine. */
  planline: string;
}

/**
 * tips_d0's plan line, the one that changes with the account's plan. A standard plan's line is
 * its allowances as dl.new/pricing writes them (plan-prices.ts planAllowanceText), with the
 * caching label; Kimi K3.1 follows as its own weekly allowance (ENG-310). Built from the live
 * settings so it never drifts from the plans, and a paid account never reads the Free line.
 */
export function tipsPlanLine(plan: TipsPlan, config: PlanSettingsConfig & { cachedTokenWeight: number; freePlanWeeklyRealTokens: number; freePlanExperimentRealTokens?: number }, now: number = Date.now(), freeArm?: "full" | "half" | null): string {
  // ENG-1146: a Free account in the experiment's "half" arm is told its 5M week, not the 10M default.
  if (plan === "free") return `your free plan has ${shortTokens(freeArm === "half" ? Math.min(config.freePlanWeeklyRealTokens, config.freePlanExperimentRealTokens ?? 5_000_000) : config.freePlanWeeklyRealTokens)} tokens of deepseek v4.1 flash a week (95.5% caching applied), and it resets every week.`;
  const limits = planLimits(plan, config, undefined, now);
  if (limits.length === 0) return `your ${plan} plan is active, and your weekly tokens reset every week.`;
  if (limits.length === 1) return `your ${plan} plan has ${approxTokens(limits[0]!.realTokens)} tokens of ${limits[0]!.name.toLowerCase()} a week (95.5% caching applied), and it resets every week.`;
  return `your ${plan} plan has ${planAllowanceText(plan, config, undefined, now)} ${CACHING_LABEL}, and it resets every week.`;
}

/** The renewal emails' values (renewal-emails.ts): the plan line and the day the plan moves to Free. */
export interface RenewalEmailValues {
  /** "your plus plan ($20/month)", or "your dl.new plan" when the price isn't one of ours. */
  planline: string;
  /** The day the plan moves to Free, day-first in PST like "27 dec" (renewal-emails.ts); "" where the email doesn't use it. */
  downgrade: string;
}

/** cancel_why's values (paid-web.ts): the one line naming the plan that was cancelled. */
export interface CancelWhyValues {
  /** "your plus plan ($20/month)", or "your dl.new plan" when the price isn't one of ours. */
  planline: string;
}

/** Experiment C1's values (c1.ts): the cache share and how much faster the tokens burn. */
export interface LowCacheValues {
  /** The week's cache share as a whole percent, truncated: "94". */
  cache: string;
  /** The burn multiple to 1 decimal: "1.2". */
  x: string;
}

/**
 * The plans dl.new/pricing labels differently from planName: PLANS' own names carry the prices
 * ("dl.new Ultra Fast $60") and planName says "Fast $60", while the pricing page calls those
 * cards Ultra Fast Plus, Max and Pro. fast20 reads "Fast": its price is printed beside the name
 * and "Ultra Fast $20 ($20/month)" would say it twice. Every other plan reads planName (Lite,
 * Starter, Plus, Max), so a plan added to the catalogue later needs no change here.
 */
const PRICING_LABELS: Partial<Record<PlanId, string>> = {
  fast20: "Fast",
  fast60: "Ultra Fast Plus",
  fast129: "Ultra Fast Max",
  fast500: "Ultra Fast Pro",
};

/**
 * cancel_why's plan line: the plan's name as dl.new/pricing labels it and its monthly price,
 * all lower case ("your plus plan ($20/month)"). An unknown price id never guesses: it is
 * "your dl.new plan", with no number.
 */
export function cancelPlanLine(plan: PlanId | undefined): string {
  if (plan === undefined) return "your dl.new plan";
  return `your ${(PRICING_LABELS[plan] ?? planName(plan)).toLowerCase()} plan ($${PLANS[plan].priceUsd}/month)`;
}

/** weekly_reset's own values: the person's weekly tokens, Full's, and their invite code. */
export interface WeeklyResetValues {
  tokens: number;
  fullTokens: number;
  login: string;
}

/**
 * plan_80's values (plan-prices.ts budgetWarning): the plan, the share of the one weekly budget
 * used (the percentage only, never a token count), and the plan's allowances as dl.new/pricing
 * writes them.
 */
export interface PlanWarningValues {
  plan: Plan;
  share: string;
  allowances: string;
}

/**
 * plan_cap's values (app.ts planRefusalResponse, ENG-366): the sentence naming what ran out (the
 * week's budget, or the model's own cap), the pack on sale and where to buy it, and the next
 * plan's line ("" on the top plan).
 */
export interface PlanCapValues {
  used: string;
  pack: string;
  checkoutUrl: string;
  upgrade: string;
}

/** welcome_paid's values (paid-web.ts welcomeValues). */
export interface PlanWelcomeValues {
  plan: string;
  limits: string;
  bonus: string;
  /** " Your first month was 50% off. It renews at $7/mo." after a launch-offer payment, else "". */
  promo: string;
}

/** The trial emails' values (paid-web.ts trialEmailValues): every placeholder they use, as text. */
export type TrialEmailValues = Partial<Record<"x" | "cache" | "plan" | "price" | "promo" | "tokens" | "ends" | "limits" | "share" | "used" | "left" | "reason" | "bonus" | "upgrade" | "realUsed" | "cachePct" | "tip" | "message", string>>;

/** plan_reset's values (plan-reset.ts planResetValues). */
export interface PlanResetValues {
  tokens: string;
  plan: string;
  models: string;
  cachedpct: string;
  sessions: string;
  failovers: string;
}

/** Under every email, after a blank line. */
export const FOOTER = "don't want these? {unsubscribeUrl}";

const DAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** "monday 10 nov", in UTC. */
export function resetsText(at: number): string {
  const date = new Date(at);
  return `${DAYS[date.getUTCDay()]} ${date.getUTCDate()} ${MONTHS[date.getUTCMonth()]}`;
}

/** "dl pro or a top up" in the trial emails, as said while Pro isn't offered (`proOffered` off). */
const PRO_OR_TOPUP = /dl pro or a top up/g;

/**
 * One email, placeholders filled in, footer added. `proOffered` false leaves dl pro out of it (top
 * ups stay). `weeklyReset` fills weekly_reset's {tokens}, {grows} and {login}.
 */
export function renderUserEmail(
  kind: UserEmailKind,
  values: { resets: string; unsubscribeUrl: string; proOffered?: boolean; weeklyReset?: WeeklyResetValues; planWarning?: PlanWarningValues; planCap?: PlanCapValues; planWelcome?: PlanWelcomeValues; planReset?: PlanResetValues; trial?: TrialEmailValues; tips?: TipsEmailValues; cancelWhy?: CancelWhyValues; lowCache?: LowCacheValues; renewal?: RenewalEmailValues },
): UserEmailCopy {
  const reset = values.weeklyReset;
  const named: Record<string, string> = {
    resets: values.resets,
    unsubscribeUrl: values.unsubscribeUrl,
    ...(reset
      ? {
          tokens: shortTokens(reset.tokens),
          grows: reset.tokens < reset.fullTokens ? `${WEEKLY_RESET_GROWS.replace("{full}", shortTokens(reset.fullTokens))}\n\n` : "",
          login: reset.login,
        }
      : {}),
    ...(values.planWarning ?? {}),
    ...(values.planCap ?? {}),
    ...(values.planWelcome ?? {}),
    ...(values.planReset ?? {}),
    ...(values.trial ?? {}),
    ...(values.tips ?? {}),
    ...(values.cancelWhy ?? {}),
    ...(values.lowCache ?? {}),
    ...(values.renewal ?? {}),
  };
  const fill = (text: string) => {
    const filled = text.replace(/\{(\w+)\}/g, (match, name: string) => named[name] ?? match);
    return values.proOffered === false ? filled.replace(PRO_OR_TOPUP, "a top up") : filled;
  };
  const copy = USER_EMAILS[kind];
  return { subject: fill(copy.subject), body: `${fill(copy.body)}\n\n${fill(FOOTER)}\n` };
}
