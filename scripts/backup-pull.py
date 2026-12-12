#!/usr/bin/env python3
"""ENG-574: pull both Durable Object exports, validate, encrypt (DLBK1), upload to S3.

Run nightly from the backup host's systemd timer (deploy/systemd/). Nothing in the Workers
touches S3; this script is the only place that holds the write-only bucket key and the export
token. The runbook is docs/backups.md. Every host-specific value (bucket, region, the two
Worker base URLs, the alert channel) comes from the environment, so the repo carries no
deployment identifiers.

Environment (required unless marked optional):
  DL_EXPORT_TOKEN                 bearer token for POST /admin/export/durable-objects
  DL_BACKUP_S3_ACCESS_KEY_ID      write-only S3 key (s3:PutObject only)
  DL_BACKUP_S3_SECRET_ACCESS_KEY  its secret
  DL_BACKUP_S3_REGION             bucket region
  DL_BACKUP_S3_BUCKET             bucket name
  DL_BACKUP_BASE_FREE             base URL of the free service
  DL_BACKUP_BASE_NAME             base URL of the name service
  BACKUP_ENC_KEY_FILE             path to the 32-byte base64 encryption key (mode 600)
Optional:
  BACKUP_CODEC_PATH               default <repo>/services/shared/src/backup-codec.ts
  DL_BACKUP_STATE_DIR             default /var/lib/dl-user-data-backup
  DL_BACKUP_ALERT_CHANNEL         Slack channel for alerts (default #product-eng)
  DL_BACKUP_ALERT_MENTION         Slack mention to include (e.g. <@U123>); default none
  DL_BACKUP_SLACK_TOKEN_FILE      Slack bot token file; when set, alerts go through
                                  chat.postMessage to DL_BACKUP_ALERT_CHANNEL
  DL_BACKUP_ALERT_WEBHOOK_FILE    incoming-webhook URL file used when no token file is set

Never logs a payload, a token, a key or a webhook URL. One journal line per service per run.
"""

from __future__ import annotations

import argparse
import datetime as dt
import gzip
import hashlib
import hmac
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request

SERVICES = ("free", "name")
COUNT_KIND = {"free": "people", "name": "names"}
EXPORT_PATH = "/admin/export/durable-objects"
STATE_DIR_DEFAULT = "/var/lib/dl-user-data-backup"
ALERT_CHANNEL_DEFAULT = "#product-eng"
HELPER = os.path.join(os.path.dirname(os.path.abspath(__file__)), "backup-crypto.mjs")
FETCH_TIMEOUT = 900
UPLOAD_TIMEOUT = 600
GZIP_MAGIC = b"\x1f\x8b"
DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")


class BackupError(Exception):
    pass


def log(message: str) -> None:
    stamp = dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    print(f"{stamp} {message}", flush=True)


def sgt_date(now: dt.datetime | None = None) -> str:
    now = now or dt.datetime.now(dt.timezone.utc)
    return (now + dt.timedelta(hours=8)).strftime("%Y-%m-%d")


# ─── state ───────────────────────────────────────────────────────────────────

def load_state(state_file: str) -> dict:
    try:
        with open(state_file, "r", encoding="utf-8") as handle:
            data = json.load(handle)
        return data if isinstance(data, dict) else {}
    except FileNotFoundError:
        return {}
    except (ValueError, OSError) as exc:
        # A corrupt state file must not silently disable the 50%-drop gate.
        raise BackupError(f"state file {state_file} is unreadable: {type(exc).__name__}") from None


def save_state(state_file: str, state: dict) -> None:
    os.makedirs(os.path.dirname(state_file), mode=0o700, exist_ok=True)
    tmp = state_file + ".tmp"
    with open(tmp, "w", encoding="utf-8") as handle:
        json.dump(state, handle, indent=2, sort_keys=True)
        handle.write("\n")
    os.chmod(tmp, 0o600)
    os.replace(tmp, state_file)


# ─── alert ───────────────────────────────────────────────────────────────────

def _slack_token(token_file: str) -> str | None:
    try:
        with open(token_file, "r", encoding="utf-8") as handle:
            content = handle.read().strip()
    except OSError:
        return None
    if not content:
        return None
    # The file may be a raw xox?- token or a KEY=value line. Never print it.
    match = re.search(r"(xox[abprs]-[A-Za-z0-9-]+)", content)
    if match:
        return match.group(1)
    for line in content.splitlines():
        if "=" in line:
            value = line.split("=", 1)[1].strip().strip("\"'")
            if value.startswith("xox"):
                return value
    return content


