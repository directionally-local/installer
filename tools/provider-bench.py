#!/usr/bin/env python3
"""ENG-782: repeatable DeepSeek V4.1 Flash provider speed benchmark.

Calls each inference provider's OpenAI-compatible /chat/completions endpoint
directly (NOT through dl), streaming SSE, on identical fixed synthetic prompts.
Measures TTFT, content TTFT, decode throughput, total latency, prompt-cache
hits, served model ids and errors.

Usage:
    python3 tools/provider-bench.py --dry-run
    python3 tools/provider-bench.py --legs all --sizes 2000,30000,150000 --runs 5
    python3 tools/provider-bench.py --report-json /path/to/results.json

Key loading:
    Legs reference keys by spec, never by value:
      file:/path/to/key   read and strip the file
      env:NAME            read os.environ[NAME]; if unset and /root/work/.env
                          exists, parse NAME=... (optional "export " prefix and
                          quotes) without printing the file or the value.
    Keys are never printed, logged, stored in JSON, or echoed in errors.
    --dry-run never reads any key file or environment variable.

This file is safe to commit: it contains no keys, only path conventions.
Standard library only (no pip installs).

Prompts are deterministic (same text every run of the script). The same prompt
is sent 5 times per size, so runs 2-5 normally hit the provider's prefix cache;
run 1 can also be cache-warm if the same prompt was sent recently.
"""

import argparse
import datetime
import hashlib
import json
import os
import random
import statistics
import sys
import time
import urllib.error
import urllib.request

# ---------------------------------------------------------------------------
# Legs (verified 18 Dec from services/free/src/models.ts + /models endpoints)
# price = (input, cached, output) USD per 1M tokens.
# ---------------------------------------------------------------------------

LEGS = [
    {
        "name": "openrelay-1017",
        "base_url": "https://inference.openrelay.inc/v1",
        "key_spec": "file:/root/work/secrets/openrelay-key",
        "wire_model": "openrelay/deepseek-v4.1-flash",
        "price": (0.18, 0.004, 0.80),
        "note": "Open Relay Sync tier; live price 18 Dec; context cap 393,216 per models.ts",
    },
    {
        "name": "deepinfra-1017",
        "base_url": "https://api.deepinfra.com/v1/openai",
        "key_spec": "file:/root/work/secrets/deepinfra-key",
        "wire_model": "deepseek-ai/DeepSeek-V4.1-Flash-1017",
        "price": (0.2, 0.006, 0.6),
        "note": "list price; 51% promo may apply",
    },
    {
        "name": "deepinfra-1214",
        "base_url": "https://api.deepinfra.com/v1/openai",
        "key_spec": "file:/root/work/secrets/deepinfra-key",
        "wire_model": "deepseek-ai/DeepSeek-V4.1-Flash-1214",
        "price": (0.2, 0.006, 0.6),
        "note": "list price; 51% promo may apply",
    },
    {
        "name": "relace-1214",
        "base_url": "https://models.relace.ai/v1",
        "key_spec": "file:/root/work/secrets/relace-key",
        "wire_model": "deepseek-ai/DeepSeek-V4.1-Flash-1214",
        "price": (0.075, 0.0015, 0.30),
        "note": "Relace list price; 1M context; verified 19 Dec",
    },
    {
        "name": "luminal-1214",
        "base_url": "https://flash.luminal.cloud/v1",
        "key_spec": "env:LUMINAL_API_KEY",
        "wire_model": "deepseek-ai/DeepSeek-V4.1-Flash-1214",
        "price": (0.1425, 0.0029, 0.57),
        "note": "Luminal list price from models.ts",
    },
    {
        "name": "autoloops-1017",
        "base_url": "https://api.autoloops.ai/v1",
        "key_spec": "file:/root/work/secrets/autoloops-key",
        "wire_model": "deepseek-v4.1-flash",
        "price": (0.141, 0.00282, 0.564),
        "note": "paused live; model card hugging_face_id is deepseek-ai/DeepSeek-V4.1-Flash (no checkpoint suffix)",
    },
    {
        "name": "fireworks-1214-standard",
        "base_url": "https://api.fireworks.ai/inference/v1",
        "key_spec": "file:/root/work/secrets/fireworks-key",
        "wire_model": "accounts/fireworks/models/deepseek-v4p1-flash-1214",
        "price": (0.30, 0.006, 1.20),
        "note": "standard tier, fireworks.ai/pricing",
    },
    {
        "name": "fireworks-1214-ultrafast",
        "base_url": "https://api.fireworks.ai/inference/v1",
        "key_spec": "file:/root/work/secrets/fireworks-key",
        "wire_model": "accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast",
        "price": (1.2, 0.024, 4.8),
        "note": "ultra-fast router list price",
    },
    {
        "name": "fireworks-1017-ultrafast",
        "base_url": "https://api.fireworks.ai/inference/v1",
        "key_spec": "file:/root/work/secrets/fireworks-key",
        "wire_model": "accounts/fireworks/routers/deepseek-v4p1-flash-1017-ultrafast",
        "price": (1.2, 0.024, 4.8),
        "note": "ultra-fast router list price",
    },
]

