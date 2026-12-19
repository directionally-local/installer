#!/usr/bin/env node
// ENG-802: the dl-test timer that mirrors prod's runtime settings onto the staging Worker every
// 5 minutes, and stamps staging's stagingSeededAt freshness marker. The CI staging job checks
// that marker (seed-staging-config.mjs --check) and fails when it is more than 15 minutes old, so
// no prod admin credential ever enters GitHub.
//
// Runs on dl-test from a systemd timer (dl-staging-seed.timer, every 5 minutes):
//   node tools/staging-seed.mjs
// It reads:
//   /root/work/tools/adm.py                                 the existing rotating prod admin session (read-only GET)
//   /root/work/secrets/staging-token-signing-key           the STAGING Worker's own TOKEN_SIGNING_KEY (never prod's)
// and writes only to staging POST /admin/config (admin JWT minted from the staging key).
//
// Prints one line of counts. No secret, token, config value, email or account id is ever logged.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { DEFAULT_STAGING_URL, seedStaging } from "../services/free/scripts/seed-staging-config.mjs";
import { signAdminToken } from "../services/free/scripts/mint-admin-token.mjs";

const ADM = "/root/work/tools/adm.py";
const SIGNING_KEY_FILE = "/root/work/secrets/staging-token-signing-key";
/** The staging Worker's ADMIN_GITHUB_IDS is this staging-only id (not a real GitHub account). */
const STAGING_ADMIN_ID = "900000001";
const STAGING_ADMIN_LOGIN = "staging-admin";
const PROD_URL = "https://free.directionallylocal.com";
const STAGING_URL = process.env.STAGING_URL || DEFAULT_STAGING_URL;

/** Prod GET /admin/config through adm.py (its flock + rotating session). In memory only, never logged. */
function readProdConfig() {
  const raw = execFileSync("python3", [ADM, "GET", "/admin/config"], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || parsed.status || !parsed.effective) {
    throw new Error(`prod /admin/config read failed (${parsed?.status ?? "no effective settings"})`);
  }
  return parsed;
}

async function main() {
  const prodConfig = readProdConfig();
  if (process.argv.includes("--dry-run")) {
    // Read-only: read prod and report what would be copied, without touching staging or minting.
    const { seedPlan, staleOverrideKeys } = await import("../services/free/scripts/seed-staging-config.mjs");
    const { kept, stripped } = seedPlan(prodConfig.overrides);
    console.log(
      `staging-seed (dry run): prod overrides ${Object.keys(prodConfig.overrides ?? {}).length}, would copy ${Object.keys(kept).length}, would strip ${stripped.length} (0 secrets): ${stripped.map((s) => `${s.key} [${s.reason}]`).join(", ")}`,
    );
    return;
  }
  const signingKey = readFileSync(SIGNING_KEY_FILE, "utf8").trim();
  const token = signAdminToken({ signingKey, githubId: STAGING_ADMIN_ID, login: STAGING_ADMIN_LOGIN });
  const summary = await seedStaging({ prodUrl: PROD_URL, stagingUrl: STAGING_URL, prod: {}, staging: { token }, prodConfig, stamp: true });
  console.log(
    `staging-seed: ${new Date().toISOString()} prod overrides ${summary.prodOverrides}, copied ${summary.copied}, stripped ${summary.stripped.length} (0 secrets), skipped ${summary.skipped.length}, cleared ${summary.cleared}, stamped ${summary.stampedAt}`,
  );
  if (summary.skipped.length > 0) console.log(`staging-seed: skipped (refused by staging): ${summary.skipped.map((s) => s.key).join(", ")}`);
}

main().catch((error) => {
  console.error(`staging-seed: FAILED: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
