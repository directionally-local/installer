/**
 * ENG-720: the live business dashboard's HTML (GET /live). Server-rendered, no client script,
 * no inline style attributes: one stylesheet with a per-response nonce (dashboardHeaders), the
 * dl.new brand tokens, light and dark following the device. Every dynamic string is escaped.
 */
import { escapeHtml } from "../../shared/src/html.js";
import { BRAND_ORIGIN, BRAND_TOKENS, PRODUCT_NAME } from "./pages.js";
import { shell } from "./dashboard-page.js";
import type { CampaignReadout } from "./campaign-readout.js";
import type { LiveFunnelStats, LiveReferrals } from "./live-stats.js";
import type { AiReferralsData, MrrData, SiteFunnelData, Tile, VisitCounts } from "./live-dashboard.js";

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
#tile-mrr { order: 1; } #tile-funnel { order: 2; } #tile-referrals { order: 3; } #tile-attribution { order: 4; } #tile-siteFunnel { order: 5; } #tile-aiReferrals { order: 6; }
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
`;

/** A refused or unavailable page (access, method): plain message, no numbers. */
export function renderLiveDenied(status: number, heading: string, message: string): Response {
  return shell(`${heading} · live · ${PRODUCT_NAME}`, `<main class="signin">\n<h1>${escapeHtml(heading)}</h1>\n<p>${escapeHtml(message)}</p>\n</main>`, status);
}

/** The page's opening: head, brand header, refresh button and the openings of the tiles. */
export function renderLiveHead(input: { email: string; now: number; styleNonce: string }): string {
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
<form method="get" action="/live"><button type="submit">Refresh</button></form>
</header>
<h1>Live business</h1>
<p class="lede">Every number is fetched fresh on this page load, in parallel; nothing is cached and nothing is read from a file. Page rendered ${escapeHtml(sgtTime(input.now))}.</p>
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

export function renderFunnelTile(visits: Tile<VisitCounts>, funnel: Tile<LiveFunnelStats>): string {
  const windows = [
    { key: "today" as const, label: "Today (UTC)" },
    { key: "last7d" as const, label: "Last 7 days" },
    { key: "last28d" as const, label: "Last 28 days" },
  ];
  const steps: Array<{ label: string; values: Array<number | undefined>; failed: boolean }> = [
    { label: "Site visits", values: windows.map((w) => (visits.ok ? visits.data[w.key] : undefined)), failed: !visits.ok },
    { label: "Installs", values: windows.map((w) => (funnel.ok ? funnel.data[w.key].installs : undefined)), failed: !funnel.ok },
    { label: "Sign-ups", values: windows.map((w) => (funnel.ok ? funnel.data[w.key].signUps : undefined)), failed: !funnel.ok },
    { label: "First request", values: windows.map((w) => (funnel.ok ? funnel.data[w.key].firstRequests : undefined)), failed: !funnel.ok },
    { label: "Paid", values: windows.map((w) => (funnel.ok ? funnel.data[w.key].paid : undefined)), failed: !funnel.ok },
  ];
  let body = "";
  if (!visits.ok) body += `<p class="error" role="alert">Site visits (Cloudflare GraphQL) error: ${escapeHtml(visits.error)}</p>`;
  if (!funnel.ok) body += `<p class="error" role="alert">Funnel log error: ${escapeHtml(funnel.error)}</p>`;
  body += `<table><thead><tr><th class="l">Step</th>${windows.map((w) => `<th>${escapeHtml(w.label)}</th>`).join("")}</tr></thead><tbody>`;
  steps.forEach((step, index) => {
    const previous = index === 0 ? undefined : steps[index - 1];
    const cells = windows.map((w, wi) => {
      if (step.failed) return `<td><span class="err-text">error</span></td>`;
      const value = step.values[wi];
      const prevValue = previous && !previous.failed ? previous.values[wi] : undefined;
      const conv = previous === undefined ? "" : `<span class="conv">${escapeHtml(pct(value, prevValue))} of ${escapeHtml(previous.label.toLowerCase())}</span>`;
      return `<td><b>${escapeHtml(num(value ?? 0))}</b>${conv}</td>`;
    });
    body += `<tr><td class="l">${escapeHtml(step.label)}</td>${cells.join("")}</tr>`;
  });
  body += `</tbody></table>`;
  body += `<p class="meta">Site visits (Cloudflare GraphQL) fetched ${escapeHtml(sgtTime(visits.fetchedAt))} · funnel log fetched ${escapeHtml(sgtTime(funnel.fetchedAt))}</p>`;
  body += `<p class="note">Site visits: Cloudflare zone logs for dl.new (real-browser HTML page loads, bots excluded). Service steps: the funnel log (installs = install reports, other steps = distinct accounts); blocked, internal and admin accounts excluded.</p>`;
  return renderTileOpen("funnel", "Funnel", body, Math.max(visits.fetchedAt, funnel.fetchedAt), `<span class="badge">today · 7 days · 28 days</span>`);
}

export function renderReferralsTile(result: Tile<LiveReferrals>): string {
  const badge = `<span class="badge">last 28 days</span>`;
  if (!result.ok) return renderTileOpen("referrals", "Referrals", tileErrorHtml(result), result.fetchedAt, badge);
  const d = result.data;
  let body = `<p class="figure"><b class="big">${escapeHtml(num(d.signUps))}</b> <span class="muted">sign-ups from referral links · ${escapeHtml(num(d.paidSignUps))} became paid</span></p>`;
  const otherBlocked = d.outcomes.self + d.outcomes.unknownCode + d.outcomes.sameNetwork + d.outcomes.other;
  body += `<p class="meta">${escapeHtml(num(d.linksUsed))} invite links used · ${escapeHtml(num(otherBlocked))} not counted (self ${escapeHtml(num(d.outcomes.self))}, unknown code ${escapeHtml(num(d.outcomes.unknownCode))}, same network ${escapeHtml(num(d.outcomes.sameNetwork))}${d.outcomes.other ? `, other ${escapeHtml(num(d.outcomes.other))}` : ""})</p>`;
  if (d.codes.length === 0) {
    body += `<p class="muted">No referred sign-ups in the last 28 days.</p>`;
  } else {
    body +=
      `<table><thead><tr><th class="l">Referral code</th><th>Sign-ups</th><th>Paid</th></tr></thead><tbody>` +
      d.codes.map((row) => `<tr><td class="l"><code>${escapeHtml(row.code)}</code></td><td>${escapeHtml(num(row.signUps))}</td><td>${escapeHtml(num(row.paid))}</td></tr>`).join("") +
      `</tbody></table>`;
    if (d.moreCodes > 0) body += `<p class="note">+ ${escapeHtml(num(d.moreCodes))} more referral codes with sign-ups in the window.</p>`;
  }
  body += `<p class="note">Referral tables (referrals with outcome ok, people, payments), last 28 days. Paid = at least one real payment. Blocked, internal and admin accounts excluded.</p>`;
  return renderTileOpen("referrals", "Referrals", body, result.fetchedAt, badge);
}

export function renderAttributionTile(result: Tile<CampaignReadout>): string {
  const badge = `<span class="badge">first touch · last 28 days</span>`;
  if (!result.ok) return renderTileOpen("attribution", "Attribution by source", tileErrorHtml(result), result.fetchedAt, badge);
  const d = result.data;
  const rows = d.rows.slice(0, 20);
  let body = `<p class="figure"><b class="big">${escapeHtml(num(d.totals.signUps))}</b> <span class="muted">sign-ups · ${escapeHtml(num(d.totals.paidSubs))} paid subs · ${escapeHtml(usd(Math.round(d.totals.mrrListUsd * 100)))} list MRR</span></p>`;
  if (rows.length === 0) {
    body += `<p class="muted">No campaigns with a visit, sign-up or paid subscription in the last 28 days.</p>`;
  } else {
    body +=
      `<table><thead><tr><th class="l">Source / campaign</th><th>Visits</th><th>Sign-ups</th><th>Paid subs</th><th>MRR (list)</th></tr></thead><tbody>` +
      rows
        .map(
          (row) =>
            `<tr><td class="l"><code>${escapeHtml(row.campaign)}</code></td><td>${escapeHtml(num(row.visits))}</td><td>${escapeHtml(num(row.signUpsFirstTouch))}</td><td>${escapeHtml(num(row.paidSubsFirstTouch))}</td><td>${escapeHtml(usd(Math.round(row.mrrListUsd * 100)))}</td></tr>`,
        )
        .join("") +
      `<tr class="unknown"><td class="l"><code>${escapeHtml(d.unknown.campaign)}</code> <span class="muted">(no campaign tag)</span></td><td>–</td><td>${escapeHtml(num(d.unknown.signUps))}</td><td>${escapeHtml(num(d.unknown.paidSubs))}</td><td>${escapeHtml(usd(Math.round(d.unknown.mrrListUsd * 100)))}</td></tr>` +
      `</tbody></table>`;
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
      `<table><thead><tr><th class="l">Referring source</th><th>Page views</th></tr></thead><tbody>` +
      d.byRef.map((row) => `<tr><td class="l">${escapeHtml(row.source)}</td><td>${escapeHtml(num(row.views))}</td></tr>`).join("") +
      `</tbody></table>`;
  }
  if (d.events.length > 0) body += `<p class="meta">${d.events.map((event) => `${escapeHtml(event.event)} ${escapeHtml(num(event.count))}`).join(" · ")}</p>`;
  body += `<p class="note">Source: GET /api/funnel on directionallylocal.com (first-party page events; the referring source is the referring host or utm_source).</p>`;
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
      `<table><thead><tr><th class="l">Assistant</th><th>Visits</th></tr></thead><tbody>` +
      d.byAssistant.map((row) => `<tr><td class="l">${escapeHtml(row.assistant)}</td><td>${escapeHtml(num(row.visits))}</td></tr>`).join("") +
      `</tbody></table>`;
  }
  body += `<p class="note">Source: GET /api/ai-referrals on directionallylocal.com (referrer host or utm_source mapped to an assistant).</p>`;
  return renderTileOpen("aiReferrals", "AI assistant referrals", body, result.fetchedAt, badge);
}
