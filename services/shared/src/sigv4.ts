/**
 * AWS Signature Version 4 for the one thing the backup needs: signing an S3 request with the
 * Authorization header. Web Crypto only, no dependencies, so `services/free` and
 * `services/name` can import it and still deploy to Serverless Objects and celld
 * (`scripts/check-portable-apis.mjs` allows relative imports only).
 *
 * The signer signs exactly the headers it is given (lowercased). `host`, `x-amz-date` and
 * `x-amz-content-sha256` are filled in when missing. Checked against AWS's published examples
 * in `services/shared/test/sigv4.test.ts`.
 */

/** One request to sign. */
export interface SignInput {
  accessKeyId: string;
  secretAccessKey: string;
  /** `us-east-1` for the backup bucket. */
  region: string;
  /** `s3`. */
  service: string;
  method: string;
  /** The full request URL; its path is canonicalised. A query string is sorted and encoded. */
  url: string;
  /** Every header to sign, by any casing. `host` is required. */
  headers: Record<string, string>;
  /** Hex SHA-256 of the request body (`e3b0c442…` for an empty body). */
  payloadHash: string;
  /** When to sign (tests pass AWS's example dates). Default: now. */
  now?: Date;
}

export interface SignedRequest {
  /** The headers to send: the input's, lowercased, plus `x-amz-date`, the payload hash and `authorization`. */
  headers: Record<string, string>;
  authorization: string;
}

const encoder = new TextEncoder();

function hex(bytes: Uint8Array): string {
  let out = "";
  for (const byte of bytes) out += byte.toString(16).padStart(2, "0");
  return out;
}

async function sha256Hex(text: string): Promise<string> {
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(text))));
}

async function hmac(key: Uint8Array<ArrayBuffer>, message: string): Promise<Uint8Array<ArrayBuffer>> {
  const imported = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", imported, encoder.encode(message)));
}

/** RFC 3986 encoding of one path segment: `encodeURIComponent`, with the characters AWS also escapes. */
function uriEncode(segment: string): string {
  return encodeURIComponent(segment).replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
}

function safeDecode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/** S3's canonical URI: every path segment encoded once, `/` separators kept as they are. */
export function canonicalUri(pathname: string): string {
  if (!pathname) return "/";
  return pathname.split("/").map((segment) => uriEncode(safeDecode(segment))).join("/");
}

/** The canonical query string: pairs encoded, sorted by name then value. Empty for no query. */
export function canonicalQuery(search: string): string {
  if (!search || search === "?") return "";
  return [...new URLSearchParams(search)]
    .map(([name, value]) => [uriEncode(name), uriEncode(value)] as const)
    .sort(([aName, aValue], [bName, bValue]) => (aName === bName ? (aValue < bValue ? -1 : aValue > bValue ? 1 : 0) : aName < bName ? -1 : 1))
    .map(([name, value]) => `${name}=${value}`)
    .join("&");
}

/** `20150830T123600Z` and `20150830` for a moment. */
export function amzDate(date: Date): { amz: string; dateStamp: string } {
  const iso = date.toISOString();
  const dateStamp = iso.slice(0, 10).replace(/-/g, "");
  return { amz: `${dateStamp}T${iso.slice(11, 19).replace(/:/g, "")}Z`, dateStamp };
}

/** The canonical headers block and the `SignedHeaders` list, both from the same sorted set. */
export function canonicalHeaders(headers: Record<string, string>): { block: string; signedHeaders: string } {
  const entries = Object.entries(headers)
    .map(([name, value]) => [name.toLowerCase().trim(), value.trim().replace(/\s+/g, " ")] as const)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return {
    block: entries.map(([name, value]) => `${name}:${value}\n`).join(""),
    signedHeaders: entries.map(([name]) => name).join(";"),
  };
}

/** Signs the request and returns the headers to send. */
export async function signAwsRequest(input: SignInput): Promise<SignedRequest> {
  const url = new URL(input.url);
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(input.headers)) headers[name.toLowerCase()] = value;
  if (!headers.host) headers.host = url.host;

  const signedAt = input.now ?? new Date();
  if (!headers["x-amz-date"]) headers["x-amz-date"] = amzDate(signedAt).amz;
  // S3 requires the payload hash as a signed header. Other services (and AWS's general test
  // vectors) sign only what the caller gives, so it is added for S3 alone.
  if (input.service === "s3" && !headers["x-amz-content-sha256"]) headers["x-amz-content-sha256"] = input.payloadHash;

  const amz = headers["x-amz-date"]!;
  const dateStamp = amz.slice(0, 8);
  const scope = `${dateStamp}/${input.region}/${input.service}/aws4_request`;
  const canonical = canonicalHeaders(headers);

  const canonicalRequest = [input.method.toUpperCase(), canonicalUri(url.pathname), canonicalQuery(url.search), canonical.block, canonical.signedHeaders, input.payloadHash].join("\n");
  const stringToSign = ["AWS4-HMAC-SHA256", amz, scope, await sha256Hex(canonicalRequest)].join("\n");

  const kDate = await hmac(encoder.encode(`AWS4${input.secretAccessKey}`), dateStamp);
  const kRegion = await hmac(kDate, input.region);
  const kService = await hmac(kRegion, input.service);
  const kSigning = await hmac(kService, "aws4_request");
  const signature = hex(await hmac(kSigning, stringToSign));

  const authorization = `AWS4-HMAC-SHA256 Credential=${input.accessKeyId}/${scope}, SignedHeaders=${canonical.signedHeaders}, Signature=${signature}`;
  return { headers: { ...headers, authorization }, authorization };
}

/** Lowercase hex SHA-256 of a body. */
export async function sha256BytesHex(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));
}
