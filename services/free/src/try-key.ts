/**
 * Try dl with no sign-in (ENG-706, Sina's decision 16 Dec 2026, 16:41 SGT): a new install can
 * start coding before signing in. `curl -fsSL https://dl.new | sh` then `dl` asks for an *unclaimed* try
 * key; signing in with GitHub later *claims* it.
 *
 * Owner's numbers (Sina, 16 Dec — do not change without him):
 *   - DeepSeek V4.1 Flash only, standard speed. A try key is refused every other model, and
 *     /v1/models lists DeepSeek alone for it.
 *   - 1M REAL tokens in total (95.5% caching applied), or the counted-token equivalent (~64K) at
 *     the plan mix, whichever it reaches first, so a no-cache farm can't burn more than that.
 *   - 24h from issue; past that the key is dead unless it has been claimed.
 *   - $20 of provider cost a UTC day across all unclaimed keys. Past it new keys are refused (the
 *     CLI falls back to today's GitHub sign-in) and keys already out stop serving; each key's
 *     part of the day is kept in `try_day_spend`.
 *
 * Claim: the CLI sends the try key with `POST /v1/cli-login/start` (`tryKey`); when the browser
 * approves, the approving account takes the key's usage over into this week's meter (once: a
 * second claim adds nothing), the try key is revoked, and the account has its normal Free
 * 10M/week. An account the Free plan would refuse leaves the key unclaimed to die at 24h, and
 * the login still succeeds.
 *
 * Storage lives in the Directory (one SQLite database, one row per key): the secret is kept as
 * its SHA-256 only, and the client's address as the network prefix `rateLimitNetwork` already
 * uses for rate limits (never the full address). The functions here are the SQL; the Durable
 * Object only calls them (like plan-meter.ts). Provider routing is the normal DeepSeek route
 * (providers.ts), so a try request spends from the provider credit pools like everyone else;
 * this module adds the caps and the accounting read by the $20/day cap.
 */

import { formatTokens } from "./admission.js";
import { cleanVisitorId, recordFunnelEvent, type FunnelProps } from "./funnel-events.js";
import { DEEPSEEK_MODEL } from "./models.js";
import { expectedCounted } from "./plan-meter.js";
import { PLAN_CACHED_SHARE, countedLimit } from "./plans.js";
import { chargedTokens, estimateCostUsd, realisticPromptTokens, type TokenPrices, type Usage } from "./quota.js";
import { DAY_MS, dayStart, weekStart } from "./week.js";

/** The free-try settings (runtime settings, see runtime-config.ts): the owner flips them without a release. */
export interface TryKeySettingsConfig {
  /** The master switch (default false): POST /v1/try-keys answers 403 try_disabled and no try key works. */
  tryKeyOn: boolean;
  /** Real tokens (95.5% caching applied) one unclaimed key may use in total (default 1M). */
  tryKeyRealTokens: number;
  /** How long an unclaimed key lives, hours (default 24). */
  tryKeyHours: number;
  /** Provider cost, USD, across every unclaimed key in one UTC day (default 20). */
  tryKeyDailyUsd: number;
  /** Unclaimed keys one network (IP) may be issued in a rolling 24h (default 5). */
  tryKeyPerIp: number;
  /** Unclaimed keys one device id may be issued in a rolling 24h (default 2). */
  tryKeyPerDevice: number;
  /** Networks refused the free try, on top of the built-in datacenter check (CIDR or address, comma-separated). */
  tryKeyBlockedIps: readonly string[];
  /** Device ids or device names of our own test checks (lower-case), counted apart from real users on /admin/try-keys (ENG-723). */
  tryKeyInternalDevices: readonly string[];
}

export const TRY_KEY_DEFAULTS: TryKeySettingsConfig = {
  tryKeyOn: false,
  tryKeyRealTokens: 1_000_000,
  tryKeyHours: 24,
  tryKeyDailyUsd: 20,
  tryKeyPerIp: 5,
  tryKeyPerDevice: 2,
  tryKeyBlockedIps: [] as string[],
  tryKeyInternalDevices: [] as string[],
};

/** One entry of `tryKeyInternalDevices`: a device id or device name, 1-64 characters of letters, digits, '.', '_' or '-'. */
export function isInternalDeviceEntry(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value.trim());
}

/** How long a request's counted-token hold lives before it stops counting (as AccountObject's reservations). */
export const TRY_RESERVATION_TTL_MS = 30 * 60_000;

/** Just the try settings from a full config (what the Directory methods take over RPC). */
export function trySettingsOf(config: TryKeySettingsConfig): TryKeySettingsConfig {
  return {
    tryKeyOn: config.tryKeyOn,
    tryKeyRealTokens: config.tryKeyRealTokens,
    tryKeyHours: config.tryKeyHours,
    tryKeyDailyUsd: config.tryKeyDailyUsd,
    tryKeyPerIp: config.tryKeyPerIp,
    tryKeyPerDevice: config.tryKeyPerDevice,
    tryKeyBlockedIps: [...config.tryKeyBlockedIps],
    tryKeyInternalDevices: [...config.tryKeyInternalDevices],
  };
}

// ─── The key ─────────────────────────────────────────────────────────────────

/** `dl_try_<id>_<secret>`, laid out like `dl_sk_` (id 12 chars [a-z0-9], secret 43 base64url). */
const TRY_KEY = /^dl_try_([a-z0-9]{12})_([A-Za-z0-9_-]{43})$/;
export const TRY_KEY_PREFIX = "dl_try_";

/** `deviceId`: 8–64 characters, [A-Za-z0-9._-] (the frozen contract's rule). */
const DEVICE_ID = /^[A-Za-z0-9._-]{8,64}$/;

export function isDeviceId(value: unknown): value is string {
  return typeof value === "string" && DEVICE_ID.test(value);
}

export function parseTryKey(key: string): { id: string; secret: string } | undefined {
  const match = TRY_KEY.exec(key);
  return match ? { id: match[1]!, secret: match[2]! } : undefined;
}

export function formatTryKey(id: string, secret: string): string {
  return `${TRY_KEY_PREFIX}${id}_${secret}`;
}

function randomChars(length: number, alphabet: string): string {
  const out: string[] = [];
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  for (let index = 0; index < length; index++) out.push(alphabet[bytes[index]! % alphabet.length]!);
  return out.join("");
}

/** A fresh key: id, secret, and the bearer string the CLI keeps. */
export function newTryKey(): { id: string; secret: string; key: string } {
  const id = randomChars(12, "abcdefghijklmnopqrstuvwxyz0123456789");
  const secret = randomChars(43, "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_");
  return { id, secret, key: formatTryKey(id, secret) };
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Constant-time compare of two hex digests: a wrong secret never says where it differs. */
export function sameDigest(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let index = 0; index < a.length; index++) diff |= a.charCodeAt(index) ^ b.charCodeAt(index);
  return diff === 0;
}

/** Admin view of a key: the prefix and the secret's last four characters ("dl_try_…a1b2"). */
export function tryKeyHint(lastFour: string | null | undefined): string {
  return lastFour ? `${TRY_KEY_PREFIX}…${lastFour}` : `${TRY_KEY_PREFIX}…`;
}

// ─── Networks: datacenter and blocked ranges ─────────────────────────────────

/**
 * Cloud and datacenter network names as Cloudflare's `request.cf.asOrganization` reports them
 * (matched as whole words, case-insensitive). A VPS or CI box in one of these clouds is how a
 * farm would try the free tier, and a real person trying dl at home is not on one of these
 * autonomous systems. Only the name is read; no lookup leaves the Worker.
 */
const DATACENTER_ORGS: readonly string[] = [
  "amazon",
  "aws",
  "google",
  "microsoft",
  "azure",
  "digitalocean",
  "hetzner",
  "ovh",
  "oracle",
  "linode",
  "akamai",
  "vultr",
  "choopa",
  "scaleway",
  "contabo",
  "leaseweb",
  "equinix",
  "tencent",
  "alibaba",
  "aliyun",
  "cloudflare",
  "hostinger",
  "ionos",
  "upcloud",
  "cloudsigma",
  "g-core",
  "kamatera",
  "netcup",
  "racknerd",
  "m247",
  "datacamp",
  "datacentre",
  "data center",
];

