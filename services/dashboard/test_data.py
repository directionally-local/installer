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


class FunnelStepsTests(unittest.TestCase):
    """The funnel tiles: one unit per step, percentages from the backend conversion map."""

    REPORT = {
        "events": {
            "key_created": {"count": 6, "accounts": 4},
            "first_request": {"count": 4, "accounts": 4},
            "checkout_started": {"count": 11, "accounts": 2},
            "paid": {"count": 2, "accounts": 2},
        },
        "conversion": {
            "key_created": 0.5,
            "first_request": 0.75,
            "checkout_started": 0.5,
            "paid": 0.25,
        },
    }
    WEB = {"visits": 1000, "installsDistinct": 200, "signins": 100}

    def steps(self, report=None, stripe_paid=None, log_limited=False):
        return data.funnel_steps(
            self.WEB,
            53,
            self.REPORT if report is None else report,
            stripe_paid=stripe_paid,
            log_limited=log_limited,
        )

    def test_tile_names_in_order(self):
        self.assertEqual(
            [step["name"] for step in self.steps()],
            [
                "Visits",
                "Installs",
                "Sign-ins",
                "New accounts",
                "Key made",
                "First request",
                "Checkout started",
                "Paid",
            ],
        )

    def test_key_made_counts_distinct_accounts_not_rows(self):
        self.assertEqual(self.steps()[4]["value"], 4)

    def test_checkout_started_counts_accounts_and_notes_sessions(self):
        step = self.steps()[6]
        self.assertEqual(step["value"], 2)
        self.assertEqual(step["note"], "11 sessions from 2 accounts")

    def test_percentages_come_from_backend_conversion_map(self):
        steps = self.steps()
        self.assertEqual((steps[4]["pct"], steps[4]["of"]), (50.0, "accounts created"))
        self.assertEqual((steps[5]["pct"], steps[5]["of"]), (75.0, "key made"))
        self.assertEqual((steps[6]["pct"], steps[6]["of"]), (50.0, "first request"))
        self.assertEqual((steps[7]["pct"], steps[7]["of"]), (25.0, "checkout started"))

    def test_paid_stays_funnel_paid_when_log_covers_window(self):
        self.assertEqual(self.steps(stripe_paid=9, log_limited=False)[7]["value"], 2)

    def test_paid_falls_back_to_stripe_first_payments_before_log(self):
        step = self.steps(stripe_paid=3, log_limited=True)[7]
        self.assertEqual(step["value"], 3)
        self.assertIsNone(step["pct"])
        self.assertEqual(step["sub"], "Stripe first payments")
        self.assertIn("Stripe", step["title"])

    def test_paid_fallback_without_stripe_count_is_none(self):
        self.assertIsNone(self.steps(stripe_paid=None, log_limited=True)[7]["value"])

    def test_top_four_keep_their_chain(self):
        steps = self.steps()
        self.assertEqual((steps[1]["pct"], steps[1]["of"]), (20.0, "visits"))
        self.assertEqual((steps[2]["pct"], steps[2]["of"]), (50.0, "installs"))
        self.assertEqual((steps[3]["pct"], steps[3]["of"]), (53.0, "sign-ins"))

    def test_empty_or_missing_report_does_not_crash(self):
        for report in ({}, {"events": {}}, {"events": None, "conversion": None}):
            steps = self.steps(report=report)
            for step in steps[4:]:
                self.assertIsNone(step["value"])
                self.assertIsNone(step["pct"])


