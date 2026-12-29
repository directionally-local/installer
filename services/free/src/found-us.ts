/**
 * How sign-ups found dl, beyond campaign tags.
 *
 * The campaign readout (campaign-readout.ts) counts every sign-up without a `utm_campaign` as
 * unknown. Most of those still left a clue, and this report counts the two dl already stores:
 *
 *   - Where they came from: the referring site or `utm_source` kept with the sign-up
 *     (`people.first_touch`, `people.signup_source`), else the one dl kept when a try key they
 *     later claimed was made (`try_keys`).
 *   - What they said: the optional "How did you hear about dl?" answer (`people.heard_from`,
 *     ENG-697).
 *
 * The two are counted side by side and never merged: someone can hear about dl in a video and
 * then arrive from a search. Neither is proof; an untagged visit with no referrer says nothing.
 *
 * `GET /admin/found-us?from=&to=` and the "How they found us" tile on /live read it. Counts, site
 * names and the fixed answers only: no login, id, email or free-text answer ever leaves here.
 */
import { campaignOf, readoutExclusion, readoutWindow, touchCampaign, UNKNOWN_CAMPAIGN, type ReadoutInput, type ReadoutSql } from "./campaign-readout.js";
import { json } from "./errors.js";
import { isoDay } from "./week.js";
import type { Ctx } from "./app.js";
import { directory } from "./directory-rpc.js";

/** The answers of the sign-up question (paid-web.ts HEARD_FROM), without "skipped". */
const ANSWERS = new Set(["x", "reddit", "hackernews", "producthunt", "youtube", "friend", "community", "search", "ai", "github", "other"]);

/** Names (bare utm_source values) and hosts per answer; a host also covers its subdomains. */
const CHANNELS: ReadonlyArray<readonly [channel: string, names: readonly string[], hosts: readonly string[]]> = [
  // AI first: gemini.google.com and copilot.microsoft.com are assistants, not searches.
  ["ai", ["chatgpt", "claude", "perplexity", "gemini", "copilot"], ["chatgpt.com", "chat.openai.com", "claude.ai", "perplexity.ai", "gemini.google.com", "copilot.microsoft.com", "grok.com", "chat.deepseek.com"]],
  ["x", ["x", "twitter"], ["x.com", "twitter.com", "t.co", "com.twitter.android"]],
  ["reddit", ["reddit"], ["reddit.com", "redd.it", "com.reddit.frontpage"]],
  ["hackernews", ["hackernews", "hn"], ["news.ycombinator.com", "hn.algolia.com"]],
  ["producthunt", ["producthunt"], ["producthunt.com"]],
  ["youtube", ["youtube"], ["youtube.com", "youtu.be"]],
  ["community", ["discord", "slack"], ["discord.com", "discord.gg", "discordapp.com", "slack.com"]],
  ["friend", ["invite"], []],
  ["github", ["github"], ["github.com", "github.io"]],
  ["search", ["google", "bing", "duckduckgo"], ["bing.com", "duckduckgo.com", "search.brave.com", "ecosia.org", "kagi.com", "search.yahoo.com", "yandex.ru", "yandex.com", "baidu.com", "com.google.android.googlequicksearchbox"]],
];

/** Google's search is on one host per country (google.com, google.com.sg); mail or docs is not search. */
const GOOGLE_SEARCH = /^(www\.)?google\.[a-z]{2,3}(\.[a-z]{2})?$/;

/** Values that say nothing about where someone came from: placeholders and the install pages. */
const NO_CLUE = new Set(["", "direct", "link", "unknown", "home", "continue"]);
/** Our own pages, and the sign-in and payment pages a sign-up passes through. */
const OWN_HOSTS = ["dl.new", "directionallylocal.com", "accounts.google.com", "stripe.com"];

const onHost = (value: string, host: string) => value === host || value.endsWith(`.${host}`);

/** A stored source as a clue: lowercased without "www.", or undefined when it says nothing. */
export function clueOf(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const value = raw.trim().toLowerCase().replace(/^www\./, "");
  return NO_CLUE.has(value) || OWN_HOSTS.some((host) => onHost(value, host)) ? undefined : value;
}

/** The sign-up question's answer a clue corresponds to; "other" when it's some other site. */
export function channelOf(clue: string): string {
  for (const [channel, names, hosts] of CHANNELS) {
    if (names.includes(clue) || hosts.some((host) => onHost(clue, host))) return channel;
  }
  return GOOGLE_SEARCH.test(clue) ? "search" : "other";
}

export interface FoundUsReport {
  signUps: number;
  /** Sign-ups whose first touch carried a campaign tag. */
  tagged: number;
  /** The rest, each counted once in `siteOnly`, `answerOnly`, `both` or `noClue`. */
  untagged: { signUps: number; siteOnly: number; answerOnly: number; both: number; noClue: number };
  /** The question, over the untagged sign-ups. `noAnswer`: not asked, or left without answering. */
  question: { answered: number; skipped: number; noAnswer: number };
  /** Of the untagged sign-ups with both clues, how many point at the same channel. */
  agree: number;
  /** Untagged sign-ups per channel by each clue, most first. Never add the two columns up. */
  channels: Array<{ channel: string; cameFrom: number; said: number }>;
  /** The sites and sources behind `cameFrom`, most first. */
  sites: Array<{ site: string; channel: string; signUps: number }>;
}