LEG_BY_NAME = {leg["name"]: leg for leg in LEGS}

# Our real-world token mix: 95.5% cached, 3.8% uncached input, 0.7% output.
MIX_CACHED = 0.955
MIX_INPUT = 0.038
MIX_OUTPUT = 0.007

DEFAULT_SIZES = [2000, 30000, 150000]
WARMUP_TOKENS = 1000
WARMUP_SEED = 1009
PROMPT_SEED_OFFSET = 1017
# Calibrated on 18 Dec against the providers' reported prompt_tokens for the
# synthetic lines below (~2.9 chars/token across DeepInfra, Autoloops, Open
# Relay, Luminal and Fireworks; exact counts still vary slightly per tokenizer).
CHARS_PER_TOKEN = 2.9
DEFAULT_OUT_DIR = "/root/work/provider-bench"
DEFAULT_ENV_FILE = "/root/work/.env"

WORDS = [
    "alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf", "hotel",
    "india", "juliet", "kilo", "lima", "mike", "november", "oscar", "papa",
    "quebec", "romeo", "sierra", "tango", "uniform", "victor", "whiskey",
    "xray", "yankee", "zulu", "amber", "basalt", "cobalt", "dune", "ember",
    "flint", "granite", "harbor", "ivory", "jasper", "kelp", "lumen", "moss",
    "nectar", "onyx", "prism", "quartz", "ridge", "slate", "timber", "umber",
    "vapor", "willow", "xenon", "yarrow", "zephyr", "acorn", "birch", "cedar",
]

PROMPT_SUFFIX = (
    '\n\nUsing only the notes above, write a short Python function that counts '
    'how many lines have status = "retry". Reply with code only.'
)


def cost_per_1m_real_usd(price):
    """Blended USD per 1M real tokens at our cached/input/output mix."""
    input_price, cached_price, output_price = price
    return (
        MIX_CACHED * cached_price
        + MIX_INPUT * input_price
        + MIX_OUTPUT * output_price
    )


# ---------------------------------------------------------------------------
# Deterministic synthetic prompts
# ---------------------------------------------------------------------------

