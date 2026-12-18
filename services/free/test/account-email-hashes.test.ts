import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { NOW, createService, type Service } from "./harness.js";
import { adminCookie } from "./admin-web.js";
import { accountEmailHashes, emailHashInputs } from "../src/account-email-hashes.js";

/**
 * ENG-769: GET /admin/queries/account-email-hashes. Hashes only, never plaintext; every email
 * tied to a dl.new account, any status.
 */

const sha256 = (input: string) => createHash("sha256").update(input, "utf8").digest("hex");

/** The Directory's own SQLite, to seed the rows the endpoint reads. */
function dbOf(service: Service): DatabaseSync {
  service.directory();
  return (service.namespaces.DIRECTORY!.instances.get("directory")!.state as unknown as { db: DatabaseSync }).db;
}

function seed(db: DatabaseSync): void {
  const person = db.prepare(
    "INSERT INTO people (github_id, login, status, admitted_at, admitted_via, email, email_norm) VALUES (?, ?, ?, ?, 'web', ?, ?)",
  );
  person.run(101, "alice", "active", NOW, "Alice@Example.com", "alice@example.com");
  person.run(102, "blocked", "blocked", NOW, "blocked@example.org", "blocked@example.org");
  person.run(103, "dotted", "active", NOW, null, "dotted.person@gmail.com");

  const identity = db.prepare("INSERT INTO identities (kind, subject, account, label, created_at) VALUES (?, ?, ?, ?, ?)");
  identity.run("email", "emailuser@example.net", 101, "EmailUser@example.net", NOW);
  identity.run("google", "google-sub-1", 101, "google.user@example.com", NOW);

  db.prepare("INSERT INTO paid_checkouts (session_id, plan, email, paid_at) VALUES (?, ?, ?, ?)").run("cs_test_1", "plus", "buyer@example.com", NOW);
  db.prepare("INSERT INTO free_plans (account, github_id, email_norm, started_at) VALUES (?, ?, ?, ?)").run(104, 104, "freeplan@example.com", NOW);
  db.prepare("INSERT INTO trials (id, kind, email_norm, limit_counted, started_at) VALUES (?, ?, ?, ?, ?)").run("nocard:105", "nocard", "trial@example.com", 1000, NOW);
}

describe("account email hashes: pure", () => {
  it("hashes the lowercased address and, when different, the Gmail-normalized form", () => {
    assert.deepEqual(emailHashInputs(" Alice@Example.com "), ["alice@example.com"]);
    assert.deepEqual(emailHashInputs("Jane.Doe+news@googlemail.com"), ["jane.doe+news@googlemail.com", "janedoe@gmail.com"]);
  });

  it("returns sorted unique SHA-256 hex digests and ignores blanks and nulls", async () => {
    const hashes = await accountEmailHashes([" Alice@Example.com ", "alice@example.com", "", "   ", null, undefined, "Jane.Doe+news@googlemail.com"]);
    const expected = [sha256("alice@example.com"), sha256("jane.doe+news@googlemail.com"), sha256("janedoe@gmail.com")].sort();
    assert.deepEqual(hashes, expected);
    assert.equal(new Set(hashes).size, hashes.length);
    for (const hash of hashes) assert.match(hash, /^[0-9a-f]{64}$/);
    assert.deepEqual(await accountEmailHashes(["", "  ", null, undefined]), []);
  });
});

describe("GET /admin/queries/account-email-hashes", () => {
  async function scenario(): Promise<{ service: Service; cookie: string }> {
    const service = await createService({ OPEN_ADMISSION: "true" });
    seed(dbOf(service));
    const cookie = await adminCookie(service);
    return { service, cookie };
  }

  it("returns hashes of every account email, any status, and never plaintext", async () => {
    const { service, cookie } = await scenario();
    const response = await service.request("GET", "/admin/queries/account-email-hashes", { headers: { cookie } });
    assert.equal(response.status, 200, await response.clone().text());
    const text = await response.clone().text();
    const body = (await response.json()) as { query: string; algorithm: string; total: number; hashes: string[] };
    assert.equal(body.query, "account-email-hashes");
    assert.equal(body.algorithm, "sha256");
    assert.equal(body.total, body.hashes.length);
    assert.equal(new Set(body.hashes).size, body.hashes.length);
    assert.deepEqual(body.hashes, [...body.hashes].sort());
    for (const hash of body.hashes) assert.match(hash, /^[0-9a-f]{64}$/);

    const expected = [
      "alice@example.com",
      "blocked@example.org",
      "dotted.person@gmail.com",
      "dottedperson@gmail.com",
      "emailuser@example.net",
      "google.user@example.com",
      "buyer@example.com",
      "freeplan@example.com",
      "trial@example.com",
    ].map(sha256);
    for (const hash of expected) assert.ok(body.hashes.includes(hash), `missing hash for ${hash}`);

    const plaintext = [
      "Alice@Example.com",
      "alice@example.com",
      "blocked@example.org",
      "dotted.person@gmail.com",
      "dottedperson@gmail.com",
      "emailuser@example.net",
      "EmailUser@example.net",
      "google.user@example.com",
      "buyer@example.com",
      "freeplan@example.com",
      "trial@example.com",
    ];
    for (const address of plaintext) assert.ok(!text.includes(address), `leaked ${address}`);
    assert.ok(!text.includes("@"), "the response carries no email addresses");
  });

  it("refuses a non-admin, a write and a limit", async () => {
    const { service, cookie } = await scenario();
    const user = (await service.signIn({ id: 4242, login: "someone" })).access_token;
    assert.equal((await service.request("GET", "/admin/queries/account-email-hashes", { token: user })).status, 401);
    assert.equal((await service.request("POST", "/admin/queries/account-email-hashes", { headers: { cookie }, body: {} })).status, 405);
    assert.equal((await service.request("GET", "/admin/queries/account-email-hashes?limit=5", { headers: { cookie } })).status, 400);
  });

  it("is listed by GET /admin/queries", async () => {
    const { service, cookie } = await scenario();
    const response = await service.request("GET", "/admin/queries", { headers: { cookie } });
    assert.equal(response.status, 200);
    const body = (await response.json()) as { queries: Array<{ name: string; description: string }> };
    const query = body.queries.find((entry) => entry.name === "account-email-hashes");
    assert.ok(query, "account-email-hashes is listed");
    assert.match(query.description, /SHA-256/);
  });
});
