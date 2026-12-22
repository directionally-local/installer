/**
 * ENG-720: the live business dashboard's HTML (GET /live). Server-rendered, no client script,
 * no inline style attributes: one stylesheet with a per-response nonce (dashboardHeaders), the
 * dl.new brand tokens, light and dark following the device. Every dynamic string is escaped.
 */
import { escapeHtml } from "../../shared/src/html.js";
import { BRAND_ORIGIN, BRAND_TOKENS, PRODUCT_NAME } from "./pages.js";
import { shell } from "./dashboard-page.js";
import type { CampaignReadout } from "./campaign-readout.js";
import type { FoundUsReport } from "./found-us.js";
import type { LiveActivityPoint, LiveActivityStats, LiveBucket, LiveBurnBucket, LiveBurnStats, LiveCachePoint, LiveCacheStats, LiveCohortStats, LiveRange, LiveRangeBucket, LiveRangeStats, LiveReferrals, LiveTab } from "./live-stats.js";
import { modelById } from "./models.js";
import { DAY_MS } from "./week.js";
import type { AiReferralsData, MrrData, SiteFunnelData, Tile } from "./live-dashboard.js";

const SGT_OFFSET_MS = 8 * 3_600_000;
const SITE_DAYS = 28;

/** A timestamp as Sina reads it: `2026-12-17 09:55:12 SGT`. */
export function sgtTime(ms: number): string {
  const iso = new Date(ms + SGT_OFFSET_MS).toISOString();
  return `${iso.slice(0, 10)} ${iso.slice(11, 19)} SGT`;
}

/** Whole numbers with thousands separators. */
export function num(value: number): string {
  const negative = value < 0;
  const digits = String(Math.abs(Math.round(value)));
  return `${negative ? "−" : ""}${digits.replace(/\B(?=(\d{3})+(?!\d))/g, ",")}`;
}

/** Cents as USD: `$569.00`, `−$12.50`. */
export function usd(cents: number): string {
  const rounded = Math.round(cents);
  const negative = rounded < 0;
  const abs = Math.abs(rounded);
  return `${negative ? "−" : ""}$${num(Math.floor(abs / 100))}.${String(abs % 100).padStart(2, "0")}`;
}

/** `12.3%` of `part` over `whole`; `–` when the whole is zero or unknown. */
export function pct(part: number | undefined, whole: number | undefined): string {
  if (part === undefined || whole === undefined || !(whole > 0)) return "–";
  return `${((part / whole) * 100).toFixed(1)}%`;
}

const PROVIDER_LABELS: Readonly<Record<string, string>> = {
  openrelay: "Open Relay",
  deepinfra: "DeepInfra",
  relace: "Relace",
  inferact: "Inferact",
  luminal: "Luminal",
  fireworks: "Fireworks",
  openrouter: "OpenRouter",
  openai: "OpenAI",
  autoloops: "Autoloops",
};

/** A provider id as the dashboard shows it. */
export function providerLabel(id: string): string {
  return PROVIDER_LABELS[id] ?? id;
}

/** A model id as the dashboard shows it: its display name when known, else the id. */
export function modelLabel(id: string): string {
  return modelById(id)?.name ?? id;
}

const LIVE_STYLE = `${BRAND_TOKENS}
* { box-sizing: border-box; }
html { -webkit-text-size-adjust: 100%; }
body {
  margin: 0; min-height: 100vh; color: var(--ink); font: 14px/1.45 var(--body); -webkit-font-smoothing: antialiased;
  background-color: var(--bg);
  background-image: linear-gradient(var(--grid) 1px, transparent 1px), linear-gradient(90deg, var(--grid) 1px, transparent 1px);
  background-size: 40px 40px; background-position: center top;
  padding: 0 max(16px, env(safe-area-inset-right, 0px)) 48px max(16px, env(safe-area-inset-left, 0px));
}
.page { max-width: 64rem; margin: 0 auto; }
a { color: inherit; text-underline-offset: 3px; }
a:hover { color: var(--accent); }
button:focus-visible, a:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; border-radius: 4px; }
header.top { display: flex; flex-wrap: wrap; gap: 8px 16px; align-items: center; justify-content: space-between; padding: 16px 0 14px; border-bottom: 1px solid var(--line); }
.mark { display: inline-flex; align-items: center; gap: 10px; text-decoration: none; }
.mark img { width: 28px; height: 28px; border-radius: 7px; }
.mark span { font: 700 17px var(--display); letter-spacing: -.01em; }
.mark .tag { font: 500 11px var(--mono); letter-spacing: .06em; text-transform: uppercase; color: var(--muted); border: 1px solid var(--line); border-radius: 6px; padding: 2px 6px; background: var(--surface); }
.who { color: var(--muted); display: inline-flex; flex-wrap: wrap; gap: 4px 8px; align-items: center; }
.who strong { color: var(--ink); font-weight: 600; }
h1 { font: 700 26px/1.1 var(--display); letter-spacing: -.02em; margin: 18px 0 4px; }
h2 { font: 700 18px/1.2 var(--display); letter-spacing: -.01em; margin: 0; }
.lede { margin: 0 0 4px; color: var(--muted); }
.head { display: flex; flex-wrap: wrap; gap: 6px 12px; align-items: center; justify-content: space-between; margin: 0 0 10px; }
button { font: 500 12.5px var(--body); padding: 5px 12px; border-radius: 8px; border: 1px solid var(--line); background: var(--surface); color: var(--ink); cursor: pointer; }
button:hover { border-color: var(--ink); }
form { display: inline; margin: 0; }
.tiles { display: flex; flex-direction: column; }
.tiles > section { margin-top: 18px; background: var(--surface); border: 1px solid var(--line); border-radius: 14px; padding: 14px 16px; }
#tile-mrr { order: 1; } #tile-growth { order: 2; } #tile-paid { order: 3; } #tile-funnel { order: 4; } #tile-referrals { order: 5; } #tile-attribution { order: 6; } #tile-foundUs { order: 7; } #tile-siteFunnel { order: 8; } #tile-aiReferrals { order: 9; } #tile-activity { order: 1; } #tile-cohorts { order: 2; } #tile-burn { order: 1; } #tile-cache { order: 1; }
.badge { font: 600 10.5px var(--mono); text-transform: uppercase; letter-spacing: .05em; padding: 1px 6px; border-radius: 5px; border: 1px solid var(--line); color: var(--muted); }
.badge.warn { border-color: var(--accent); color: var(--accent); }
.figure { margin: 0 0 8px; display: flex; flex-wrap: wrap; gap: 4px 10px; align-items: baseline; }
.big { font: 700 30px/1.1 var(--mono); letter-spacing: -.02em; font-variant-numeric: tabular-nums; }
.muted { color: var(--muted); }
.meta { margin: 8px 0 0; color: var(--muted); font-size: 12.5px; }
.note { font-size: 12.5px; margin: 8px 0 0; color: var(--muted); }
.warn { margin: 8px 0 0; color: var(--accent); font-size: 12.5px; }
.error { margin: 0 0 8px; padding: 8px 10px; border: 1px solid var(--accent); border-radius: 8px; color: var(--accent); font-size: 12.5px; }
.err-text { color: var(--accent); font-family: var(--mono); font-size: 12px; }
.conv { display: block; font: 500 11px var(--mono); color: var(--muted); }
.fetched { margin: 10px 0 0; padding-top: 8px; border-top: 1px solid var(--line); color: var(--muted); font: 500 11px var(--mono); }
table { border-collapse: collapse; width: 100%; font-variant-numeric: tabular-nums; margin-top: 8px; }
th, td { padding: 5px 8px; border-bottom: 1px solid var(--line); text-align: right; white-space: nowrap; vertical-align: top; }
td { font-family: var(--mono); font-size: 12.5px; }
th { font: 600 11.5px var(--body); color: var(--muted); text-transform: uppercase; letter-spacing: .04em; }
th:first-child, td:first-child { text-align: left; padding-left: 0; }
td.l, th.l { text-align: left; }
tbody tr:last-child td { border-bottom: 0; }
table.kv { max-width: 28rem; }
tr.unknown td { color: var(--muted); }
tr.group td { border-top: 2px solid var(--line); font-weight: 700; }
table.funnel td.l { white-space: normal; }
code { font-family: var(--mono); }
nav.tabs { display: flex; flex-wrap: wrap; gap: 6px; margin: 14px 0 0; }
nav.tabs a.tab { display: inline-block; padding: 7px 12px; border: 1px solid var(--line); border-radius: 999px; background: var(--surface); text-decoration: none; font-weight: 600; }
nav.tabs a.tab:hover { border-color: var(--ink); }
nav.tabs a.tab[aria-current="page"] { background: var(--ink); color: var(--on-ink); border-color: var(--ink); }
.controls { display: flex; flex-wrap: wrap; gap: 8px 12px; align-items: center; margin: 12px 0 4px; }
.ranges { display: inline-flex; flex-wrap: wrap; gap: 6px; }
a.chip { display: inline-block; padding: 4px 10px; border-radius: 999px; border: 1px solid var(--line); background: var(--surface); text-decoration: none; font: 500 12.5px var(--body); }
a.chip:hover { border-color: var(--ink); }
a.chip.active, a.chip[aria-current="true"] { border-color: var(--ink); background: var(--ink); color: var(--on-ink); }
form.custom-range { display: inline-flex; flex-wrap: wrap; gap: 6px; align-items: center; }
.custom-range label { display: inline-flex; gap: 4px; align-items: center; color: var(--muted); font-size: 12.5px; }
input[type="date"] { font: 500 12.5px var(--mono); padding: 4px 6px; border: 1px solid var(--line); border-radius: 8px; background: var(--surface); color: var(--ink); min-width: 0; max-width: 100%; }
.range-readout { color: var(--muted); font: 500 12px var(--mono); }
.caption { margin: 4px 0 0; color: var(--muted); font-size: 12px; }
.chart { margin: 6px 0 0; }
.chart svg { display: block; width: 100%; max-width: 520px; height: auto; overflow: visible; }
.chart .bar { fill: var(--accent); }
.chart .grid { stroke: var(--line); stroke-width: 1; }
.chart .axis-text { fill: var(--muted); font: 500 11px var(--mono); }
.chart .peak-text { fill: var(--ink); font: 600 11px var(--mono); }
.chart .line { fill: none; stroke-width: 2; }
.chart .line-dau { stroke: var(--ink); }
.chart .line-wau { stroke: var(--accent); }
.chart .line-mau { stroke: var(--muted); }
.chart .line-avg { stroke: var(--accent); }
.chart .line-cache { stroke: var(--accent); }
.chart .seg-fresh { fill: var(--muted); }
.chart .seg-cached { fill: var(--accent); }
.chart .seg-output { fill: var(--ink); }
.chart .seg-0 { fill: var(--accent); }
.chart .seg-1 { fill: var(--ink); }
.chart .seg-2 { fill: var(--muted); }
.chart .seg-3 { fill: color-mix(in srgb, var(--muted) 70%, var(--surface)); }
.chart .seg-4 { fill: color-mix(in srgb, var(--accent) 55%, var(--ink)); }
.chart .seg-5 { fill: color-mix(in srgb, var(--accent) 55%, var(--muted)); }
.chart .seg-6 { fill: color-mix(in srgb, var(--ink) 55%, var(--muted)); }
.chart .seg-7 { fill: color-mix(in srgb, var(--line) 60%, var(--muted)); }
.legend { display: flex; flex-wrap: wrap; gap: 4px 14px; margin: 6px 0 0; padding: 0; list-style: none; font-size: 12.5px; color: var(--muted); }
.legend li { display: inline-flex; align-items: center; gap: 6px; }
.key { display: inline-block; width: 14px; height: 3px; border-radius: 2px; background: var(--muted); flex: none; }
.key-dau { background: var(--ink); }
.key-wau { background: var(--accent); }
.key-mau { background: var(--muted); }
.key-avg { background: var(--accent); }
.key.seg-fresh { background: var(--muted); }
.key.seg-cached { background: var(--accent); }
.key.seg-output { background: var(--ink); }
.key.seg-0 { background: var(--accent); }
.key.seg-1 { background: var(--ink); }
.key.seg-2 { background: var(--muted); }
.key.seg-3 { background: color-mix(in srgb, var(--muted) 70%, var(--surface)); }
.key.seg-4 { background: color-mix(in srgb, var(--accent) 55%, var(--ink)); }
.key.seg-5 { background: color-mix(in srgb, var(--accent) 55%, var(--muted)); }
.key.seg-6 { background: color-mix(in srgb, var(--ink) 55%, var(--muted)); }
.key.seg-7 { background: color-mix(in srgb, var(--line) 60%, var(--muted)); }
.stats { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; margin: 0 0 10px; }
.stat { border: 1px solid var(--line); border-radius: 10px; padding: 8px 10px; background: var(--bg); min-width: 0; }
.stat .label { display: block; font: 600 10.5px var(--mono); text-transform: uppercase; letter-spacing: .05em; color: var(--muted); }
.stat .value { display: block; font: 700 clamp(13px, 4.1vw, 22px)/1.15 var(--mono); letter-spacing: -.01em; font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
.stat .caption { display: block; margin-top: 2px; color: var(--muted); font-size: 11px; }
.heat { border-collapse: separate; border-spacing: 2px; width: auto; min-width: 100%; }
.heat th, .heat td { border-bottom: 0; padding: 5px 6px; }
.heat td.cell { text-align: center; font-family: var(--mono); font-size: 12px; border-radius: 5px; }
.heat .lv0 { background: var(--bg); color: var(--muted); }
.heat .lv1 { background: color-mix(in srgb, var(--accent) 10%, var(--surface)); }
.heat .lv2 { background: color-mix(in srgb, var(--accent) 25%, var(--surface)); }
.heat .lv3 { background: color-mix(in srgb, var(--accent) 45%, var(--surface)); }
.heat .lv4 { background: color-mix(in srgb, var(--accent) 65%, var(--surface)); }
.heat .na { color: var(--muted); }
.share { font-weight: 700; }
.share.lv0 { color: var(--muted); }
.share.lv1 { background: color-mix(in srgb, var(--accent) 8%, var(--surface)); }
.share.lv2 { background: color-mix(in srgb, var(--accent) 16%, var(--surface)); }
.share.lv3 { background: color-mix(in srgb, var(--accent) 26%, var(--surface)); }
.share.lv4 { background: color-mix(in srgb, var(--accent) 36%, var(--surface)); }
.share.na { color: var(--muted); }
.toggle { display: inline-flex; gap: 4px; }
.scroll { overflow-x: auto; -webkit-overflow-scrolling: touch; max-width: 100%; }
details.table-view { margin-top: 8px; }
details.table-view summary { cursor: pointer; color: var(--muted); font-size: 12.5px; }
@media (min-width: 560px) { .stats { grid-template-columns: repeat(4, minmax(0, 1fr)); } }
@media (max-width: 480px) { .custom-range { width: 100%; } .custom-range label { flex: 1 1 140px; } input[type="date"] { width: 100%; } }
`;