def build_document(target_tokens, seed):
    """Build deterministic synthetic text of roughly target_tokens tokens.

    Uses the calibrated CHARS_PER_TOKEN target length. No user data.
    """
    rng = random.Random(seed)
    target_chars = max(1, int(target_tokens * CHARS_PER_TOKEN))
    lines = []
    total = 0
    i = 0
    while total < target_chars:
        i += 1
        handler = rng.randint(1, 99)
        w1 = rng.choice(WORDS)
        w2 = rng.choice(WORDS)
        a = rng.randint(1000, 99999)
        b = rng.randint(2, 99)
        c = rng.randint(10, 9999)
        status = "retry" if rng.random() < 0.1 else "ok"
        note = " ".join(rng.choice(WORDS) for _ in range(3))
        line = (
            '[%05d] handler_%d processes %s with %s: value = %d * %d + %d; '
            'status = "%s"; note = "%s"'
            % (i, handler, w1, w2, a, b, c, status, note)
        )
        lines.append(line)
        total += len(line) + 1
    return "\n".join(lines)


def build_prompt(target_tokens, seed):
    return build_document(target_tokens, seed) + PROMPT_SUFFIX


def prompt_metadata(prompt):
    return {
        "chars": len(prompt),
        "sha256": hashlib.sha256(prompt.encode("utf-8")).hexdigest(),
    }


# ---------------------------------------------------------------------------
# Key loading (never prints or returns keys in errors)
# ---------------------------------------------------------------------------

def _parse_env_file(path, name):
    """Find NAME=... in an env file without printing its contents."""
    try:
        with open(path, "r", encoding="utf-8") as fh:
            for raw in fh:
                line = raw.strip()
                if not line or line.startswith("#"):
                    continue
                if line.startswith("export "):
                    line = line[len("export "):].lstrip()
                if not line.startswith(name + "="):
                    continue
                value = line[len(name) + 1:].strip()
                if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"'):
                    value = value[1:-1]
                return value
    except OSError:
        return None
    return None


def load_key(key_spec):
    """Resolve a key spec. Raises RuntimeError with a key-free message."""
    if key_spec.startswith("file:"):
        path = key_spec[len("file:"):]
        try:
            with open(path, "r", encoding="utf-8") as fh:
                value = fh.read().strip()
        except OSError as exc:
            raise RuntimeError("could not read key file (%s)" % exc.__class__.__name__)
        if not value:
            raise RuntimeError("key file is empty")
        return value
    if key_spec.startswith("env:"):
        name = key_spec[len("env:"):]
        value = os.environ.get(name)
        if value:
            return value.strip()
        if os.path.exists(DEFAULT_ENV_FILE):
            value = _parse_env_file(DEFAULT_ENV_FILE, name)
            if value:
                return value
        raise RuntimeError("environment variable %s is not set" % name)
    raise RuntimeError("unsupported key spec")


def sanitize(text, key):
    """Strip any accidental key material and bound length."""
    if text is None:
        return ""
    text = str(text)
    if key:
        text = text.replace(key, "[redacted]")
    text = " ".join(text.split())
    return text[:300]


# ---------------------------------------------------------------------------
# Streaming request
# ---------------------------------------------------------------------------

def _non_empty(value):
    if value is None:
        return False
    if isinstance(value, str):
        return len(value) > 0
    if isinstance(value, (list, dict)):
        return len(value) > 0
    return True


def _cached_tokens_from_usage(usage):
    if not isinstance(usage, dict):
        return None
    candidates = [
        usage.get("prompt_cache_hit_tokens"),
        usage.get("cached_tokens"),
    ]
    details = usage.get("prompt_tokens_details")
    if isinstance(details, dict):
        candidates.append(details.get("cached_tokens"))
        candidates.append(details.get("cache_read_tokens"))
    input_details = usage.get("input_tokens_details")
    if isinstance(input_details, dict):
        candidates.append(input_details.get("cached_tokens"))
    for value in candidates:
        if isinstance(value, (int, float)) and not isinstance(value, bool):
            return int(value)
    return None


