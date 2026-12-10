#!/usr/bin/env node
// Deploy smoke check for services/free (ENG-485). Run after every deploy:
//
//   npm run check:free-deploy
//
// Needs the deploy's Cloudflare environment (CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID,
// e.g. `set -a; . /root/work/.env; set +a`). It fails loudly, non-zero, when:
//   - the live Worker is missing a required secret (ALERT_EMAIL_TO: without it every owner
//     money alert is silent; a normal deploy keeps secrets, an explicit delete does not), or
//   - the service is not serving (GET /v1/plans must answer 200).

import { execFileSync } from "node:child_process";

const REQUIRED_SECRETS = ["ALERT_EMAIL_TO"];
const CONFIG = "services/free/wrangler.cloudflare.jsonc";
const LIVE_URL = process.env.FREE_BASE_URL ?? "https://api.dl.new";
const SMOKE_PATH = "/v1/plans";

function fail(lines) {
  console.error("\nDEPLOY SMOKE FAILED (services/free)\n");
  for (const line of lines) console.error(`  ${line}`);
  console.error(`\nFix it before calling the deploy done: npx wrangler@4.156.2 secret put <NAME> -c ${CONFIG}\n`);
  process.exit(1);
}

let secrets;
try {
  const raw = execFileSync("npx", ["--yes", "wrangler@4.156.2", "secret", "list", "-c", CONFIG, "--format", "json"], { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
  secrets = JSON.parse(raw);
} catch (error) {
  fail([`could not list the live Worker's secrets (wrangler): ${error instanceof Error ? error.message : String(error)}`]);
}

const names = new Set(Array.isArray(secrets) ? secrets.map((secret) => secret.name) : []);
const missing = REQUIRED_SECRETS.filter((name) => !names.has(name));
if (missing.length > 0) {
  fail([`the live Worker is missing required secret(s): ${missing.join(", ")}`, "ALERT_EMAIL_TO is where every owner money alert goes; without it they are silent."]);
}

let status;
try {
  const response = await fetch(new URL(SMOKE_PATH, LIVE_URL), { signal: AbortSignal.timeout(10_000) });
  status = response.status;
} catch (error) {
  fail([`${LIVE_URL}${SMOKE_PATH} did not answer: ${error instanceof Error ? error.message : String(error)}`]);
}
if (status !== 200) fail([`${LIVE_URL}${SMOKE_PATH} answered ${status}, expected 200.`]);

console.log(`deploy smoke ok: ${REQUIRED_SECRETS.join(", ")} present, ${LIVE_URL}${SMOKE_PATH} 200.`);
