import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { normalizeReferral } from "./referral.js";

/**
 * Where an install started (ENG-963), sent as the `source` of dl's first try-key request.
 *
 * dl.new's install command exports the page's first-touch campaign as DL_UTM_SOURCE,
 * DL_UTM_MEDIUM, DL_UTM_CAMPAIGN, DL_UTM_CONTENT and DL_REFERRER before running the install
 * script. The script keeps those (with DL_INSTALL_VIA and an invite link's DL_REFERRAL) in
 * ~/.config/directionallylocal/pending-source, because dl is usually started in a later terminal,
 * and dl reads the environment (which wins) and that file when it asks for a try key.
 *
 * Every value is re-validated here: lowercase UTM tags, a bare lowercased referring host, one of
 * the install pages (home, invite, continue) and a GitHub login. Explicit UTM values win; without
 * them the install page is the source, and an invite link's code is the campaign (utmSource
 * "invite", utmMedium "referral", utmCampaign <code>). Nothing here ever fails a run.
 */

type Env = Record<string, string | undefined>;

/** The optional source fields beyond dlVersion and os. */
export interface TrySourceFields {
  utmSource?: string;
  utmMedium?: string;
  utmCampaign?: string;
  utmContent?: string;
  referrer?: string;
  /** ENG-988: the first-party visitor id (dl_vid) the install command carried. */
  visitorId?: string;
}

const TAG = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const HOST = /^[a-z0-9]([a-z0-9.-]{0,98}[a-z0-9])?$/;
/** ENG-988: the first-party visitor id (dl_vid): 8 to 64 letters, digits, "-" or "_", starting alnum. */
const VISITOR = /^[A-Za-z0-9][A-Za-z0-9_-]{7,63}$/;
const VIA = new Set(["home", "invite", "continue"]);
/** pending-source keys (what the install script writes) and the environment names dl also reads. */
const FILE_KEYS: Readonly<Record<string, string>> = {
  utm_source: "DL_UTM_SOURCE",
  utm_medium: "DL_UTM_MEDIUM",
  utm_campaign: "DL_UTM_CAMPAIGN",
  utm_content: "DL_UTM_CONTENT",
  referrer: "DL_REFERRER",
  via: "DL_INSTALL_VIA",
  referral: "DL_REFERRAL",
  visitor_id: "DL_VISITOR_ID",
};

/** The kept first-touch file the install script writes: next to dl's config. */
export function pendingSourcePath(env: Env = process.env): string {
  const configHome = env.XDG_CONFIG_HOME?.trim() || join(env.HOME || homedir(), ".config");
  return join(configHome, "directionallylocal", "pending-source");
}

function tagValue(raw: string | undefined): string | undefined {
  const value = raw?.trim().toLowerCase();
  return value && TAG.test(value) ? value : undefined;
}

function hostValue(raw: string | undefined): string | undefined {
  let value = raw?.trim().toLowerCase();
  if (value?.startsWith("www.")) value = value.slice(4);
  return value && HOST.test(value) ? value : undefined;
}

function viaValue(raw: string | undefined): string | undefined {
  const value = raw?.trim().toLowerCase();
  return value && VIA.has(value) ? value : undefined;
}

/** ENG-988: the visitor id, kept in its exact case and only when it has the dl_vid shape. */
function visitorValue(raw: string | undefined): string | undefined {
  const value = raw?.trim();
  return value && VISITOR.test(value) ? value : undefined;
}

/** The key=value lines kept in pending-source, as environment names. Unknown keys are ignored. */
export function parsePendingSource(text: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of (text ?? "").split("\n")) {
    const i = line.indexOf("=");
    if (i <= 0) continue;
    const key = line.slice(0, i).trim();
    if (Object.hasOwn(FILE_KEYS, key)) out[FILE_KEYS[key]!] = line.slice(i + 1).trim();
  }
  return out;
}

/** The source fields for POST /v1/try-keys from the environment and the kept pending-source file. */
export async function resolveTrySource(options: { env?: Env; path?: string } = {}): Promise<TrySourceFields> {
  const env = options.env ?? process.env;
  let kept: Record<string, string> = {};
  try {
    kept = parsePendingSource(await readFile(options.path ?? pendingSourcePath(env), "utf8"));
  } catch {
    // No kept source: the environment alone.
  }
  const pick = (name: string): string | undefined => {
    const fromEnv = env[name]?.trim();
    return fromEnv ? fromEnv : kept[name];
  };
  const utmSource = tagValue(pick("DL_UTM_SOURCE"));
  const utmMedium = tagValue(pick("DL_UTM_MEDIUM"));
  const utmCampaign = tagValue(pick("DL_UTM_CAMPAIGN"));
  const utmContent = tagValue(pick("DL_UTM_CONTENT"));
  const referrer = hostValue(pick("DL_REFERRER"));
  const via = viaValue(pick("DL_INSTALL_VIA"));
  const referral = normalizeReferral(pick("DL_REFERRAL"));
  const visitorId = visitorValue(pick("DL_VISITOR_ID"));
  const source: TrySourceFields = {};
  const finalSource = utmSource ?? via ?? (referral ? "invite" : undefined);
  if (finalSource) source.utmSource = finalSource;
  const finalMedium = utmMedium ?? (referral ? "referral" : undefined);
  if (finalMedium) source.utmMedium = finalMedium;
  const finalCampaign = utmCampaign ?? referral;
  if (finalCampaign) source.utmCampaign = finalCampaign;
  if (utmContent) source.utmContent = utmContent;
  if (referrer) source.referrer = referrer;
  if (visitorId) source.visitorId = visitorId;
  return source;
}
