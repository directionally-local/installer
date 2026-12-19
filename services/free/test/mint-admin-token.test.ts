import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ADMIN_TTL_SECONDS, ISSUER, jwtSigningKey, parseArgs, signAdminToken } from "../scripts/mint-admin-token.mjs";
import { verifyJwt } from "../../shared/src/jwt.js";
import { subkey, subkeyBytes } from "../../shared/src/keys.js";

/**
 * ENG-802: the CI admin token mints the same typ-"admin" JWT the Worker verifies (HS256 under
 * the "jwt" subkey of TOKEN_SIGNING_KEY, services/free/src/app.ts adminSession).
 */

const SECRET = "s".repeat(48);
const NOW = 1_797_660_000;

describe("mint-admin-token", () => {
  it("mints a token the Worker's verifyJwt accepts with the jwt subkey", async () => {
    const token = signAdminToken({ signingKey: SECRET, githubId: 900000001, login: "staging-admin", nowSeconds: NOW });
    const claims = await verifyJwt(token, await subkey(SECRET, "jwt"), NOW);
    assert.ok(claims, "verifyJwt must accept the minted token");
    assert.equal(claims!.iss, ISSUER);
    assert.equal(claims!.iss, "directionallylocal-free");
    assert.equal(claims!.typ, "admin");
    assert.equal(claims!.sub, "900000001");
    assert.equal(claims!.login, "staging-admin");
    assert.equal(typeof claims!.sid, "string");
    assert.equal(claims!.iat, NOW);
    assert.equal(claims!.exp, NOW + ADMIN_TTL_SECONDS);
    assert.equal(ADMIN_TTL_SECONDS, 3600);
  });

  it("does not verify under a different signing key or after expiry", async () => {
    const token = signAdminToken({ signingKey: SECRET, githubId: 42, login: "someone", nowSeconds: NOW });
    assert.equal(await verifyJwt(token, await subkey("x".repeat(48), "jwt"), NOW), undefined);
    assert.equal(await verifyJwt(token, await subkey(SECRET, "jwt"), NOW + ADMIN_TTL_SECONDS + 60), undefined);
  });

  it("derives the same jwt subkey bytes as the Worker's Web Crypto HKDF (Node crypto vs shared keys)", async () => {
    const mine = jwtSigningKey(SECRET);
    const theirs = await subkeyBytes(SECRET, "jwt");
    assert.deepEqual([...mine], [...theirs]);
    const token = signAdminToken({ signingKey: SECRET, githubId: 7, login: "admin", nowSeconds: NOW, sid: "ci_test" });
    const claims = await verifyJwt(token, await subkey(SECRET, "jwt"), NOW);
    assert.equal(claims?.sid, "ci_test");
  });

  it("refuses a short signing key, a non-numeric github id and an empty login", () => {
    assert.throws(() => signAdminToken({ signingKey: "short", githubId: 1, login: "a", nowSeconds: NOW }), /at least 32 bytes/);
    assert.throws(() => signAdminToken({ signingKey: SECRET, githubId: "abc", login: "a", nowSeconds: NOW }), /positive integer/);
    assert.throws(() => signAdminToken({ signingKey: SECRET, githubId: 1, login: "", nowSeconds: NOW }), /login is required/);
  });

  it("parses its CLI flags", () => {
    assert.deepEqual(parseArgs(["--out=STAGING_ADMIN_TOKEN", "--key-env=K", "--id-env=I", "--login-env=L"]), {
      out: "STAGING_ADMIN_TOKEN",
      keyEnv: "K",
      idEnv: "I",
      loginEnv: "L",
      help: false,
    });
    assert.equal(parseArgs([]).out, "SMOKE_ADMIN_TOKEN");
    assert.throws(() => parseArgs(["--nope"]), /unknown argument/);
  });
});
