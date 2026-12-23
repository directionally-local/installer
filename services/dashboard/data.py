"""Data sources for the launch funnel dashboard.

Every server-side helper (adm, push_funnel, ga) is imported inside the function
that uses it, so this module imports cleanly on a machine without /root/work.
Nothing here prints or logs credentials.
"""

import datetime as _dt
import sys

__all__ = [
    "UTC",
    "SGT",
    "LAUNCH",
    "window_bounds",
    "ms",
    "floor5s",
    "conversion",
    "funnel_steps",
    "funnel",
    "JOINED_COLUMNS",
    "joined_table",
    "joined_path_table",
    "joined_coverage",
    "web",
    "ga",
    "people",
    "payments_in_window",
    "paid_checkouts",
    "paid_reconcile",
    "refusals",
    "errors_today",
    "weekly_cohorts",
]

UTC = _dt.timezone.utc
SGT = _dt.timezone(_dt.timedelta(hours=8), "Asia/Singapore")
LAUNCH = _dt.datetime(2026, 12, 1, 17, 0, tzinfo=UTC)

JOINED_COLUMNS = (
    ("visits", "Visits"),
    ("installCopied", "Copied"),
    ("installs", "Installs"),
    ("signUps", "Sign-ups"),
    ("keyCreated", "Key made"),
    ("firstRequest", "First request"),
    ("firstOk", "First ok"),
    ("checkoutStarted", "Checkout started"),
    ("paid", "Paid"),
    ("mrrListUsd", "MRR (list)"),
)

_EPOCH = _dt.datetime(1970, 1, 1, tzinfo=UTC)
_ADMIN_TOOLS = "/root/work/tools"
_SPACESHEEP = "/root/work/seo/spacesheep"

for _helper_path in (_ADMIN_TOOLS, _SPACESHEEP):
    if _helper_path not in sys.path:
        sys.path.append(_helper_path)


def _as_utc(value):
    """An aware datetime in UTC; a naive one is read as UTC."""
    if value.tzinfo is None:
        return value.replace(tzinfo=UTC)
    return value.astimezone(UTC)


def _error(exc):
    """'<ExceptionType>: <short message>' for a dashboard caption."""
    message = " ".join(str(exc).split())
    return "%s: %s" % (type(exc).__name__, message[:160])


def _payload_error(payload):
    """A short description of an unexpected or HTTP-error payload."""
    if isinstance(payload, dict) and "status" in payload:
        body = " ".join(str(payload.get("body", "")).split())
        return "HTTP %s: %s" % (payload.get("status"), body[:120])
    return "unexpected payload"


def _parse_iso(value):
    """An ISO 8601 timestamp as an aware UTC datetime."""
    text = value[:-1] + "+00:00" if value.endswith("Z") else value
    return _as_utc(_dt.datetime.fromisoformat(text))


def ms(t):
    """Unix milliseconds of an aware (or naive, read as UTC) datetime, floored."""
    return (_as_utc(t) - _EPOCH) // _dt.timedelta(milliseconds=1)


def floor5s(t_ms):
    """Unix milliseconds floored down to a 5-second step (the dashboard's cache key)."""
    return int(t_ms) // 5000 * 5000


def window_bounds(name, now=None, custom=None):
    """(since, until) as aware UTC datetimes for a named window.

    name is "launch", "today" (midnight in Singapore), "hour", "7d", "30d", "90d" or "custom";
    custom is a (since, until) pair of datetimes.
    """
    now = _as_utc(now) if now is not None else _dt.datetime.now(UTC)
    if name == "launch":
        return LAUNCH, now
    if name == "today":
        midnight = now.astimezone(SGT).replace(hour=0, minute=0, second=0, microsecond=0)
        return midnight.astimezone(UTC), now
    if name == "hour":
        return now - _dt.timedelta(hours=1), now
    if name in ("7d", "30d", "90d"):
        return now - _dt.timedelta(days=int(name[:-1])), now
    if name == "custom":
        if custom is None:
            raise ValueError("custom needs a (since, until) pair")
        since, until = custom
        since, until = _as_utc(since), _as_utc(until)
        if since > until:
            raise ValueError("since must be before until")
        return since, until
    raise ValueError("unknown window %r" % (name,))


