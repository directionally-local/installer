/**
 * The nightly backup of the name service (ENG-574, layer 3 of ENG-565).
 *
 * One cron run, 00:30 UTC (08:30 SGT), exports every name (`NAME_OBJECT`), every index shard
 * (`INDEX_OBJECT`), and the last 90 days of the audit log (`AUDIT`) to JSON, gzips it, encrypts
 * it with `BACKUP_ENC_KEY` (AES-256-GCM) and PUTs it to
 * `s3://dl-user-data-backup/name/YYYY-MM-DD.json.gz`. The service keeps serving from Cloudflare
 * exactly as before: this is only a copy.
 *
 * Excluded on purpose (the ticket says to state why in the PR): `RateLimiterObject` holds
 * nonces and rate-limit buckets, which are throwaway and not user data.
 *
 * The export path never writes user tables. The only write on a successful night is the small
 * `backup_state` row on the dedicated `backup-state` index instance (sgt_date, count, sizes)
 * that the size gate compares to. It is separate from the 16 `index-<n>` shards.
 */

import type { DurableObjectNamespace } from "cloudflare:workers";
import type { Fetch } from "../../shared/src/github.js";
import type { AuditObject } from "./audit-object.js";
import type { IndexBackupState, IndexObject } from "./index-object.js";
import type { NameObject } from "./name-object.js";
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

/** 00:30 UTC every day: 08:30 in Singapore, ten minutes after the free tier's copy. */
export const BACKUP_CRON = "30 0 * * *";

export const BACKUP_DEADLINE_MS = 10 * 60 * 1000;
const NAME_CONCURRENCY = 5;
const INDEX_SHARDS = 16;
const AUDIT_DAYS = 90;
const STATE_INSTANCE = "backup-state";

export interface NameBackupEnv extends Record<string, unknown> {
  NAME_OBJECT: DurableObjectNamespace<NameObject>;
  INDEX_OBJECT: DurableObjectNamespace<IndexObject>;
  AUDIT: DurableObjectNamespace<AuditObject>;
}

export interface NameBackupResult {
  ok: boolean;
  reason?: string;
  /** True when today's copy was already uploaded by an earlier run. */
  skipped?: boolean;
  key?: string;
  names?: number;
  bytes?: number;
  compressedBytes?: number;
}

/** The JSON document written to S3. Self-describing (version 1). */
export interface NameBackupDocument {
  version: 1;
  service: "name";
  exportedAt: string;
  sgtDate: string;
  counts: { names: number };
  /** Keyed by `index-<n>`. */
  index: Record<string, TableDump>;
  /** Keyed by the name. */
  names: Record<string, TableDump>;
  /** Keyed by `YYYY-MM-DD`: that day's audit rows. */
  audit: Record<string, unknown[]>;
}