/** A refused or unavailable page (access, method): plain message, no numbers. */
export function renderLiveDenied(status: number, heading: string, message: string): Response {
  return shell(`${heading} · live · ${PRODUCT_NAME}`, `<main class="signin">\n<h1>${escapeHtml(heading)}</h1>\n<p>${escapeHtml(message)}</p>\n</main>`, status);
}

export const LIVE_TABS: ReadonlyArray<{ id: LiveTab; label: string }> = [
  { id: "acquisition", label: "Acquisition" },
  { id: "retention", label: "Retention" },
  { id: "monetization", label: "Monetization" },
  { id: "token-burn", label: "Token burn" },
  { id: "cache", label: "Cache" },
];

export const LIVE_RANGE_PRESETS: ReadonlyArray<{ id: "7d" | "28d" | "90d" | "all"; label: string }> = [
  { id: "7d", label: "7d" },
  { id: "28d", label: "28d" },
  { id: "90d", label: "90d" },
  { id: "all", label: "All" },
];

/** A /live link that keeps the current tab, range and bucket unless overridden. */
export function liveHref(
  state: { tab: LiveTab; range: LiveRange; bucket: LiveBucket },
  next: { tab?: LiveTab; preset?: "7d" | "28d" | "90d" | "all"; fromDay?: string; toDay?: string; bucket?: LiveBucket } = {},
): string {
  const params = new URLSearchParams();
  params.set("tab", next.tab ?? state.tab);
  if (next.preset) {
    params.set("range", next.preset);
  } else if (next.fromDay && next.toDay) {
    params.set("from", next.fromDay);
    params.set("to", next.toDay);
  } else if (state.range.preset === "custom") {
    params.set("from", state.range.fromDay);
    params.set("to", state.range.toDay);
  } else {
    params.set("range", state.range.preset);
  }
  if ((next.bucket ?? state.bucket) === "week") params.set("bucket", "week");
  return `?${params.toString()}`;
}