def conversion(steps):
    """Each step's percent of the step above.

    steps is a sequence of (name, count) pairs, count an int or None (not
    tracked yet). Returns [{"name", "count", "pct"}]; pct is None for the first
    step, when the step above is None or 0, and when this step is None.
    """
    out = []
    previous = None
    for index, (name, count) in enumerate(steps):
        pct = None
        if index > 0 and previous is not None and previous != 0 and count is not None:
            pct = round(count / previous * 100.0, 1)
        out.append({"name": name, "count": count, "pct": pct})
        previous = count
    return out


def funnel_steps(web, new_accounts, report, stripe_paid=None, log_limited=False):
    """The funnel tiles from visits to paid, with every ratio one unit against the same unit.

    Visits, installs and sign-ins are Cloudflare's own counts and new accounts the admin people
    list; their percentages chain one to the next as before. From Key made on every tile is the
    distinct-account count from the funnel event log (events[event].accounts — one unit per
    account, never raw rows), and its percentage is the backend's account-based conversion map
    (report["conversion"]), never recomputed from raw event counts. Checkout started is one row
    per Stripe Checkout Session, so its note also shows how many sessions the accounts opened.
    With log_limited=True (window starts before the funnel event log) the Paid tile is the Stripe
    first-payments count (stripe_paid) instead, labelled "Stripe first payments" and with no
    percentage: the funnel paid event would miss payments made before the log existed.

    Returns a list of 8 dicts with keys name, title, value, pct, of, sub, note: pct is a
    percent (0-100) or None; of names the step pct is a percent of; sub overrides the
    conversion line (e.g. "Stripe first payments"); note is an extra small line.
    """
    web = web if isinstance(web, dict) else {}
    report = report if isinstance(report, dict) else {}
    events = report.get("events") if isinstance(report.get("events"), dict) else {}
    rates = report.get("conversion") if isinstance(report.get("conversion"), dict) else {}

    def number(value):
        return int(value) if isinstance(value, (int, float)) and not isinstance(value, bool) else None

    def entry(name):
        item = events.get(name)
        return item if isinstance(item, dict) else None

    def accounts(name):
        item = entry(name)
        return number(item.get("accounts")) if item else None

    def rate_pct(name):
        rate = rates.get(name)
        return round(rate * 100.0, 1) if isinstance(rate, (int, float)) and not isinstance(rate, bool) else None

    steps = [
        {"name": "Visits", "title": "Page visits", "value": web.get("visits"), "pct": None, "of": None, "sub": None, "note": None},
        {"name": "Installs", "title": "Machines that ran the install command", "value": web.get("installsDistinct"), "pct": None, "of": None, "sub": None, "note": None},
        {"name": "Sign-ins", "title": "Finished GitHub sign-ins", "value": web.get("signins"), "pct": None, "of": None, "sub": None, "note": None},
        {"name": "New accounts", "title": "Accounts admitted", "value": new_accounts, "pct": None, "of": None, "sub": None, "note": None},
    ]
    top = conversion([(step["name"], step["value"]) for step in steps])
    for index, step in enumerate(steps):
        step["pct"] = top[index]["pct"]
        if index > 0:
            step["of"] = steps[index - 1]["name"].lower()

    funnel_log = [
        ("key_created", "Key made", "Distinct accounts that created a key (funnel event log)", "accounts created"),
        ("first_request", "First request", "Distinct accounts whose first request was served (funnel event log)", "key made"),
        ("checkout_started", "Checkout started", "Distinct accounts that opened a Stripe Checkout (funnel event log; one row per Checkout Session)", "first request"),
        ("paid", "Paid", "Distinct accounts with a paid funnel event (funnel event log; first real payment of a subscription)", "checkout started"),
    ]
    for event, name, title, of in funnel_log:
        step = {"name": name, "title": title, "value": accounts(event), "pct": rate_pct(event), "of": of, "sub": None, "note": None}
        if event == "checkout_started" and step["value"] is not None:
            total = number((entry(event) or {}).get("count"))
            if total is not None:
                step["note"] = "%d sessions from %d accounts" % (total, step["value"])
        if event == "paid" and log_limited:
            step["value"] = stripe_paid
            step["pct"] = None
            step["sub"] = "Stripe first payments"
            step["title"] = "Stripe first payments (Checkout records; the window starts before the funnel log)"
        steps.append(step)
    return steps