/**
 * Home connections whose network name carries a cloud keyword, so the check above would refuse
 * them (Ash, 16 Dec): Google Fiber ("Google Fiber Inc.") and Cloudflare WARP ("Cloudflare WARP").
 * Matched first, as a whole phrase; a real Google Cloud or Cloudflare, Inc. datacenter stays
 * refused.
 */
const CONSUMER_ORGS: readonly string[] = ["google fiber", "cloudflare warp"];

function isConsumerOrg(org: string): boolean {
  return CONSUMER_ORGS.some((keyword) => org.includes(keyword));
}

/** Cloudflare's ASN (WARP consumer egress and Cloudflare's own datacenter egress share it). */
const CLOUDFLARE_ASN = 13335;

/**
 * Cloudflare WARP consumer egress ranges, from Cloudflare's published
 * https://api.cloudflare.com/warp-egress-ip-ranges.csv (fetched 18 Dec 2026). The raw list is
 * ~89k prefixes; these are collapsed to CIDRs: IPv4 rounded up to /24, IPv6 rounded up to /40
 * inside the 2a09:bac0/bac1/bac5/bac6 WARP allocations and exact elsewhere. A home connection on
 * WARP exits from these; Cloudflare's datacenter and Workers egress are other AS13335 ranges and
 * stay refused by the keyword loop below.
 */
const WARP_EGRESS_V4: readonly string[] = [
  "8.6.144.0/23", "8.9.231.0/24", "8.14.199.0/24", "8.14.201.0/24", "8.14.202.0/24", "8.14.204.0/24",
  "8.17.205.0/24", "8.17.206.0/23", "8.18.50.0/24", "8.18.113.0/24", "8.18.195.0/24", "8.18.196.0/24",
  "8.19.8.0/24", "8.20.100.0/23", "8.20.103.0/24", "8.20.122.0/23", "8.20.124.0/23", "8.20.126.0/24",
  "8.20.253.0/24", "8.21.8.0/23", "8.21.10.0/24", "8.21.13.0/24", "8.21.110.0/23", "8.21.239.0/24",
  "8.23.240.0/24", "8.24.242.0/23", "8.24.244.0/24", "8.25.96.0/23", "8.25.98.0/24", "8.25.249.0/24",
  "8.26.182.0/24", "8.27.66.0/23", "8.27.68.0/23", "8.27.79.0/24", "8.28.20.0/24", "8.28.82.0/24",
  "8.28.126.0/23", "8.28.213.0/24", "8.29.105.0/24", "8.29.109.0/24", "8.29.228.0/24", "8.29.230.0/23",
  "8.30.234.0/24", "8.31.2.0/24", "8.34.69.0/24", "8.34.71.0/24", "8.34.201.0/24", "8.34.202.0/24",
  "8.35.57.0/24", "8.35.58.0/24", "8.35.149.0/24", "8.36.216.0/22", "8.36.220.0/24", "8.37.41.0/24",
  "8.37.43.0/24", "8.38.147.0/24", "8.38.148.0/23", "8.39.6.0/24", "8.39.18.0/24", "8.39.126.0/24",
  "8.39.201.0/24", "8.39.202.0/23", "8.40.26.0/23", "8.40.28.0/22", "8.40.107.0/24", "8.40.111.0/24",
  "8.40.140.0/24", "8.41.5.0/24", "8.41.6.0/23", "8.41.36.0/23", "8.42.51.0/24", "8.42.52.0/24",
  "8.42.54.0/23", "8.42.161.0/24", "8.42.164.0/24", "8.42.172.0/24", "8.42.245.0/24", "8.43.121.0/24",
  "8.43.122.0/23", "8.43.224.0/23", "8.43.226.0/24", "8.44.6.0/24", "8.45.41.0/24", "8.45.43.0/24",
  "8.45.97.0/24", "8.45.100.0/23", "8.45.102.0/24", "8.45.108.0/24", "8.45.111.0/24", "8.45.145.0/24",
  "8.45.146.0/23", "8.46.113.0/24", "8.46.114.0/23", "8.46.117.0/24", "8.46.118.0/23", "8.47.9.0/24",
  "8.47.12.0/22", "8.47.71.0/24", "8.48.130.0/24", "8.48.132.0/23", "8.48.134.0/24", "46.255.29.0/24",
  "66.45.116.0/24", "66.242.60.0/24", "76.164.207.0/24", "103.22.202.0/24", "103.130.111.0/24", "104.28.20.0/22",
  "104.28.24.0/22", "104.28.152.0/21", "104.28.160.0/19", "104.28.192.0/18", "104.29.0.0/21", "104.29.8.0/23",
  "104.29.11.0/24", "104.29.12.0/22", "104.29.16.0/22", "104.29.21.0/24", "104.29.23.0/24", "104.29.24.0/21",
  "104.29.32.0/24", "104.29.34.0/23", "104.29.36.0/22", "104.29.40.0/22", "104.29.44.0/23", "104.29.47.0/24",
  "104.29.48.0/23", "104.29.50.0/24", "104.29.52.0/22", "104.29.57.0/24", "104.29.59.0/24", "104.29.61.0/24",
  "104.29.62.0/23", "104.29.64.0/20", "104.29.80.0/23", "104.29.82.0/24", "104.29.84.0/23", "104.29.86.0/24",
  "104.29.88.0/21", "104.29.96.0/22", "104.29.100.0/23", "104.29.102.0/24", "104.29.104.0/22", "104.29.108.0/23",
  "104.29.110.0/24", "104.29.112.0/22", "104.29.117.0/24", "104.29.121.0/24", "104.29.122.0/23", "104.30.132.0/22",
  "104.30.160.0/20", "104.30.176.0/21", "104.30.184.0/24", "104.31.0.0/23", "104.31.3.0/24", "104.31.4.0/23",
  "129.192.2.0/24", "131.167.255.0/24", "141.193.17.0/24", "162.159.143.0/24", "163.52.19.0/24", "165.99.168.0/24",
  "167.182.119.0/24", "170.153.4.0/24", "172.66.3.0/24", "185.245.203.0/24", "199.27.128.0/22", "199.27.134.0/23",
  "199.212.93.0/24", "206.206.208.0/24", "206.206.222.0/23", "208.94.208.0/24", "216.231.146.0/24",
];