def alert(text: str, enabled: bool, channel: str, token_file: str, webhook_file: str) -> None:
    mention = os.environ.get("DL_BACKUP_ALERT_MENTION", "").strip()
    line = f"{mention + ' ' if mention else ''}dl user-data backup ENG-574: {text}"
    log("ALERT " + line)
    if not enabled:
        return
    try:
        token = _slack_token(token_file) if token_file else None
        if token:
            body = json.dumps({"channel": channel, "text": line, "unfurl_links": False}).encode("utf-8")
            request = urllib.request.Request(
                "https://slack.com/api/chat.postMessage",
                data=body,
                method="POST",
                headers={
                    "Authorization": f"Bearer {token}",
                    "Content-Type": "application/json; charset=utf-8",
                    "User-Agent": "dl-user-data-backup/1",
                },
            )
            with urllib.request.urlopen(request, timeout=15) as response:
                payload = json.loads(response.read().decode("utf-8") or "{}")
            if not payload.get("ok"):
                log(f"alert delivery failed: Slack {payload.get('error', 'not ok')}")
            return
        with open(webhook_file, "r", encoding="utf-8") as handle:
            url = handle.read().strip()
        if not url:
            raise ValueError("empty webhook")
        body = json.dumps({"text": line}).encode("utf-8")
        request = urllib.request.Request(
            url,
            data=body,
            method="POST",
            headers={"Content-Type": "application/json", "User-Agent": "dl-user-data-backup/1"},
        )
        with urllib.request.urlopen(request, timeout=15):
            pass
    except Exception as exc:  # noqa: BLE001 - alerting must never mask the real error
        log(f"alert delivery failed: {type(exc).__name__}")


# ─── fetch ───────────────────────────────────────────────────────────────────

def fetch_export(base: str, token: str, tmpdir: str, service: str) -> str:
    """POST the export endpoint and stream the body to a 0600 file. Returns its path."""
    url = base.rstrip("/") + EXPORT_PATH
    request = urllib.request.Request(
        url,
        data=b"",
        method="POST",
        headers={
            "Authorization": f"Bearer {token}",
            "Accept": "application/gzip, application/x-ndjson",
            "User-Agent": "dl-user-data-backup/1",
        },
    )
    path = os.path.join(tmpdir, f"{service}.raw.gz")
    written = 0
    try:
        with urllib.request.urlopen(request, timeout=FETCH_TIMEOUT) as response:
            if response.status != 200:
                raise BackupError(f"HTTP {response.status}")
            content_type = response.headers.get("content-type", "")
            if "json" in content_type and "ndjson" not in content_type:
                # A non-200-shaped JSON error can still come back as 200 only if the route
                # changes; refuse rather than treating an error object as an export.
                raise BackupError(f"unexpected content-type {content_type!r}")
            fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            try:
                while True:
                    chunk = response.read(1 << 20)
                    if not chunk:
                        break
                    written += len(chunk)
                    os.write(fd, chunk)
            finally:
                os.close(fd)
    except urllib.error.HTTPError as exc:
        raise BackupError(f"HTTP {exc.code}") from None
    except (urllib.error.URLError, TimeoutError, OSError) as exc:
        raise BackupError(f"fetch failed: {type(exc).__name__}") from None
    if written == 0:
        raise BackupError("empty body")
    return path


def ensure_gzip(path: str, tmpdir: str, service: str) -> str:
    """The endpoint streams gzip; if it ever returns plain NDJSON, gzip it exactly once."""
    with open(path, "rb") as handle:
        magic = handle.read(2)
    if magic == GZIP_MAGIC:
        return path
    gz_path = os.path.join(tmpdir, f"{service}.json.gz")
    with open(path, "rb") as src, gzip.open(gz_path, "wb", compresslevel=6) as dst:
        shutil.copyfileobj(src, dst, length=1 << 20)
    os.chmod(gz_path, 0o600)
    os.unlink(path)
    return gz_path


# ─── validate ────────────────────────────────────────────────────────────────