def funnel(since_ms, until_ms):
    """GET /admin/funnel: counts per event, the backend's account-based conversion map and the accounts created in the window."""
    empty = {"events": {}, "conversion": {}, "newAccounts": [], "joined": None}
    try:
        import adm

        path = "/admin/funnel?since=%d&until=%d" % (int(since_ms), int(until_ms))
        payload = adm.call("GET", path, None, adm.tok())
        if not isinstance(payload, dict) or not isinstance(payload.get("events"), dict):
            raise ValueError(_payload_error(payload))
        return {
            "ok": True,
            "error": None,
            "events": payload["events"],
            "conversion": payload.get("conversion") if isinstance(payload.get("conversion"), dict) else {},
            "newAccounts": payload.get("newAccounts") or [],
            "joined": payload.get("joined") if isinstance(payload.get("joined"), dict) else None,
        }
    except Exception as exc:  # noqa: BLE001 - one source must not take the page down
        return {"ok": False, "error": _error(exc), **empty}


def _joined_number(value):
    """A numeric joined-funnel value, or 0 for None, bools and non-numbers."""
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return value
    return 0


def _joined_counts(item):
    """The step counts of one joined-funnel row, keyed by table label."""
    return {label: _joined_number(item.get(key)) for key, label in JOINED_COLUMNS}


def joined_table(joined):
    """Rows for st.dataframe from the joined funnel block by source/campaign (with typical landing path), plus a Total row."""
    if not isinstance(joined, dict):
        return []
    by_source = joined.get("bySource")
    if not isinstance(by_source, list) or not by_source:
        return []
    rows = []
    for item in by_source:
        if not isinstance(item, dict):
            continue
        row = {
            "Source": str(item.get("source") or "unknown"),
            "Campaign": str(item.get("campaign") or ""),
            "Path": str(item.get("path") or "—"),
        }
        row.update(_joined_counts(item))
        rows.append(row)
    if not rows:
        return rows
    totals = joined.get("totals")
    if isinstance(totals, dict):
        row = {"Source": "Total", "Campaign": "", "Path": ""}
        row.update(_joined_counts(totals))
        rows.append(row)
    return rows


def joined_path_table(joined):
    """Rows for st.dataframe from the joined funnel block by landing path, plus a Total row."""
    if not isinstance(joined, dict):
        return []
    by_path = joined.get("byPath")
    if not isinstance(by_path, list) or not by_path:
        return []
    rows = []
    for item in by_path:
        if not isinstance(item, dict):
            continue
        row = {"Path": str(item.get("path") or "—")}
        row.update(_joined_counts(item))
        rows.append(row)
    if not rows:
        return rows
    totals = joined.get("totals")
    if isinstance(totals, dict):
        row = {"Path": "Total"}
        row.update(_joined_counts(totals))
        rows.append(row)
    return rows


def joined_coverage(joined):
    """Coverage counts and percentages (0-100, one decimal) from the joined funnel block."""
    if not isinstance(joined, dict):
        return None
    coverage = joined.get("coverage")
    if not isinstance(coverage, dict):
        return None

    def count(key):
        value = coverage.get(key)
        if isinstance(value, (int, float)) and not isinstance(value, bool):
            return int(value)
        return 0

    sign_ups = count("signUps")
    with_visitor = count("withVisitor")
    with_install = count("withInstall")
    unknown_source = count("unknownSource")

    def share(field, numerator):
        value = coverage.get(field)
        if isinstance(value, (int, float)) and not isinstance(value, bool):
            return round(value * 100.0, 1)
        if sign_ups == 0:
            return None
        return round(numerator / sign_ups * 100.0, 1)

    return {
        "signUps": sign_ups,
        "withVisitor": with_visitor,
        "withInstall": with_install,
        "withSource": count("withSource"),
        "unknownSource": unknown_source,
        "visitorShare": share("visitorShare", with_visitor),
        "installShare": share("installShare", with_install),
        "unknownSourceShare": share("unknownSourceShare", unknown_source),
    }