const WARP_EGRESS_V6: readonly string[] = [
  "2001:df7:d8c0:100::/64", "2001:df7:d8c0:200::/64", "2001:df7:d8c0:300::/64", "2001:df7:d8c0:400::/64", "2001:df7:d8c0:500::/64", "2001:df7:d8c0:600::/64",
  "2001:df7:d8c0:700::/64", "2001:df7:d8c0:800::/64", "2001:df7:d8c0:900::/64", "2001:df7:d8c0:a00::/64", "2001:df7:d8c0:b00::/64", "2001:df7:d8c0:c00::/64",
  "2001:df7:d8c0:d00::/64", "2001:df7:d8c0:e00::/64", "2001:df7:d8c0:f00::/64", "2001:df7:d8c0:1000::/64", "2001:df7:d8c0:1100::/64", "2001:df7:d8c0:1200::/64",
  "2001:df7:d8c0:1300::/64", "2001:df7:d8c0:1400::/64", "2001:df7:d8c0:1500::/64", "2001:df7:d8c0:1600::/64", "2001:df7:d8c0:1700::/64", "2001:df7:d8c0:1800::/64",
  "2001:df7:d8c0:1900::/64", "2001:df7:d8c0:1a00::/64", "2001:df7:d8c0:1b00::/64", "2001:df7:d8c0:1c00::/64", "2001:df7:d8c0:1d00::/64", "2001:df7:d8c0:1e00::/64",
  "2001:df7:d8c0:1f00::/64", "2001:df7:d8c0:2000::/64", "2001:df7:d8c0:5100::/64", "2001:df7:d8c0:5200::/64", "2001:df7:d8c0:5300::/64", "2001:df7:d8c0:5400::/64",
  "2001:df7:d8c0:5500::/64", "2001:df7:d8c0:5600::/64", "2001:df7:d8c0:5700::/64", "2001:df7:d8c0:5800::/64", "2001:df7:d8c0:5900::/64", "2001:df7:d8c0:5a00::/64",
  "2001:df7:d8c0:c000::/64", "2001:df7:d8c0:c100::/64", "2001:df7:d8c0:c200::/64", "2001:df7:d8c0:c300::/64", "2001:df7:d8c0:c400::/64", "2001:df7:d8c0:c500::/64",
  "2001:df7:d8c0:c600::/64", "2001:df7:d8c0:c700::/64", "2001:df7:d8c0:c800::/64", "2001:df7:d8c0:c900::/64", "2001:df7:d8c0:ca00::/64", "2001:df7:d8c0:cb00::/64",
  "2001:df7:d8c0:cc00::/64", "2001:df7:d8c0:cd00::/64", "2001:df7:d8c0:ce00::/64", "2001:df7:d8c0:cf00::/64", "2001:df7:d8c0:d000::/64", "2001:df7:d8c0:d100::/64",
  "2001:df7:d8c0:d200::/64", "2001:df7:d8c0:d300::/64", "2001:df7:d8c0:d400::/64", "2001:df7:d8c0:d500::/64", "2001:df7:d8c0:d600::/64", "2001:df7:d8c0:d700::/64",
  "2001:df7:d8c0:d800::/64", "2001:df7:d8c0:d900::/64", "2001:df7:d8c0:da00::/64", "2001:df7:d8c0:db00::/64", "2001:df7:d8c0:dc00::/64", "2001:df7:d8c0:dd00::/64",
  "2001:df7:d8c0:de00::/64", "2001:df7:d8c0:df00::/64", "2602:81b:3004:1::/64", "2602:81b:3004:2::/63", "2602:81b:3004:4::/64", "2602:f8a4:c00::/60",
  "2602:f997:cff::/63", "2606:4700:7::322/128", "2606:54c1:9::/48", "2606:54c1:a::/47", "2606:54c1:c::/47", "2606:54c1:e::/48",
  "2606:54c2:2:2::/64", "2a06:98c1:58::322/128", "2a09:bac0::/37", "2a09:bac0:900::/40", "2a09:bac0:1000::/40", "2a09:bac1:100::/40",
  "2a09:bac1:200::/39", "2a09:bac1:400::/38", "2a09:bac1:800::/37", "2a09:bac1:1000::/36", "2a09:bac1:2000::/35", "2a09:bac1:4000::/35",
  "2a09:bac1:6000::/36", "2a09:bac1:7000::/37", "2a09:bac1:7800::/38", "2a09:bac1:7c00::/39", "2a09:bac1:7e00::/40", "2a09:bac5::/33",
  "2a09:bac5:8000::/34", "2a09:bac5:c000::/36", "2a09:bac5:d000::/38", "2a09:bac5:d400::/39", "2a09:bac5:d600::/40", "2a09:bac6::/33",
  "2a09:bac6:8000::/34", "2a09:bac6:c000::/36", "2a09:bac6:d000::/37", "2a09:bac6:d800::/38", "2a13:bb87::/60", "2a13:bb87:0:10::/62",
  "2a13:bb87:0:100::/60", "2a13:bb87:0:200::/62", "2a13:bb87:0:204::/64", "2a13:bb87:0:400::/60", "2a13:bb87:0:410::/62", "2a13:bb87:0:414::/63",
  "2a13:bb87:0:416::/64", "2a13:bb87:0:418::/62", "2a13:bb87:0:41c::/64", "2a13:bb87:0:500::/59", "2a13:bb87:0:520::/64", "2a13:bb87:0:524::/62",
  "2a13:bb87:0:701::/64", "2a13:bb87:0:801::/64", "2a13:bb87:0:802::/63", "2a13:bb87:0:804::/63",
];

/** Cloudflare's `IncomingRequestCfProperties` fields the datacenter check reads (absent outside Workers). */
export interface RequestCf {
  asn?: number;
  asOrganization?: string;
  /** Cloudflare's request.cf.country; Cloudflare marks Tor traffic with "T1". */
  country?: string;
}

function ipv4Parts(ip: string): number | undefined {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip.trim());
  if (!match) return undefined;
  let value = 0;
  for (let index = 1; index <= 4; index++) {
    const part = Number(match[index]);
    if (!Number.isInteger(part) || part > 255) return undefined;
    value = value * 256 + part;
  }
  return value;
}

/** Whether `ip` (IPv4) is inside `cidr` ("203.0.113.0/24") or equal to a bare address. */
function ipv4InRule(ip: number, rule: string): boolean {
  const [base, bitsText] = rule.trim().split("/");
  const network = base ? ipv4Parts(base) : undefined;
  if (network === undefined) return false;
  const bits = bitsText === undefined ? 32 : Number(bitsText);
  if (!Number.isInteger(bits) || bits < 0 || bits > 32) return false;
  if (bits === 0) return true;
  const mask = bits === 32 ? 0xffffffff : (0xffffffff << (32 - bits)) >>> 0;
  return ((ip >>> 0) & mask) === ((network >>> 0) & mask);
}

