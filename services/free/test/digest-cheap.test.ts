import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { createService, MODEL, NOW, type Service } from "./harness.js";
import { readFreeConfig } from "../src/config.js";
import { policyOf } from "../src/queue.js";
import { dashboardData } from "../src/dashboard-data.js";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** NOW is Wed 2026-11-04 12:00 UTC; the digest at 01:00 that day reports Tue 2026-11-03. */
const TUESDAY = Date.parse("2026-11-03T00:00:00Z");
const DIGEST_AT = Date.parse("2026-11-04T01:00:00Z");

/** The directory object's in-memory database and its live object. */
function directoryEntry(service: Service): { state: { db: DatabaseSync; storage: { sql: any } }; object: any } {
  service.directory();
  return service.namespaces.DIRECTORY!.instances.get("directory") as never;
}

describe("daily digest reads only the two dashboard numbers it needs (ENG-1180)", () => {
  it("matches dashboardData's installs and queue waiting without calling dashboardData", async () => {
    const service = await createService({ OPEN_ADMISSION: "true", LUMINAL_CREDIT_USD: "2000" });
    const directory = service.directory();
    const entry = directoryEntry(service);
    const db = entry.state.db;
    const day = TUESDAY / DAY;

    // Installs on the digest day: two ok, one failed; a different day's rows must not count.
    const install = { arch: "arm64", dlVersion: "0.15.0", via: "home" } as const;
    await directory.countInstall({ ...install, os: "linux", mode: "server", result: "ok", failedStep: "" }, day);
    await directory.countInstall({ ...install, os: "linux", mode: "server", result: "ok", failedStep: "" }, day);
    await directory.countInstall({ ...install, os: "linux", mode: "server", result: "failed", failedStep: "dl_up" }, day);
    await directory.countInstall({ ...install, os: "darwin", mode: "laptop", result: "ok", failedStep: "" }, day - 1);
    await directory.countInstall({ ...install, os: "darwin", mode: "laptop", result: "failed", failedStep: "node" }, day - 1);

    // One person waiting in the queue, one already admitted.
    db.prepare("INSERT INTO queue (github_id, queued_at, admitted_at, admitted_how) VALUES (?, ?, NULL, NULL)").run(901, TUESDAY + HOUR);
    db.prepare("INSERT INTO queue (github_id, queued_at, admitted_at, admitted_how) VALUES (?, ?, ?, 'weekly')").run(902, TUESDAY + 2 * HOUR, TUESDAY + 3 * HOUR);

    // What dashboardData would report for the digest day (as of the end of that day).
    const policy = policyOf(readFreeConfig(service.env));
    const until = Math.floor(DIGEST_AT / DAY) * DAY;
    const end = until - 1;
    const expected = dashboardData(entry.state.storage.sql, {
      now: end,
      adminIds: policy.adminIds,
      limits: { weeklyTokens: policy.weeklyTokens, weeklyUsd: policy.perPersonWeeklyUsdCap ?? null },
    });
    const expectedDay = expected.installFunnel.days[0]!;
    assert.equal(expectedDay.installsOk, 2);
    assert.equal(expectedDay.installsFailed, 1);
    assert.equal(expected.queue.waiting, 1);

    // Spy on the database's prepare to count statements and prove dashboardData is not called.
    const statements: string[] = [];
    const prepare = db.prepare.bind(db);
    db.prepare = ((query: string) => {
      statements.push(query);
      return prepare(query);
    }) as typeof db.prepare;
    let digest: Awaited<ReturnType<typeof directory.dailyDigest>>;
    try {
      digest = await directory.dailyDigest(DIGEST_AT, policy, false);
    } finally {
      db.prepare = prepare;
    }
    assert.ok(digest);
    assert.ok(statements.length > 0);
    // dashboardData's 12-week scans are the expensive statements; none of them may run here.
    for (const statement of statements) {
      assert.doesNotMatch(statement, /FROM daily_activity WHERE day >= \? AND .*GROUP BY github_id, week/s, "dashboardData's personWeeks scan ran");
      assert.doesNotMatch(statement, /FROM daily_activity WHERE day >= \? AND .*GROUP BY day, result/s, "dashboardData's install funnel scan ran");
    }
    assert.ok(statements.some((s) => /FROM install_daily WHERE day = \?/.test(s)), "the cheap install query ran");
    assert.ok(statements.some((s) => /SUM\(admitted_at IS NULL\) AS waiting FROM queue/.test(s)), "the cheap queue query ran");

    // The digest's numbers match what dashboardData would have given.
    assert.match(digest.text, new RegExp("\\nInstalls: 2 finished, 1 failed\\n"));
    assert.match(digest.text, new RegExp("\\nQueue: 1 waiting\\n"));
  });
});