def web(since, until):
    """Cloudflare's logs: page visits, install commands, distinct machines, GitHub sign-ins."""
    since, until = _as_utc(since), _as_utc(until)
    out = {
        "ok": False,
        "visits": None,
        "visitsFromX": None,
        "installs": None,
        "installsDistinct": None,
        "signins": None,
        "errors": {},
    }
    try:
        import push_funnel
    except Exception as exc:  # noqa: BLE001
        message = _error(exc)
        for name in ("visits", "installs", "installsDistinct", "signins"):
            out["errors"][name] = message
        return out

    try:
        out["visits"], out["visitsFromX"] = push_funnel.visits(since, until)
    except Exception as exc:  # noqa: BLE001
        out["errors"]["visits"] = _error(exc)
    try:
        out["installs"] = push_funnel.installs(since, until)
    except Exception as exc:  # noqa: BLE001
        out["errors"]["installs"] = _error(exc)
    try:
        out["installsDistinct"] = push_funnel.installs_distinct(since, until)
    except Exception as exc:  # noqa: BLE001
        out["errors"]["installsDistinct"] = _error(exc)
    try:
        out["signins"] = push_funnel.signins(since, until)
    except Exception as exc:  # noqa: BLE001
        out["errors"]["signins"] = _error(exc)
    out["ok"] = len(out["errors"]) < 4
    return out


def ga():
    """GA4: active users in the last 30 minutes and today's sessions by source."""
    try:
        import ga as ga_helper

        return {
            "ok": True,
            "realtime": ga_helper.realtime(),
            "today": ga_helper.today_sources(),
            "error": None,
        }
    except Exception as exc:  # noqa: BLE001
        return {"ok": False, "realtime": None, "today": None, "error": _error(exc)}


def people(since, until):
    """Accounts admitted in [since, until], from the admin people list (paged by admittedAt)."""
    since, until = _as_utc(since), _as_utc(until)
    try:
        import adm

        cursor = "%015d-0000000000000000" % ms(since)
        found = []
        for _ in range(10):
            page = adm.call(
                "GET",
                "/v1/admin/people?limit=500&cursor=" + cursor,
                None,
                adm.tok(),
            )
            if not isinstance(page, dict) or not isinstance(page.get("people"), list):
                raise ValueError(_payload_error(page))
            for row in page["people"]:
                if row.get("isAdmin"):
                    continue
                admitted_raw = row.get("admittedAt")
                if not admitted_raw:
                    continue
                admitted = _parse_iso(admitted_raw)
                if not (since <= admitted <= until):
                    continue
                allowance = row.get("allowance") or {}
                if not isinstance(allowance, dict):
                    allowance = {}
                budgets = allowance.get("budgets") or {}
                if not isinstance(budgets, dict):
                    budgets = {}
                found.append(
                    {
                        "account": row.get("githubId"),
                        "login": row.get("login"),
                        "admittedAt": ms(admitted),
                        "via": row.get("admittedVia"),
                        "level": row.get("level"),
                        "keys": int(row.get("toolKeys") or 0) + int(row.get("serverKeys") or 0),
                        "tokens": sum(
                            int(budget.get("tokensThisWeek") or 0)
                            for budget in budgets.values()
                            if isinstance(budget, dict)
                        ),
                    }
                )
            cursor = page.get("nextCursor")
            if not cursor:
                break
        paid = paid_accounts(adm)
        for person in found:
            person["paidPlan"] = paid.get(person["account"])
        return {"ok": True, "people": found, "error": None}
    except Exception as exc:  # noqa: BLE001
        return {"ok": False, "people": [], "error": _error(exc)}


