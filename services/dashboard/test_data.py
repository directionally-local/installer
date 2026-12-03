"""Tests for the dashboard's data helpers (standard library only, no network)."""

import datetime as dt
import os
import sys
import unittest
from unittest import mock

_HERE = os.path.dirname(os.path.abspath(__file__))
if _HERE not in sys.path:
    sys.path.insert(0, _HERE)

import data  # noqa: E402


class ConversionTests(unittest.TestCase):
    def test_normal_chain(self):
        steps = data.conversion([("Visits", 100), ("Installs", 40), ("Sign-ins", 10)])
        self.assertEqual([step["pct"] for step in steps], [None, 40.0, 25.0])
        self.assertEqual(steps[0]["name"], "Visits")
        self.assertEqual(steps[1]["count"], 40)

    def test_zero_above_gives_none(self):
        steps = data.conversion([("Visits", 0), ("Installs", 10)])
        self.assertIsNone(steps[1]["pct"])

    def test_none_above_gives_none(self):
        steps = data.conversion([("Visits", None), ("Installs", 10)])
        self.assertIsNone(steps[1]["pct"])

    def test_none_current_gives_none(self):
        steps = data.conversion([("Visits", 100), ("Installs", None)])
        self.assertIsNone(steps[1]["pct"])

    def test_first_step_is_none(self):
        steps = data.conversion([("Visits", 100)])
        self.assertIsNone(steps[0]["pct"])

    def test_rounds_to_one_decimal(self):
        steps = data.conversion([("Visits", 3), ("Installs", 1)])
        self.assertEqual(steps[1]["pct"], 33.3)
        steps = data.conversion([("Visits", 7), ("Installs", 2)])
        self.assertEqual(steps[1]["pct"], 28.6)

    def test_empty(self):
        self.assertEqual(data.conversion([]), [])


class WindowBoundsTests(unittest.TestCase):
    NOW = dt.datetime(2026, 12, 2, 6, 30, tzinfo=dt.timezone.utc)

    def test_launch_starts_at_launch(self):
        since, until = data.window_bounds("launch", self.NOW)
        self.assertEqual(since, data.LAUNCH)
        self.assertEqual(since, dt.datetime(2026, 12, 1, 17, 0, tzinfo=dt.timezone.utc))
        self.assertEqual(until, self.NOW)

    def test_today_starts_at_singapore_midnight(self):
        since, until = data.window_bounds("today", self.NOW)
        self.assertEqual(since, dt.datetime(2026, 12, 1, 16, 0, tzinfo=dt.timezone.utc))
        self.assertEqual(until, self.NOW)
        self.assertEqual(since.utcoffset(), dt.timedelta(0))

    def test_hour_is_exactly_3600_seconds(self):
        since, until = data.window_bounds("hour", self.NOW)
        self.assertEqual(until - since, dt.timedelta(hours=1))
        self.assertEqual((until - since).total_seconds(), 3600.0)
        self.assertEqual(until, self.NOW)

    def test_custom_normalises_to_utc(self):
        sgt = dt.timezone(dt.timedelta(hours=8))
        since = dt.datetime(2026, 12, 2, 14, 0, tzinfo=sgt)
        until = dt.datetime(2026, 12, 2, 15, 0, tzinfo=sgt)
        got_since, got_until = data.window_bounds("custom", custom=(since, until))
        self.assertEqual(got_since, dt.datetime(2026, 12, 2, 6, 0, tzinfo=dt.timezone.utc))
        self.assertEqual(got_until, dt.datetime(2026, 12, 2, 7, 0, tzinfo=dt.timezone.utc))
        self.assertEqual(got_since.utcoffset(), dt.timedelta(0))
        self.assertEqual(got_until.utcoffset(), dt.timedelta(0))

    def test_custom_rejects_reversed_window(self):
        since = dt.datetime(2026, 12, 2, 7, 0, tzinfo=dt.timezone.utc)
        until = dt.datetime(2026, 12, 2, 6, 0, tzinfo=dt.timezone.utc)
        with self.assertRaises(ValueError):
            data.window_bounds("custom", custom=(since, until))

    def test_unknown_name_raises(self):
        with self.assertRaises(ValueError):
            data.window_bounds("week", self.NOW)

    def test_naive_now_is_read_as_utc(self):
        naive = dt.datetime(2026, 12, 2, 6, 30)
        since, until = data.window_bounds("hour", naive)
        self.assertEqual(until, self.NOW)
        self.assertEqual(since, self.NOW - dt.timedelta(hours=1))


