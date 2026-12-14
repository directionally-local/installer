/**
 * Attribution: the first and last touch a sign-up came from (ENG-607, part 3 of ENG-595).
 *
 * The page sends two optional objects with a sign-in or a Checkout —
 * `{firstTouch: {source, medium, campaign, content, ref, path, at}, lastTouch: {...}}` — and the
 * service stores them on the account: `firstTouch` once, `lastTouch` whenever a later one arrives.
 * Nothing outside the fields below is ever kept, every value is lowercased, bounded and validated
 * here (never trusted from the body), and a touch without any field is no touch at all.
 *
 * The dl.new page's own validation is the twin of this one (`app/api.js` touchFields), and the flat
 * `campaign` an older page (or a device sign-in) sends is folded into a touch by `touchFromCampaign`.
 */
import { parseCampaign, type Campaign } from "./web-signup.js";

/** A sign-up's touch: where it came from. */
export interface Touch {
  /** utm_source (or the visit's referring host, or "direct"). */
  source: string;
  /** utm_medium. */
  medium: string;
  /** utm_campaign. */
  campaign: string;
  /** utm_content. */
  content: string;
  /** The referring host (no scheme, no path). */
  ref: string;
  /** The page's path ("/pricing"). */
  path: string;
  /** When the touch happened (Unix ms); 0 when the page sent none. */
  at: number;
}

/** One plain tag: lowercase letters, digits, `.`, `_`, `-`; at most 64. */
const TAG = /^[a-z0-9][a-z0-9._-]{0,63}$/;
/** A referring host. */
const HOST = /^[a-z0-9]([a-z0-9.-]{0,98}[a-z0-9])?$/;
/** A stored touch's JSON is never longer than this (a Stripe metadata value holds 500). */
export const TOUCH_JSON_MAX = 480;
/** The path is kept this far when the whole object has to fit a shorter budget. */
const PATH_MAX = 200;

function tagField(raw: unknown): string | undefined {
  if (raw === undefined || raw === null || raw === "") return "";
  if (typeof raw !== "string") return undefined;
  const lower = raw.trim().toLowerCase();
  return lower === "" ? "" : TAG.test(lower) ? lower : undefined;
}

/** One touch from a request body, or undefined when there is none or any field isn't plain. */
export function parseTouch(raw: unknown): Touch | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  const source = tagField(value.source);
  const medium = tagField(value.medium);
  const campaign = tagField(value.campaign);
  const content = tagField(value.content);
  if (source === undefined || medium === undefined || campaign === undefined || content === undefined) return undefined;
  let ref = "";
  if (value.ref !== undefined && value.ref !== null && value.ref !== "") {
    if (typeof value.ref !== "string") return undefined;
    ref = value.ref.trim().toLowerCase();
    if (!HOST.test(ref)) return undefined;
  }
  let path = "";
  if (value.path !== undefined && value.path !== null && value.path !== "") {
    if (typeof value.path !== "string" || !value.path.startsWith("/") || /\s/.test(value.path) || value.path.length > PATH_MAX) return undefined;
    path = value.path;
  }
  let at = 0;
  if (value.at !== undefined && value.at !== null) {
    if (typeof value.at !== "number" || !Number.isFinite(value.at) || value.at < 0) return undefined;
    at = Math.floor(value.at);
  }
  if (!source && !medium && !campaign && !content && !ref && !path) return undefined;
  return { source, medium, campaign, content, ref, path, at };
}

/** The touch with `at` stamped (server time when the page sent none) and never in the future. */
function stamped(touch: Touch, now: number): Touch {
  const at = touch.at > 0 ? Math.min(touch.at, now) : now;
  return { ...touch, at };
}

/** A flat `campaign` (web-signup.ts) as one touch (`source` is a fallback for the campaign's own). */
export function touchFromCampaign(campaign: Campaign | undefined, source: string | undefined, now: number): Touch | undefined {
  const plain = parseTouch({
    source: campaign?.source || source || "",
    medium: campaign?.medium ?? "",
    campaign: campaign?.campaign ?? "",
    ref: campaign?.ref ?? "",
    at: now,
  });
  return plain ? stamped(plain, now) : undefined;
}

/**
 * The two touches a request body carries (`firstTouch`, `lastTouch`), each only when it validates
 * and carries something. A body with neither leaves both out.
 */
export function parseTouches(body: unknown, now: number): { firstTouch?: Touch; lastTouch?: Touch } {
  if (!body || typeof body !== "object") return {};
  const value = body as Record<string, unknown>;
  const first = parseTouch(value.firstTouch);
  const last = parseTouch(value.lastTouch);
  return { ...(first ? { firstTouch: stamped(first, now) } : {}), ...(last ? { lastTouch: stamped(last, now) } : {}) };
}

/** A touch as the JSON a column or a Checkout's metadata holds (bounded, never over 500 chars). */
export function touchJson(touch: Touch): string {
  const full = JSON.stringify(touch);
  if (full.length <= TOUCH_JSON_MAX) return full;
  // Over the budget: the path is the one field nothing else depends on. Then content.
  const noPath = JSON.stringify({ ...touch, path: "" });
  if (noPath.length <= TOUCH_JSON_MAX) return noPath;
  return JSON.stringify({ ...touch, path: "", content: "" });
}

/** A stored touch, re-validated (a column from before this shape, or written by hand, reads as none). */
export function touchFromJson(raw: unknown): Touch | undefined {
  if (typeof raw !== "string" || raw === "") return undefined;
  try {
    return parseTouch(JSON.parse(raw));
  } catch {
    return undefined;
  }
}

/** The newer of two touches (undefined for none); a tie keeps `a`. */
export function newestTouch(a: Touch | undefined, b: Touch | undefined): Touch | undefined {
  if (!a) return b;
  if (!b) return a;
  return b.at > a.at ? b : a;
}

/**
 * The touches a request body carries, with the flat `campaign` an older page sends folded in as
 * both touches when the objects are absent (the page's own `source` is not a touch: it is
 * `signup_source`, and it is "direct" on most sign-ins, which would drown a real last touch).
 * {} for no touch.
 */
export function touchesFromBody(body: unknown, now: number): { firstTouch?: Touch; lastTouch?: Touch } {
  const parsed = parseTouches(body, now);
  if (parsed.firstTouch || parsed.lastTouch) return parsed;
  const value = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const fallback = touchFromCampaign(parseCampaign(value.campaign), undefined, now);
  return fallback ? { firstTouch: fallback, lastTouch: fallback } : {};
}

/** The touches as Checkout or subscription metadata (`first_touch`/`last_touch` JSON), {} for none. */
export function touchMetadata(touches: { firstTouch?: Touch | undefined; lastTouch?: Touch | undefined }): Record<string, string> {
  return {
    ...(touches.firstTouch ? { first_touch: touchJson(touches.firstTouch) } : {}),
    ...(touches.lastTouch ? { last_touch: touchJson(touches.lastTouch) } : {}),
  };
}

/** The touches `touchMetadata` put on a Checkout or subscription, {} for none or anything malformed. */
export function touchesFromMetadata(metadata: unknown): { firstTouch?: Touch; lastTouch?: Touch } {
  const value = (metadata && typeof metadata === "object" ? metadata : {}) as Record<string, unknown>;
  const first = touchFromJson(value.first_touch);
  const last = touchFromJson(value.last_touch);
  return { ...(first ? { firstTouch: first } : {}), ...(last ? { lastTouch: last } : {}) };
}
