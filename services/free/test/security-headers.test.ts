import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createService } from "./harness.js";

const HSTS = "max-age=31536000; includeSubDomains";

describe("security headers (ENG-1076)", () => {
  it("sets HSTS on GET /health", async () => {
    const service = await createService();
    const response = await service.request("GET", "/health");
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("strict-transport-security"), HSTS);
  });

  it("sets HSTS on GET /v1/plans", async () => {
    const service = await createService();
    const response = await service.request("GET", "/v1/plans");
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("strict-transport-security"), HSTS);
  });

  it("sets HSTS on an unauthenticated API request (401)", async () => {
    const service = await createService();
    const response = await service.request("GET", "/v1/me");
    assert.equal(response.status, 401);
    assert.equal(response.headers.get("strict-transport-security"), HSTS);
  });

  it("sets HSTS on a redirect response", async () => {
    const service = await createService();
    const response = await service.request("GET", "/", { origin: "https://admin.directionallylocal.com" });
    assert.equal(response.status, 302);
    assert.equal(response.headers.get("location"), "/admin");
    assert.equal(response.headers.get("strict-transport-security"), HSTS);
  });
});