class MsTests(unittest.TestCase):
    def test_known_instant(self):
        t = dt.datetime(2026, 12, 1, 17, 0, tzinfo=dt.timezone.utc)
        self.assertEqual(data.ms(t), 1796144400000)

    def test_naive_is_read_as_utc(self):
        naive = dt.datetime(2026, 12, 1, 17, 0)
        aware = dt.datetime(2026, 12, 1, 17, 0, tzinfo=dt.timezone.utc)
        self.assertEqual(data.ms(naive), data.ms(aware))
        self.assertEqual(data.ms(naive), 1796144400000)

    def test_floors_sub_millisecond(self):
        t = dt.datetime(2026, 12, 1, 17, 0, 0, 999999, tzinfo=dt.timezone.utc)
        self.assertEqual(data.ms(t), 1796144400999)


if __name__ == "__main__":
    unittest.main()


def test_paid_accounts_only_real_payments():
    class FakeAdm:
        def tok(self):
            return "t"

        def call(self, method, path, body, tok):
            return {"checkouts": [
                {"claimedBy": "acct_" + format_base36(265469747), "amountCents": 350, "plan": "starter", "trial": None},
                {"claimedBy": "acct_" + format_base36(42), "amountCents": 0, "plan": "plus", "trial": None},
                {"claimedBy": None, "amountCents": 2000, "plan": "plus"},
                {"claimedBy": "acct_" + format_base36(7), "amountCents": 1000, "plan": "plus", "trial": {"promoEligible": True}},
            ]}

    assert data.paid_accounts(FakeAdm()) == {265469747: "starter"}


def format_base36(n):
    digits = "0123456789abcdefghijklmnopqrstuvwxyz"
    out = ""
    while n:
        n, r = divmod(n, 36)
        out = digits[r] + out
    return out or "0"


class SysPathTests(unittest.TestCase):
    """The helper directories are added once at import, and reload adds no duplicates."""

    def _assert_once(self):
        for path in (data._ADMIN_TOOLS, data._SPACESHEEP):
            self.assertIn(path, sys.path)
            self.assertLessEqual(sys.path.count(path), 1, "%s appears more than once in sys.path" % path)

    def test_helper_dirs_on_path_once_after_import(self):
        self._assert_once()

    def test_helper_dirs_on_path_once_after_reload(self):
        import importlib

        importlib.reload(data)
        self._assert_once()


class PastDaysWindowTests(unittest.TestCase):
    def test_past_days(self):
        now = dt.datetime(2026, 12, 2, 8, 0, tzinfo=dt.timezone.utc)
        for key, days in (("7d", 7), ("30d", 30), ("90d", 90)):
            since, until = data.window_bounds(key, now)
            self.assertEqual(until, now)
            self.assertEqual(now - since, dt.timedelta(days=days))


class Floor5sTests(unittest.TestCase):
    BASE = data.ms(dt.datetime(2026, 12, 2, 8, 0, tzinfo=dt.timezone.utc))

    def test_same_step_gives_same_key(self):
        self.assertEqual(data.floor5s(self.BASE), data.floor5s(self.BASE + 4999))
        self.assertEqual(data.floor5s(self.BASE + 1), data.floor5s(self.BASE + 4000))

    def test_exact_step_is_unchanged(self):
        self.assertEqual(data.floor5s(self.BASE), self.BASE)

    def test_next_step_is_a_different_key(self):
        self.assertEqual(data.floor5s(self.BASE + 4999), self.BASE)
        self.assertEqual(data.floor5s(self.BASE + 5000), self.BASE + 5000)

    def test_last_hour_window_is_stable_inside_one_step(self):
        t1 = dt.datetime(2026, 12, 2, 8, 0, 0, 250000, tzinfo=dt.timezone.utc)
        t2 = dt.datetime(2026, 12, 2, 8, 0, 4, 900000, tzinfo=dt.timezone.utc)
        t3 = dt.datetime(2026, 12, 2, 8, 0, 5, 100000, tzinfo=dt.timezone.utc)

        def key(t):
            since, until = data.window_bounds("hour", t)
            return (data.floor5s(data.ms(since)), data.floor5s(data.ms(until)))

        self.assertEqual(key(t1), key(t2))
        self.assertNotEqual(key(t1), key(t3))


