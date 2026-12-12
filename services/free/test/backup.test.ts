import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { gunzipSync } from "node:zlib";
import { createService, type Service } from "./harness.js";

/** ENG-574: the free service's export endpoint the dl-test backup puller reads. */

const TOKEN = "export-token-test";
const VARS = {
  OPEN_ADMISSION: "true",
  REQUIRE_GITHUB_ACTIVITY: "false",
  FULL_MIN_ACCOUNT_AGE_DAYS: "0",
  FULL_MIN_PUBLIC_REPOS: "0",
  FULL_MIN_CONTRIBUTIONS: "0",
  STARTER_WEEKLY_TOKENS: "0",
  NETWORK_SIGNUPS_PER_DAY: "1000",
  DOMAIN_SIGNUPS_PER_DAY: "1000",
  DL_EXPORT_TOKEN: TOKEN,
};

const PATH = "/admin/export/durable-objects";
const NOW = Date.parse("2026-12-12T00:45:00Z"); // 08:45 SGT

type Line = Record<string, unknown>;

async function service(vars: Record<string, string> = VARS): Promise<Service> {
  const target = await createService(vars);
  target.clock.now = NOW;
  return target;
}

async function signIn(target: Service, id: number): Promise<void> {
  await target.signIn({ id, login: `person${id}`, createdAt: "2019-01-01T00:00:00Z", publicRepos: 3 });
}

async function exportLines(target: Service, options: { token?: string | null; method?: string } = {}): Promise<{ status: number; response: Response; lines: Line[] }> {
  const headers: Record<string, string> = {};
  if (options.token !== null) headers.authorization = `Bearer ${options.token ?? TOKEN}`;
  const response = await target.request(options.method ?? "POST", PATH, { headers });
  if (response.status !== 200) return { status: response.status, response, lines: [] };
  const bytes = new Uint8Array(await response.arrayBuffer());
  assert.deepEqual([bytes[0], bytes[1]], [0x1f, 0x8b], "the body is gzip");
  const text = gunzipSync(Buffer.from(bytes)).toString("utf8");
  assert.ok(text.endsWith("\n"), "every line, header included, ends with a newline");
  return { status: response.status, response, lines: text.slice(0, -1).split("\n").map((entry) => JSON.parse(entry) as Line) };
}

describe("POST /admin/export/durable-objects", () => {
  it("streams gzipped NDJSON: the header counts exactly match the object lines", async () => {
    const target = await service();
    await signIn(target, 501);
    await signIn(target, 502);

    const { status, response, lines } = await exportLines(target);
    assert.equal(status, 200);
    assert.equal(response.headers.get("content-type"), "application/gzip");
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.get("content-encoding"), null, "no Content-Encoding: the client gets the gzip bytes");

    const header = lines[0]!;
    assert.equal(header.type, "header");
    assert.equal(header.service, "free");
    assert.equal(header.sgtDate, "2026-12-12");
    assert.equal(header.exportedAt, new Date(NOW).toISOString());
    const counts = header.counts as Record<string, number>;
    assert.equal(counts.directory, 1);
    assert.equal(counts.auth, 1);
    assert.equal(counts.status, 1);
    assert.equal(counts.account, 2);
    assert.equal(counts.people, 2);
    assert.equal(counts.objects, 5);
    assert.deepEqual(header.excluded, [{ class: "RateLimiterObject", reason: "throwaway token buckets and nonces, not user data" }]);

    const objects = lines.slice(1);
    assert.equal(objects.length, counts.objects);
    assert.ok(objects.every((entry) => entry.type === "object"));
    assert.deepEqual(
      objects.map((entry) => entry.kind).sort(),
      ["account", "account", "auth", "directory", "status"],
    );
    // Every account in the directory is in the export, with its tables.
    const accounts = objects.filter((entry) => entry.kind === "account").map((entry) => entry.name).sort();
    assert.deepEqual(accounts, ["gh:501", "gh:502"]);
    assert.ok(objects.every((entry) => typeof entry.tables === "object" && entry.tables !== null));
  });

  it("exports an empty service: header and the three singletons, no accounts", async () => {
    const target = await service();
    const { lines } = await exportLines(target);
    const counts = lines[0]!.counts as Record<string, number>;
    assert.equal(counts.account, 0);
    assert.equal(counts.objects, 3);
    assert.equal(lines.length - 1, 3);
  });

  it("is 404 without the secret, 401 for a wrong or missing bearer, 405 for a GET", async () => {
    const disabled = await service({ ...VARS, DL_EXPORT_TOKEN: "" });
    assert.equal((await exportLines(disabled)).status, 404);

    const target = await service();
    assert.equal((await exportLines(target, { token: "wrong" })).status, 401);
    assert.equal((await exportLines(target, { token: null })).status, 401);
    assert.equal((await exportLines(target, { method: "GET" })).status, 405);
  });

  it("rate-limits a network to 5 requests a minute (the sixth is a 429)", async () => {
    const target = await service();
    for (let index = 0; index < 5; index++) {
      assert.equal((await exportLines(target)).status, 200, `request ${index + 1}`);
    }
    const sixth = await exportLines(target);
    assert.equal(sixth.status, 429);
    assert.ok(sixth.response.headers.get("retry-after"));
  });
});