def paid_accounts(adm):
    """{account: plan} for accounts with a real Stripe payment (amount > 0, not a card trial).

    A checkout's claimedBy is "acct_" + the account number in base 36 (accounts.ts accountIdOf).
    The person row's level ("full") is a GitHub-signal level, not a plan, so it can't say who paid."""
    out = {}
    rows = adm.call("GET", "/v1/admin/paid/checkouts?status=all", None, adm.tok())
    for c in (rows or {}).get("checkouts", []) if isinstance(rows, dict) else []:
        claimed = c.get("claimedBy")
        if not claimed or not str(claimed).startswith("acct_") or (c.get("amountCents") or 0) <= 0 or c.get("trial"):
            continue
        try:
            out[int(str(claimed)[5:], 36)] = c.get("plan") or "paid"
        except ValueError:
            continue
    return out


def payments_in_window(checkouts, since, until):
    """Checkouts with a real payment in [since, until], newest first (pure; rows from the admin API).

    The funnel event log starts 2 Dec 14:00 SGT, so a payment before it never appears as a funnel
    "paid" event; this reads Stripe's own records and so counts every payment in the window.
    """
    since, until = _as_utc(since), _as_utc(until)
    out = []
    for c in checkouts:
        if not isinstance(c, dict):
            continue
        if (c.get("amountCents") or 0) <= 0 or c.get("trial"):
            continue
        paid = c.get("paidAt")
        if not paid:
            continue
        try:
            at = _parse_iso(paid)
        except ValueError:
            continue
        if not (since <= at <= until):
            continue
        out.append(
            {
                "account": c.get("claimedBy") or "—",
                "plan": c.get("plan") or "paid",
                "amountCents": int(c.get("amountCents") or 0),
                "paidAt": at,
            }
        )
    out.sort(key=lambda r: r["paidAt"], reverse=True)
    return out


def paid_checkouts(since, until):
    """The payments in [since, until] from Stripe's checkout records (the admin checkouts API)."""
    try:
        import adm

        payload = adm.call("GET", "/v1/admin/paid/checkouts?status=all", None, adm.tok())
        rows = payload.get("checkouts") if isinstance(payload, dict) else None
        if not isinstance(rows, list):
            raise ValueError(_payload_error(payload))
        return {"ok": True, "paid": payments_in_window(rows, since, until), "error": None}
    except Exception as exc:  # noqa: BLE001 - one source must not take the page down
        return {"ok": False, "paid": [], "error": _error(exc)}


def paid_reconcile():
    """Stripe's own paid plan Checkouts against the rows our webhook recorded (the admin reconcile API).

    A mismatch is the point: a payment Stripe took that our webhook never recorded would otherwise
    just go missing from every number on this page, with nothing saying so.
    """
    try:
        import adm

        payload = adm.call("GET", "/v1/admin/paid/reconcile", None, adm.tok())
        if not isinstance(payload, dict) or not isinstance(payload.get("missing"), list):
            raise ValueError(_payload_error(payload))
        return {
            "ok": True,
            "match": payload.get("ok") is True,
            "stripePaid": int(payload.get("stripePaid") or 0),
            "recorded": int(payload.get("recorded") or 0),
            "missing": [m for m in payload.get("missing") or [] if isinstance(m, dict)],
            "extra": [str(s) for s in payload.get("extra") or []],
            "error": None,
        }
    except Exception as exc:  # noqa: BLE001 - one source must not take the page down
        return {"ok": False, "match": None, "stripePaid": 0, "recorded": 0, "missing": [], "extra": [], "error": _error(exc)}


# Rows the refusal counter keeps that are a gate's way through, not a refusal
# (refusals.ts lists them): the invite page, a code accepted, the queue, event codes.
GATE_REASONS = frozenset({"invite_page_shown", "invite_accepted", "event_code_used", "queued"})


