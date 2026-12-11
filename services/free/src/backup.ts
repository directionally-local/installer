/**
 * The nightly backup of every Durable Object this service owns (ENG-574, layer 3 of ENG-565).
 *
 * One cron run, 00:20 UTC (08:20 SGT), exports the Directory, the Auth object and every
 * Account object to JSON, gzips it, encrypts it with `BACKUP_ENC_KEY` (AES-256-GCM) and PUTs it
 * to `s3://dl-user-data-backup/free/YYYY-MM-DD.json.gz` with an upload-only key. The service
 * keeps serving from Cloudflare exactly as before: this is only a copy.
 *
 * Excluded on purpose (the ticket says to state why in the PR): `RateLimiterObject` holds
 * throwaway token buckets and nonces, and `StatusObject` holds uptime probes. Neither is user
 * data, and restoring stale buckets would only cause spurious rate limits.
 *
 * The export path never writes user tables. The only write on a successful night is the small
 * `backup_state` row in the Directory (sgt_date, counts, sizes) that the size gate compares to.
 */

import type { DurableObjectNamespace } from "cloudflare:workers";
import type { Fetch } from "../../shared/src/github.js";
import type { AccountObject } from "./account-object.js";
import { accountObjectName } from "./accounts.js";
import type { AuthObject } from "./auth-object.js";
import type { DirectoryObject, BackupState } from "./directory-object.js";
import {
  checkBackupSize,
  postBackupAlert,
  putBackupObject,
  readAlertWebhook,
  readBackupSecrets,
  sealBackup,
  sgtDate,
} from "../../shared/src/backup-codec.js";
import type { TableDump } from "../../shared/src/do-export.js";

/** 00:20 UTC every day: 08:20 in Singapore, the same calendar date there and in UTC. */
export const BACKUP_CRON = "20 0 * * *";

/** A run that has not finished by then uploads nothing: a partial file is worse than none. */
export const BACKUP_DEADLINE_MS = 10 * 60 * 1000;
const ACCOUNT_CONCURRENCY = 5;

export interface FreeBackupEnv extends Record<string, unknown> {
  DIRECTORY: DurableObjectNamespace<DirectoryObject>;
  AUTH: DurableObjectNamespace<AuthObject>;
  ACCOUNT: DurableObjectNamespace<AccountObject>;
}

export interface FreeBackupResult {
  ok: boolean;
  /** Why nothing was uploaded. Absent on success. */
  reason?: string;
  /** True when today's copy was already uploaded by an earlier run. */
  skipped?: boolean;
  key?: string;
  people?: number;
  accounts?: number;
  /** The uploaded (encrypted) file's size. */
  bytes?: number;
  /** The gzip size the size gate measured. */
  compressedBytes?: number;
}

/** The JSON document written to S3. Self-describing (version 1). */
export interface FreeBackupDocument {
  version: 1;
  service: "free";
  exportedAt: string;
  sgtDate: string;
  counts: { people: number; accounts: number };
  singletons: { directory: TableDump; auth: TableDump };
  /** Keyed by the Account object's name: `gh:<github_id>` or `acct:<account>`. */
  accounts: Record<string, TableDump>;
}

/**
 * Runs the export once. Never throws: every failure becomes a one-line Slack alert and a
 * result with `ok: false` (the scheduled handler only logs it).
 */