def parse_export(path: str, service: str) -> dict:
    """Validate the gzipped NDJSON export and return {objects, count, sgtDate}.

    The wire contract (ENG-574): a clean gzip of NDJSON whose first line is
    {"type":"header",...} and whose remaining lines are exactly `header.counts.objects`
    lines of {"type":"object",...}. There is no footer: a truncated stream either fails
    to decompress, fails to parse, or comes up short of counts.objects. Any of those means
    the night is a failure and nothing is uploaded.
    """
    try:
        with gzip.open(path, "rb") as handle:
            raw = handle.read()
    except (OSError, EOFError) as exc:
        raise BackupError(f"gzip did not decompress cleanly: {type(exc).__name__}") from None
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError:
        raise BackupError("export is not UTF-8") from None

    lines = [line for line in text.splitlines() if line.strip()]
    if not lines:
        raise BackupError("empty export")
    records = []
    for index, line in enumerate(lines, start=1):
        try:
            records.append(json.loads(line))
        except ValueError:
            raise BackupError(f"bad JSON on line {index}") from None

    header = records[0]
    if not isinstance(header, dict) or header.get("type") != "header":
        raise BackupError("first line is not a header")
    if header.get("service") != service:
        raise BackupError(f"header service {header.get('service')!r} is not {service!r}")
    sgt = header.get("sgtDate")
    if not isinstance(sgt, str) or not DATE_RE.match(sgt):
        raise BackupError("header has no valid sgtDate")

    counts = header.get("counts")
    if not isinstance(counts, dict):
        raise BackupError("header has no counts")
    expected = counts.get("objects")
    if isinstance(expected, bool) or not isinstance(expected, int) or expected <= 0:
        raise BackupError(f"header counts.objects is {expected!r}")

    objects = records[1:]
    for index, record in enumerate(objects, start=2):
        if not isinstance(record, dict) or record.get("type") != "object":
            raise BackupError(f"line {index} is not an object line")
    if len(objects) != expected:
        raise BackupError(f"{len(objects)} object lines but header counts.objects is {expected}")

    kind = COUNT_KIND[service]
    count = counts.get(kind)
    if isinstance(count, bool) or not isinstance(count, int) or count < 0:
        count = expected
    if count <= 0:
        raise BackupError(f"0 {kind} exported")

    return {"objects": expected, "count": count, "sgtDate": sgt}


# ─── encrypt ─────────────────────────────────────────────────────────────────

def encrypt_archive(path: str, key_file: str, codec_path: str, tmpdir: str, service: str) -> tuple[str, int]:
    out_path = os.path.join(tmpdir, f"{service}.json.gz.enc")
    command = [shutil.which("node") or "node", "--experimental-strip-types", HELPER, "encrypt", path, out_path, key_file]
    environment = dict(os.environ)
    environment["BACKUP_CODEC_PATH"] = codec_path
    try:
        result = subprocess.run(command, capture_output=True, timeout=300, env=environment, check=False)
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise BackupError(f"encrypt helper failed: {type(exc).__name__}") from None
    if result.returncode != 0:
        detail = (result.stderr or b"").decode("utf-8", "replace").strip().splitlines()
        raise BackupError("encrypt helper exit " + str(result.returncode) + (": " + detail[-1] if detail else ""))
    try:
        report = json.loads(result.stdout.decode("utf-8").strip().splitlines()[-1])
        encrypted_bytes = int(report["bytes"])
    except (ValueError, KeyError, IndexError):
        raise BackupError("encrypt helper returned no report") from None
    with open(out_path, "rb") as handle:
        if handle.read(5) != b"DLBK1":
            raise BackupError("encrypt helper did not write a DLBK1 archive")
    if os.path.getsize(out_path) != encrypted_bytes:
        raise BackupError("encrypt helper report does not match the file size")
    return out_path, encrypted_bytes


# ─── upload (S3 SigV4 PUT) ───────────────────────────────────────────────────

def sha256_file(path: str) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _hmac(key: bytes, message: str) -> bytes:
    return hmac.new(key, message.encode("utf-8"), hashlib.sha256).digest()


def sigv4_headers(method: str, host: str, path: str, payload_hash: str, access_key: str, secret_key: str,
                  region: str, service: str = "s3", content_type: str | None = "application/octet-stream",
                  now: dt.datetime | None = None) -> dict:
    now = now or dt.datetime.now(dt.timezone.utc)
    amz_date = now.strftime("%Y%m%dT%H%M%SZ")
    datestamp = now.strftime("%Y%m%d")
    headers = {"host": host, "x-amz-content-sha256": payload_hash, "x-amz-date": amz_date}
    if content_type:
        headers["content-type"] = content_type
    canonical_headers = "".join(f"{name}:{headers[name]}\n" for name in sorted(headers))
    signed_headers = ";".join(sorted(headers))
    canonical_request = "\n".join([method, path, "", canonical_headers, signed_headers, payload_hash])
    scope = f"{datestamp}/{region}/{service}/aws4_request"
    string_to_sign = "\n".join([
        "AWS4-HMAC-SHA256",
        amz_date,
        scope,
        hashlib.sha256(canonical_request.encode("utf-8")).hexdigest(),
    ])
    key = _hmac(("AWS4" + secret_key).encode("utf-8"), datestamp)
    key = _hmac(key, region)
    key = _hmac(key, service)
    key = _hmac(key, "aws4_request")
    signature = hmac.new(key, string_to_sign.encode("utf-8"), hashlib.sha256).hexdigest()
    out = dict(headers)
    out["Authorization"] = (
        f"AWS4-HMAC-SHA256 Credential={access_key}/{scope}, "
        f"SignedHeaders={signed_headers}, Signature={signature}"
    )
    return out