/** The page's opening: head, brand header, refresh button, tabs, range controls and the openings of the tiles. */
export function renderLiveHead(input: { email: string; now: number; styleNonce: string; tab: LiveTab; range: LiveRange; bucket: LiveBucket }): string {
  const state = { tab: input.tab, range: input.range, bucket: input.bucket };
  const refreshHidden = [
    `<input type="hidden" name="tab" value="${escapeHtml(input.tab)}">`,
    input.range.preset === "custom"
      ? `<input type="hidden" name="from" value="${escapeHtml(input.range.fromDay)}"><input type="hidden" name="to" value="${escapeHtml(input.range.toDay)}">`
      : `<input type="hidden" name="range" value="${escapeHtml(input.range.preset)}">`,
    input.bucket === "week" ? `<input type="hidden" name="bucket" value="week">` : "",
  ].join("");
  const tabs = LIVE_TABS.map((item) => {
    const active = item.id === input.tab;
    return `<a class="${active ? "tab active" : "tab"}" href="${escapeHtml(liveHref(state, { tab: item.id }))}"${active ? ` aria-current="page"` : ""}>${escapeHtml(item.label)}</a>`;
  }).join("");
  const ranges = LIVE_RANGE_PRESETS.map((preset) => {
    const active = input.range.preset === preset.id;
    return `<a class="${active ? "chip active" : "chip"}" href="${escapeHtml(liveHref(state, { preset: preset.id }))}"${active ? ` aria-current="true"` : ""}>${escapeHtml(preset.label)}</a>`;
  }).join("");
  const days = Math.round((input.range.toExclusiveMs - input.range.fromMs) / DAY_MS);
  const customHidden = [
    `<input type="hidden" name="tab" value="${escapeHtml(input.tab)}">`,
    input.bucket === "week" ? `<input type="hidden" name="bucket" value="week">` : "",
  ].join("");
  const warning = input.range.warning ? `<p class="warn" role="alert">${escapeHtml(input.range.warning)}</p>` : "";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Live business · ${escapeHtml(PRODUCT_NAME)}</title>
<style nonce="${input.styleNonce}">${LIVE_STYLE}</style>
</head>
<body>
<div class="page">
<header class="top">
<a class="mark" href="/live"><img src="${BRAND_ORIGIN}/logo-64.webp" alt="" width="28" height="28"><span>${escapeHtml(PRODUCT_NAME)}</span><span class="tag">live</span></a>
<span class="who">Signed in as <strong>${escapeHtml(input.email)}</strong></span>
<form method="get" action="/live">${refreshHidden}<button type="submit">Refresh</button></form>
</header>
<h1>Live business</h1>
<p class="lede">Every number is fetched fresh on this page load, in parallel; nothing is cached and nothing is read from a file. Page rendered ${escapeHtml(sgtTime(input.now))}.</p>
<nav class="tabs" aria-label="Dashboard tabs">${tabs}</nav>
<div class="controls">
<nav class="ranges" aria-label="Date range">${ranges}</nav>
<form method="get" action="/live" class="custom-range">${customHidden}<label>From <input type="date" name="from" value="${escapeHtml(input.range.fromDay)}"></label><label>To <input type="date" name="to" value="${escapeHtml(input.range.toDay)}"></label><button type="submit">Apply</button></form>
<span class="range-readout">${escapeHtml(input.range.fromDay)} to ${escapeHtml(input.range.toDay)} SGT · ${escapeHtml(num(days))} days</span>
</div>
${warning}
<p class="caption">Dates are SGT calendar days (inclusive). Chart buckets use UTC day / Mon–Sun UTC week (weeks start Mon 00:00 UTC, same as the weekly reset).</p>
<div class="tiles">
`;
}

export function renderLiveFoot(): string {
  return `</div>
</div>
</body>
</html>
`;
}

/** One tile section: title, badge, body and its fetched-at line. */
export function renderTileOpen(key: string, title: string, body: string, fetchedAt: number, badge = ""): string {
  return `<section id="tile-${escapeHtml(key)}">
<div class="head"><h2>${escapeHtml(title)}</h2>${badge}</div>
${body}
<footer class="fetched">fetched ${escapeHtml(sgtTime(fetchedAt))}</footer>
</section>
`;
}

function tileErrorHtml(result: { error: string }): string {
  return `<p class="error" role="alert">Source error: ${escapeHtml(result.error)}</p>`;
}

export function renderMrrTile(result: Tile<MrrData>): string {
  if (!result.ok) return renderTileOpen("mrr", "MRR", tileErrorHtml(result), result.fetchedAt, `<span class="badge">Stripe</span>`);
  const d = result.data;
  const badge = `<span class="badge">Stripe · active subscriptions</span>`;
  let body = `<p class="figure"><b class="big">${escapeHtml(usd(d.mrrCents))}</b> <span class="muted">USD · ${escapeHtml(num(d.renewingSubscriptions))} renewing of ${escapeHtml(num(d.activeSubscriptions))} active</span></p>`;
  body += `<p class="meta">active ${escapeHtml(num(d.activeSubscriptions))} · renewing ${escapeHtml(num(d.renewingSubscriptions))} · ending at next period boundary ${escapeHtml(num(d.endingSubscriptions))}</p>`;
  body += `<p class="note">Source: Stripe GET /v1/subscriptions?status=active on every page load. Active subscriptions at list price, monthly-normalised; subscriptions whose cancel date is their next billing date are left out, and a cancel date further out still counts (ENG-484). Discounts and coupons are not reflected.</p>`;
  return renderTileOpen("mrr", "MRR", body, result.fetchedAt, badge);
}

export function renderFunnelTile(visits: Tile<number>, stats: Tile<LiveRangeStats>, input: { range: LiveRange }): string {
  const { range } = input;
  const badge = `<span class="badge">${escapeHtml(range.fromDay)} to ${escapeHtml(range.toDay)} SGT</span>`;
  const steps: Array<{ label: string; value: number | undefined; failed: boolean; convOf?: string }> = [
    { label: "Site visits", value: visits.ok ? visits.data : undefined, failed: !visits.ok },
    { label: "Install reports (anonymous)", value: stats.ok ? stats.data.installs : undefined, failed: !stats.ok },
    { label: "Sign-ups", value: stats.ok ? stats.data.signUps : undefined, failed: !stats.ok },
    { label: "First request", value: stats.ok ? stats.data.firstRequests : undefined, failed: !stats.ok, convOf: "Sign-ups" },
    { label: "Paid", value: stats.ok ? stats.data.paid : undefined, failed: !stats.ok, convOf: "First request" },
  ];
  let body = "";
  if (!visits.ok) body += `<p class="error" role="alert">Site visits (Cloudflare GraphQL) error: ${escapeHtml(visits.error)}</p>`;
  if (!stats.ok) body += `<p class="error" role="alert">Funnel log error: ${escapeHtml(stats.error)}</p>`;
  body += `<div class="scroll"><table class="funnel"><thead><tr><th class="l">Step</th><th>Selected range</th></tr></thead><tbody>`;
  steps.forEach((step) => {
    const previous = step.convOf === undefined ? undefined : steps.find((candidate) => candidate.label === step.convOf);
    let cell: string;
    if (step.failed) {
      cell = `<td><span class="err-text">error</span></td>`;
    } else {
      const prevValue = previous && !previous.failed ? previous.value : undefined;
      const conv = previous === undefined ? "" : `<span class="conv">${escapeHtml(pct(step.value, prevValue))} of ${escapeHtml(previous.label.toLowerCase())}</span>`;
      cell = `<td><b>${escapeHtml(num(step.value ?? 0))}</b>${conv}</td>`;
    }
    body += `<tr><td class="l">${escapeHtml(step.label)}</td>${cell}</tr>`;
  });
  body += `</tbody></table></div>`;
  body += `<p class="meta">Site visits (Cloudflare GraphQL) fetched ${escapeHtml(sgtTime(visits.fetchedAt))} · funnel log fetched ${escapeHtml(sgtTime(stats.fetchedAt))}</p>`;
  body += `<p class="note">Site visits (Cloudflare page loads, bots excluded) and install reports (anonymous install-script reports) are not tied to accounts and not a prerequisite for sign-ups. Sign-ups, first request and paid count distinct accounts; blocked, internal and admin accounts excluded. Window: ${escapeHtml(range.fromDay)} to ${escapeHtml(range.toDay)} SGT.</p>`;
  return renderTileOpen("funnel", "Funnel", body, Math.max(visits.fetchedAt, stats.fetchedAt), badge);
}

export function renderReferralsTile(result: Tile<LiveReferrals>, input: { range: LiveRange }): string {
  const { range } = input;
  const badge = `<span class="badge">${escapeHtml(range.fromDay)} to ${escapeHtml(range.toDay)} SGT</span>`;
  if (!result.ok) return renderTileOpen("referrals", "Referrals", tileErrorHtml(result), result.fetchedAt, badge);
  const d = result.data;
  let body = `<p class="figure"><b class="big">${escapeHtml(num(d.signUps))}</b> <span class="muted">sign-ups from referral links · ${escapeHtml(num(d.paidSignUps))} became paid</span></p>`;
  const otherBlocked = d.outcomes.self + d.outcomes.unknownCode + d.outcomes.sameNetwork + d.outcomes.other;
  body += `<p class="meta">${escapeHtml(num(d.linksUsed))} invite links used · ${escapeHtml(num(otherBlocked))} not counted (self ${escapeHtml(num(d.outcomes.self))}, unknown code ${escapeHtml(num(d.outcomes.unknownCode))}, same network ${escapeHtml(num(d.outcomes.sameNetwork))}${d.outcomes.other ? `, other ${escapeHtml(num(d.outcomes.other))}` : ""})</p>`;
  if (d.codes.length === 0) {
    body += `<p class="muted">No referred sign-ups in the selected range.</p>`;
  } else {
    body +=
      `<div class="scroll"><table><thead><tr><th class="l">Referral code</th><th>Sign-ups</th><th>Paid</th></tr></thead><tbody>` +
      d.codes.map((row) => `<tr><td class="l"><code>${escapeHtml(row.code)}</code></td><td>${escapeHtml(num(row.signUps))}</td><td>${escapeHtml(num(row.paid))}</td></tr>`).join("") +
      `</tbody></table></div>`;
    if (d.moreCodes > 0) body += `<p class="note">+ ${escapeHtml(num(d.moreCodes))} more referral codes with sign-ups in the window.</p>`;
  }
  body += `<p class="note">Referral tables (referrals with outcome ok, people, payments), in the selected range. Paid = at least one real payment. Blocked, internal and admin accounts excluded.</p>`;
  return renderTileOpen("referrals", "Referrals", body, result.fetchedAt, badge);
}

export function renderAttributionTile(result: Tile<CampaignReadout>, input: { range: LiveRange }): string {
  const { range } = input;
  const badge = `<span class="badge">first touch · ${escapeHtml(range.fromDay)} to ${escapeHtml(range.toDay)} SGT</span>`;
  if (!result.ok) return renderTileOpen("attribution", "Attribution by source", tileErrorHtml(result), result.fetchedAt, badge);
  const d = result.data;
  const rows = d.rows.slice(0, 20);
  let body = `<p class="figure"><b class="big">${escapeHtml(num(d.totals.signUps))}</b> <span class="muted">sign-ups · ${escapeHtml(num(d.totals.paidSubs))} paid subs · ${escapeHtml(usd(Math.round(d.totals.mrrListUsd * 100)))} list MRR</span></p>`;
  if (rows.length === 0) {
    body += `<p class="muted">No campaigns with a visit, sign-up or paid subscription in the selected range.</p>`;
  } else {
    body +=
      `<div class="scroll"><table><thead><tr><th class="l">Source / campaign</th><th>Visits</th><th>Sign-ups</th><th>Paid subs</th><th>MRR (list)</th></tr></thead><tbody>` +
      rows
        .map(
          (row) =>
            `<tr><td class="l"><code>${escapeHtml(row.campaign)}</code></td><td>${escapeHtml(num(row.visits))}</td><td>${escapeHtml(num(row.signUpsFirstTouch))}</td><td>${escapeHtml(num(row.paidSubsFirstTouch))}</td><td>${escapeHtml(usd(Math.round(row.mrrListUsd * 100)))}</td></tr>`,
        )
        .join("") +
      `<tr class="unknown"><td class="l"><code>${escapeHtml(d.unknown.campaign)}</code> <span class="muted">(no campaign tag)</span></td><td>–</td><td>${escapeHtml(num(d.unknown.signUps))}</td><td>${escapeHtml(num(d.unknown.paidSubs))}</td><td>${escapeHtml(usd(Math.round(d.unknown.mrrListUsd * 100)))}</td></tr>` +
      `</tbody></table></div>`;
    if (d.rows.length > rows.length) body += `<p class="note">Showing the top ${rows.length} of ${escapeHtml(num(d.rows.length))} sources with activity.</p>`;
  }
  body += `<p class="note">First-touch source/campaign from the account's first touch (or the sign-up link's tags); paid subscriptions started in the window at list price. Blocked, internal and admin accounts excluded.</p>`;
  return renderTileOpen("attribution", "Attribution by source", body, result.fetchedAt, badge);
}

/** The sign-up question's answers as its page words them (dl.new/welcome), for the tile. */
const CHANNEL_LABELS: Readonly<Record<string, string>> = {
  x: "X / Twitter",
  reddit: "Reddit",
  hackernews: "Hacker News",
  producthunt: "Product Hunt",
  youtube: "YouTube",
  friend: "Friend or invite",
  community: "Discord or Slack",
  search: "Search",
  ai: "AI assistant",
  github: "GitHub",
  other: "Other",
};

export function renderFoundUsTile(result: Tile<FoundUsReport>, input: { range: LiveRange }): string {
  const { range } = input;
  const title = "How they found us";
  const badge = `<span class="badge">sign-ups with no tag · ${escapeHtml(range.fromDay)} to ${escapeHtml(range.toDay)} SGT</span>`;
  if (!result.ok) return renderTileOpen("foundUs", title, tileErrorHtml(result), result.fetchedAt, badge);
  const d = result.data;
  const { untagged, question } = d;
  const n = (value: number) => escapeHtml(num(value));
  const share = (value: number) => `${((100 * value) / untagged.signUps).toFixed(0)}%`;
  if (untagged.signUps === 0) {
    return renderTileOpen("foundUs", title, `<p class="muted">No sign-ups without a campaign tag in the selected range.</p>`, result.fetchedAt, badge);
  }
  const known = untagged.signUps - untagged.noClue;
  const step = (label: string, value: number, cls = "") => `<tr${cls}><td class="l">${label}</td><td>${n(value)}</td><td>${share(value)}</td></tr>`;
  let body =
    `<p class="figure"><b class="big">${share(known)}</b> <span class="muted">left a clue: ${n(known)} of ${n(untagged.signUps)} sign-ups with no tag (${n(d.signUps)} sign-ups in all)</span></p>` +
    `<div class="scroll"><table><thead><tr><th class="l">What we know</th><th>Sign-ups</th><th>Share</th></tr></thead><tbody>` +
    step("Only the site they came from", untagged.siteOnly) +
    step("Only their own answer", untagged.answerOnly) +
    step("Both", untagged.both) +
    step("Nothing", untagged.noClue, ` class="unknown"`) +
    `</tbody></table></div>`;
  if (d.channels.length > 0) {
    body +=
      `<div class="scroll"><table><thead><tr><th class="l">Channel</th><th>Came from</th><th>Said</th></tr></thead><tbody>` +
      d.channels.map((row) => `<tr><td class="l">${escapeHtml(CHANNEL_LABELS[row.channel] ?? row.channel)}</td><td>${n(row.cameFrom)}</td><td>${n(row.said)}</td></tr>`).join("") +
      `</tbody></table></div>`;
  }
  const sites = d.sites.slice(0, 10);
  if (sites.length > 0) {
    body += `<p class="meta">Top sites: ${sites.map((row) => `${escapeHtml(row.site)} ${n(row.signUps)}`).join(" · ")}${d.sites.length > sites.length ? ` · + ${n(d.sites.length - sites.length)} more` : ""}</p>`;
  }
  body += `<p class="meta">"How did you hear about dl?": ${n(question.answered)} answered · ${n(question.skipped)} skipped · ${n(question.noAnswer)} no answer${untagged.both > 0 ? ` · the two clues agree for ${n(d.agree)} of ${n(untagged.both)}` : ""}</p>`;
  body += `<p class="note">Came from = the referring site or source kept at sign-up, else with a try key they claimed. Said = their own answer. One person can be in both columns, so don't add them up. "No answer" includes people who were never asked. Blocked, internal and admin accounts excluded.</p>`;
  return renderTileOpen("foundUs", title, body, result.fetchedAt, badge);
}