interface PersonClues {
  github_id: number;
  login: string | null;
  status: string;
  first_touch: string | null;
  signup_source: string | null;
  heard_from: string | null;
}

/** The first clue among a touch's own fields: the referring site, else its source. */
function touchClue(raw: string | null): string | undefined {
  if (raw === null) return undefined;
  try {
    const touch = JSON.parse(raw) as { ref?: unknown; source?: unknown } | null;
    return clueOf(touch?.ref) ?? clueOf(touch?.source);
  } catch {
    return undefined;
  }
}

/** Counts the clues of every sign-up admitted in [from, to). Pure over the database: no writes. */
export function foundUsReport(sql: ReadoutSql, input: ReadoutInput): FoundUsReport {
  const { from, to } = input;
  const excluded = readoutExclusion(sql, input);
  // The earliest try key wins: it is the closest to how they first arrived.
  const tryClues = new Map<number, string>();
  for (const key of sql
    .exec<{ account: number; referrer: string | null; utm_source: string | null }>(
      `SELECT claimed_by AS account, referrer, utm_source FROM try_keys
        WHERE claimed_by IN (SELECT github_id FROM people WHERE admitted_at >= ? AND admitted_at < ?)
        ORDER BY created_at`,
      from,
      to,
    )
    .toArray()) {
    const clue = clueOf(key.referrer) ?? clueOf(key.utm_source);
    if (clue !== undefined && !tryClues.has(key.account)) tryClues.set(key.account, clue);
  }

  const report: FoundUsReport = {
    signUps: 0,
    tagged: 0,
    untagged: { signUps: 0, siteOnly: 0, answerOnly: 0, both: 0, noClue: 0 },
    question: { answered: 0, skipped: 0, noAnswer: 0 },
    agree: 0,
    channels: [],
    sites: [],
  };
  const channels = new Map<string, { channel: string; cameFrom: number; said: number }>();
  const channelRow = (channel: string) => {
    const row = channels.get(channel) ?? { channel, cameFrom: 0, said: 0 };
    channels.set(channel, row);
    return row;
  };
  const sites = new Map<string, number>();

  for (const person of sql
    .exec<PersonClues>("SELECT github_id, login, status, first_touch, signup_source, heard_from FROM people WHERE admitted_at >= ? AND admitted_at < ?", from, to)
    .toArray()) {
    if (excluded(person)) continue;
    report.signUps++;
    // The same rule as the campaign readout, so `untagged.signUps` is its unknown row.
    if (campaignOf(touchCampaign(person.first_touch)) !== UNKNOWN_CAMPAIGN) {
      report.tagged++;
      continue;
    }
    report.untagged.signUps++;

    const site = touchClue(person.first_touch) ?? clueOf(person.signup_source) ?? tryClues.get(person.github_id);
    const said = person.heard_from !== null && ANSWERS.has(person.heard_from) ? person.heard_from : undefined;
    if (said !== undefined) report.question.answered++;
    else if (person.heard_from === "skipped") report.question.skipped++;
    else report.question.noAnswer++;

    if (site !== undefined) {
      channelRow(channelOf(site)).cameFrom++;
      sites.set(site, (sites.get(site) ?? 0) + 1);
    }
    if (said !== undefined) channelRow(said).said++;
    if (site !== undefined && said !== undefined) {
      report.untagged.both++;
      if (channelOf(site) === said) report.agree++;
    } else if (site !== undefined) report.untagged.siteOnly++;
    else if (said !== undefined) report.untagged.answerOnly++;
    else report.untagged.noClue++;
  }

  report.channels = [...channels.values()].sort(
    (a, b) => Math.max(b.cameFrom, b.said) - Math.max(a.cameFrom, a.said) || b.cameFrom + b.said - a.cameFrom - a.said || a.channel.localeCompare(b.channel),
  );
  report.sites = [...sites.entries()]
    .map(([site, signUps]) => ({ site, channel: channelOf(site), signUps }))
    .sort((a, b) => b.signUps - a.signUps || a.site.localeCompare(b.site));
  return report;
}

/** GET /admin/found-us?from=&to= (the last 7 days by default). The caller is an admin already. */
export async function adminFoundUs(c: Ctx): Promise<Response> {
  const window = readoutWindow(c, 7);
  if (window instanceof Response) return window;
  const report = await directory(c).foundUs({ ...window, adminIds: [...c.config.adminGithubIds] });
  return json({ from: isoDay(window.from), to: isoDay(window.to), ...report, generatedAt: new Date(c.now()).toISOString() });
}