def upload_file(path: str, key: str, bucket: str, region: str, access_key: str, secret_key: str,
                endpoint_base: str | None = None) -> int:
    """PUT the file with SigV4. Returns bytes uploaded. Retries 5xx/network; never sends a partial body."""
    import http.client

    payload_hash = sha256_file(path)
    size = os.path.getsize(path)
    quoted_key = urllib.parse.quote(key, safe="/-_.~")
    if endpoint_base:
        parsed = urllib.parse.urlsplit(endpoint_base)
        host = parsed.netloc
        request_path = parsed.path.rstrip("/") + "/" + bucket + "/" + quoted_key
        connection_factory = http.client.HTTPSConnection if parsed.scheme == "https" else http.client.HTTPConnection
        connection_host, connection_port = parsed.hostname, parsed.port
    else:
        host = f"{bucket}.s3.{region}.amazonaws.com"
        request_path = "/" + quoted_key
        connection_factory = http.client.HTTPSConnection
        connection_host, connection_port = host, 443

    last_error = "unknown"
    for attempt in range(1, 4):
        headers = sigv4_headers("PUT", host, request_path, payload_hash, access_key, secret_key, region)
        headers["Content-Length"] = str(size)
        connection = connection_factory(connection_host, connection_port, timeout=UPLOAD_TIMEOUT)
        try:
            connection.putrequest("PUT", request_path, skip_host=True, skip_accept_encoding=True)
            for name, value in headers.items():
                connection.putheader(name, value)
            connection.endheaders()
            with open(path, "rb") as handle:
                for chunk in iter(lambda: handle.read(1 << 20), b""):
                    connection.send(chunk)
            response = connection.getresponse()
            response.read(4096)
            if response.status in (200, 201, 204):
                return size
            last_error = f"HTTP {response.status}"
            if 400 <= response.status < 500 and response.status not in (408, 429):
                raise BackupError(f"S3 rejected the upload: {last_error}")
        except (OSError, http.client.HTTPException) as exc:
            last_error = type(exc).__name__
        finally:
            connection.close()
        if attempt < 3:
            time.sleep(2 ** attempt)
    raise BackupError(f"S3 upload failed after retries: {last_error}")


# ─── per service ─────────────────────────────────────────────────────────────