class FunnelReportTests(unittest.TestCase):
    """data.funnel passes the backend's account-based conversion map through."""

    def call_with(self, payload):
        import types

        fake = types.ModuleType("adm")
        fake.tok = lambda: "token"
        fake.call = lambda method, path, body, token: payload
        with mock.patch.dict(sys.modules, {"adm": fake}):
            return data.funnel(0, 1000)

    def test_returns_backend_conversion_map(self):
        conversion = {"key_created": 0.5, "first_request": 0.75}
        out = self.call_with({"events": {"key_created": {"count": 6, "accounts": 4}}, "conversion": conversion})
        self.assertTrue(out["ok"])
        self.assertEqual(out["conversion"], conversion)

    def test_missing_conversion_is_empty_dict(self):
        out = self.call_with({"events": {"key_created": {"count": 6, "accounts": 4}}})
        self.assertTrue(out["ok"])
        self.assertEqual(out["conversion"], {})

    def test_joined_dict_passes_through_as_is(self):
        joined = {"coverage": {"signUps": 2}, "bySource": [], "totals": {}}
        out = self.call_with({"events": {}, "joined": joined})
        self.assertTrue(out["ok"])
        self.assertEqual(out["joined"], joined)

    def test_missing_joined_is_none(self):
        out = self.call_with({"events": {}})
        self.assertTrue(out["ok"])
        self.assertIsNone(out["joined"])

    def test_non_dict_joined_is_none(self):
        for joined in (None, [], "x", 3):
            out = self.call_with({"events": {}, "joined": joined})
            self.assertTrue(out["ok"])
            self.assertIsNone(out["joined"])


class JoinedTableTests(unittest.TestCase):
    """data.joined_table builds dataframe rows from the joined funnel block."""

    def test_rows_in_order_with_source_campaign_and_labels(self):
        joined = {
            "bySource": [
                {"source": "github", "campaign": "launch", "path": "/pricing", "visits": 10, "installCopied": 4,
                 "installs": 3, "signUps": 2, "keyCreated": 2, "firstRequest": 1, "firstOk": 1,
                 "checkoutStarted": 1, "paid": 1, "mrrListUsd": 20.0},
                {"source": "x", "campaign": "", "visits": 5},
            ],
        }
        rows = data.joined_table(joined)
        self.assertEqual(len(rows), 2)
        self.assertEqual(rows[0]["Source"], "github")
        self.assertEqual(rows[0]["Campaign"], "launch")
        self.assertEqual(rows[0]["Path"], "/pricing")
        self.assertEqual(rows[1]["Path"], "—")
        self.assertEqual(rows[0]["Visits"], 10)
        self.assertEqual(rows[0]["Copied"], 4)
        self.assertEqual(rows[0]["Installs"], 3)
        self.assertEqual(rows[0]["Sign-ups"], 2)
        self.assertEqual(rows[0]["Key made"], 2)
        self.assertEqual(rows[0]["First request"], 1)
        self.assertEqual(rows[0]["First ok"], 1)
        self.assertEqual(rows[0]["Checkout started"], 1)
        self.assertEqual(rows[0]["Paid"], 1)
        self.assertEqual(rows[0]["MRR (list)"], 20.0)
        self.assertEqual(rows[1]["Source"], "x")
        self.assertEqual(rows[1]["Campaign"], "")
        self.assertEqual(rows[1]["Visits"], 5)
        self.assertEqual(rows[1]["Paid"], 0)

    def test_missing_and_non_numeric_cells_become_zero(self):
        joined = {"bySource": [{"source": "s", "visits": "many", "paid": None, "installs": True}]}
        row = data.joined_table(joined)[0]
        self.assertEqual(row["Visits"], 0)
        self.assertEqual(row["Paid"], 0)
        self.assertEqual(row["Installs"], 0)
        self.assertEqual(row["Sign-ups"], 0)

    def test_total_row_appended_from_totals(self):
        joined = {
            "bySource": [{"source": "a", "visits": 1}],
            "totals": {"visits": 1, "paid": 2, "mrrListUsd": 5.5},
        }
        rows = data.joined_table(joined)
        self.assertEqual(len(rows), 2)
        self.assertEqual(rows[-1]["Source"], "Total")
        self.assertEqual(rows[-1]["Campaign"], "")
        self.assertEqual(rows[-1]["Path"], "")
        self.assertEqual(rows[-1]["Visits"], 1)
        self.assertEqual(rows[-1]["Paid"], 2)
        self.assertEqual(rows[-1]["MRR (list)"], 5.5)
        self.assertEqual(rows[-1]["Sign-ups"], 0)

    def test_empty_inputs_return_empty_list(self):
        self.assertEqual(data.joined_table(None), [])
        self.assertEqual(data.joined_table({}), [])
        self.assertEqual(data.joined_table({"bySource": []}), [])
        self.assertEqual(data.joined_table({"bySource": "nope"}), [])
        self.assertEqual(data.joined_table({"bySource": ["not a row"], "totals": {"visits": 2}}), [])

    def test_bool_values_become_zero(self):
        joined = {"bySource": [{"source": "s", "visits": True, "paid": False}]}
        row = data.joined_table(joined)[0]
        self.assertEqual(row["Visits"], 0)
        self.assertEqual(row["Paid"], 0)