/** An IPv6 address as a 128-bit integer (handles "::" and an embedded IPv4 tail); undefined if not IPv6. */
function ipv6Parts(ip: string): bigint | undefined {
  let text = ip.trim().toLowerCase();
  if (!text.includes(":")) return undefined;
  const zone = text.indexOf("%");
  if (zone !== -1) text = text.slice(0, zone);
  const tail = /(\d{1,3}(?:\.\d{1,3}){3})$/.exec(text)?.[1];
  if (tail !== undefined) {
    const v4 = ipv4Parts(tail);
    if (v4 === undefined) return undefined;
    text = `${text.slice(0, -tail.length)}${((v4 >>> 16) & 0xffff).toString(16)}:${(v4 & 0xffff).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return undefined;
  const groupsOf = (part: string): number[] | undefined => {
    if (part === "") return [];
    const groups = part.split(":");
    if (groups.some((group) => !/^[0-9a-f]{1,4}$/.test(group))) return undefined;
    return groups.map((group) => parseInt(group, 16));
  };
  const head = groupsOf(halves[0] ?? "");
  if (head === undefined) return undefined;
  let groups: number[];
  if (halves.length === 2) {
    const rest = groupsOf(halves[1] ?? "");
    if (rest === undefined) return undefined;
    const missing = 8 - head.length - rest.length;
    if (missing < 1) return undefined;
    groups = [...head, ...new Array<number>(missing).fill(0), ...rest];
  } else {
    if (head.length !== 8) return undefined;
    groups = head;
  }
  let value = 0n;
  for (const group of groups) value = (value << 16n) | BigInt(group);
  return value;
}

/** Whether `ip` (IPv6) is inside `cidr` ("2a09:bac0::/32"). */
function ipv6InRule(ip: bigint, rule: string): boolean {
  const [base, bitsText] = rule.trim().split("/");
  const network = base ? ipv6Parts(base) : undefined;
  if (network === undefined) return false;
  const bits = bitsText === undefined ? 128 : Number(bitsText);
  if (!Number.isInteger(bits) || bits < 0 || bits > 128) return false;
  if (bits === 0) return true;
  const shift = BigInt(128 - bits);
  return (ip >> shift) === (network >> shift);
}

/** Whether the request came from Cloudflare WARP consumer egress: AS13335 on a published WARP egress range. */
export function isWarpEgress(ip: string, cf: RequestCf | undefined): boolean {
  if (cf?.asn !== CLOUDFLARE_ASN) return false;
  const v4 = ipv4Parts(ip);
  if (v4 !== undefined) return WARP_EGRESS_V4.some((rule) => ipv4InRule(v4, rule));
  const v6 = ipv6Parts(ip);
  if (v6 !== undefined) return WARP_EGRESS_V6.some((rule) => ipv6InRule(v6, rule));
  return false;
}

/** Validates one rule of `tryKeyBlockedIps`: a CIDR ("10.0.0.0/8") or a single IPv4 address. */
export function isIpRule(rule: string): boolean {
  const [base, bitsText, extra] = rule.trim().split("/");
  if (extra !== undefined || !base || ipv4Parts(base) === undefined) return false;
  if (bitsText === undefined) return true;
  const bits = Number(bitsText);
  return Number.isInteger(bits) && bits >= 0 && bits <= 32;
}

/** Parse a list of CIDR rules (each already trimmed); throws on a bad one. */
export function parseIpRules(raw: readonly string[]): string[] {
  const out: string[] = [];
  for (const entry of raw) {
    const rule = entry.trim();
    if (!rule) continue;
    if (!isIpRule(rule)) throw new Error(`not an IPv4 address or /0-/32 prefix: "${rule}"`);
    out.push(rule);
  }
  return out;
}

export type TryNetworkRefusal = "datacenter" | "blocked" | "tor";

/**
 * Whether the client's network may not use the free try: Tor exit traffic (Cloudflare reports
 * country "T1"), a datacenter/cloud network (by the AS name Cloudflare reports), or a range the
 * owner blocked at runtime. Unknown address ("unknown", no Cloudflare header): not refused here;
 * the per-IP and per-device limits and rate limits still hold.
 */
export function tryNetworkRefusal(ip: string, cf: RequestCf | undefined, blocked: readonly string[]): TryNetworkRefusal | undefined {
  if (cf?.country === "T1") return "tor";
  const org = cf?.asOrganization?.toLowerCase() ?? "";
  // Word-prefix check over the AS name ("Amazon.com, Inc." → amazon; "DIGITALOCEAN-ASN" →
  // digitalocean-…): a vendor name as a whole word (or a hyphenated part starting with it), so
  // ordinary ISPs that merely contain a substring ("colo" in "colombia") aren't caught.
  // WARP reports as "Cloudflare, Inc." like Cloudflare's datacenter egress, so AS13335 plus the
  // published WARP ranges are checked first.
  if (org && !isWarpEgress(ip, cf) && !isConsumerOrg(org)) {
    const words = org.split(/[^a-z0-9-]+/).filter(Boolean);
    for (const keyword of DATACENTER_ORGS) {
      if (keyword.includes(" ")) {
        if (org.includes(keyword)) return "datacenter";
      } else if (words.some((word) => word === keyword || word.startsWith(`${keyword}-`))) {
        return "datacenter";
      }
    }
  }
  const numeric = ipv4Parts(ip);
  if (numeric !== undefined) {
    for (const rule of blocked) if (ipv4InRule(numeric, rule)) return "blocked";
  }
  return undefined;
}

// ─── Schema ──────────────────────────────────────────────────────────────────

export const TRY_KEY_SCHEMA = [
  // One row per unclaimed key ever issued. `counted` and `real` are what the key used in total.
  `CREATE TABLE IF NOT EXISTS try_keys (
     id            TEXT PRIMARY KEY,
     key_hash      TEXT NOT NULL,
     hint          TEXT NOT NULL,
     device_id     TEXT NOT NULL,
     device_name   TEXT,
     tool          TEXT NOT NULL,
     ip_net        TEXT NOT NULL,
     created_at    INTEGER NOT NULL,
     expires_at    INTEGER NOT NULL,
     counted       INTEGER NOT NULL DEFAULT 0,
     real          INTEGER NOT NULL DEFAULT 0,
     prompt        INTEGER NOT NULL DEFAULT 0,
     cached        INTEGER NOT NULL DEFAULT 0,
     output        INTEGER NOT NULL DEFAULT 0,
     usd           REAL NOT NULL DEFAULT 0,
     requests      INTEGER NOT NULL DEFAULT 0,
     first_request_at INTEGER,
     cap_hit_at    INTEGER,
     expired_at    INTEGER,
     claimed_by    INTEGER,
     claimed_at    INTEGER,
     carried_week  INTEGER,
     carried_counted INTEGER,
     carried_prompt  INTEGER,
     carried_cached  INTEGER,
     carried_output  INTEGER,
     carried_at      INTEGER,
     utm_source      TEXT,
     utm_medium      TEXT,
     utm_campaign    TEXT,
     utm_content     TEXT,
     referrer        TEXT,
     dl_version      TEXT,
     os              TEXT,
     country         TEXT,
     visitor_id      TEXT
   )`,
  `CREATE INDEX IF NOT EXISTS try_keys_ip ON try_keys (ip_net, created_at)`,
  `CREATE INDEX IF NOT EXISTS try_keys_device ON try_keys (device_id, created_at)`,
  // Requests in flight against a key: their worst-case counted/real tokens and cost estimate, so
  // parallel requests can't pass a cap together. Expired rows stop counting at `expires_at`.
  `CREATE TABLE IF NOT EXISTS try_reservations (
     id           TEXT PRIMARY KEY,
     key_id       TEXT NOT NULL,
     counted      INTEGER NOT NULL,
     real         INTEGER NOT NULL,
     usd_estimate REAL NOT NULL,
     created_at   INTEGER NOT NULL,
     expires_at   INTEGER NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS try_reservations_key ON try_reservations (key_id, expires_at)`,
  `CREATE INDEX IF NOT EXISTS try_reservations_expires ON try_reservations (expires_at)`,
  // Provider cost a key spent on one UTC day (USD, real list/credit prices): the $20/day cap sums
  // this day's rows plus the day's in-flight estimates.
  `CREATE TABLE IF NOT EXISTS try_spend (
     day    INTEGER NOT NULL,
     key_id TEXT NOT NULL,
     usd    REAL NOT NULL DEFAULT 0,
     PRIMARY KEY (day, key_id)
   ) WITHOUT ROWID`,
];

// ─── Rows and state ──────────────────────────────────────────────────────────

/** The part of Durable Object SQL storage these functions use. */
export interface TryKeySql {
  exec<T = Record<string, unknown>>(query: string, ...bindings: unknown[]): { toArray(): T[] };
}

export interface TryKeyRow {
  id: string;
  key_hash: string;
  hint: string;
  device_id: string;
  device_name: string | null;
  tool: string;
  ip_net: string;
  created_at: number;
  expires_at: number;
  counted: number;
  real: number;
  prompt: number;
  cached: number;
  output: number;
  usd: number;
  requests: number;
  first_request_at: number | null;
  cap_hit_at: number | null;
  expired_at: number | null;
  claimed_by: number | null;
  claimed_at: number | null;
  carried_week: number | null;
  carried_counted: number | null;
  carried_prompt: number | null;
  carried_cached: number | null;
  carried_output: number | null;
  carried_at: number | null;
  utm_source: string | null;
  utm_medium: string | null;
  utm_campaign: string | null;
  utm_content: string | null;
  referrer: string | null;
  dl_version: string | null;
  os: string | null;
  country: string | null;
  visitor_id: string | null;
}

export type TryKeyState = "live" | "spent" | "expired" | "claimed";

/** The key's state at `now`, from its stored numbers and the live settings. */
export function tryKeyState(row: Pick<TryKeyRow, "expires_at" | "claimed_by" | "counted" | "real">, realTokens: number, cachedTokenWeight: number, now: number): TryKeyState {
  if (row.claimed_by !== null) return "claimed";
  if (row.expires_at <= now) return "expired";
  if (row.counted >= countedLimit(realTokens, cachedTokenWeight) || row.real >= realTokens) return "spent";
  return "live";
}

/** The counted tokens a claimed key carries over: what it used, at most the cap it was held to. */
export function carryCounted(row: Pick<TryKeyRow, "counted">, realTokens: number, cachedTokenWeight: number): number {
  return Math.min(Math.max(0, row.counted), countedLimit(realTokens, cachedTokenWeight));
}

export function tryKeyById(sql: TryKeySql, id: string): TryKeyRow | undefined {
  return sql.exec<TryKeyRow>("SELECT * FROM try_keys WHERE id = ?", id).toArray()[0];
}

/** Records the key's first observed expiry in the funnel (once: deterministic id). */
export function noteTryExpired(sql: TryKeySql, row: TryKeyRow, now: number): void {
  if (row.claimed_by !== null || row.expired_at !== null || row.expires_at > now) return;
  sql.exec("UPDATE try_keys SET expired_at = ? WHERE id = ? AND expired_at IS NULL", now, row.id);
  recordFunnelEvent(sql, { id: `try_expire:${row.id}`, at: now, event: "try_expired", props: { tool: row.tool } as FunnelProps });
}

/** Records the key hitting its 1M-real / counted cap in the funnel (once). */
function noteTryCap(sql: TryKeySql, keyId: string, tool: string, counted: number, real: number, settings: TryKeySettingsConfig, cachedTokenWeight: number, now: number): void {
  if (counted < countedLimit(settings.tryKeyRealTokens, cachedTokenWeight) && real < settings.tryKeyRealTokens) return;
  sql.exec("UPDATE try_keys SET cap_hit_at = COALESCE(cap_hit_at, ?) WHERE id = ?", now, keyId);
  recordFunnelEvent(sql, { id: `try_cap:${keyId}`, at: now, event: "try_hit_cap", props: { tool } as FunnelProps });
}

// ─── Issue: POST /v1/try-keys ────────────────────────────────────────────────

/** Where a try key came from (ENG-935): page referrer, UTM first-touch, coarse client family and country. */
export interface TryKeySource {
  utmSource: string | null;
  utmMedium: string | null;
  utmCampaign: string | null;
  utmContent: string | null;
  referrer: string | null;
  dlVersion: string | null;
  os: string | null;
  country: string | null;
  /** ENG-988: the first-party visitor id the install command carried (source.visitorId), or null. */
  visitorId?: string | null;
}

const TRY_UTM_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const TRY_REFERRER_RE = /^[a-z0-9]([a-z0-9.-]{0,98}[a-z0-9])?$/;
const TRY_DL_VERSION_RE = /^\d{1,4}\.\d{1,4}\.\d{1,4}$/;
const TRY_OS_VALUES = new Set(["darwin", "linux", "win32", "termux", "other"]);

function cleanUtmTag(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const value = raw.trim().toLowerCase();
  return TRY_UTM_RE.test(value) ? value : null;
}

/**
 * Validates the untrusted source fields a client sends on POST /v1/try-keys (ENG-935). Only the
 * allowlisted fields are kept: UTM tags, a lowercase referrer host, a dl version, a coarse OS
 * family and Cloudflare's country. Never an IP or any other request body field.
 */
export function cleanTrySource(raw: unknown, cf: { country?: string } | undefined): TryKeySource {
  const body = raw !== null && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  let referrer: string | null = null;
  if (typeof body.referrer === "string") {
    let host = body.referrer.trim().toLowerCase();
    if (host.startsWith("www.")) host = host.slice(4);
    if (TRY_REFERRER_RE.test(host)) referrer = host;
  }
  let dlVersion: string | null = null;
  if (typeof body.dlVersion === "string") {
    const value = body.dlVersion.trim();
    if (TRY_DL_VERSION_RE.test(value)) dlVersion = value;
  }
  let os: string | null = null;
  if (typeof body.os === "string") {
    const value = body.os.trim().toLowerCase();
    if (TRY_OS_VALUES.has(value)) os = value;
  }
  let country: string | null = null;
  if (typeof cf?.country === "string") {
    const value = cf.country.trim().toUpperCase();
    if (/^[A-Z]{2}$/.test(value) && value !== "T1" && value !== "XX") country = value;
  }
  return {
    utmSource: cleanUtmTag(body.utmSource),
    utmMedium: cleanUtmTag(body.utmMedium),
    utmCampaign: cleanUtmTag(body.utmCampaign),
    utmContent: cleanUtmTag(body.utmContent),
    referrer,
    dlVersion,
    os,
    country,
    visitorId: cleanVisitorId(body.visitorId) ?? null,
  };
}

export interface TryIssueInput {
  id: string;
  keyHash: string;
  hint: string;
  deviceId: string;
  deviceName: string | null;
  tool: string;
  ipNet: string;
  now: number;
  settings: TryKeySettingsConfig;
  cachedTokenWeight: number;
  source?: TryKeySource;
}

/** Why an issue was refused, for the `try_refused` funnel event (ENG-723). */
export type TryRefusalReason = "datacenter" | "blocked" | "tor" | "ip" | "device" | "daily_cap";

export type TryIssueResult =
  | { ok: true; expiresAt: number }
  | { ok: false; code: "try_daily_cap"; resetsAt: number; reason: "daily_cap" }
  | { ok: false; code: "try_source_limit"; reason: "ip" | "device" };

/** The provider cost of the UTC day so far: settled, plus what requests in flight may still spend. */
export function tryDaySpend(sql: TryKeySql, now: number): number {
  const day = dayStart(now);
  const settled = sql.exec<{ usd: number }>("SELECT COALESCE(SUM(usd), 0) AS usd FROM try_spend WHERE day = ?", day).toArray()[0]?.usd ?? 0;
  const pending = sql.exec<{ usd: number }>("SELECT COALESCE(SUM(usd_estimate), 0) AS usd FROM try_reservations WHERE expires_at > ? AND created_at >= ?", now, day).toArray()[0]?.usd ?? 0;
  return settled + pending;
}

/** One `try_refused` funnel event: an issue attempt the service turned away, by reason (never an IP or device id). */
export function recordTryRefusal(sql: TryKeySql, input: { id: string; at: number; reason: TryRefusalReason; tool: string }): void {
  recordFunnelEvent(sql, { id: `try_refuse:${input.id}`, at: input.at, event: "try_refused", props: { reason: input.reason, tool: input.tool } as FunnelProps });
}

/**
 * Issues one key, or says why not: the day's $20 provider-cost cap (with when it resets, the
 * next UTC midnight), or the per-network / per-device rolling-24h limits. Caller checks the
 * flag first and the datacenter check before this. Every refusal also writes a `try_refused`
 * funnel event with its reason.
 */
export function tryIssueKey(sql: TryKeySql, input: TryIssueInput): TryIssueResult {
  const now = input.now;
  sql.exec("DELETE FROM try_reservations WHERE expires_at <= ?", now);
  const { settings } = input;
  const day = dayStart(now);
  if (settings.tryKeyDailyUsd <= 0 || tryDaySpend(sql, now) >= settings.tryKeyDailyUsd) {
    recordTryRefusal(sql, { id: input.id, at: now, reason: "daily_cap", tool: input.tool });
    return { ok: false, code: "try_daily_cap", resetsAt: day + DAY_MS, reason: "daily_cap" };
  }
  const since = now - DAY_MS;
  const fromIp = sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM try_keys WHERE ip_net = ? AND created_at > ?", input.ipNet, since).toArray()[0]?.n ?? 0;
  const fromDevice = sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM try_keys WHERE device_id = ? AND created_at > ?", input.deviceId, since).toArray()[0]?.n ?? 0;
  const ipOver = fromIp >= settings.tryKeyPerIp;
  const deviceOver = fromDevice >= settings.tryKeyPerDevice;
  if (ipOver || deviceOver) {
    const reason: TryRefusalReason = ipOver ? "ip" : "device";
    recordTryRefusal(sql, { id: input.id, at: now, reason, tool: input.tool });
    return { ok: false, code: "try_source_limit", reason };
  }
  const expiresAt = now + Math.max(1, settings.tryKeyHours) * 3_600_000;
  const source: TryKeySource = input.source ?? {
    utmSource: null,
    utmMedium: null,
    utmCampaign: null,
    utmContent: null,
    referrer: null,
    dlVersion: null,
    os: null,
    country: null,
  };
  sql.exec(
    `INSERT INTO try_keys (id, key_hash, hint, device_id, device_name, tool, ip_net, created_at, expires_at, utm_source, utm_medium, utm_campaign, utm_content, referrer, dl_version, os, country, visitor_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    input.id,
    input.keyHash,
    input.hint,
    input.deviceId,
    input.deviceName,
    input.tool,
    input.ipNet,
    now,
    expiresAt,
    source.utmSource,
    source.utmMedium,
    source.utmCampaign,
    source.utmContent,
    source.referrer,
    source.dlVersion,
    source.os,
    source.country,
    source.visitorId ?? null,
  );
  const props: FunnelProps = { tool: input.tool };
  if (source.utmSource !== null) props.utm_source = source.utmSource;
  if (source.utmCampaign !== null) props.utm_campaign = source.utmCampaign;
  if (source.referrer !== null) props.referrer = source.referrer;
  if (source.dlVersion !== null) props.dl_version = source.dlVersion;
  if (source.os !== null) props.os = source.os;
  if (source.country !== null) props.country = source.country;
  recordFunnelEvent(sql, { id: `try_issue:${input.id}`, at: now, event: "try_issued", props, ...(source.visitorId ? { visitor: source.visitorId } : {}) });
  return { ok: true, expiresAt };
}

// ─── Reserve and settle: one request on a key ────────────────────────────────

export interface TryReserveInput {
  keyId: string;
  now: number;
  promptEstimate: number;
  requestedMaxTokens: number | undefined;
  outputCap: number;
  prices: TokenPrices;
  settings: TryKeySettingsConfig;
  cachedTokenWeight: number;
}

export type TryReserveResult =
  | { ok: true; reservationId: string; maxTokens: number; countedLimit: number; realLimit: number; remainingCounted: number; expiresAt: number }
  | { ok: false; reason: "unknown" | "claimed" | "expired" | "spent" | "daily_cap"; resetsAt?: number };

/**
 * Holds a request's worst-case counted and real tokens and its cost estimate against the key's
 * caps and the day's $20. One request may start while any room is left (the week/cap ends at the
 * limit, overshooting by at most one request, as every cap here does); with others in flight it
 * must fit next to them. Counted estimates assume the plan's cache mix (95.5%).
 */
export function tryReserve(sql: TryKeySql, input: TryReserveInput): TryReserveResult {
  const { keyId, now, settings, cachedTokenWeight } = input;
  sql.exec("DELETE FROM try_reservations WHERE expires_at <= ?", now);
  const row = tryKeyById(sql, keyId);
  if (!row) return { ok: false, reason: "unknown" };
  if (row.claimed_by !== null) return { ok: false, reason: "claimed" };
  if (row.expires_at <= now) return { ok: false, reason: "expired" };
  const countedMax = countedLimit(settings.tryKeyRealTokens, cachedTokenWeight);
  const realMax = settings.tryKeyRealTokens;
  if (row.counted >= countedMax || row.real >= realMax) return { ok: false, reason: "spent" };
  const day = dayStart(now);
  if (settings.tryKeyDailyUsd <= 0 || tryDaySpend(sql, now) >= settings.tryKeyDailyUsd) return { ok: false, reason: "daily_cap", resetsAt: day + DAY_MS };
  const flight = sql.exec<{ n: number; counted: number; real: number }>("SELECT COUNT(*) AS n, COALESCE(SUM(counted), 0) AS counted, COALESCE(SUM(real), 0) AS real FROM try_reservations WHERE key_id = ? AND expires_at > ?", keyId, now).toArray()[0]!;
  const maxTokens = Math.max(0, Math.min(input.outputCap, input.requestedMaxTokens !== undefined && input.requestedMaxTokens > 0 ? Math.floor(input.requestedMaxTokens) : input.outputCap));
  if (flight.n > 0) {
    const ownCounted = expectedCounted(input.promptEstimate, PLAN_CACHED_SHARE, cachedTokenWeight) + maxTokens;
    const ownReal = input.promptEstimate + maxTokens;
    if (row.counted + flight.counted + ownCounted > countedMax || row.real + flight.real + ownReal > realMax) return { ok: false, reason: "spent" };
  }
  const reservationId = crypto.randomUUID();
  // Worst case for the count: every prompt token uncached and the whole output allowance (what
  // plan-meter.ts holds a plan's meter against); the fit check above uses the plan-mix estimate.
  const reserved = input.promptEstimate + maxTokens;
  const usdEstimate = estimateCostUsd(input.promptEstimate, maxTokens, input.prices);
  const expiresAt = now + TRY_RESERVATION_TTL_MS;
  sql.exec(
    "INSERT INTO try_reservations (id, key_id, counted, real, usd_estimate, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    reservationId,
    keyId,
    reserved,
    reserved,
    usdEstimate,
    now,
    expiresAt,
  );
  return {
    ok: true,
    reservationId,
    maxTokens,
    countedLimit: countedMax,
    realLimit: realMax,
    remainingCounted: Math.max(0, countedMax - row.counted),
    expiresAt: row.expires_at,
  };
}

export interface TrySettleInput {
  keyId: string;
  reservationId: string;
  now: number;
  /** The usage the provider reported; absent: the request streamed `outputTokens` with nothing reported. */
  usage: Usage | undefined;
  outputTokens: number;
  promptEstimate: number;
  /** USD of provider cost this attempt spent (0 when the attempt charged nothing). */
  usd: number;
  chargeNothing: boolean;
  settings: TryKeySettingsConfig;
  cachedTokenWeight: number;
}

export interface TrySettleResult {
  counted: number;
  real: number;
  usd: number;
  countedLimit: number;
  remainingCounted: number;
  expiresAt: number;
}

/**
 * Settles one attempt against the key: releases its reservation, adds what it really used (or,
 * with no reported usage and streamed output, a prompt-plus-output estimate; an attempt that
 * charged nothing adds nothing), adds the provider cost to the day's spend, and writes the
 * funnel rows the first request and the cap hit each happen once. Returns the key's new totals
 * for the quota headers.
 */
export function trySettle(sql: TryKeySql, input: TrySettleInput): TrySettleResult {
  const { keyId, settings, cachedTokenWeight, now } = input;
  sql.exec("DELETE FROM try_reservations WHERE id = ?", input.reservationId);
  const row = tryKeyById(sql, keyId);
  const countedMax = countedLimit(settings.tryKeyRealTokens, cachedTokenWeight);
  if (!row) return { counted: 0, real: 0, usd: 0, countedLimit: countedMax, remainingCounted: 0, expiresAt: now };
  let counted = 0;
  let real = 0;
  let prompt = 0;
  let cached = 0;
  let output = 0;
  if (!input.chargeNothing) {
    if (input.usage) {
      prompt = Math.max(0, input.usage.promptTokens);
      cached = Math.min(prompt, Math.max(0, input.usage.cachedTokens));
      output = Math.max(0, input.usage.completionTokens);
      counted = chargedTokens(input.usage, cachedTokenWeight);
      real = prompt + output;
    } else if (input.outputTokens > 0) {
      prompt = Math.max(0, realisticPromptTokens(input.promptEstimate));
      output = Math.max(0, input.outputTokens);
      counted = prompt + output;
      real = prompt + output;
    }
  }
  const usd = input.chargeNothing ? 0 : Math.max(0, input.usd);
  const first = !input.chargeNothing && row.first_request_at === null && (counted > 0 || real > 0);
  const newCounted = row.counted + counted;
  const newReal = row.real + real;
  sql.exec(
    `UPDATE try_keys SET counted = counted + ?, real = real + ?, prompt = prompt + ?, cached = cached + ?, output = output + ?, usd = usd + ?,
       requests = requests + ?, first_request_at = COALESCE(first_request_at, ?) WHERE id = ?`,
    counted,
    real,
    prompt,
    cached,
    output,
    usd,
    input.chargeNothing ? 0 : 1,
    first ? now : null,
    keyId,
  );
  if (usd > 0) {
    sql.exec("INSERT INTO try_spend (day, key_id, usd) VALUES (?, ?, ?) ON CONFLICT(day, key_id) DO UPDATE SET usd = usd + excluded.usd", dayStart(now), keyId, usd);
  }
  if (first) recordFunnelEvent(sql, { id: `try_first:${keyId}`, at: now, event: "try_first_request", ...(row.visitor_id ? { visitor: row.visitor_id } : {}), props: { tool: row.tool } as FunnelProps });
  noteTryCap(sql, keyId, row.tool, newCounted, newReal, settings, cachedTokenWeight, now);
  return { counted: newCounted, real: newReal, usd: row.usd + usd, countedLimit: countedMax, remainingCounted: Math.max(0, countedMax - newCounted), expiresAt: row.expires_at };
}

// ─── Claim: carried over by cli-login ────────────────────────────────────────

export type TryClaimResult =
  | { claimed: true; account: number; counted: number; prompt: number; cached: number; output: number; week: number }
  | { claimed: false; reason: "unknown" | "claimed" | "expired" | "ineligible" };

/**
 * Marks a key claimed by `account` (an eligible account, checked by the caller) and returns the
 * usage to add to the account's meter for this week. Claiming a key that is already claimed, is
 * unknown, or is past its 24h returns `claimed: false` and changes nothing. The carried counted
 * tokens are capped at the key's own cap (an unclaimed key never pays past it); the prompt,
 * cached and output counts ride along so the account's usage page shows the same tokens.
 */
export function tryClaimKey(sql: TryKeySql, input: { keyHash: string; account: number; eligible: boolean; settings: TryKeySettingsConfig; cachedTokenWeight: number; now: number }): TryClaimResult {
  const row = sql.exec<TryKeyRow>("SELECT * FROM try_keys WHERE key_hash = ?", input.keyHash).toArray()[0];
  if (!row) return { claimed: false, reason: "unknown" };
  if (row.claimed_by !== null) return { claimed: false, reason: "claimed" };
  if (row.expires_at <= input.now) {
    noteTryExpired(sql, row, input.now);
    return { claimed: false, reason: "expired" };
  }
  if (!input.eligible) return { claimed: false, reason: "ineligible" };
  const counted = carryCounted(row, input.settings.tryKeyRealTokens, input.cachedTokenWeight);
  const week = weekStart(input.now);
  sql.exec(
    "UPDATE try_keys SET claimed_by = ?, claimed_at = ?, carried_week = ?, carried_counted = ?, carried_prompt = ?, carried_cached = ?, carried_output = ? WHERE id = ? AND claimed_by IS NULL",
    input.account,
    input.now,
    week,
    counted,
    row.prompt,
    row.cached,
    row.output,
    row.id,
  );
  recordFunnelEvent(sql, { id: `try_claim:${row.id}`, at: input.now, event: "try_claimed", account: input.account, ...(row.visitor_id ? { visitor: row.visitor_id } : {}), props: { tool: row.tool } as FunnelProps });
  return { claimed: true, account: input.account, counted, prompt: row.prompt, cached: row.cached, output: row.output, week };
}

/** A claimed key's usage that has not yet been moved into the claiming account's week. */
export interface PendingTryCarry {
  id: string;
  counted: number;
  prompt: number;
  cached: number;
  output: number;
}

/**
 * ENG-706 follow-up (Ash, 16 Dec): claimed keys whose carried usage is not in the account's meter
 * yet. `carried_at` is set once the carry lands, so a carry that failed after the claim (the key
 * is already marked claimed) is retried, never lost.
 */
export function pendingTryCarries(sql: TryKeySql, account: number): PendingTryCarry[] {
  return sql
    .exec<{ id: string; carried_counted: number | null; carried_prompt: number | null; carried_cached: number | null; carried_output: number | null }>(
      "SELECT id, carried_counted, carried_prompt, carried_cached, carried_output FROM try_keys WHERE claimed_by = ? AND carried_at IS NULL",
      account,
    )
    .toArray()
    .map((row) => ({ id: row.id, counted: row.carried_counted ?? 0, prompt: row.carried_prompt ?? 0, cached: row.carried_cached ?? 0, output: row.carried_output ?? 0 }));
}

/** Marks a claimed key's carried usage as moved into the account's meter. */
export function markTryCarried(sql: TryKeySql, id: string, now: number): void {
  sql.exec("UPDATE try_keys SET carried_at = ? WHERE id = ? AND carried_at IS NULL", now, id);
}

// ─── Admin report ────────────────────────────────────────────────────────────

export interface TryKeyRefusals {
  datacenter: number;
  blocked: number;
  tor: number;
  ip: number;
  device: number;
  daily_cap: number;
}

/** Counts of one try-key funnel step inside [since, until), for real users and for internal test devices apart. */
export interface TryKeyFunnelCounts {
  issued: number;
  distinctDevices: number;
  firstRequest: number;
  hitCap: number;
  expired: number;
  claimed: number;
}

/** GET /admin/try-keys?since=&until=: the try-key funnel for a window (ENG-723). */
export interface TryKeyWindow extends TryKeyFunnelCounts {
  since: number;
  until: number;
  /** The same counts for keys issued on `tryKeyInternalDevices` (our own test checks), left out of the totals above. */
  internal: TryKeyFunnelCounts;
  /** Issue attempts refused inside the window, by reason (try_refused funnel events). */
  refused: TryKeyRefusals;
  /** Top source groups (referrer, utm_source, utm_campaign) by keys issued, internal test devices excluded. "" means not recorded (keys issued before ENG-935 or by an older dl). */
  bySource: { referrer: string; utmSource: string; utmCampaign: string; keys: number; firstRequest: number; claimed: number }[];
  /** Top client families (dl version, OS) by keys issued, internal test devices excluded. */
  byClient: { dlVersion: string; os: string; keys: number }[];
}

export interface TryKeyReport {
  day: string;
  daySpendUsd: number;
  dailyUsdCap: number;
  issuedToday: number;
  liveKeys: number;
  keys: { id: string; hint: string; state: TryKeyState; tool: string; createdAt: string; expiresAt: string; requests: number; counted: number; realUsed: number; usd: number; claimedBy: string | null }[];
  /** Every account a try key was claimed onto, as `acct_…` (for the paying join; ENG-723). */
  claimedAccounts: string[];
  window?: TryKeyWindow;
}

/** Matches try_keys rows issued on one of the owner's internal test devices (device id or name, case-insensitive). */
function internalDeviceWhere(devices: readonly string[]): { sql: string; params: string[] } | undefined {
  const entries = [...new Set(devices.map((device) => device.trim().toLowerCase()).filter(Boolean))];
  if (entries.length === 0) return undefined;
  const json = JSON.stringify(entries);
  // json_each: the DO SQLite refuses an IN (...) list past 100 bound variables.
  return { sql: "(LOWER(device_id) IN (SELECT value FROM json_each(?)) OR LOWER(COALESCE(device_name, '')) IN (SELECT value FROM json_each(?)))", params: [json, json] };
}

/** The try-key funnel the report carries for a window: SQL counts, internal test devices split out. */
export function tryKeyWindow(sql: TryKeySql, input: { since: number; until: number; internalDevices: readonly string[] }): TryKeyWindow {
  const { since, until } = input;
  const internal = internalDeviceWhere(input.internalDevices);
  const count = (column: "created_at" | "first_request_at" | "cap_hit_at" | "expired_at" | "claimed_at", internalOnly: boolean, distinct = false): number => {
    if (internalOnly && !internal) return 0;
    const params: unknown[] = [since, until];
    let where = `${column} >= ? AND ${column} < ?`;
    if (column !== "created_at") where += ` AND ${column} IS NOT NULL`;
    if (internal) {
      where += internalOnly ? ` AND ${internal.sql}` : ` AND NOT ${internal.sql}`;
      params.push(...internal.params);
    }
    const select = distinct ? "COUNT(DISTINCT device_id)" : "COUNT(*)";
    return sql.exec<{ n: number }>(`SELECT ${select} AS n FROM try_keys WHERE ${where}`, ...params).toArray()[0]?.n ?? 0;
  };
  const funnel = (internalOnly: boolean): TryKeyFunnelCounts => ({
    issued: count("created_at", internalOnly),
    distinctDevices: count("created_at", internalOnly, true),
    firstRequest: count("first_request_at", internalOnly),
    hitCap: count("cap_hit_at", internalOnly),
    expired: count("expired_at", internalOnly),
    claimed: count("claimed_at", internalOnly),
  });
  const refused: TryKeyRefusals = { datacenter: 0, blocked: 0, tor: 0, ip: 0, device: 0, daily_cap: 0 };
  for (const row of sql.exec<{ reason: string | null; n: number }>("SELECT json_extract(props, '$.reason') AS reason, COUNT(*) AS n FROM funnel_events WHERE event = 'try_refused' AND at >= ? AND at < ? GROUP BY reason", since, until).toArray()) {
    if (row.reason !== null && row.reason in refused) refused[row.reason as keyof TryKeyRefusals] = row.n;
  }
  const internalFilter = internal ? ` AND NOT ${internal.sql}` : "";
  const internalParams = internal ? internal.params : [];
  const bySource = sql
    .exec<{ referrer: string; utm_source: string; utm_campaign: string; keys: number; first_request: number; claimed: number }>(
      `SELECT COALESCE(referrer, '') AS referrer, COALESCE(utm_source, '') AS utm_source, COALESCE(utm_campaign, '') AS utm_campaign, COUNT(*) AS keys, SUM(CASE WHEN first_request_at IS NOT NULL THEN 1 ELSE 0 END) AS first_request, SUM(CASE WHEN claimed_at IS NOT NULL THEN 1 ELSE 0 END) AS claimed FROM try_keys WHERE created_at >= ? AND created_at < ?${internalFilter} GROUP BY COALESCE(referrer, ''), COALESCE(utm_source, ''), COALESCE(utm_campaign, '') ORDER BY keys DESC LIMIT 20`,
      since,
      until,
      ...internalParams,
    )
    .toArray()
    .map((row) => ({ referrer: row.referrer, utmSource: row.utm_source, utmCampaign: row.utm_campaign, keys: row.keys, firstRequest: row.first_request, claimed: row.claimed }));
  const byClient = sql
    .exec<{ dl_version: string; os: string; keys: number }>(
      `SELECT COALESCE(dl_version, '') AS dl_version, COALESCE(os, '') AS os, COUNT(*) AS keys FROM try_keys WHERE created_at >= ? AND created_at < ?${internalFilter} GROUP BY COALESCE(dl_version, ''), COALESCE(os, '') ORDER BY keys DESC LIMIT 20`,
      since,
      until,
      ...internalParams,
    )
    .toArray()
    .map((row) => ({ dlVersion: row.dl_version, os: row.os, keys: row.keys }));
  return { since, until, ...funnel(false), internal: funnel(true), refused, bySource, byClient };
}

/** GET /admin/try-keys: the day's provider cost against the $20 cap, live key count and recent keys; with since/until, the window's funnel. */
export function tryKeyReport(sql: TryKeySql, input: { settings: TryKeySettingsConfig; cachedTokenWeight: number; now: number; limit?: number; since?: number; until?: number }): TryKeyReport {
  const { settings, now } = input;
  const day = dayStart(now);
  sql.exec("DELETE FROM try_reservations WHERE expires_at <= ?", now);
  const rows = sql.exec<TryKeyRow>("SELECT * FROM try_keys ORDER BY created_at DESC LIMIT ?", Math.min(200, Math.max(1, input.limit ?? 50))).toArray();
  const live = sql.exec<{ n: number }>(
    "SELECT COUNT(*) AS n FROM try_keys WHERE claimed_by IS NULL AND expires_at > ? AND counted < ? AND real < ?",
    now,
    countedLimit(settings.tryKeyRealTokens, input.cachedTokenWeight),
    settings.tryKeyRealTokens,
  ).toArray()[0]?.n ?? 0;
  const issuedToday = sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM try_keys WHERE created_at >= ?", day).toArray()[0]?.n ?? 0;
  const claimedAccounts = sql
    .exec<{ claimed_by: number }>("SELECT DISTINCT claimed_by FROM try_keys WHERE claimed_by IS NOT NULL ORDER BY claimed_by")
    .toArray()
    .map((row) => `acct_${row.claimed_by.toString(36)}`);
  const window =
    input.since !== undefined && input.until !== undefined
      ? tryKeyWindow(sql, { since: input.since, until: input.until, internalDevices: settings.tryKeyInternalDevices })
      : undefined;
  return {
    day: new Date(day).toISOString().slice(0, 10),
    daySpendUsd: tryDaySpend(sql, now),
    dailyUsdCap: settings.tryKeyDailyUsd,
    issuedToday,
    liveKeys: live,
    keys: rows.map((row) => ({
      id: row.id,
      hint: row.hint,
      state: tryKeyState(row, settings.tryKeyRealTokens, input.cachedTokenWeight, now),
      tool: row.tool,
      createdAt: new Date(row.created_at).toISOString(),
      expiresAt: new Date(row.expires_at).toISOString(),
      requests: row.requests,
      counted: row.counted,
      realUsed: row.real,
      usd: row.usd,
      claimedBy: row.claimed_by === null ? null : `acct_${row.claimed_by.toString(36)}`,
      source: {
        utmSource: row.utm_source,
        utmMedium: row.utm_medium,
        utmCampaign: row.utm_campaign,
        utmContent: row.utm_content,
        referrer: row.referrer,
        dlVersion: row.dl_version,
        os: row.os,
        country: row.country,
      },
    })),
    claimedAccounts,
    ...(window ? { window } : {}),
  };
}

// ─── Copy (the sign-in / claim lines) ────────────────────────────────────────

/** `try_model_limited`: any model but DeepSeek V4.1 Flash on a try key. */
export function tryModelLimitedMessage(modelName: string): string {
  return `Try dl works with DeepSeek V4.1 Flash 1214 only. Run \`dl login\` to use ${modelName} and keep going.`;
}

export type TryLimitReason = "try_spent" | "try_expired" | "try_daily_cap";

/** `try_limited`: the 402 at a key's cap, its 24h, or the day's shared cap. Same style as the Free cap-hit line. */
export function tryLimitedMessage(reason: TryLimitReason, settings: Pick<TryKeySettingsConfig, "tryKeyRealTokens" | "tryKeyHours"> & { freePlanWeeklyRealTokens: number }): string {
  const free = formatTokens(settings.freePlanWeeklyRealTokens).replace(/k$/, "K");
  const carry = `Run \`dl login\` to keep going: your usage carries over and you get the Free plan's ${free} tokens a week.`;
  if (reason === "try_spent") return `You've used all ${formatTokens(settings.tryKeyRealTokens)} try tokens. ${carry}`;
  if (reason === "try_expired") return `Your ${settings.tryKeyHours}-hour dl trial has ended. ${carry}`;
  return `That's all the free try for today. ${carry}`;
}

export const TRY_CLAIMED_MESSAGE = "this trial key moved to your account, restart dl to keep going";
export const TRY_UNSUPPORTED_MESSAGE = "Try keys are used directly by dl: they don't make harness keys. Run `dl login` to use dl claude and the other agents.";
export const TRY_DISABLED_MESSAGE = "Try dl with no sign-in isn't available right now. Sign in to use dl.";
export const TRY_SOURCE_LIMIT_MESSAGE = "Too many free tries from this network or device. Sign in to use dl.";
export const TRY_DATACENTER_MESSAGE = "This network can't use the free try. Sign in to use dl.";
export const TRY_DAILY_CAP_MESSAGE = "That's all the free tries for today. Sign in to use dl.";
export const TRY_DAILY_CAP_SERVING_MESSAGE = "That's all the free try for today. Run `dl login` to keep going: your usage carries over.";

/** The 401 on a revoked (claimed) try key (Ash, 16 Dec): the user is told what to do, no sign-in hint. */
export function tryClaimedError(): Response {
  return Response.json(
    { error: { code: "try_claimed", message: TRY_CLAIMED_MESSAGE, signIn: false } },
    { status: 401, headers: { "content-type": "application/json; charset=utf-8", "www-authenticate": 'Bearer error="invalid_token"', "cache-control": "no-store" } },
  );
}