def run_request(leg, key, prompt, max_tokens, timeout):
    """Send one streaming chat completion and return a run record."""
    url = leg["base_url"].rstrip("/") + "/chat/completions"
    body = {
        "model": leg["wire_model"],
        "messages": [{"role": "user", "content": prompt}],
        "stream": True,
        "stream_options": {"include_usage": True},
        "max_tokens": max_tokens,
        "temperature": 0,
    }
    data = json.dumps(body).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=data,
        method="POST",
        headers={
            "content-type": "application/json",
            "authorization": "Bearer " + key,
            "accept": "text/event-stream",
        },
    )

    run = {
        "ok": False,
        "error": None,
        "http_status": None,
        "retry_after": None,
        "ttft_ms": None,
        "content_ttft_ms": None,
        "total_s": None,
        "completion_tokens": None,
        "prompt_tokens": None,
        "total_tokens": None,
        "cached_tokens": None,
        "tokens_source": None,
        "usage": None,
        "served_models": [],
        "delta_chunks": 0,
        "max_tokens": max_tokens,
    }

    t0 = time.perf_counter()
    first_delta_t = None
    first_content_t = None
    served_models = set()
    usage = None
    delta_chunks = 0
    stream_error = None
    http_status = None
    retry_after = None

    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            http_status = getattr(resp, "status", None)
            for raw_line in resp:
                line = raw_line.decode("utf-8", errors="replace").strip()
                if not line or not line.startswith("data:"):
                    continue
                payload = line[len("data:"):].strip()
                if payload == "[DONE]":
                    break
                try:
                    event = json.loads(payload)
                except ValueError:
                    continue
                if not isinstance(event, dict):
                    continue
                model = event.get("model")
                if isinstance(model, str) and model:
                    served_models.add(model)
                if event.get("error"):
                    stream_error = "SSE error: " + sanitize(
                        json.dumps(event.get("error"), ensure_ascii=False), key
                    )
                    break
                if isinstance(event.get("usage"), dict):
                    usage = event["usage"]
                choices = event.get("choices")
                if not isinstance(choices, list):
                    continue
                for choice in choices:
                    if not isinstance(choice, dict):
                        continue
                    delta = choice.get("delta")
                    if not isinstance(delta, dict):
                        continue
                    has_any = any(
                        _non_empty(delta.get(field))
                        for field in (
                            "content",
                            "reasoning_content",
                            "reasoning",
                            "tool_calls",
                            "function_call",
                        )
                    )
                    if has_any:
                        now = time.perf_counter()
                        if first_delta_t is None:
                            first_delta_t = now
                        delta_chunks += 1
                    if _non_empty(delta.get("content")) and first_content_t is None:
                        first_content_t = time.perf_counter()
    except urllib.error.HTTPError as exc:
        http_status = exc.code
        try:
            retry_after = exc.headers.get("Retry-After") if exc.headers else None
        except Exception:
            retry_after = None
        try:
            raw_body = exc.read()
            snippet = raw_body.decode("utf-8", errors="replace")
        except Exception:
            snippet = ""
        run["error"] = "HTTP %s: %s" % (exc.code, sanitize(snippet, key))
    except Exception as exc:
        run["error"] = "%s: %s" % (exc.__class__.__name__, sanitize(str(exc), key))

    t_end = time.perf_counter()

    run["http_status"] = http_status
    run["retry_after"] = retry_after
    run["total_s"] = round(t_end - t0, 6)
    if first_delta_t is not None:
        run["ttft_ms"] = round((first_delta_t - t0) * 1000.0, 3)
    if first_content_t is not None:
        run["content_ttft_ms"] = round((first_content_t - t0) * 1000.0, 3)
    run["delta_chunks"] = delta_chunks
    run["served_models"] = sorted(served_models)
    run["usage"] = usage

    if isinstance(usage, dict):
        run["prompt_tokens"] = usage.get("prompt_tokens")
        run["total_tokens"] = usage.get("total_tokens")
        completion = usage.get("completion_tokens")
        if isinstance(completion, (int, float)) and not isinstance(completion, bool):
            run["completion_tokens"] = int(completion)
            run["tokens_source"] = "usage"
        else:
            run["completion_tokens"] = delta_chunks
            run["tokens_source"] = "delta_chunks"
        run["cached_tokens"] = _cached_tokens_from_usage(usage)
    else:
        run["completion_tokens"] = delta_chunks
        run["tokens_source"] = "delta_chunks"

    if run["error"] is None and stream_error is not None:
        run["error"] = stream_error
    if run["error"] is None and first_delta_t is None:
        run["error"] = "stream ended with no delta"
    run["ok"] = run["error"] is None
    return run


