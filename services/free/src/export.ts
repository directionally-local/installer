/**
 * ENG-574: the free service's export endpoint (`POST /admin/export/durable-objects`), which the
 * backup puller reads every night. The format is `services/shared/src/backup-export.ts`; the
 * encryption and the S3 upload happen on the backup host, never here.
 *
 * Everything this service owns is exported: the Directory, the Auth object, every Account object
 * (enumerated from the Directory's people, exactly as the accounts were created) and the Status
 * object. Excluded on purpose: `RateLimiterObject` (throwaway token buckets and nonces). The
 * header says so.
 *
 * Read-only: one SELECT per table per object, no writes and no serving-path changes.
 */

import type { DurableObjectNamespace } from "cloudflare:workers";
import { exportFailed, exportResponse, exportRefusal, exportToken, type ExportItem, type ExportPlan } from "../../shared/src/backup-export.js";
import { sgtDate } from "../../shared/src/backup-codec.js";
import type { TableDump } from "../../shared/src/do-export.js";
import type { AccountObject } from "./account-object.js";
import { accountObjectName } from "./accounts.js";
import type { AuthObject } from "./auth-object.js";
import type { DirectoryObject } from "./directory-object.js";
import type { StatusObject } from "./status-object.js";

export interface FreeExportEnv extends Record<string, unknown> {
  DIRECTORY: DurableObjectNamespace<DirectoryObject>;
  AUTH: DurableObjectNamespace<AuthObject>;
  ACCOUNT: DurableObjectNamespace<AccountObject>;
  STATUS: DurableObjectNamespace<StatusObject>;
  /** ENG-574: the bearer token the backup puller sends. A Worker secret; never logged. */
  DL_EXPORT_TOKEN?: string;
}

/**
 * The document `/__restore` takes for this service. The puller's file is NDJSON, not this; the
 * restore tool reassembles the document from the object lines before posting it.
 */
export interface FreeBackupDocument {
  version: 1;
  service: "free";
  exportedAt: string;
  sgtDate: string;
  counts: { people: number; accounts: number };
  singletons: { directory: TableDump; auth: TableDump; status?: TableDump };
  /** Keyed by the Account object's name: `gh:<github_id>` or `acct:<account>`. */
  accounts: Record<string, TableDump>;
}

export async function exportFree(request: Request, env: FreeExportEnv, now: number): Promise<Response> {
  const refused = exportRefusal(request, exportToken(env));
  if (refused) return refused;

  const directory = env.DIRECTORY.getByName("directory");
  let ids: number[];
  try {
    ids = await directory.backupAccountIds();
  } catch {
    return exportFailed("enumerate");
  }

  const items: ExportItem[] = [
    { kind: "directory", name: "directory", load: async () => (await directory.exportData()).tables },
    { kind: "auth", name: "auth", load: async () => (await env.AUTH.getByName("auth").exportData()).tables },
    { kind: "status", name: "status", load: async () => (await env.STATUS.getByName("status").exportData()).tables },
    ...ids.map((id): ExportItem => {
      const name = accountObjectName(id);
      return { kind: "account", name, load: async () => (await env.ACCOUNT.getByName(name).exportData()).tables };
    }),
  ];

  const plan: ExportPlan = {
    service: "free",
    exportedAt: new Date(now).toISOString(),
    sgtDate: sgtDate(now),
    // `people` repeats `account` (one Account object per person) and is not a fourth kind:
    // `objects` is the total.
    counts: { directory: 1, auth: 1, status: 1, account: ids.length, people: ids.length },
    excluded: [{ class: "RateLimiterObject", reason: "throwaway token buckets and nonces, not user data" }],
    items,
  };
  return exportResponse(plan);
}