export function renderSiteFunnelTile(result: Tile<SiteFunnelData>): string {
  const badge = `<span class="badge">directionallylocal.com · ${result.ok ? escapeHtml(String(result.data.days)) : SITE_DAYS} days</span>`;
  if (!result.ok) return renderTileOpen("siteFunnel", "Site funnel", tileErrorHtml(result), result.fetchedAt, badge);
  const d = result.data;
  let body = `<p class="figure"><b class="big">${escapeHtml(num(d.pageViews))}</b> <span class="muted">page views${d.from && d.to ? ` (${escapeHtml(d.from)} to ${escapeHtml(d.to)})` : ""}</span></p>`;
  if (d.byRef.length === 0) {
    body += `<p class="muted">No referring sources recorded.</p>`;
  } else {
    body +=
      `<div class="scroll"><table><thead><tr><th class="l">Referring source</th><th>Page views</th></tr></thead><tbody>` +
      d.byRef.map((row) => `<tr><td class="l">${escapeHtml(row.source)}</td><td>${escapeHtml(num(row.views))}</td></tr>`).join("") +
      `</tbody></table></div>`;
  }
  if (d.events.length > 0) body += `<p class="meta">${d.events.map((event) => `${escapeHtml(event.event)} ${escapeHtml(num(event.count))}`).join(" · ")}</p>`;
  body += `<p class="note">Source: GET /api/funnel on directionallylocal.com (first-party page events; the referring source is the referring host or utm_source). The site API takes a day count ending today, so this window is the last ${escapeHtml(num(d.days))} days ending today.</p>`;
  return renderTileOpen("siteFunnel", "Site funnel", body, result.fetchedAt, badge);
}

export function renderAiReferralsTile(result: Tile<AiReferralsData>): string {
  const badge = `<span class="badge">directionallylocal.com · ${result.ok ? escapeHtml(String(result.data.days)) : SITE_DAYS} days</span>`;
  if (!result.ok) return renderTileOpen("aiReferrals", "AI assistant referrals", tileErrorHtml(result), result.fetchedAt, badge);
  const d = result.data;
  let body = `<p class="figure"><b class="big">${escapeHtml(num(d.total))}</b> <span class="muted">visits from AI assistants${d.from && d.to ? ` (${escapeHtml(d.from)} to ${escapeHtml(d.to)})` : ""}</span></p>`;
  if (d.byAssistant.length === 0) {
    body += `<p class="muted">No AI-assistant referrals in the window.</p>`;
  } else {
    body +=
      `<div class="scroll"><table><thead><tr><th class="l">Assistant</th><th>Visits</th></tr></thead><tbody>` +
      d.byAssistant.map((row) => `<tr><td class="l">${escapeHtml(row.assistant)}</td><td>${escapeHtml(num(row.visits))}</td></tr>`).join("") +
      `</tbody></table></div>`;
  }
  body += `<p class="note">Source: GET /api/ai-referrals on directionallylocal.com (referrer host or utm_source mapped to an assistant). The site API takes a day count ending today, so this window is the last ${escapeHtml(num(d.days))} days ending today.</p>`;
  return renderTileOpen("aiReferrals", "AI assistant referrals", body, result.fetchedAt, badge);
}

function svgCoord(value: number): string {
  return String(Math.round(value * 100) / 100);
}

/** Inline SVG bar chart for a range's buckets: classes only, no inline style attributes. */
export function renderBarChart(input: { buckets: LiveRangeBucket[]; field: "signUps" | "paid"; label: string }): string {
  const { buckets, field, label } = input;
  const left = 26;
  const right = 6;
  const top = 18;
  const bottom = 20;
  const plotW = 360 - left - right;
  const plotH = 190 - top - bottom;
  const values = buckets.map((bucket) => bucket[field]);
  const max = Math.max(0, ...values);
  let niceMax = 1;
  if (max > 0) {
    const base = 10 ** Math.floor(Math.log10(max));
    niceMax = [1, 2, 2.5, 5, 10].map((m) => m * base).find((candidate) => candidate >= max) ?? 10 * base;
  }
  const n = buckets.length;
  const slot = n > 0 ? plotW / n : plotW;
  const barWidth = slot >= 4 ? Math.min(24, slot - 2) : Math.max(0.5, slot);
  const baseline = top + plotH;
  let svg = "";
  svg += `<line class="grid" x1="${left}" y1="${top}" x2="${left + plotW}" y2="${top}"></line>`;
  svg += `<line class="grid" x1="${left}" y1="${baseline}" x2="${left + plotW}" y2="${baseline}"></line>`;
  const niceLabel = Number.isInteger(niceMax) ? num(niceMax) : String(niceMax);
  svg += `<text class="axis-text" x="${left - 4}" y="${top + 3}" text-anchor="end">${escapeHtml(niceLabel)}</text>`;
  svg += `<text class="axis-text" x="${left - 4}" y="${baseline + 3}" text-anchor="end">0</text>`;
  const peakIndex = max > 0 ? values.indexOf(max) : -1;
  for (let i = 0; i < n; i += 1) {
    const value = values[i] ?? 0;
    if (value <= 0) continue;
    const x = left + i * slot + (slot - barWidth) / 2;
    const h = (value / niceMax) * plotH;
    const y = baseline - h;
    const r = Math.min(4, barWidth / 2, h);
    const x2 = x + barWidth;
    const d = `M ${svgCoord(x)} ${svgCoord(baseline)} L ${svgCoord(x)} ${svgCoord(y + r)} Q ${svgCoord(x)} ${svgCoord(y)} ${svgCoord(x + r)} ${svgCoord(y)} L ${svgCoord(x2 - r)} ${svgCoord(y)} Q ${svgCoord(x2)} ${svgCoord(y)} ${svgCoord(x2)} ${svgCoord(y + r)} L ${svgCoord(x2)} ${svgCoord(baseline)} Z`;
    svg += `<path class="bar" d="${d}"><title>${escapeHtml(buckets[i]!.day)}: ${escapeHtml(num(value))} ${escapeHtml(label)}</title></path>`;
  }
  if (peakIndex >= 0) {
    const peakValue = values[peakIndex] ?? 0;
    const barTop = baseline - (peakValue / niceMax) * plotH;
    const cx = left + peakIndex * slot + slot / 2;
    const px = Math.min(left + plotW, Math.max(left + 10, cx));
    const py = Math.max(10, barTop - 4);
    svg += `<text class="peak-text" x="${svgCoord(px)}" y="${svgCoord(py)}" text-anchor="middle">${escapeHtml(num(peakValue))}</text>`;
  }
  if (n > 0) {
    const tickCount = Math.min(6, n);
    const indices: number[] = [];
    for (let k = 0; k < tickCount; k += 1) {
      const index = tickCount === 1 ? 0 : Math.round((k * (n - 1)) / (tickCount - 1));
      if (!indices.includes(index)) indices.push(index);
    }
    for (const index of indices) {
      const bucket = buckets[index]!;
      const cx = left + index * slot + slot / 2;
      const tx = Math.min(left + plotW, Math.max(left, cx));
      svg += `<text class="axis-text" x="${svgCoord(tx)}" y="184" text-anchor="middle">${escapeHtml(bucket.day.slice(5))}</text>`;
    }
  }
  return `<figure class="chart"><svg viewBox="0 0 360 190" role="img" aria-label="${escapeHtml(label)}" preserveAspectRatio="xMidYMid meet">${svg}</svg></figure>`;
}