# ---------------------------------------------------------------------------
# Statistics
# ---------------------------------------------------------------------------

def nearest_rank(values, percentile):
    """Nearest-rank percentile over a list of numbers."""
    if not values:
        return None
    ordered = sorted(values)
    n = len(ordered)
    idx = (percentile * n + 99) // 100 - 1
    if idx < 0:
        idx = 0
    if idx >= n:
        idx = n - 1
    return ordered[idx]


def _median(values):
    vals = [v for v in values if isinstance(v, (int, float)) and not isinstance(v, bool)]
    if not vals:
        return None
    return statistics.median(vals)


def summarize_runs(runs):
    ok_runs = [r for r in runs if r.get("ok")]
    ttfts = [r["ttft_ms"] for r in ok_runs if r.get("ttft_ms") is not None]
    content_ttfts = [
        r["content_ttft_ms"] for r in ok_runs if r.get("content_ttft_ms") is not None
    ]
    totals = [r["total_s"] for r in ok_runs if r.get("total_s") is not None]
    decode_rates = []
    for r in ok_runs:
        completion = r.get("completion_tokens")
        total_s = r.get("total_s")
        ttft_ms = r.get("ttft_ms")
        if completion is None or total_s is None or ttft_ms is None:
            continue
        denom = total_s - (ttft_ms / 1000.0)
        if denom > 0:
            decode_rates.append(completion / denom)
    prompt_tokens = [
        r["prompt_tokens"] for r in ok_runs if r.get("prompt_tokens") is not None
    ]
    cached = [
        r["cached_tokens"] for r in ok_runs if r.get("cached_tokens") is not None
    ]
    served = set()
    for r in runs:
        for model in r.get("served_models") or []:
            served.add(model)
    return {
        "ok": len(ok_runs),
        "errors": len(runs) - len(ok_runs),
        "n": len(runs),
        "ttft_ms_p50": nearest_rank(ttfts, 50),
        "ttft_ms_p95": nearest_rank(ttfts, 95),
        "content_ttft_ms_p50": nearest_rank(content_ttfts, 50),
        "decode_tok_s_p50": _median(decode_rates),
        "total_s_p50": _median(totals),
        "prompt_tokens_median": _median(prompt_tokens),
        "prompt_tokens_last": prompt_tokens[-1] if prompt_tokens else None,
        "cached_tokens_median": _median(cached),
        "served_models": sorted(served),
    }


# ---------------------------------------------------------------------------
# Reporting
# ---------------------------------------------------------------------------

def _fmt(value, digits=1):
    if value is None:
        return "-"
    if isinstance(value, float):
        return ("%." + str(digits) + "f") % value
    return str(value)


def _print_table(headers, rows):
    widths = [len(h) for h in headers]
    for row in rows:
        for i, cell in enumerate(row):
            widths[i] = max(widths[i], len(str(cell)))
    fmt = " | ".join("%-" + str(w) + "s" for w in widths)
    print(fmt % tuple(headers))
    print("-+-".join("-" * w for w in widths))
    for row in rows:
        print(fmt % tuple(str(c) for c in row))


