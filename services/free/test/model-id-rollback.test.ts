import { it } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { createService } from "./harness.js";
import { accountObjectName } from "../src/accounts.js";
import { DEEPSEEK_ALIAS_MODEL as OLD, DEEPSEEK_MODEL as NEW } from "../src/models.js";
import { MODEL_ID_1214_V2 } from "../src/model-id-migration.js";
import { weekStart } from "../src/week.js";

const { AccountObject } = await import("../src/account-object.js");
const { DirectoryObject } = await import("../src/directory-object.js");

it("reconciles rollback Account usage and grant-only writes despite the v2 marker", async () => {
  const service = await createService({ OPEN_ADMISSION: "true", LUMINAL_API_KEY: "k" });
  service.account(100);
  const { state } = service.namespaces.ACCOUNT!.instances.get(accountObjectName(100))!;
  const db = (state as unknown as { db: DatabaseSync }).db;
  const construct = () => new AccountObject(state as never, service.env as never);
  const week = weekStart(service.clock.now);
  db.prepare("INSERT INTO model_usage (week_start, model, counted) VALUES (?, ?, 11)").run(week, OLD);
  db.prepare("DELETE FROM meta WHERE key = ?").run(MODEL_ID_1214_V2);
  construct();
  assert.equal(db.prepare("SELECT value FROM meta WHERE key = ?").get(MODEL_ID_1214_V2)?.value, "1");
  db.prepare("INSERT INTO model_usage (week_start, model, counted) VALUES (?, ?, 7)").run(week, OLD);
  construct();
  assert.deepEqual(db.prepare("SELECT model, counted FROM model_usage").all().map((row) => ({ ...row })), [{ model: NEW, counted: 18 }]);
  construct();
  assert.equal(db.prepare("SELECT counted FROM model_usage").get()?.counted, 18);

  // No old usage remains: a grant alone still invalidates the marker.
  db.prepare("INSERT INTO topups (id, tokens, used, created_at, expires_at, model) VALUES ('rollback-grant', 100, 0, 1, 9999999999999, ?)").run(OLD);
  construct();
  assert.equal(db.prepare("SELECT model FROM topups WHERE id = 'rollback-grant'").get()?.model, NEW);
  db.prepare("INSERT INTO reservations (id, amount, created_at, expires_at, model) VALUES ('rollback-reservation', 1, 1, 9999999999999, ?)").run(OLD);
  construct();
  assert.equal(db.prepare("SELECT model FROM reservations WHERE id = 'rollback-reservation'").get()?.model, NEW);

  // Failure with an existing marker remains non-fatal and retryable.
  db.prepare("INSERT INTO model_usage (week_start, model, counted) VALUES (?, ?, 3)").run(week, OLD);
  db.exec("CREATE TRIGGER reject_rollback_merge BEFORE UPDATE ON model_usage BEGIN SELECT RAISE(ABORT, 'forced rollback merge failure'); END");
  let retry!: InstanceType<typeof AccountObject>;
  assert.doesNotThrow(() => { retry = construct(); });
  assert.equal(db.prepare("SELECT counted FROM model_usage WHERE model = ?").get(OLD)?.counted, 3);
  db.exec("DROP TRIGGER reject_rollback_merge");
  await retry.meters(service.clock.now);
  assert.equal(db.prepare("SELECT counted FROM model_usage WHERE model = ?").get(NEW)?.counted, 21);
  assert.equal(db.prepare("SELECT 1 FROM model_usage WHERE model = ?").get(OLD), undefined);
});

it("reconciles Directory rollback counters and standalone share, cooldown, override and asked-model writes", async () => {
  const service = await createService({ OPEN_ADMISSION: "true", LUMINAL_API_KEY: "k" });
  service.directory();
  const { state } = service.namespaces.DIRECTORY!.instances.get("directory")!;
  const db = (state as unknown as { db: DatabaseSync }).db;
  const construct = () => new DirectoryObject(state as never, service.env as never);
  const insert = db.prepare("INSERT INTO upstream_model_daily (day, upstream, model, requests) VALUES (1, 'openrelay', ?, ?)");
  insert.run(OLD, 11);
  db.prepare("DELETE FROM settings WHERE key = ?").run(MODEL_ID_1214_V2);
  construct();
  assert.equal(db.prepare("SELECT value FROM settings WHERE key = ?").get(MODEL_ID_1214_V2)?.value, "1");
  insert.run(OLD, 7);
  construct();
  construct();
  assert.deepEqual(db.prepare("SELECT model, requests FROM upstream_model_daily").all().map((row) => ({ ...row })), [{ model: NEW, requests: 18 }]);

  db.prepare("INSERT INTO share_weeks (week_start, share, credit_usd, user_usd) VALUES (1, ?, 1, 2)").run(`openrelay:${OLD}`);
  construct();
  assert.equal(db.prepare("SELECT share FROM share_weeks").get()?.share, `openrelay:${NEW}`);
  db.prepare("INSERT INTO settings (key, value) VALUES (?, '123')").run(`cooldown:openrelay:${OLD}`);
  construct();
  assert.equal(db.prepare("SELECT value FROM settings WHERE key = ?").get(`cooldown:openrelay:${NEW}`)?.value, "123");
  const oldKey = "override:firstChoicePercent.openrelay.deepseek-v4.1-flash-1017";
  db.prepare("INSERT INTO settings (key, value) VALUES (?, '25')").run(oldKey);
  construct();
  assert.equal(db.prepare("SELECT value FROM settings WHERE key = ?").get(oldKey), undefined);
  assert.equal(db.prepare("SELECT value FROM settings WHERE key = ?").get(oldKey.replace("1017", "1214"))?.value, "25");
  db.prepare("INSERT INTO requests (github_id, is_admin, at, model, asked_model, prompt_tokens, completion_tokens, cached_tokens, charged_tokens, cost_usd, status) VALUES (100, 0, 1, ?, ?, 1, 1, 0, 2, 0, 'ok')").run(NEW, OLD);
  construct();
  assert.equal(db.prepare("SELECT asked_model FROM requests WHERE at = 1").get()?.asked_model, NEW);
});