/** The chart's data as a collapsible table, for screen readers and copying. */
export function renderLiveTable(buckets: LiveRangeBucket[], field: "signUps" | "paid", bucket: LiveBucket): string {
  const dayHeader = bucket === "week" ? "Week starting (UTC)" : "UTC day";
  const fieldLabel = field === "signUps" ? "Sign-ups" : "Paid";
  const rows = buckets.map((row) => `<tr><td class="l">${escapeHtml(row.day)}</td><td>${escapeHtml(num(row[field]))}</td></tr>`).join("");
  return `<details class="table-view"><summary>Table view</summary><div class="scroll"><table><thead><tr><th class="l">${escapeHtml(dayHeader)}</th><th>${escapeHtml(fieldLabel)}</th></tr></thead><tbody>${rows}</tbody></table></div></details>`;
}

function bucketToggle(bucket: LiveBucket, dayHref: string, weekHref: string): string {
  const dayActive = bucket !== "week";
  return `<span class="toggle"><a class="${dayActive ? "chip active" : "chip"}" href="${escapeHtml(dayHref)}"${dayActive ? ` aria-current="true"` : ""}>Day</a> <a class="${dayActive ? "chip" : "chip active"}" href="${escapeHtml(weekHref)}"${dayActive ? "" : ` aria-current="true"`}>Week</a></span>`;
}

export function renderGrowthTile(stats: Tile<LiveRangeStats>, input: { range: LiveRange; bucket: LiveBucket; dayHref: string; weekHref: string }): string {
  const { range, bucket, dayHref, weekHref } = input;
  const badge = bucketToggle(bucket, dayHref, weekHref);
  if (!stats.ok) return renderTileOpen("growth", "Sign-up growth", tileErrorHtml(stats), stats.fetchedAt, badge);
  const d = stats.data;
  const days = Math.max(1, Math.round((range.toExclusiveMs - range.fromMs) / DAY_MS));
  const average = (d.signUps / days).toFixed(1);
  const label = bucket === "week" ? "Sign-ups per Mon–Sun UTC week" : "Sign-ups per UTC day";
  let body = `<p class="figure"><b class="big">${escapeHtml(num(d.signUps))}</b> <span class="muted">sign-ups · ${escapeHtml(average)} per day average</span></p>`;
  body += renderBarChart({ buckets: d.buckets, field: "signUps", label });
  body += renderLiveTable(d.buckets, "signUps", bucket);
  body += `<p class="note">Accounts created per bucket from the funnel log (account_created), distinct accounts. Blocked, internal and admin accounts excluded.</p>`;
  return renderTileOpen("growth", "Sign-up growth", body, stats.fetchedAt, badge);
}

export function renderPaidTile(stats: Tile<LiveRangeStats>, input: { range: LiveRange; bucket: LiveBucket; dayHref: string; weekHref: string }): string {
  const { range, bucket, dayHref, weekHref } = input;
  const badge = bucketToggle(bucket, dayHref, weekHref);
  if (!stats.ok) return renderTileOpen("paid", "Paid customers", tileErrorHtml(stats), stats.fetchedAt, badge);
  const d = stats.data;
  const days = Math.max(1, Math.round((range.toExclusiveMs - range.fromMs) / DAY_MS));
  const average = (d.paid / days).toFixed(1);
  const label = bucket === "week" ? "Paid accounts per Mon–Sun UTC week" : "Paid accounts per UTC day";
  let body = `<p class="figure"><b class="big">${escapeHtml(num(d.paid))}</b> <span class="muted">paid accounts in range · ${escapeHtml(average)} per day average</span></p>`;
  body += renderBarChart({ buckets: d.buckets, field: "paid", label });
  body += renderLiveTable(d.buckets, "paid", bucket);
  body += `<p class="note">Accounts with a paid event in the range from the funnel log, distinct accounts per bucket. Blocked, internal and admin accounts excluded.</p>`;
  return renderTileOpen("paid", "Paid customers", body, stats.fetchedAt, badge);
}

function activityChart(points: LiveActivityPoint[]): string {
  const left = 26;
  const right = 6;
  const top = 18;
  const bottom = 20;
  const plotW = 360 - left - right;
  const plotH = 190 - top - bottom;
  const baseline = top + plotH;
  const max = Math.max(0, ...points.map((point) => Math.max(point.dau, point.wau, point.mau)));
  let niceMax = 1;
  if (max > 0) {
    const base = 10 ** Math.floor(Math.log10(max));
    niceMax = [1, 2, 2.5, 5, 10].map((m) => m * base).find((candidate) => candidate >= max) ?? 10 * base;
  }
  const n = points.length;
  const xAt = (index: number) => (n <= 1 ? left + plotW / 2 : left + (index * plotW) / (n - 1));
  const yAt = (value: number) => baseline - (value / niceMax) * plotH;
  let svg = "";
  svg += `<line class="grid" x1="${left}" y1="${top}" x2="${left + plotW}" y2="${top}"></line>`;
  svg += `<line class="grid" x1="${left}" y1="${baseline}" x2="${left + plotW}" y2="${baseline}"></line>`;
  const niceLabel = Number.isInteger(niceMax) ? num(niceMax) : String(niceMax);
  svg += `<text class="axis-text" x="${left - 4}" y="${top + 3}" text-anchor="end">${escapeHtml(niceLabel)}</text>`;
  svg += `<text class="axis-text" x="${left - 4}" y="${baseline + 3}" text-anchor="end">0</text>`;
  const path = (field: "dau" | "wau" | "mau") =>
    points.map((point, index) => `${index === 0 ? "M" : "L"} ${svgCoord(xAt(index))} ${svgCoord(yAt(point[field]))}`).join(" ");
  svg += `<path class="line line-dau" d="${path("dau")}"></path>`;
  svg += `<path class="line line-wau" d="${path("wau")}"></path>`;
  svg += `<path class="line line-mau" d="${path("mau")}"></path>`;
  if (n > 0) {
    const tickCount = Math.min(6, n);
    const indices: number[] = [];
    for (let k = 0; k < tickCount; k += 1) {
      const index = tickCount === 1 ? 0 : Math.round((k * (n - 1)) / (tickCount - 1));
      if (!indices.includes(index)) indices.push(index);
    }
    for (const index of indices) {
      const tx = Math.min(left + plotW, Math.max(left, xAt(index)));
      svg += `<text class="axis-text" x="${svgCoord(tx)}" y="184" text-anchor="middle">${escapeHtml(points[index]!.day.slice(5))}</text>`;
    }
  }
  return `<figure class="chart"><svg viewBox="0 0 360 190" role="img" aria-label="Active users per UTC day: DAU, WAU and MAU" preserveAspectRatio="xMidYMid meet">${svg}</svg></figure>`;
}

function cohortAverageChart(weeks: number, averages: Array<number | null>): string {
  const left = 26;
  const right = 6;
  const top = 18;
  const bottom = 20;
  const plotW = 360 - left - right;
  const plotH = 190 - top - bottom;
  const baseline = top + plotH;
  const xAt = (index: number) => (weeks <= 1 ? left + plotW / 2 : left + (index * plotW) / (weeks - 1));
  const yAt = (value: number) => baseline - (value / 100) * plotH;
  let svg = "";
  for (const tick of [0, 50, 100]) {
    const y = yAt(tick);
    svg += `<line class="grid" x1="${left}" y1="${svgCoord(y)}" x2="${left + plotW}" y2="${svgCoord(y)}"></line>`;
    svg += `<text class="axis-text" x="${left - 4}" y="${svgCoord(y + 3)}" text-anchor="end">${tick}</text>`;
  }
  const segments: string[] = [];
  let penDown = false;
  for (let k = 0; k < weeks; k += 1) {
    const value = averages[k];
    if (value === null || value === undefined) {
      penDown = false;
      continue;
    }
    segments.push(`${penDown ? "L" : "M"} ${svgCoord(xAt(k))} ${svgCoord(yAt(value))}`);
    penDown = true;
  }
  svg += `<path class="line line-avg" d="${segments.join(" ")}"></path>`;
  if (weeks > 0) {
    const tickCount = Math.min(6, weeks);
    const indices: number[] = [];
    for (let k = 0; k < tickCount; k += 1) {
      const index = tickCount === 1 ? 0 : Math.round((k * (weeks - 1)) / (tickCount - 1));
      if (!indices.includes(index)) indices.push(index);
    }
    for (const index of indices) {
      const tx = Math.min(left + plotW, Math.max(left, xAt(index)));
      svg += `<text class="axis-text" x="${svgCoord(tx)}" y="184" text-anchor="middle">W${index}</text>`;
    }
  }
  return `<figure class="chart"><svg viewBox="0 0 360 190" role="img" aria-label="Average retention curve" preserveAspectRatio="xMidYMid meet">${svg}</svg></figure>`;
}

