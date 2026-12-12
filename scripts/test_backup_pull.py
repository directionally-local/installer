#!/usr/bin/env python3
"""Tests for scripts/backup-pull.py (ENG-574).

Run with:  python3 -m unittest discover -s scripts -p 'test_backup_pull.py' -v

Each test starts stub Workers that serve a gzipped NDJSON export and, where needed, a stub
S3 endpoint, then runs the real script as a subprocess with --no-alert. Nothing here touches
the network, S3, Slack or a real key.
"""

from __future__ import annotations

import base64
import gzip
import json
import os
import subprocess
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(HERE, "backup-pull.py")
CODEC = os.path.join(HERE, "..", "services", "shared", "src", "backup-codec.ts")


class Stub:
    """A tiny HTTP server. `responder(method, path, body, headers)` returns (status, bytes, content_type)."""

    def __init__(self, responder):
        self.responder = responder
        self.requests: list[dict] = []
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):  # noqa: N802 - http.server API
                self._handle()

            def do_PUT(self):  # noqa: N802
                self._handle()

            def _handle(self):
                length = int(self.headers.get("content-length") or 0)
                body = self.rfile.read(length) if length else b""
                outer.requests.append({"method": self.command, "path": self.path, "body": body})
                status, payload, content_type = outer.responder(self.command, self.path, body)
                self.send_response(status)
                self.send_header("content-type", content_type)
                self.send_header("content-length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

            def log_message(self, *_args):  # silence
                pass

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    @property
    def url(self) -> str:
        host, port = self.server.server_address
        return f"http://{host}:{port}"

    def close(self) -> None:
        self.server.shutdown()
        self.server.server_close()


def object_line(kind: str, name: str) -> dict:
    return {"type": "object", "kind": kind, "name": name, "tables": {kind: [{"id": name}]}}


def export_bytes(service: str, count_key: str, count: int, objects: int | None = None, records: int | None = None) -> bytes:
    """A gzipped NDJSON export. `records` is the number of object lines (default `count`);
    `objects` is the header's counts.objects (default the number of object lines)."""
    lines = count if records is None else records
    body = [
        {
            "type": "header",
            "version": 2,
            "service": service,
            "exportedAt": "2026-12-12T00:45:00.000Z",
            "sgtDate": "2026-12-12",
            "counts": {count_key: count, "objects": lines if objects is None else objects},
            "excluded": [{"class": "RateLimiterObject", "reason": "transient"}],
        }
    ]
    body.extend(object_line("account" if service == "free" else "name", f"obj-{i}") for i in range(lines))
    return gzip.compress(b"".join(json.dumps(record).encode() + b"\n" for record in body))


def export_server(service: str, count_key: str, count: int, objects: int | None = None, records: int | None = None) -> Stub:
    payload = export_bytes(service, count_key, count, objects, records)
    return Stub(lambda method, path, body: (200, payload, "application/gzip"))


def s3_stub() -> Stub:
    return Stub(lambda method, path, body: (200, b"", "application/xml"))


class BackupPullTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.dir = self.temp.name
        self.key_file = os.path.join(self.dir, "enc-key.txt")
        with open(self.key_file, "w", encoding="utf-8") as handle:
            handle.write(base64.b64encode(b"k" * 32).decode())
        os.chmod(self.key_file, 0o600)
        self.state_dir = os.path.join(self.dir, "state")
        self.servers: list[Stub] = []

    def tearDown(self):
        for server in self.servers:
            server.close()
        self.temp.cleanup()

    def run_pull(self, free: Stub, name: Stub, *extra: str) -> subprocess.CompletedProcess:
        self.servers.extend([free, name])
        env = dict(os.environ)
        env.update(
            {
                "DL_EXPORT_TOKEN": "test-token",
                "DL_BACKUP_S3_ACCESS_KEY_ID": "test-access",
                "DL_BACKUP_S3_SECRET_ACCESS_KEY": "test-secret",
                "DL_BACKUP_S3_REGION": "us-east-1",
                "DL_BACKUP_S3_BUCKET": "test-bucket",
                "BACKUP_ENC_KEY_FILE": self.key_file,
                "BACKUP_CODEC_PATH": os.path.abspath(CODEC),
            }
        )
        return subprocess.run(
            [
                sys.executable,
                "-I",
                SCRIPT,
                "--base-free",
                free.url,
                "--base-name",
                name.url,
                "--state-dir",
                self.state_dir,
                "--no-alert",
                *extra,
            ],
            capture_output=True,
            text=True,
            env=env,
            timeout=120,
        )

    def state(self) -> dict:
        with open(os.path.join(self.state_dir, "state.json"), "r", encoding="utf-8") as handle:
            return json.load(handle)

    def test_happy_path_uploads_both_and_records_state(self):
        free = export_server("free", "people", 3)
        name = export_server("name", "names", 2)
        s3 = s3_stub()
        self.servers.append(s3)
        result = self.run_pull(free, name, "--s3-endpoint", s3.url)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("free ok", result.stdout)
        self.assertIn("name ok", result.stdout)
        uploads = [request for request in s3.requests if request["method"] == "PUT"]
        self.assertEqual(len(uploads), 2)
        self.assertTrue(uploads[0]["path"].startswith("/test-bucket/user-data/2026-12-12/"))
        for upload in uploads:
            self.assertTrue(upload["body"].startswith(b"DLBK1"))
        state = self.state()
        self.assertEqual(state["free"]["count"], 3)
        self.assertEqual(state["name"]["count"], 2)
        self.assertEqual(state["free"]["key"], "user-data/2026-12-12/free.json.gz.enc")

    def test_truncated_gzip_is_not_uploaded(self):
        payload = export_bytes("free", "people", 3)
        free = Stub(lambda method, path, body: (200, payload[: len(payload) // 2], "application/gzip"))
        name = export_server("name", "names", 2)
        s3 = s3_stub()
        self.servers.append(s3)
        result = self.run_pull(free, name, "--s3-endpoint", s3.url)
        self.assertEqual(result.returncode, 1)
        self.assertIn("free NOT UPLOADED", result.stdout)
        self.assertIn("gzip did not decompress cleanly", result.stdout)
        uploads = [request for request in s3.requests if request["method"] == "PUT"]
        self.assertEqual([request["path"] for request in uploads], ["/test-bucket/user-data/2026-12-12/name.json.gz.enc"])

    def test_object_line_count_must_match_header(self):
        free = export_server("free", "people", 3, objects=1)
        name = export_server("name", "names", 2)
        result = self.run_pull(free, name, "--no-upload")
        self.assertEqual(result.returncode, 1)
        self.assertIn("3 object lines but header counts.objects is 1", result.stdout)

    def test_50_percent_drop_is_refused(self):
        os.makedirs(self.state_dir, mode=0o700)
        with open(os.path.join(self.state_dir, "state.json"), "w", encoding="utf-8") as handle:
            json.dump({"free": {"count": 100}, "name": {"count": 10}}, handle)
        free = export_server("free", "people", 40)
        name = export_server("name", "names", 10)
        result = self.run_pull(free, name, "--no-upload")
        self.assertEqual(result.returncode, 1)
        self.assertIn("under 50% of last night's 100", result.stdout)
        self.assertIn("name ok", result.stdout)

    def test_401_is_not_uploaded(self):
        body = json.dumps({"error": "unauthorized"}).encode()
        free = Stub(lambda method, path, data: (401, body, "application/json"))
        name = export_server("name", "names", 2)
        result = self.run_pull(free, name, "--no-upload")
        self.assertEqual(result.returncode, 1)
        self.assertIn("free NOT UPLOADED: HTTP 401", result.stdout)

    def test_zero_records_is_refused(self):
        free = export_server("free", "people", 0)
        name = export_server("name", "names", 2)
        result = self.run_pull(free, name, "--no-upload")
        self.assertEqual(result.returncode, 1)
        self.assertIn("header counts.objects is 0", result.stdout)

    def test_zero_names_with_index_and_audit_objects_is_refused(self):
        # A name export can carry 16 index objects and audit days while holding no names.
        free = export_server("free", "people", 2)
        name = export_server("name", "names", 0, records=2)
        result = self.run_pull(free, name, "--no-upload")
        self.assertEqual(result.returncode, 1)
        self.assertIn("0 names exported", result.stdout)
        self.assertIn("free ok", result.stdout)


if __name__ == "__main__":
    unittest.main()