def process(service: str, base: str, token: str, args, state: dict, tmpdir: str, date_override: str | None) -> dict:
    started = time.monotonic()
    raw = fetch_export(base, token, tmpdir, service)
    gz = ensure_gzip(raw, tmpdir, service)
    compressed_bytes = os.path.getsize(gz)
    info = parse_export(gz, service)
    count = info["count"]

    previous = state.get(service, {}).get("count")
    if isinstance(previous, int) and previous > 0 and count < previous * 0.5:
        raise BackupError(f"only {count} {COUNT_KIND[service]}, under 50% of last night's {previous}")

    encrypted, encrypted_bytes = encrypt_archive(gz, args.enc_key_file, args.codec_path, tmpdir, service)
    date = date_override or info["sgtDate"]
    if not DATE_RE.match(date):
        raise BackupError(f"bad date {date!r}")
    key = f"user-data/{date}/{service}.json.gz.enc"

    uploaded = 0
    if not args.no_upload:
        uploaded = upload_file(
            encrypted, key, args.bucket, args.region, args.access_key, args.secret_key, args.s3_endpoint
        )

    elapsed = time.monotonic() - started
    log(
        f"{service} ok http=200 gzip_bytes={compressed_bytes} enc_bytes={encrypted_bytes} "
        f"objects={info['objects']} {COUNT_KIND[service]}={count} uploaded={uploaded} key={key} seconds={elapsed:.1f}"
    )
    return {
        "date": date,
        "key": key,
        "count": count,
        "objects": info["objects"],
        "enc_bytes": encrypted_bytes,
        "uploaded_at": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="ENG-574 nightly Durable Object export to S3")
    parser.add_argument("--base-free", default=os.environ.get("DL_BACKUP_BASE_FREE", ""))
    parser.add_argument("--base-name", default=os.environ.get("DL_BACKUP_BASE_NAME", ""))
    parser.add_argument("--date", default=None, help="override the SGT date used in the S3 key (default: header)")
    parser.add_argument("--bucket", default=os.environ.get("DL_BACKUP_S3_BUCKET", ""))
    parser.add_argument("--s3-endpoint", default=None, help="override the S3 endpoint (tests)")
    parser.add_argument("--state-dir", default=os.environ.get("DL_BACKUP_STATE_DIR", STATE_DIR_DEFAULT))
    parser.add_argument("--no-upload", action="store_true", help="validate and encrypt only")
    parser.add_argument("--no-alert", action="store_true", help="do not post to Slack")
    parser.add_argument("--keep-temp", action="store_true", help="keep the temporary files")
    parser.add_argument("--enc-key-file", default=os.environ.get("BACKUP_ENC_KEY_FILE", ""))
    parser.add_argument(
        "--codec-path",
        default=os.environ.get(
            "BACKUP_CODEC_PATH",
            os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "services", "shared", "src", "backup-codec.ts"),
        ),
    )
    args = parser.parse_args()

    args.region = os.environ.get("DL_BACKUP_S3_REGION", "")
    args.access_key = os.environ.get("DL_BACKUP_S3_ACCESS_KEY_ID", "")
    args.secret_key = os.environ.get("DL_BACKUP_S3_SECRET_ACCESS_KEY", "")
    token = os.environ.get("DL_EXPORT_TOKEN", "")
    channel = os.environ.get("DL_BACKUP_ALERT_CHANNEL", ALERT_CHANNEL_DEFAULT)
    token_file = os.environ.get("DL_BACKUP_SLACK_TOKEN_FILE", "")
    webhook_file = os.environ.get("DL_BACKUP_ALERT_WEBHOOK_FILE", "")
    alert_on = not args.no_alert

    missing = []
    if not token:
        missing.append("DL_EXPORT_TOKEN")
    if not args.base_free:
        missing.append("DL_BACKUP_BASE_FREE")
    if not args.base_name:
        missing.append("DL_BACKUP_BASE_NAME")
    if not args.no_upload:
        if not args.access_key:
            missing.append("DL_BACKUP_S3_ACCESS_KEY_ID")
        if not args.secret_key:
            missing.append("DL_BACKUP_S3_SECRET_ACCESS_KEY")
        if not args.region:
            missing.append("DL_BACKUP_S3_REGION")
        if not args.bucket:
            missing.append("DL_BACKUP_S3_BUCKET")
    if not args.enc_key_file:
        missing.append("BACKUP_ENC_KEY_FILE")
    elif not os.path.exists(args.enc_key_file):
        missing.append("backup key file")
    if not os.path.exists(args.codec_path):
        missing.append("backup codec")
    if missing:
        alert("not started, missing " + ", ".join(missing), alert_on, channel, token_file, webhook_file)
        return 2

    os.makedirs(args.state_dir, mode=0o700, exist_ok=True)
    tmp_root = os.path.join(args.state_dir, "tmp")
    os.makedirs(tmp_root, mode=0o700, exist_ok=True)
    for name in os.listdir(tmp_root):
        candidate = os.path.join(tmp_root, name)
        if os.path.isdir(candidate) and time.time() - os.path.getmtime(candidate) > 6 * 3600:
            shutil.rmtree(candidate, ignore_errors=True)

    tmpdir = tempfile.mkdtemp(prefix="run-", dir=tmp_root)
    os.chmod(tmpdir, 0o700)
    try:
        state = load_state(os.path.join(args.state_dir, "state.json"))
    except BackupError as exc:
        alert(str(exc), alert_on, channel, token_file, webhook_file)
        return 1

    failures = []
    try:
        for service in SERVICES:
            try:
                base = args.base_free if service == "free" else args.base_name
                state[service] = process(service, base, token, args, state, tmpdir, args.date)
            except BackupError as exc:
                failures.append(service)
                alert(f"{service} NOT UPLOADED: {exc}", alert_on, channel, token_file, webhook_file)
            except Exception as exc:  # noqa: BLE001 - one service must not stop the other
                failures.append(service)
                alert(f"{service} NOT UPLOADED: unexpected {type(exc).__name__}", alert_on, channel, token_file, webhook_file)
    finally:
        if not args.keep_temp:
            shutil.rmtree(tmpdir, ignore_errors=True)
        else:
            log(f"temp kept at {tmpdir}")

    if not args.no_upload:
        save_state(os.path.join(args.state_dir, "state.json"), state)
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