function formatRetention(value: number): string {
  return Number.isInteger(value) ? `${value}%` : `${value.toFixed(1)}%`;
}

function retentionLevel(value: number): number {
  if (value <= 0) return 0;
  if (value <= 25) return 1;
  if (value <= 50) return 2;
  if (value <= 75) return 3;
  return 4;
}

export function renderActivityTile(result: Tile<LiveActivityStats>, input: { range: LiveRange }): string {
  const { range } = input;
  const badge = `<span class="badge">${escapeHtml(range.fromDay)} to ${escapeHtml(range.toDay)} SGT</span>`;
  if (!result.ok) return renderTileOpen("activity", "Active users", tileErrorHtml(result), result.fetchedAt, badge);
  const d = result.data;
  const latest = d.points[d.points.length - 1];
  let body = "";
  if (latest) {
    body += `<div class="stats">`;
    body += `<div class="stat"><span class="label">Latest DAU</span><span class="value">${escapeHtml(num(latest.dau))}</span><span class="caption">${escapeHtml(latest.day)} UTC</span></div>`;
    body += `<div class="stat"><span class="label">Latest WAU</span><span class="value">${escapeHtml(num(latest.wau))}</span><span class="caption">${escapeHtml(latest.day)} UTC</span></div>`;
    body += `<div class="stat"><span class="label">Latest MAU</span><span class="value">${escapeHtml(num(latest.mau))}</span><span class="caption">${escapeHtml(latest.day)} UTC</span></div>`;
    body += `<div class="stat"><span class="label">DAU / MAU</span><span class="value">${escapeHtml(pct(latest.dau, latest.mau))}</span><span class="caption">${escapeHtml(latest.day)} UTC</span></div>`;
    body += `</div>`;
    body += activityChart(d.points);
    body += `<ul class="legend">`;
    body += `<li><span class="key key-dau"></span>DAU — active that day</li>`;
    body += `<li><span class="key key-wau"></span>WAU — active in the trailing 7 days including that day</li>`;
    body += `<li><span class="key key-mau"></span>MAU — active in the trailing 30 days including that day</li>`;
    body += `</ul>`;
    const rows = d.points
      .map((point) => `<tr><td class="l">${escapeHtml(point.day)}</td><td>${escapeHtml(num(point.dau))}</td><td>${escapeHtml(num(point.wau))}</td><td>${escapeHtml(num(point.mau))}</td></tr>`)
      .join("");
    body += `<details class="table-view"><summary>Table view</summary><div class="scroll"><table><thead><tr><th class="l">UTC day</th><th>DAU</th><th>WAU</th><th>MAU</th></tr></thead><tbody>${rows}</tbody></table></div></details>`;
  } else {
    body += `<p class="muted">No activity recorded yet.</p>`;
  }
  const firstUtcDay = new Date(Math.floor(range.fromMs / DAY_MS) * DAY_MS).toISOString().slice(0, 10);
  if (d.historyStart && d.historyStart > firstUtcDay) {
    body += `<p class="note">Activity history starts ${escapeHtml(d.historyStart)} (UTC); days before then have no data.</p>`;
  }
  body += `<p class="note">Source: person_daily; active day = at least 1 non-error request that UTC day; distinct accounts; blocked, internal and admin accounts excluded.</p>`;
  return renderTileOpen("activity", "Active users", body, result.fetchedAt, badge);
}

export function renderCohortsTile(result: Tile<LiveCohortStats>, input: { range: LiveRange }): string {
  const { range } = input;
  const badge = `<span class="badge">${escapeHtml(range.fromDay)} to ${escapeHtml(range.toDay)} SGT</span>`;
  if (!result.ok) return renderTileOpen("cohorts", "Cohort retention", tileErrorHtml(result), result.fetchedAt, badge);
  const d = result.data;
  let body = "";
  if (d.cohorts.length === 0) {
    body += `<p class="muted">No sign-ups in the selected range.</p>`;
  } else {
    const weekHeaders = Array.from({ length: d.weeks }, (_, k) => `<th>W${k}</th>`).join("");
    const rows = d.cohorts
      .map((cohort) => {
        const cells = Array.from({ length: d.weeks }, (_, k) => {
          const active = cohort.active[k];
          if (active === null || active === undefined) return `<td class="cell na">–</td>`;
          const value = cohort.retention[k] ?? (cohort.size > 0 ? Math.round((active / cohort.size) * 1000) / 10 : 0);
          const level = retentionLevel(value);
          return `<td class="cell lv${level}" title="${escapeHtml(`${active} of ${cohort.size}`)}">${escapeHtml(formatRetention(value))}</td>`;
        }).join("");
        return `<tr><td class="l">${escapeHtml(cohort.week)}</td><td>${escapeHtml(num(cohort.size))}</td>${cells}</tr>`;
      })
      .join("");
    body += `<div class="scroll"><table class="heat"><thead><tr><th class="l">Sign-up week (Mon UTC)</th><th>Size</th>${weekHeaders}</tr></thead><tbody>${rows}</tbody></table></div>`;
    const averages: Array<number | null> = [];
    const counted: number[] = [];
    for (let k = 0; k < d.weeks; k += 1) {
      let activeSum = 0;
      let sizeSum = 0;
      let cohortsCounted = 0;
      for (const cohort of d.cohorts) {
        const active = cohort.active[k];
        if (active === null || active === undefined) continue;
        activeSum += active;
        sizeSum += cohort.size;
        cohortsCounted += 1;
      }
      averages.push(sizeSum > 0 ? Math.round((activeSum / sizeSum) * 1000) / 10 : null);
      counted.push(cohortsCounted);
    }
    body += `<p class="caption">Average retention curve</p>`;
    body += cohortAverageChart(d.weeks, averages);
    const avgRows = averages
      .map((value, k) => `<tr><td class="l">W${k}</td><td>${value === null ? "–" : escapeHtml(`${value.toFixed(1)}%`)}</td><td>${escapeHtml(num(counted[k] ?? 0))}</td></tr>`)
      .join("");
    body += `<details class="table-view"><summary>Table view</summary><div class="scroll"><table><thead><tr><th class="l">Week</th><th>Average retention</th><th>Cohorts counted</th></tr></thead><tbody>${avgRows}</tbody></table></div></details>`;
  }
  body += `<p class="note">Weekly cohorts by sign-up week (people.admitted_at, Mon–Sun UTC); week 0 is the sign-up week. Retention = share of the cohort with at least 1 active day in that week since sign-up. Weeks not yet complete show –. Blocked, internal and admin accounts excluded.</p>`;
  return renderTileOpen("cohorts", "Cohort retention", body, result.fetchedAt, badge);
}

/** Compact y-axis label for large token counts: 1.2B, 150M, 2.5k. */
function compactAxis(value: number): string {
  if (value >= 1_000_000_000) return `${Math.round((value / 1_000_000_000) * 10) / 10}B`;
  if (value >= 1_000_000) return `${Math.round((value / 1_000_000) * 10) / 10}M`;
  if (value >= 1_000) return `${Math.round((value / 1_000) * 10) / 10}k`;
  return Number.isInteger(value) ? String(value) : String(Math.round(value * 100) / 100);
}