export async function runFreeBackup(env: FreeBackupEnv, options: { now?: () => number; fetch?: Fetch } = {}): Promise<FreeBackupResult> {
  const now = options.now ?? (() => Date.now());
  const fetcher: Fetch = options.fetch ?? ((input, init) => fetch(input, init));
  const at = now();
  const date = sgtDate(at);
  const directory = env.DIRECTORY.getByName("directory");

  const webhook = readAlertWebhook(env);
  const state = await readState(directory);
  if (state?.sgtDate === date && state.bytes > 0) return { ok: true, skipped: true, key: `free/${date}.json.gz`, people: state.people, accounts: state.accounts, bytes: state.bytes };

  const secrets = readBackupSecrets(env);
  if (!secrets.ok) {
    return fail(webhook, `dl backup free ${date}: FAILED at config, missing ${secrets.missing.join(", ")}`, fetcher);
  }
  const config = secrets.value;

  let ids: number[];
  try {
    ids = await directory.backupAccountIds();
  } catch (error) {
    return fail(webhook, `dl backup free ${date}: FAILED at enumerate (${errorName(error)})`, fetcher);
  }

  let directoryTables: TableDump;
  let authTables: TableDump;
  try {
    directoryTables = (await directory.exportData()).tables;
  } catch (error) {
    return fail(webhook, `dl backup free ${date}: FAILED at export directory (${errorName(error)})`, fetcher);
  }
  try {
    authTables = (await env.AUTH.getByName("auth").exportData()).tables;
  } catch (error) {
    return fail(webhook, `dl backup free ${date}: FAILED at export auth (${errorName(error)})`, fetcher);
  }

  const startedAt = at;
  const accounts: Record<string, TableDump> = {};
  let timedOut = false;
  let exportError: unknown;
  let cursor = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = cursor++;
      if (index >= ids.length) return;
      if (now() - startedAt > BACKUP_DEADLINE_MS) {
        timedOut = true;
        return;
      }
      const name = accountObjectName(ids[index]!);
      try {
        accounts[name] = (await env.ACCOUNT.getByName(name).exportData()).tables;
      } catch (error) {
        exportError = error;
        return;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(ACCOUNT_CONCURRENCY, ids.length) }, () => worker()));

  if (exportError !== undefined) {
    return fail(webhook, `dl backup free ${date}: FAILED at export account (${errorName(exportError)}); people ${ids.length}, accounts ${Object.keys(accounts).length}`, fetcher);
  }
  if (timedOut) {
    return fail(webhook, `dl backup free ${date}: NOT UPLOADED, timed out after 10 min with ${Object.keys(accounts).length} of ${ids.length} accounts`, fetcher);
  }

  const document: FreeBackupDocument = {
    version: 1,
    service: "free",
    exportedAt: new Date(at).toISOString(),
    sgtDate: date,
    counts: { people: ids.length, accounts: Object.keys(accounts).length },
    singletons: { directory: directoryTables, auth: authTables },
    accounts,
  };

  let sealed: { file: Uint8Array<ArrayBuffer>; compressedBytes: number };
  try {
    sealed = await sealBackup(JSON.stringify(document), config.encKey);
  } catch (error) {
    return fail(webhook, `dl backup free ${date}: FAILED at encrypt (${errorName(error)}); people ${ids.length}, accounts ${document.counts.accounts}`, fetcher);
  }

  const gate = checkBackupSize({ unit: "people", count: ids.length, lastGoodCount: state?.people ?? null, compressedBytes: sealed.compressedBytes });
  if (!gate.ok) {
    return fail(webhook, `dl backup free ${date}: NOT UPLOADED, ${gate.reason}; people ${ids.length}, accounts ${document.counts.accounts}`, fetcher);
  }

  const key = `free/${date}.json.gz`;
  let upload: { ok: boolean; status: number };
  try {
    upload = await putBackupObject({ store: config.store, key, body: sealed.file, fetcher, now: new Date(at) });
  } catch (error) {
    return fail(webhook, `dl backup free ${date}: FAILED at upload (${errorName(error)}); people ${ids.length}, accounts ${document.counts.accounts}`, fetcher);
  }
  if (!upload.ok) {
    return fail(webhook, `dl backup free ${date}: FAILED at upload (HTTP ${upload.status}); people ${ids.length}, accounts ${document.counts.accounts}`, fetcher);
  }

  const next: BackupState = { sgtDate: date, people: ids.length, accounts: document.counts.accounts, bytes: sealed.file.length, compressedBytes: sealed.compressedBytes, at: now() };
  try {
    await directory.recordBackupState(next);
  } catch (error) {
    // The copy is in S3; only the size gate's baseline for tomorrow is missing.
    return fail(webhook, `dl backup free ${date}: uploaded but recording the state failed (${errorName(error)}); people ${ids.length}`, fetcher);
  }

  return { ok: true, key, people: ids.length, accounts: document.counts.accounts, bytes: sealed.file.length, compressedBytes: sealed.compressedBytes };
}

async function readState(directory: DirectoryObject): Promise<BackupState | undefined> {
  try {
    return await directory.backupState();
  } catch {
    // An unreadable state row only costs the 90% check tonight; the 0 and 20 KB gates still run.
    return undefined;
  }
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : "error";
}

async function fail(webhook: string | undefined, line: string, fetcher: Fetch): Promise<FreeBackupResult> {
  await postBackupAlert(webhook, line, fetcher);
  return { ok: false, reason: line };
}