class JoinedPathTableTests(unittest.TestCase):
    """data.joined_path_table builds the landing-path table from joined.byPath."""

    def test_rows_in_order_with_path_and_labels(self):
        joined = {
            "byPath": [
                {"path": "/blog", "visits": 40, "installCopied": 6, "installs": 4, "signUps": 3,
                 "keyCreated": 2, "firstRequest": 2, "firstOk": 1, "checkoutStarted": 1, "paid": 1,
                 "mrrListUsd": 7.0},
                {"path": "", "visits": 2},
            ],
        }
        rows = data.joined_path_table(joined)
        self.assertEqual(len(rows), 2)
        self.assertEqual(rows[0]["Path"], "/blog")
        self.assertEqual(rows[0]["Visits"], 40)
        self.assertEqual(rows[0]["Copied"], 6)
        self.assertEqual(rows[0]["Installs"], 4)
        self.assertEqual(rows[0]["Sign-ups"], 3)
        self.assertEqual(rows[0]["Key made"], 2)
        self.assertEqual(rows[0]["First request"], 2)
        self.assertEqual(rows[0]["First ok"], 1)
        self.assertEqual(rows[0]["Checkout started"], 1)
        self.assertEqual(rows[0]["Paid"], 1)
        self.assertEqual(rows[0]["MRR (list)"], 7.0)
        self.assertEqual(rows[1]["Path"], "—")
        self.assertEqual(rows[1]["Visits"], 2)
        self.assertEqual(rows[1]["Paid"], 0)
        self.assertNotIn("Source", rows[0])

    def test_total_row_appended_from_totals(self):
        joined = {
            "byPath": [{"path": "/", "visits": 3}],
            "totals": {"visits": 3, "paid": 2, "mrrListUsd": 60.0},
        }
        rows = data.joined_path_table(joined)
        self.assertEqual(len(rows), 2)
        self.assertEqual(rows[-1]["Path"], "Total")
        self.assertEqual(rows[-1]["Visits"], 3)
        self.assertEqual(rows[-1]["Paid"], 2)
        self.assertEqual(rows[-1]["MRR (list)"], 60.0)

    def test_empty_and_missing_inputs_return_empty_list(self):
        self.assertEqual(data.joined_path_table(None), [])
        self.assertEqual(data.joined_path_table({}), [])
        self.assertEqual(data.joined_path_table({"byPath": []}), [])
        self.assertEqual(data.joined_path_table({"byPath": "nope"}), [])
        self.assertEqual(data.joined_path_table({"byPath": ["bad"], "totals": {"visits": 1}}), [])

    def test_non_numeric_cells_become_zero(self):
        joined = {"byPath": [{"path": "/x", "visits": "many", "paid": None, "installs": True}]}
        row = data.joined_path_table(joined)[0]
        self.assertEqual((row["Visits"], row["Paid"], row["Installs"]), (0, 0, 0))