def print_report(data):
    results = data.get("results", {})
    legs = data.get("legs", [])
    sizes = data.get("config", {}).get("sizes") or sorted(
        {int(s) for leg in results.values() for s in (leg.get("sizes") or {})}
    )
    for size in sizes:
        size_key = str(size)
        rows = []
        for leg in legs:
            name = leg["name"]
            leg_result = results.get(name, {})
            if leg_result.get("skipped"):
                rows.append([
                    name, "skipped", "-", "-", "-", "-", "-", "-", "-",
                    _fmt(leg.get("cost_per_1m_real_usd"), 4),
                ])
                continue
            size_result = (leg_result.get("sizes") or {}).get(size_key)
            if not size_result:
                continue
            summary = size_result.get("summary", {})
            served = ", ".join(summary.get("served_models") or []) or "-"
            rows.append([
                name,
                _fmt(summary.get("ttft_ms_p50"), 1),
                _fmt(summary.get("ttft_ms_p95"), 1),
                _fmt(summary.get("decode_tok_s_p50"), 1),
                _fmt(summary.get("total_s_p50"), 2),
                "%s/%s" % (summary.get("ok", 0), summary.get("n", 0)),
                _fmt(summary.get("cached_tokens_median"), 0),
                served,
                _fmt(leg.get("cost_per_1m_real_usd"), 4),
            ])
        print("\n=== size %s tokens ===" % size)
        _print_table(
            [
                "leg",
                "TTFT p50 ms",
                "TTFT p95 ms",
                "decode tok/s p50",
                "total s p50",
                "ok/N",
                "cached tok (median)",
                "served model",
                "$/1M real",
            ],
            rows,
        )
    print("\n=== error summary ===")
    for leg in legs:
        name = leg["name"]
        leg_result = results.get(name, {})
        if leg_result.get("skipped"):
            print("%s: skipped (%s)" % (name, leg_result.get("error", "key unavailable")))
        else:
            print(
                "%s: %s/%s requests failed"
                % (
                    name,
                    leg_result.get("errors_total", 0),
                    leg_result.get("requests_total", 0),
                )
            )


# ---------------------------------------------------------------------------
# Main benchmark
# ---------------------------------------------------------------------------

def parse_args(argv):
    parser = argparse.ArgumentParser(
        description="DeepSeek V4.1 Flash provider speed benchmark (ENG-782)"
    )
    parser.add_argument("--legs", default="all", help="all or comma-separated leg names")
    parser.add_argument(
        "--sizes",
        default=",".join(str(s) for s in DEFAULT_SIZES),
        help="comma-separated prompt sizes in tokens",
    )
    parser.add_argument("--runs", type=int, default=5, help="measured runs per size")
    parser.add_argument("--max-tokens", type=int, default=300)
    parser.add_argument("--timeout", type=float, default=300.0, help="seconds per request")
    parser.add_argument("--out", default=None, help="output JSON path")
    parser.add_argument("--report-json", default=None, help="print report from saved JSON")
    parser.add_argument("--dry-run", action="store_true", help="print config and exit")
    return parser.parse_args(argv)


def select_legs(spec):
    if spec.strip().lower() == "all":
        return list(LEGS)
    names = [n.strip() for n in spec.split(",") if n.strip()]
    selected = []
    for name in names:
        if name not in LEG_BY_NAME:
            raise SystemExit("unknown leg: %s" % name)
        selected.append(LEG_BY_NAME[name])
    return selected


def parse_sizes(spec):
    sizes = []
    for part in spec.split(","):
        part = part.strip()
        if not part:
            continue
        sizes.append(int(part))
    if not sizes:
        raise SystemExit("no sizes given")
    return sorted(set(sizes))


def utc_now_iso():
    return datetime.datetime.now(datetime.timezone.utc).isoformat()


def default_out_path():
    stamp = datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    return os.path.join(DEFAULT_OUT_DIR, "results-%s.json" % stamp)