/** Inline SVG stacked bar chart: classes only, no inline style attributes. */
export function renderStackedChart(input: {
  buckets: Array<{ day: string; total: number }>;
  segments: Array<{ label: string; values: number[]; className: string }>;
  label: string;
}): string {
  const { buckets, segments, label } = input;
  const left = 26;
  const right = 6;
  const top = 18;
  const bottom = 20;
  const plotW = 360 - left - right;
  const plotH = 190 - top - bottom;
  const baseline = top + plotH;
  const totals = buckets.map((bucket) => bucket.total);
  const max = Math.max(0, ...totals);
  let niceMax = 1;
  if (max > 0) {
    const base = 10 ** Math.floor(Math.log10(max));
    niceMax = [1, 2, 2.5, 5, 10].map((m) => m * base).find((candidate) => candidate >= max) ?? 10 * base;
  }
  const n = buckets.length;
  const slot = n > 0 ? plotW / n : plotW;
  const barWidth = slot >= 4 ? Math.min(24, slot - 2) : Math.max(0.5, slot);
  let svg = "";
  svg += `<line class="grid" x1="${left}" y1="${top}" x2="${left + plotW}" y2="${top}"></line>`;
  svg += `<line class="grid" x1="${left}" y1="${baseline}" x2="${left + plotW}" y2="${baseline}"></line>`;
  const niceLabel = compactAxis(niceMax);
  svg += `<text class="axis-text" x="${left - 4}" y="${top + 3}" text-anchor="end">${escapeHtml(niceLabel)}</text>`;
  svg += `<text class="axis-text" x="${left - 4}" y="${baseline + 3}" text-anchor="end">0</text>`;
  for (let i = 0; i < n; i += 1) {
    const bucket = buckets[i]!;
    const x = left + i * slot + (slot - barWidth) / 2;
    const x2 = x + barWidth;
    let topIndex = -1;
    for (let s = segments.length - 1; s >= 0; s -= 1) {
      if ((segments[s]!.values[i] ?? 0) > 0) {
        topIndex = s;
        break;
      }
    }
    let cumulative = 0;
    for (let s = 0; s < segments.length; s += 1) {
      const segment = segments[s]!;
      const value = segment.values[i] ?? 0;
      if (value <= 0) continue;
      const h = (value / niceMax) * plotH;
      const bottomY = baseline - cumulative;
      const topY = bottomY - h;
      cumulative += h;
      const title = `<title>${escapeHtml(bucket.day)}: ${escapeHtml(segment.label)} ${escapeHtml(num(value))}</title>`;
      if (s === topIndex) {
        const r = Math.min(4, barWidth / 2, h);
        const d = `M ${svgCoord(x)} ${svgCoord(bottomY)} L ${svgCoord(x)} ${svgCoord(topY + r)} Q ${svgCoord(x)} ${svgCoord(topY)} ${svgCoord(x + r)} ${svgCoord(topY)} L ${svgCoord(x2 - r)} ${svgCoord(topY)} Q ${svgCoord(x2)} ${svgCoord(topY)} ${svgCoord(x2)} ${svgCoord(topY + r)} L ${svgCoord(x2)} ${svgCoord(bottomY)} Z`;
        svg += `<path class="seg ${escapeHtml(segment.className)}" d="${d}">${title}</path>`;
      } else {
        svg += `<rect class="seg ${escapeHtml(segment.className)}" x="${svgCoord(x)}" y="${svgCoord(topY)}" width="${svgCoord(barWidth)}" height="${svgCoord(h)}">${title}</rect>`;
      }
    }
  }
  const peakIndex = max > 0 ? totals.indexOf(max) : -1;
  if (peakIndex >= 0) {
    const peakValue = totals[peakIndex] ?? 0;
    const barTop = baseline - (peakValue / niceMax) * plotH;
    const cx = left + peakIndex * slot + slot / 2;
    const px = Math.min(left + plotW, Math.max(left + 10, cx));
    const py = Math.max(10, barTop - 4);
    svg += `<text class="peak-text" x="${svgCoord(px)}" y="${svgCoord(py)}" text-anchor="middle">${escapeHtml(num(peakValue))}</text>`;
  }
  if (n > 0) {
    const tickCount = Math.min(6, n);
    const indices: number[] = [];
    for (let k = 0; k < tickCount; k += 1) {
      const index = tickCount === 1 ? 0 : Math.round((k * (n - 1)) / (tickCount - 1));
      if (!indices.includes(index)) indices.push(index);
    }
    for (const index of indices) {
      const bucket = buckets[index]!;
      const cx = left + index * slot + slot / 2;
      const tx = Math.min(left + plotW, Math.max(left, cx));
      svg += `<text class="axis-text" x="${svgCoord(tx)}" y="184" text-anchor="middle">${escapeHtml(bucket.day.slice(5))}</text>`;
    }
  }
  return `<figure class="chart"><svg viewBox="0 0 360 190" role="img" aria-label="${escapeHtml(label)}" preserveAspectRatio="xMidYMid meet">${svg}</svg></figure>`;
}

function sharePct(share: number | null): string {
  return share === null ? "–" : `${(share * 100).toFixed(1)}%`;
}

function cacheLevel(share: number | null): number {
  if (share === null || share <= 0) return 0;
  if (share <= 0.25) return 1;
  if (share <= 0.5) return 2;
  if (share <= 0.75) return 3;
  return 4;
}

function cacheShareChart(points: LiveCachePoint[], label: string): string {
  const left = 26;
  const right = 6;
  const top = 18;
  const bottom = 20;
  const plotW = 360 - left - right;
  const plotH = 190 - top - bottom;
  const baseline = top + plotH;
  const n = points.length;
  const xAt = (index: number) => (n <= 1 ? left + plotW / 2 : left + (index * plotW) / (n - 1));
  const yAt = (value: number) => baseline - (value / 100) * plotH;
  let svg = "";
  for (const tick of [0, 50, 100]) {
    const y = yAt(tick);
    svg += `<line class="grid" x1="${left}" y1="${svgCoord(y)}" x2="${left + plotW}" y2="${svgCoord(y)}"></line>`;
    svg += `<text class="axis-text" x="${left - 4}" y="${svgCoord(y + 3)}" text-anchor="end">${tick}</text>`;
  }
  const segments: string[] = [];
  let penDown = false;
  for (let k = 0; k < n; k += 1) {
    const share = points[k]!.cacheShare;
    if (share === null) {
      penDown = false;
      continue;
    }
    segments.push(`${penDown ? "L" : "M"} ${svgCoord(xAt(k))} ${svgCoord(yAt(share * 100))}`);
    penDown = true;
  }
  svg += `<path class="line line-cache" d="${segments.join(" ")}"></path>`;
  if (n > 0) {
    const tickCount = Math.min(6, n);
    const indices: number[] = [];
    for (let k = 0; k < tickCount; k += 1) {
      const index = tickCount === 1 ? 0 : Math.round((k * (n - 1)) / (tickCount - 1));
      if (!indices.includes(index)) indices.push(index);
    }
    for (const index of indices) {
      const tx = Math.min(left + plotW, Math.max(left, xAt(index)));
      svg += `<text class="axis-text" x="${svgCoord(tx)}" y="184" text-anchor="middle">${escapeHtml(points[index]!.day.slice(5))}</text>`;
    }
  }
  return `<figure class="chart"><svg viewBox="0 0 360 190" role="img" aria-label="${escapeHtml(label)}" preserveAspectRatio="xMidYMid meet">${svg}</svg></figure>`;
}

function groupSegments(
  groups: Array<{ key: string; totalTokens: number; series: number[] }>,
  labelOf: (key: string) => string,
): Array<{ label: string; values: number[]; className: string; total: number }> {
  if (groups.length <= 8) {
    return groups.map((group, index) => ({
      label: labelOf(group.key),
      values: group.series,
      className: `seg-${index}`,
      total: group.totalTokens,
    }));
  }
  const top = groups.slice(0, 7);
  const rest = groups.slice(7);
  const otherValues = new Array<number>(groups[0]?.series.length ?? 0).fill(0);
  let otherTotal = 0;
  for (const group of rest) {
    otherTotal += group.totalTokens;
    for (let i = 0; i < otherValues.length; i += 1) {
      otherValues[i] = (otherValues[i] ?? 0) + (group.series[i] ?? 0);
    }
  }
  return [
    ...top.map((group, index) => ({ label: labelOf(group.key), values: group.series, className: `seg-${index}`, total: group.totalTokens })),
    { label: "Other", values: otherValues, className: "seg-7", total: otherTotal },
  ];
}

function burnTable(buckets: LiveBurnBucket[], bucket: LiveBucket): string {
  const dayHeader = bucket === "week" ? "Week starting (UTC)" : "UTC day";
  const rows = buckets
    .map(
      (row) =>
        `<tr><td class="l">${escapeHtml(row.day)}</td><td>${escapeHtml(num(row.freshTokens))}</td><td>${escapeHtml(num(row.cachedTokens))}</td><td>${escapeHtml(num(row.completionTokens))}</td><td>${escapeHtml(num(row.totalTokens))}</td><td>${escapeHtml(num(row.requests))}</td></tr>`,
    )
    .join("");
  return `<details class="table-view"><summary>Table view</summary><div class="scroll"><table><thead><tr><th class="l">${escapeHtml(dayHeader)}</th><th>Fresh input</th><th>Cached input</th><th>Output</th><th>Real tokens</th><th>Requests</th></tr></thead><tbody>${rows}</tbody></table></div></details>`;
}

function burnGroupTable(
  header: string,
  rows: Array<{ label: string; requests: number; totalTokens: number; freshTokens: number; cachedTokens: number; completionTokens: number }>,
  totalTokens: number,
): string {
  const body = rows
    .map(
      (row) =>
        `<tr><td class="l">${escapeHtml(row.label)}</td><td>${escapeHtml(num(row.requests))}</td><td>${escapeHtml(num(row.totalTokens))}</td><td>${escapeHtml(num(row.freshTokens))}</td><td>${escapeHtml(num(row.cachedTokens))}</td><td>${escapeHtml(num(row.completionTokens))}</td><td>${escapeHtml(pct(row.totalTokens, totalTokens))}</td></tr>`,
    )
    .join("");
  return `<div class="scroll"><table><thead><tr><th class="l">${escapeHtml(header)}</th><th>Requests</th><th>Real tokens</th><th>Fresh</th><th>Cached</th><th>Output</th><th>Share</th></tr></thead><tbody>${body}</tbody></table></div>`;
}

function cacheTrendTable(buckets: LiveCachePoint[], bucket: LiveBucket): string {
  const dayHeader = bucket === "week" ? "Week starting (UTC)" : "UTC day";
  const rows = buckets
    .map(
      (row) =>
        `<tr><td class="l">${escapeHtml(row.day)}</td><td>${escapeHtml(sharePct(row.cacheShare))}</td><td>${escapeHtml(num(row.promptTokens))}</td><td>${escapeHtml(num(row.cachedTokens))}</td><td>${escapeHtml(num(row.freshTokens))}</td></tr>`,
    )
    .join("");
  return `<details class="table-view"><summary>Table view</summary><div class="scroll"><table><thead><tr><th class="l">${escapeHtml(dayHeader)}</th><th>Cache hit share</th><th>Prompt</th><th>Cached</th><th>Fresh</th></tr></thead><tbody>${rows}</tbody></table></div></details>`;
}

function cacheVolumeTable(buckets: LiveCachePoint[], bucket: LiveBucket): string {
  const dayHeader = bucket === "week" ? "Week starting (UTC)" : "UTC day";
  const rows = buckets
    .map(
      (row) =>
        `<tr><td class="l">${escapeHtml(row.day)}</td><td>${escapeHtml(num(row.cachedTokens))}</td><td>${escapeHtml(num(row.freshTokens))}</td><td>${escapeHtml(num(row.promptTokens))}</td></tr>`,
    )
    .join("");
  return `<details class="table-view"><summary>Table view</summary><div class="scroll"><table><thead><tr><th class="l">${escapeHtml(dayHeader)}</th><th>Cached input</th><th>Fresh input</th><th>Prompt tokens</th></tr></thead><tbody>${rows}</tbody></table></div></details>`;
}