def refusals(days=3):
    """Free sign-in refusals by reason, from the per-day metrics."""
    try:
        import adm

        payload = adm.call("GET", "/admin/metrics?days=%d" % int(days), None, adm.tok())
        if not isinstance(payload, dict) or not isinstance(payload.get("refusals"), list):
            raise ValueError(_payload_error(payload))
        totals = {}
        for row in payload["refusals"]:
            if row.get("client") != "signin" or row.get("reason") in GATE_REASONS:
                continue
            reason = row.get("reason") or "unknown"
            totals[reason] = totals.get(reason, 0) + int(row.get("count") or 0)
        ranked = sorted(totals.items(), key=lambda item: item[1], reverse=True)
        return {
            "ok": True,
            "byReason": [{"reason": reason, "count": count} for reason, count in ranked],
            "error": None,
        }
    except Exception as exc:  # noqa: BLE001
        return {"ok": False, "byReason": [], "error": _error(exc)}


def errors_today():
    """Request errors for the metrics' today row."""
    try:
        import adm

        payload = adm.call("GET", "/admin/metrics?days=2", None, adm.tok())
        if not isinstance(payload, dict) or not isinstance(payload.get("daily"), list):
            raise ValueError(_payload_error(payload))
        today = payload.get("today")
        row = next((day for day in payload["daily"] if day.get("date") == today), None)
        if row is None:
            return {"ok": True, "errors": 0, "errorEvents": 0, "error": None}
        return {
            "ok": True,
            "errors": int(row.get("errors") or 0),
            "errorEvents": int(row.get("errorEvents") or 0),
            "error": None,
        }
    except Exception as exc:  # noqa: BLE001
        return {"ok": False, "errors": None, "errorEvents": None, "error": _error(exc)}


def weekly_cohorts(days=56):
    """New accounts per UTC week and the share active on day 0, 1, 3 and 7.

    Built from /admin/metrics' daily cohorts: each day's cohort size and retention
    fractions, grouped by the Monday (UTC) of the sign-up day.
    """
    try:
        import adm

        payload = adm.call("GET", "/admin/metrics?days=%d" % int(days), None, adm.tok())
        if not isinstance(payload, dict) or not isinstance(payload.get("cohorts"), list):
            raise ValueError(_payload_error(payload))
    except Exception as exc:  # noqa: BLE001
        return {"ok": False, "weeks": [], "error": _error(exc)}

    weeks = {}
    for row in payload["cohorts"]:
        try:
            day = _dt.date.fromisoformat(row["day"])
        except (KeyError, TypeError, ValueError):
            continue
        monday = day - _dt.timedelta(days=day.weekday())
        week = weeks.setdefault(
            monday,
            {
                "accounts": 0,
                "d0_n": 0,
                "d0_sum": 0.0,
                "d1_n": 0,
                "d1_sum": 0.0,
                "d3_n": 0,
                "d3_sum": 0.0,
                "d7_n": 0,
                "d7_sum": 0.0,
            },
        )
        size = int(row.get("size") or 0)
        week["accounts"] += size
        for offset, n_key, sum_key in (
            ("0", "d0_n", "d0_sum"),
            ("1", "d1_n", "d1_sum"),
            ("3", "d3_n", "d3_sum"),
            ("7", "d7_n", "d7_sum"),
        ):
            value = (row.get("d") or {}).get(offset)
            if value is not None and size:
                week[n_key] += size
                week[sum_key] += float(value) * size

    out = []
    for monday in sorted(weeks, reverse=True):
        week = weeks[monday]
        out.append(
            {
                "weekStart": monday.isoformat(),
                "accounts": week["accounts"],
                "d0": (week["d0_sum"] / week["d0_n"]) if week["d0_n"] else None,
                "d1": (week["d1_sum"] / week["d1_n"]) if week["d1_n"] else None,
                "d3": (week["d3_sum"] / week["d3_n"]) if week["d3_n"] else None,
                "d7": (week["d7_sum"] / week["d7_n"]) if week["d7_n"] else None,
            }
        )
    return {"ok": True, "weeks": out, "error": None}