def main(argv=None):
    args = parse_args(sys.argv[1:] if argv is None else argv)

    if args.report_json:
        with open(args.report_json, "r", encoding="utf-8") as fh:
            data = json.load(fh)
        print_report(data)
        return 0

    legs = select_legs(args.legs)
    sizes = parse_sizes(args.sizes)
    if args.runs < 1:
        raise SystemExit("--runs must be >= 1")

    # Build prompts once; the same string is reused for every run of a size.
    warmup_prompt = build_prompt(WARMUP_TOKENS, WARMUP_SEED)
    prompts = {str(WARMUP_TOKENS): warmup_prompt}
    for size in sizes:
        prompts[str(size)] = build_prompt(size, size + PROMPT_SEED_OFFSET)
    prompt_meta = {k: prompt_metadata(v) for k, v in prompts.items()}

    leg_configs = []
    for leg in legs:
        leg_configs.append({
            "name": leg["name"],
            "base_url": leg["base_url"],
            "wire_model": leg["wire_model"],
            "price": {
                "input": leg["price"][0],
                "cached": leg["price"][1],
                "output": leg["price"][2],
            },
            "cost_per_1m_real_usd": round(cost_per_1m_real_usd(leg["price"]), 6),
            "note": leg["note"],
        })

    if args.dry_run:
        print("=== legs ===")
        rows = []
        for cfg in leg_configs:
            rows.append([
                cfg["name"],
                cfg["base_url"],
                cfg["wire_model"],
                "%.4f/%.5f/%.4f" % (
                    cfg["price"]["input"],
                    cfg["price"]["cached"],
                    cfg["price"]["output"],
                ),
                "%.4f" % cfg["cost_per_1m_real_usd"],
                cfg["note"],
            ])
        _print_table(
            ["leg", "base_url", "wire_model", "price in/cached/out", "$/1M real", "note"],
            rows,
        )
        print("\n=== prompts ===")
        prompt_rows = []
        for key in [str(WARMUP_TOKENS)] + [str(s) for s in sizes]:
            meta = prompt_meta[key]
            label = key + (" (warmup)" if key == str(WARMUP_TOKENS) else "")
            prompt_rows.append([label, meta["chars"], meta["sha256"]])
        _print_table(["size", "chars", "sha256"], prompt_rows)
        print("\n=== config ===")
        print("runs=%d max_tokens=%d timeout=%ss sizes=%s" % (
            args.runs, args.max_tokens, args.timeout, ",".join(str(s) for s in sizes)
        ))
        return 0

    started_at = utc_now_iso()
    results = {}
    keys = {}
    for leg in legs:
        name = leg["name"]
        try:
            keys[name] = load_key(leg["key_spec"])
        except RuntimeError as exc:
            results[name] = {
                "skipped": True,
                "error": str(exc),
                "sizes": {},
                "warmup": None,
                "errors_total": 0,
                "requests_total": 0,
            }
            print("[%s] skipped: %s" % (name, exc))

    active_legs = [leg for leg in legs if leg["name"] in keys]

    # Warm-up: one ~1k request per leg, discarded.
    for leg in active_legs:
        name = leg["name"]
        run = run_request(
            leg, keys[name], warmup_prompt, args.max_tokens, args.timeout
        )
        results.setdefault(name, {})["warmup"] = run
        status = "ok" if run["ok"] else "error: %s" % run["error"]
        print("[warmup] %s %s" % (name, status))

    # Measured runs: interleave legs within each round for fairness.
    for size in sizes:
        size_key = str(size)
        prompt = prompts[size_key]
        for leg in active_legs:
            name = leg["name"]
            entry = results.setdefault(name, {})
            entry.setdefault("sizes", {})
            entry["sizes"][size_key] = {"runs": [], "summary": {}}
        for run_idx in range(1, args.runs + 1):
            for leg in active_legs:
                name = leg["name"]
                run = run_request(
                    leg, keys[name], prompt, args.max_tokens, args.timeout
                )
                run["run"] = run_idx
                run["size"] = size
                results[name]["sizes"][size_key]["runs"].append(run)
                if run["ok"]:
                    print(
                        "[size=%d run=%d/%d] %s ok ttft=%sms total=%ss tok/s=%s cached=%s"
                        % (
                            size,
                            run_idx,
                            args.runs,
                            name,
                            _fmt(run["ttft_ms"], 1),
                            _fmt(run["total_s"], 2),
                            _fmt(
                                (
                                    run["completion_tokens"]
                                    / (run["total_s"] - run["ttft_ms"] / 1000.0)
                                    if run["completion_tokens"] is not None
                                    and run["total_s"] is not None
                                    and run["ttft_ms"] is not None
                                    and (run["total_s"] - run["ttft_ms"] / 1000.0) > 0
                                    else None
                                ),
                                1,
                            ),
                            _fmt(run["cached_tokens"], 0),
                        )
                    )
                else:
                    print(
                        "[size=%d run=%d/%d] %s error: %s"
                        % (size, run_idx, args.runs, name, run["error"])
                    )

    # Per-leg+per-size summaries and totals.
    for leg in legs:
        name = leg["name"]
        entry = results.get(name)
        if entry is None:
            continue
        if entry.get("skipped"):
            continue
        errors_total = 0
        requests_total = 0
        for size in sizes:
            size_key = str(size)
            size_entry = entry["sizes"][size_key]
            runs = size_entry["runs"]
            size_entry["summary"] = summarize_runs(runs)
            errors_total += size_entry["summary"]["errors"]
            requests_total += size_entry["summary"]["n"]
        entry["errors_total"] = errors_total
        entry["requests_total"] = requests_total

    # Flat leaderboard.
    leaderboard = []
    for leg in legs:
        name = leg["name"]
        entry = results.get(name, {})
        if entry.get("skipped"):
            continue
        cost = round(cost_per_1m_real_usd(leg["price"]), 6)
        for size in sizes:
            size_key = str(size)
            summary = entry["sizes"][size_key]["summary"]
            leaderboard.append({
                "leg": name,
                "size": size,
                "ttft_ms_p50": summary["ttft_ms_p50"],
                "ttft_ms_p95": summary["ttft_ms_p95"],
                "content_ttft_ms_p50": summary["content_ttft_ms_p50"],
                "decode_tok_s_p50": summary["decode_tok_s_p50"],
                "total_s_p50": summary["total_s_p50"],
                "ok": summary["ok"],
                "n": summary["n"],
                "errors": summary["errors"],
                "cached_tokens_median": summary["cached_tokens_median"],
                "served_models": summary["served_models"],
                "cost_per_1m_real_usd": cost,
            })
    leaderboard.sort(
        key=lambda row: (
            row["size"],
            row["ttft_ms_p50"] is None,
            row["ttft_ms_p50"] if row["ttft_ms_p50"] is not None else 0,
            row["leg"],
        )
    )

    finished_at = utc_now_iso()
    out_data = {
        "started_at": started_at,
        "finished_at": finished_at,
        "config": {
            "legs": [leg["name"] for leg in legs],
            "sizes": sizes,
            "runs": args.runs,
            "max_tokens": args.max_tokens,
            "timeout_s": args.timeout,
            "warmup_tokens": WARMUP_TOKENS,
            "warmup_seed": WARMUP_SEED,
            "mix": {
                "cached": MIX_CACHED,
                "input": MIX_INPUT,
                "output": MIX_OUTPUT,
            },
        },
        "legs": leg_configs,
        "prompts": prompt_meta,
        "results": results,
        "leaderboard": leaderboard,
    }

    out_path = args.out or default_out_path()
    parent = os.path.dirname(os.path.abspath(out_path))
    if parent:
        os.makedirs(parent, exist_ok=True)
    with open(out_path, "w", encoding="utf-8") as fh:
        json.dump(out_data, fh, indent=2, ensure_ascii=False)
        fh.write("\n")
    print("\nwrote %s" % out_path)

    print_report(out_data)
    return 0


if __name__ == "__main__":
    sys.exit(main())