/** Runs the export once. Never throws: every failure becomes a one-line Slack alert. */
export async function runNameBackup(env: NameBackupEnv, options: { now?: () => number; fetch?: Fetch } = {}): Promise<NameBackupResult> {
  const now = options.now ?? (() => Date.now());
  const fetcher: Fetch = options.fetch ?? ((input, init) => fetch(input, init));
  const at = now();
  const date = sgtDate(at);
  const stateObject = env.INDEX_OBJECT.getByName(STATE_INSTANCE);
  const webhook = readAlertWebhook(env);

  const state = await readState(stateObject);
  if (state?.sgtDate === date && state.bytes > 0) return { ok: true, skipped: true, key: `name/${date}.json.gz`, names: state.names, bytes: state.bytes };

  const secrets = readBackupSecrets(env);
  if (!secrets.ok) {
    return fail(webhook, `dl backup name ${date}: FAILED at config, missing ${secrets.missing.join(", ")}`, fetcher);
  }
  const config = secrets.value;

  // Every name comes from the index shards (16 by shardOf), paginated 200 at a time. The export
  // carries each shard's own tables as it goes.
  const names = new Set<string>();
  const index: Record<string, TableDump> = {};
  try {
    for (let shard = 0; shard < INDEX_SHARDS; shard++) {
      const key = `index-${shard}`;
      const object = env.INDEX_OBJECT.getByName(key);
      index[key] = (await object.exportData()).tables;
      let cursor: string | undefined;
      for (;;) {
        const page = await object.list(cursor, 200);
        for (const entry of page.entries) names.add(entry.name);
        if (!page.cursor) break;
        cursor = page.cursor;
      }
    }
  } catch (error) {
    return fail(webhook, `dl backup name ${date}: FAILED at export index (${errorName(error)})`, fetcher);
  }

  const namesList = [...names];
  const startedAt = at;
  const exports: Record<string, TableDump> = {};
  let timedOut = false;
  let exportError: unknown;
  let position = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const next = position++;
      if (next >= namesList.length) return;
      if (now() - startedAt > BACKUP_DEADLINE_MS) {
        timedOut = true;
        return;
      }
      const name = namesList[next]!;
      try {
        exports[name] = (await env.NAME_OBJECT.getByName(name).exportData()).tables;
      } catch (error) {
        exportError = error;
        return;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(NAME_CONCURRENCY, namesList.length) }, () => worker()));

  if (exportError !== undefined) {
    return fail(webhook, `dl backup name ${date}: FAILED at export name (${errorName(exportError)}); names ${namesList.length}, exported ${Object.keys(exports).length}`, fetcher);
  }
  if (timedOut) {
    return fail(webhook, `dl backup name ${date}: NOT UPLOADED, timed out after 10 min with ${Object.keys(exports).length} of ${namesList.length} names`, fetcher);
  }

  // 90 days of audit, by date arithmetic from the run's UTC day (auditDayKey is UTC).
  const audit: Record<string, unknown[]> = {};
  try {
    for (let daysAgo = 0; daysAgo < AUDIT_DAYS; daysAgo++) {
      const day = new Date(at - daysAgo * 86_400_000).toISOString().slice(0, 10);
      const tables = (await env.AUDIT.getByName(`audit-${day}`).exportData()).tables;
      audit[day] = (tables.audit ?? []) as unknown[];
    }
  } catch (error) {
    return fail(webhook, `dl backup name ${date}: FAILED at export audit (${errorName(error)}); names ${namesList.length}`, fetcher);
  }

  const document: NameBackupDocument = {
    version: 1,
    service: "name",
    exportedAt: new Date(at).toISOString(),
    sgtDate: date,
    counts: { names: namesList.length },
    index,
    names: exports,
    audit,
  };

  let sealed: { file: Uint8Array<ArrayBuffer>; compressedBytes: number };
  try {
    sealed = await sealBackup(JSON.stringify(document), config.encKey);
  } catch (error) {
    return fail(webhook, `dl backup name ${date}: FAILED at encrypt (${errorName(error)}); names ${namesList.length}`, fetcher);
  }

  const gate = checkBackupSize({ unit: "names", count: namesList.length, lastGoodCount: state?.names ?? null, compressedBytes: sealed.compressedBytes });
  if (!gate.ok) {
    return fail(webhook, `dl backup name ${date}: NOT UPLOADED, ${gate.reason}; names ${namesList.length}`, fetcher);
  }

  const key = `name/${date}.json.gz`;
  let upload: { ok: boolean; status: number };
  try {
    upload = await putBackupObject({ store: config.store, key, body: sealed.file, fetcher, now: new Date(at) });
  } catch (error) {
    return fail(webhook, `dl backup name ${date}: FAILED at upload (${errorName(error)}); names ${namesList.length}`, fetcher);
  }
  if (!upload.ok) {
    return fail(webhook, `dl backup name ${date}: FAILED at upload (HTTP ${upload.status}); names ${namesList.length}`, fetcher);
  }

  const next: IndexBackupState = { sgtDate: date, names: namesList.length, bytes: sealed.file.length, compressedBytes: sealed.compressedBytes, at: now() };
  try {
    await stateObject.recordBackupState(next);
  } catch (error) {
    return fail(webhook, `dl backup name ${date}: uploaded but recording the state failed (${errorName(error)}); names ${namesList.length}`, fetcher);
  }

  return { ok: true, key, names: namesList.length, bytes: sealed.file.length, compressedBytes: sealed.compressedBytes };
}

async function readState(stateObject: IndexObject): Promise<IndexBackupState | undefined> {
  try {
    return await stateObject.backupState();
  } catch {
    return undefined;
  }
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : "error";
}

async function fail(webhook: string | undefined, line: string, fetcher: Fetch): Promise<NameBackupResult> {
  await postBackupAlert(webhook, line, fetcher);
  return { ok: false, reason: line };
}
