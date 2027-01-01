import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createService } from "./harness.js";
import { adminCookie } from "./admin-web.js";
import { accountIdOf } from "../src/accounts.js";

const PATH = "/admin/analytics/customer-map.json";

describe("ENG-1228 admin customer map", () => {
  it("returns the customers table as customer_id -> acct_<base36>", async () => {
    const service = await createService({});
    await service.directory().mapCustomer("cus_test1", 4242);
    await service.directory().mapCustomer("cus_test2", 97);
    const response = await service.request("GET", PATH, { headers: { cookie: await adminCookie(service) } });
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.deepEqual(await response.json(), { cus_test1: accountIdOf(4242), cus_test2: accountIdOf(97) });
  });

  it("stays readable while adminReportsOff is on", async () => {
    const service = await createService({});
    await service.directory().mapCustomer("cus_test1", 4242);
    const cookie = await adminCookie(service);
    const off = await service.request("POST", "/admin/config", { headers: { cookie, origin: "https://free.test" }, body: { adminReportsOff: true } });
    assert.equal(off.status, 200, await off.clone().text());
    const response = await service.request("GET", PATH, { headers: { cookie } });
    assert.equal(response.status, 200, await response.clone().text());
    assert.deepEqual(await response.json(), { cus_test1: accountIdOf(4242) });
  });

  it("rejects non-GET methods with 405", async () => {
    const service = await createService({});
    const response = await service.request("POST", PATH, { headers: { cookie: await adminCookie(service), origin: "https://free.test" }, body: {} });
    assert.equal(response.status, 405);
  });

  it("refuses requests without an admin session", async () => {
    const service = await createService({});
    const response = await service.request("GET", PATH);
    assert.ok(response.status >= 401, `status ${response.status}`);
  });
});