function cacheGroupTable(
  header: string,
  rows: Array<{ label: string; cacheShare: number | null; promptTokens: number; cachedTokens: number; freshTokens: number; completionTokens: number }>,
): string {
  const body = rows
    .map((row) => {
      const shareCell =
        row.cacheShare === null
          ? `<td class="share na">–</td>`
          : `<td class="share lv${cacheLevel(row.cacheShare)}">${escapeHtml(sharePct(row.cacheShare))}</td>`;
      return `<tr><td class="l">${escapeHtml(row.label)}</td>${shareCell}<td>${escapeHtml(num(row.promptTokens))}</td><td>${escapeHtml(num(row.cachedTokens))}</td><td>${escapeHtml(num(row.freshTokens))}</td><td>${escapeHtml(num(row.completionTokens))}</td></tr>`;
    })
    .join("");
  return `<div class="scroll"><table><thead><tr><th class="l">${escapeHtml(header)}</th><th>Cache hit share</th><th>Prompt</th><th>Cached</th><th>Fresh</th><th>Output</th></tr></thead><tbody>${body}</tbody></table></div>`;
}

export function renderBurnTile(result: Tile<LiveBurnStats>, input: { range: LiveRange; bucket: LiveBucket; dayHref: string; weekHref: string }): string {
  const { range, bucket, dayHref, weekHref } = input;
  const badge = `<span class="badge">${escapeHtml(range.fromDay)} to ${escapeHtml(range.toDay)} SGT</span> ${bucketToggle(bucket, dayHref, weekHref)}`;
  if (!result.ok) return renderTileOpen("burn", "Token burn", tileErrorHtml(result), result.fetchedAt, badge);
  const d = result.data;
  const t = d.totals;
  let body = `<div class="stats">`;
  body += `<div class="stat"><span class="label">Real tokens</span><span class="value">${escapeHtml(num(t.totalTokens))}</span><span class="caption">prompt + completion</span></div>`;
  body += `<div class="stat"><span class="label">Fresh input</span><span class="value">${escapeHtml(num(t.freshTokens))}</span><span class="caption">prompt − cached</span></div>`;
  body += `<div class="stat"><span class="label">Cached input</span><span class="value">${escapeHtml(num(t.cachedTokens))}</span><span class="caption">cached prompt tokens</span></div>`;
  body += `<div class="stat"><span class="label">Output</span><span class="value">${escapeHtml(num(t.completionTokens))}</span><span class="caption">completion tokens</span></div>`;
  body += `</div>`;
  body += `<p class="meta">${escapeHtml(num(t.requests))} requests in range</p>`;
  const firstUtcDay = new Date(Math.floor(range.fromMs / DAY_MS) * DAY_MS).toISOString().slice(0, 10);
  if (d.historyStart && d.historyStart > firstUtcDay) {
    body += `<p class="note">Per-account token data starts ${escapeHtml(d.historyStart)} (UTC); earlier days have no data.</p>`;
  }
  const empty = t.totalTokens === 0 && t.requests === 0 && d.byModel.length === 0 && d.byProvider.length === 0;
  if (empty) {
    body += `<p class="muted">No token data in the selected range.</p>`;
  } else {
    const bucketLabel = bucket === "week" ? "Mon–Sun UTC week" : "UTC day";
    const chartBuckets = d.buckets.map((b) => ({ day: b.day, total: b.totalTokens }));
    body += `<p class="caption">Tokens over time</p>`;
    body += renderStackedChart({
      buckets: chartBuckets,
      segments: [
        { label: "Fresh input", values: d.buckets.map((b) => b.freshTokens), className: "seg-fresh" },
        { label: "Cached input", values: d.buckets.map((b) => b.cachedTokens), className: "seg-cached" },
        { label: "Output", values: d.buckets.map((b) => b.completionTokens), className: "seg-output" },
      ],
      label: `Real tokens per ${bucketLabel} by kind`,
    });
    body += `<ul class="legend">`;
    body += `<li><span class="key seg-fresh"></span>Fresh input</li>`;
    body += `<li><span class="key seg-cached"></span>Cached input</li>`;
    body += `<li><span class="key seg-output"></span>Output</li>`;
    body += `</ul>`;
    body += burnTable(d.buckets, bucket);

    const modelSegments = groupSegments(d.byModel, modelLabel);
    body += `<p class="caption">By model</p>`;
    body += renderStackedChart({
      buckets: chartBuckets,
      segments: modelSegments.map(({ label, values, className }) => ({ label, values, className })),
      label: `Real tokens per ${bucketLabel} by model`,
    });
    body += `<ul class="legend">`;
    for (const segment of modelSegments) {
      body += `<li><span class="key ${escapeHtml(segment.className)}"></span>${escapeHtml(segment.label)} — ${escapeHtml(num(segment.total))} real tokens</li>`;
    }
    body += `</ul>`;
    if (d.byModel.length > 0) {
      body += burnGroupTable(
        "Model",
        d.byModel.map((g) => ({ label: modelLabel(g.key), ...g })),
        t.totalTokens,
      );
    }

    const providerSegments = groupSegments(d.byProvider, providerLabel);
    body += `<p class="caption">By provider</p>`;
    body += renderStackedChart({
      buckets: chartBuckets,
      segments: providerSegments.map(({ label, values, className }) => ({ label, values, className })),
      label: `Real tokens per ${bucketLabel} by provider`,
    });
    body += `<ul class="legend">`;
    for (const segment of providerSegments) {
      body += `<li><span class="key ${escapeHtml(segment.className)}"></span>${escapeHtml(segment.label)} — ${escapeHtml(num(segment.total))} real tokens</li>`;
    }
    body += `</ul>`;
    if (d.byProvider.length > 0) {
      body += burnGroupTable(
        "Provider",
        d.byProvider.map((g) => ({ label: providerLabel(g.key), ...g })),
        t.totalTokens,
      );
    }
  }
  body += `<p class="note">Real tokens = prompt + completion tokens (cached input counted at full 1x, as on /pricing). Source: per-account daily rollup of every request by served model and provider. Blocked, internal and admin accounts excluded.</p>`;
  return renderTileOpen("burn", "Token burn", body, result.fetchedAt, badge);
}

export function renderCacheTile(result: Tile<LiveCacheStats>, input: { range: LiveRange; bucket: LiveBucket; dayHref: string; weekHref: string }): string {
  const { range, bucket, dayHref, weekHref } = input;
  const badge = `<span class="badge">${escapeHtml(range.fromDay)} to ${escapeHtml(range.toDay)} SGT</span> ${bucketToggle(bucket, dayHref, weekHref)}`;
  if (!result.ok) return renderTileOpen("cache", "Cache", tileErrorHtml(result), result.fetchedAt, badge);
  const d = result.data;
  const t = d.totals;
  let body = `<div class="stats">`;
  body += `<div class="stat"><span class="label">Cache hit share</span><span class="value">${escapeHtml(sharePct(t.cacheShare))}</span><span class="caption">cached ÷ prompt</span></div>`;
  body += `<div class="stat"><span class="label">Cached tokens</span><span class="value">${escapeHtml(num(t.cachedTokens))}</span><span class="caption">cached prompt tokens</span></div>`;
  body += `<div class="stat"><span class="label">Fresh tokens</span><span class="value">${escapeHtml(num(t.freshTokens))}</span><span class="caption">prompt − cached</span></div>`;
  body += `<div class="stat"><span class="label">Prompt tokens</span><span class="value">${escapeHtml(num(t.promptTokens))}</span><span class="caption">prompt tokens</span></div>`;
  body += `</div>`;
  const firstUtcDay = new Date(Math.floor(range.fromMs / DAY_MS) * DAY_MS).toISOString().slice(0, 10);
  if (d.historyStart && d.historyStart > firstUtcDay) {
    body += `<p class="note">Per-account token data starts ${escapeHtml(d.historyStart)} (UTC); earlier days have no data.</p>`;
  }
  const empty = d.buckets.length === 0 && d.byModel.length === 0 && d.byProvider.length === 0;
  if (empty) {
    body += `<p class="muted">No cache data in the selected range.</p>`;
  } else {
    const bucketLabel = bucket === "week" ? "Mon–Sun UTC week" : "UTC day";
    body += `<p class="caption">Cache hit share over time</p>`;
    body += cacheShareChart(d.buckets, `Cache hit share per ${bucketLabel}`);
    body += cacheTrendTable(d.buckets, bucket);

    body += `<p class="caption">Cached vs fresh input</p>`;
    body += renderStackedChart({
      buckets: d.buckets.map((b) => ({ day: b.day, total: b.promptTokens })),
      segments: [
        { label: "Cached input", values: d.buckets.map((b) => b.cachedTokens), className: "seg-cached" },
        { label: "Fresh input", values: d.buckets.map((b) => b.freshTokens), className: "seg-fresh" },
      ],
      label: `Prompt tokens per ${bucketLabel}: cached vs fresh`,
    });
    body += `<ul class="legend">`;
    body += `<li><span class="key seg-cached"></span>Cached input</li>`;
    body += `<li><span class="key seg-fresh"></span>Fresh input</li>`;
    body += `</ul>`;
    body += cacheVolumeTable(d.buckets, bucket);

    body += `<p class="caption">By model</p>`;
    if (d.byModel.length > 0) {
      body += cacheGroupTable(
        "Model",
        d.byModel.map((g) => ({ label: modelLabel(g.key), ...g })),
      );
    }
    body += `<p class="caption">By provider</p>`;
    if (d.byProvider.length > 0) {
      body += cacheGroupTable(
        "Provider",
        d.byProvider.map((g) => ({ label: providerLabel(g.key), ...g })),
      );
    }
  }
  body += `<p class="note">Cache hit share = cached prompt tokens ÷ prompt tokens. Same exclusions as Token burn; per-account data starts at the earliest rollup day.</p>`;
  return renderTileOpen("cache", "Cache", body, result.fetchedAt, badge);
}
