/**
 * ENG-720: the live business dashboard's HTML (GET /live). Server-rendered, no client script,
 * no inline style attributes: one stylesheet with a per-response nonce (dashboardHeaders), the
 * dl.new brand tokens, light and dark following the device. Every dynamic string is escaped.
 */
import { escapeHtml } from "../../shared/src/html.js";
import { BRAND_ORIGIN, BRAND_TOKENS, PRODUCT_NAME } from "./pages.js";
import { shell } from "./dashboard-page.js";
import type { CampaignReadout } from "./campaign-readout.js";
import type { LiveBucket, LiveRange, LiveRangeBucket, LiveRangeStats, LiveReferrals, LiveTab } from "./live-stats.js";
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
#tile-mrr { order: 1; } #tile-growth { order: 2; } #tile-paid { order: 3; } #tile-funnel { order: 4; } #tile-referrals { order: 5; } #tile-attribution { order: 6; } #tile-siteFunnel { order: 7; } #tile-aiReferrals { order: 8; } #tile-stub { order: 1; }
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
.toggle { display: inline-flex; gap: 4px; }
.scroll { overflow-x: auto; -webkit-overflow-scrolling: touch; max-width: 100%; }
details.table-view { margin-top: 8px; }
details.table-view summary { cursor: pointer; color: var(--muted); font-size: 12.5px; }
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
  const steps: Array<{ label: string; value: number | undefined; failed: boolean }> = [
    { label: "Site visits", value: visits.ok ? visits.data : undefined, failed: !visits.ok },
    { label: "Installs", value: stats.ok ? stats.data.installs : undefined, failed: !stats.ok },
    { label: "Sign-ups", value: stats.ok ? stats.data.signUps : undefined, failed: !stats.ok },
    { label: "First request", value: stats.ok ? stats.data.firstRequests : undefined, failed: !stats.ok },
    { label: "Paid", value: stats.ok ? stats.data.paid : undefined, failed: !stats.ok },
  ];
  let body = "";
  if (!visits.ok) body += `<p class="error" role="alert">Site visits (Cloudflare GraphQL) error: ${escapeHtml(visits.error)}</p>`;
  if (!stats.ok) body += `<p class="error" role="alert">Funnel log error: ${escapeHtml(stats.error)}</p>`;
  body += `<div class="scroll"><table><thead><tr><th class="l">Step</th><th>Selected range</th></tr></thead><tbody>`;
  steps.forEach((step, index) => {
    const previous = index === 0 ? undefined : steps[index - 1];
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
  body += `<p class="note">Site visits: Cloudflare zone logs for dl.new (real-browser HTML page loads, bots excluded). Service steps: the funnel log (installs = install reports, other steps = distinct accounts); blocked, internal and admin accounts excluded. Window: ${escapeHtml(range.fromDay)} to ${escapeHtml(range.toDay)} SGT.</p>`;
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

export function renderStubTile(tab: "retention" | "token-burn" | "cache", _now: number): string {
  const copy = {
    retention: { title: "Retention", text: "Coming in the next slice: DAU/WAU/MAU graph and weekly cohort retention (ENG-738)." },
    "token-burn": { title: "Token burn", text: "Coming in the next slice: token burn by model and provider, with a daily per-account rollup (ENG-739)." },
    cache: { title: "Cache", text: "Coming in the next slice: a dedicated cache tab (ENG-739)." },
  }[tab];
  return `<section id="tile-stub">
<div class="head"><h2>${escapeHtml(copy.title)}</h2><span class="badge">coming in the next slice</span></div>
<p class="muted">${escapeHtml(copy.text)}</p>
</section>
`;
}
