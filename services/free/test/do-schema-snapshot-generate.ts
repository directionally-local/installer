/**
 * Regenerates services/free/test/fixtures/do-schema-baseline.json from the current DO classes.
 *
 * Refresh this baseline deliberately when a release ships or when an old-database upgrade is
 * intentionally dropped; do-upgrade-path.test.ts checks that a database created from this
 * baseline upgrades to the current schema.
 *
 * Run: npx tsx services/free/test/do-schema-snapshot-generate.ts [--refresh]
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { DatabaseSync } from "node:sqlite";
import { createService, type Service } from "./harness.js";
import { PAID_VARS } from "./paid-fixtures.js";
import { accountObjectName } from "../src/accounts.js";

const here = dirname(fileURLToPath(import.meta.url));
const fixturePath = join(here, "fixtures", "do-schema-baseline.json");

function schemaOf(db: DatabaseSync): string[] {
  const rows = db
    .prepare(
      `SELECT sql FROM sqlite_master
        WHERE type IN ('table', 'index') AND sql IS NOT NULL AND name NOT LIKE 'sqlite_%'
        ORDER BY CASE type WHEN 'table' THEN 0 ELSE 1 END, name`,
    )
    .all() as Array<{ sql: string }>;
  return rows.map((row) => row.sql);
}

async function capture(service: Service, namespace: string, name: string): Promise<string[]> {
  const entry = service.namespaces[namespace]!.instances.get(name);
  if (!entry) throw new Error(`no ${namespace} instance named ${name}`);
  await entry.state.settle();
  return schemaOf(entry.state.db);
}

async function main(): Promise<void> {
  const directoryService = await createService();
  directoryService.directory();
  const directory = await capture(directoryService, "DIRECTORY", "directory");

  const paidService = await createService({ ...PAID_VARS }, { userEmail: true, email: true });
  paidService.account(1);
  const account = await capture(paidService, "ACCOUNT", accountObjectName(1));
  paidService.namespaces.AUTH!.getByName("auth");
  const auth = await capture(paidService, "AUTH", "auth");

  let existing: { capturedAt?: string; ref?: string } | undefined;
  try {
    existing = JSON.parse(readFileSync(fixturePath, "utf8")) as { capturedAt?: string; ref?: string };
  } catch {
    existing = undefined;
  }
  const refresh = process.argv.includes("--refresh");
  const shortSha = execFileSync("git", ["rev-parse", "--short", "HEAD"], { encoding: "utf8" }).trim();
  const baseline = {
    capturedAt: refresh || !existing?.capturedAt ? new Date().toISOString() : existing.capturedAt,
    ref: refresh || !existing?.ref ? `main@${shortSha}` : existing.ref,
    classes: { directory, account, auth },
  };
  await writeFile(fixturePath, `${JSON.stringify(baseline, null, 2)}\n`);
  console.log(`wrote ${fixturePath}`);
}

await main();
