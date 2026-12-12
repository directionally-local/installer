# Nightly user-data backup (ENG-574)

Every night one systemd timer on **dl-test** pulls both Durable Object exports, encrypts
them and uploads them to S3. The Workers never hold an S3 key and never run a cron; they
only serve the export endpoint below. The S3 copy is read-only insurance — Cloudflare stays
the live system.

- **Puller and schedule:** `dl-user-data-backup.timer` on dl-test, `00:45 UTC` daily (08:45
  SGT), up to 5 minutes of jitter, `Persistent=true` so a missed run happens after a reboot.
  Unit files: `deploy/systemd/dl-user-data-backup.{service,timer}`.
- **Script:** `scripts/backup-pull.py` (Python, standard library only) with
  `scripts/backup-crypto.mjs` next to it. Installed copies live together in
  `/root/work/tools/`; the script imports the DLBK1 codec from a clone at origin/main
  (`BACKUP_CODEC_PATH`, set in the unit), so the crypto is not copied onto the server.
- **Endpoint:** `POST /admin/export/durable-objects` on both Workers (the two base URLs come
  from `DL_BACKUP_BASE_FREE` and `DL_BACKUP_BASE_NAME` on the host).
  `Authorization: Bearer $DL_EXPORT_TOKEN`; fails closed (401) when the Worker secret is
  unset; POST only; 5 requests/minute per IP; `Cache-Control: no-store`.
  Body: gzipped NDJSON — a header line (`counts.objects` exact, `sgtDate`), then one line
  per Durable Object. `RateLimiterObject` is excluded and named in the header.
- **Bucket:** the name and region come from `DL_BACKUP_S3_BUCKET` and `DL_BACKUP_S3_REGION`
  in the host's env file, not from this repo. The bucket has Object Lock with 35-day
  Governance default retention (set by Ops; the writer needs no retention or SSE flags).
  Keys: `user-data/<SGT date>/free.json.gz.enc` and `user-data/<SGT date>/name.json.gz.enc`.
- **Format:** `DLBK1` + 12-byte IV + AES-256-GCM ciphertext of the gzipped NDJSON
  (`services/shared/src/backup-codec.ts`). The key is `/root/work/backup-enc-key.txt`
  (mode 600, also in Sina's password manager); it is never in the repo.

## Configuration

Values live only on dl-test, mode 600. Names:

| File | Variables |
| --- | --- |
| `/etc/dl-user-data-backup.env` | `DL_BACKUP_S3_ACCESS_KEY_ID`, `DL_BACKUP_S3_SECRET_ACCESS_KEY`, `DL_BACKUP_S3_REGION`, `DL_BACKUP_S3_BUCKET`, `DL_BACKUP_BASE_FREE`, `DL_BACKUP_BASE_NAME` (Sina-managed, writer key: `s3:PutObject` only) |
| `/root/work/secrets/dl-export-token.env` | `DL_EXPORT_TOKEN` (same value as the Worker secret) |
| `/root/work/secrets/slack-feedback-webhook` or a Slack bot token file | alert delivery; see Alert |

Optional: `BACKUP_ENC_KEY_FILE` (required, path to the key), `DL_BACKUP_STATE_DIR`
(default `/var/lib/dl-user-data-backup`), `DL_BACKUP_ALERT_CHANNEL` (default
`#product-eng`), `DL_BACKUP_ALERT_MENTION`, `DL_BACKUP_SLACK_TOKEN_FILE`,
`DL_BACKUP_ALERT_WEBHOOK_FILE`.
The puller never logs a token, a key or a webhook URL.

## Checks before an upload

A night is **not uploaded** unless the gzip decompresses cleanly, every line parses, line 1
is a `header` for the right service with a valid `sgtDate`, every remaining line is an
`object` line, the object line count equals `header.counts.objects`, and
`counts.objects > 0`. Then the size gate refuses an export with **0 records**
(`counts.people` for `free`, `counts.names` for `name`) or one **under 50% of the last good
count** in `/var/lib/dl-user-data-backup/state.json`. A failed service is never uploaded and
does not update that service's state; the other service still runs. The script exits 1 on
any failure, so `systemctl --failed` shows it.

## Alert

One line per failed service to `#product-eng`, tagging Ash:

```
<@Ash> dl user-data backup ENG-574: free NOT UPLOADED: only 120 people, under 50% of last night's 261
```

Send path: a Slack bot token file (`DL_BACKUP_SLACK_TOKEN_FILE`, `chat.postMessage` to
`DL_BACKUP_ALERT_CHANNEL`) when set, otherwise the incoming webhook in
`DL_BACKUP_ALERT_WEBHOOK_FILE`. That webhook must belong to `#product-eng`; the dl-test
default (`/root/work/secrets/slack-feedback-webhook`) is the feedback webhook, so set
`DL_BACKUP_ALERT_WEBHOOK_FILE` once a `#product-eng` webhook exists. Delivery failures are
logged and never hide the backup error.

## Deploying a change

Order matters: the endpoint must be live before the token exists on a Worker, and the token
must exist before the timer is enabled.

1. Merge the PR, then deploy `services/free` and `services/name` (the endpoint returns 401
   until `DL_EXPORT_TOKEN` is set — that is the fail-closed state, not a bug).
2. Set `DL_EXPORT_TOKEN` as a Worker secret on both Workers.
3. Copy `scripts/backup-pull.py` and `scripts/backup-crypto.mjs` from main to
   `/root/work/tools/`; make sure `BACKUP_CODEC_PATH` points at a clone tracking
   origin/main. Install the two units from `deploy/systemd/`.
4. `systemctl daemon-reload && systemctl enable --now dl-user-data-backup.timer`
5. Run it once by hand and check the journal and the S3 key:
   `systemctl start dl-user-data-backup.service && journalctl -u dl-user-data-backup -n 20`

Manual re-run for the same SGT date writes another version of the same key; Object Lock
keeps both for 35 days. There is no need to pass a date; the header's `sgtDate` decides the
key. `--no-upload` validates and encrypts without touching S3.

## Restore

1. Preferred for recent damage: Cloudflare Durable Object point-in-time recovery
   (SQLite-backed objects, 30 days, on by default).
2. From a nightly file: start the Worker locally with `RESTORE_TOKEN` set, then
   `node scripts/restore.mjs <free|name> <YYYY-MM-DD>` with the read-only S3 key,
   `BACKUP_ENC_KEY` and `BACKUP_S3_BUCKET`. `/__restore` does not exist in production.
   See the header of `scripts/restore.mjs` for the exact environment.

## What is not in the backup

`RateLimiterObject` in both services: throwaway token buckets and nonces, no user data, and
restoring stale buckets would only cause spurious rate limits. Both exports name it in the
header. `StatusObject` (uptime probes) is included by `services/free`.