class PaymentsInWindowTests(unittest.TestCase):
    """Stripe checkout rows, as GET /admin/paid/checkouts?status=all returns them."""

    since = dt.datetime(2026, 12, 1, 17, 0, tzinfo=dt.timezone.utc)
    until = dt.datetime(2026, 12, 3, 12, 0, tzinfo=dt.timezone.utc)

    def rows(self):
        return [
            {"amountCents": 350, "paidAt": "2026-12-02T16:14:36.000Z", "claimedBy": "acct_ciwcntnciy", "plan": "starter", "trial": None},
            {"amountCents": 350, "paidAt": "2026-12-01T21:49:27.000Z", "claimedBy": "acct_4e1xrn", "plan": "starter", "trial": None},
            {"amountCents": 0, "paidAt": "2026-12-02T10:00:00.000Z", "claimedBy": "acct_free", "plan": "free", "trial": None},
            {"amountCents": 700, "paidAt": "2026-12-02T11:00:00.000Z", "claimedBy": "acct_trial", "plan": "starter", "trial": True},
            {"amountCents": 350, "paidAt": None, "claimedBy": "acct_unpaid", "plan": "starter", "trial": None},
            {"amountCents": 350, "paidAt": "2026-11-30T10:00:00.000Z", "claimedBy": "acct_before", "plan": "starter", "trial": None},
            {"amountCents": 350, "paidAt": "2026-12-03T15:00:00.000Z", "claimedBy": "acct_after", "plan": "starter", "trial": None},
            {"amountCents": 350, "paidAt": "not a date", "claimedBy": "acct_bad", "plan": "starter", "trial": None},
            "not a row",
        ]

    def test_keeps_only_real_payments_inside_the_window_newest_first(self):
        paid = data.payments_in_window(self.rows(), self.since, self.until)
        self.assertEqual([p["account"] for p in paid], ["acct_ciwcntnciy", "acct_4e1xrn"])

    def test_a_payment_before_the_funnel_log_still_counts(self):
        # 2026-12-01T21:49Z is 2 Dec 05:49 SGT, before the 14:00 SGT funnel log start.
        paid = data.payments_in_window(self.rows(), self.since, self.until)
        self.assertIn("acct_4e1xrn", [p["account"] for p in paid])

    def test_bounds_are_inclusive(self):
        rows = [{"amountCents": 350, "paidAt": "2026-12-01T17:00:00.000Z", "claimedBy": "acct_edge", "plan": "starter"}]
        self.assertEqual(len(data.payments_in_window(rows, self.since, self.until)), 1)

    def test_empty_is_empty(self):
        self.assertEqual(data.payments_in_window([], self.since, self.until), [])


class PaidReconcileTests(unittest.TestCase):
    """The Stripe cross-check: a mismatch must be visible, not swallowed."""

    def call_with(self, payload):
        import types

        fake = types.ModuleType("adm")
        fake.tok = lambda: "token"
        fake.call = lambda method, path, body, token: payload
        with mock.patch.dict(sys.modules, {"adm": fake}):
            return data.paid_reconcile()

    def test_a_payment_stripe_took_and_we_did_not_record_is_named(self):
        out = self.call_with(
            {
                "ok": False,
                "stripePaid": 3,
                "recorded": 2,
                "missing": [{"sessionId": "cs_9", "amountCents": 350, "paidAt": "2026-12-03T02:00:00.000Z"}],
                "extra": [],
            }
        )
        self.assertTrue(out["ok"])
        self.assertFalse(out["match"])
        self.assertEqual([m["sessionId"] for m in out["missing"]], ["cs_9"])

    def test_agreement(self):
        out = self.call_with({"ok": True, "stripePaid": 2, "recorded": 2, "missing": [], "extra": []})
        self.assertTrue(out["ok"])
        self.assertTrue(out["match"])
        self.assertEqual(out["stripePaid"], 2)

    def test_a_bad_payload_is_an_error_not_a_crash_and_not_a_pass(self):
        out = self.call_with({"unexpected": True})
        self.assertFalse(out["ok"])
        self.assertIsNone(out["match"])
        self.assertIn("ValueError", out["error"])