class JoinedCoverageTests(unittest.TestCase):
    """data.joined_coverage turns the joined block coverage into counts and percentages."""

    def test_shares_become_percent_rounded_to_one_decimal(self):
        joined = {"coverage": {"signUps": 200, "withVisitor": 193, "withInstall": 50, "withSource": 180,
                               "unknownSource": 20, "visitorShare": 0.965, "installShare": 0.25,
                               "unknownSourceShare": 0.1}}
        out = data.joined_coverage(joined)
        self.assertEqual(out["signUps"], 200)
        self.assertEqual(out["withVisitor"], 193)
        self.assertEqual(out["withInstall"], 50)
        self.assertEqual(out["withSource"], 180)
        self.assertEqual(out["unknownSource"], 20)
        self.assertEqual(out["visitorShare"], 96.5)
        self.assertEqual(out["installShare"], 25.0)
        self.assertEqual(out["unknownSourceShare"], 10.0)

    def test_missing_shares_derived_from_counts(self):
        joined = {"coverage": {"signUps": 4, "withVisitor": 3, "withInstall": 1, "unknownSource": 2}}
        out = data.joined_coverage(joined)
        self.assertEqual(out["visitorShare"], 75.0)
        self.assertEqual(out["installShare"], 25.0)
        self.assertEqual(out["unknownSourceShare"], 50.0)

    def test_zero_sign_ups_gives_none_shares(self):
        joined = {"coverage": {"signUps": 0, "withVisitor": 0, "withInstall": 0, "unknownSource": 0}}
        out = data.joined_coverage(joined)
        self.assertEqual(out["signUps"], 0)
        self.assertIsNone(out["visitorShare"])
        self.assertIsNone(out["installShare"])
        self.assertIsNone(out["unknownSourceShare"])

    def test_none_when_joined_or_coverage_missing(self):
        self.assertIsNone(data.joined_coverage(None))
        self.assertIsNone(data.joined_coverage({}))
        self.assertIsNone(data.joined_coverage({"coverage": None}))
        self.assertIsNone(data.joined_coverage({"coverage": []}))

    def test_bool_counts_and_shares_are_non_numeric(self):
        joined = {"coverage": {"signUps": 2, "withVisitor": True, "visitorShare": True}}
        out = data.joined_coverage(joined)
        self.assertEqual(out["withVisitor"], 0)
        self.assertEqual(out["visitorShare"], 0.0)


class WeeklyCohortsTests(unittest.TestCase):
    """data.weekly_cohorts groups daily cohorts by UTC Monday and weights by size."""

    def call_with(self, cohorts):
        import types

        fake = types.ModuleType("adm")
        fake.tok = lambda: "token"
        fake.call = lambda method, path, body, token: {"cohorts": cohorts}
        with mock.patch.dict(sys.modules, {"adm": fake}):
            return data.weekly_cohorts()

    def test_d1_and_d3_are_size_weighted_and_d0_d7_unchanged(self):
        out = self.call_with(
            [
                {"day": "2026-12-07", "size": 10, "d": {"0": 0.5, "1": 0.4, "3": 0.2, "7": 0.1}},
                {"day": "2026-12-08", "size": 30, "d": {"0": 0.1, "1": 0.2, "3": None, "7": 0.3}},
            ]
        )
        self.assertTrue(out["ok"])
        self.assertEqual(len(out["weeks"]), 1)
        week = out["weeks"][0]
        self.assertEqual(week["weekStart"], "2026-12-07")
        self.assertEqual(week["accounts"], 40)
        self.assertAlmostEqual(week["d0"], 0.2)
        self.assertAlmostEqual(week["d1"], 0.25)
        self.assertAlmostEqual(week["d3"], 0.2)
        self.assertAlmostEqual(week["d7"], 0.25)

    def test_missing_or_null_offsets_are_excluded_and_none_when_no_day_has_them(self):
        out = self.call_with(
            [
                {"day": "2026-12-14", "size": 5, "d": {"0": 0.6, "7": 0.2}},
                {"day": "2026-12-15", "size": 0, "d": {"0": 0.9, "1": 0.9, "3": 0.9, "7": 0.9}},
                {"day": "2026-12-16", "size": 5, "d": {"0": 0.4, "1": None, "3": None, "7": 0.4}},
            ]
        )
        self.assertTrue(out["ok"])
        week = out["weeks"][0]
        self.assertEqual(week["weekStart"], "2026-12-14")
        self.assertEqual(week["accounts"], 10)
        self.assertAlmostEqual(week["d0"], 0.5)
        self.assertIsNone(week["d1"])
        self.assertIsNone(week["d3"])
        self.assertAlmostEqual(week["d7"], 0.3)
