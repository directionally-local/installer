"""dl.new launch funnel — one calm screen (ENG-145).

Runs on dl-test, localhost only: streamlit run services/dashboard/app.py

Every number comes from our own records: the admin API (funnel event log, people,
metrics), Cloudflare's request logs for visits/installs/sign-ins, and GA4 for sessions.
Nothing leaves the machine: no external calls but our own APIs.
"""

import datetime as dt

import streamlit as st

import data

ACCENT = "#2f6feb"
SGT = data.SGT
# The funnel event log (ENG-138) went live on 2 Dec; steps after New accounts only
# count from then. Shown as a note when the window starts before it.
FUNNEL_LOG_START = dt.datetime(2026, 12, 2, 6, 0, tzinfo=dt.timezone.utc)

st.set_page_config(page_title="dl.new funnel", page_icon="▤", layout="wide", initial_sidebar_state="collapsed")

st.markdown(
    """
    <style>
    .block-container {padding: 2.2rem 2.5rem 3rem; max-width: 1280px;}
    h1 {font-size: 1.55rem !important; font-weight: 600; letter-spacing: -0.01em; margin-bottom: 0.2rem;}
    .funnel-card {border: 1px solid #e6e8eb; border-radius: 10px; padding: 0.7rem 0.8rem;
                  background: #ffffff; min-height: 98px;}
    .funnel-label {font-size: 0.70rem; color: #6b7280; text-transform: uppercase;
                   letter-spacing: 0.04em; line-height: 1.25;}
    .funnel-value {font-size: 1.55rem; font-weight: 600; color: #2f6feb;
                   margin: 0.25rem 0 0.1rem; line-height: 1.1;}
    .funnel-conv {font-size: 0.72rem; color: #6b7280;}
    .funnel-note {font-size: 0.70rem; color: #9ca3af; font-style: italic;}
    div[data-testid="stDataFrame"] {border: 1px solid #eceef1; border-radius: 10px;}
    </style>
    """,
    unsafe_allow_html=True,
)

# --- formatting -------------------------------------------------------------


def fmt(n):
    """A count for a card: 942, 12.4K, 1.2M; an em dash when we don't have it."""
    if n is None:
        return "—"
    n = int(n)
    if abs(n) >= 1_000_000:
        return f"{n / 1_000_000:.1f}M"
    if abs(n) >= 10_000:
        return f"{n / 1_000:.1f}K"
    return f"{n:,}"


def sgt_time(ms):
    """Unix milliseconds -> '2 Dec 14:05' in Singapore time."""
    return dt.datetime.fromtimestamp(ms / 1000, dt.timezone.utc).astimezone(SGT).strftime("%-d %b %H:%M")


def pretty_reason(reason):
    return (reason or "unknown").replace("_", " ").replace(":", ": ")


def plan_of(person):
    """Paid (with the plan) only when a real Stripe payment is linked to the account; else Free.

    The person row's level is a GitHub-signal level ("full" for every dl.new web sign-up), not a plan."""
    plan = person.get("paidPlan")
    return f"Paid ({plan.capitalize()})" if plan else "Free"


# --- cached sources ---------------------------------------------------------


@st.cache_data(ttl=5, show_spinner=False)
def funnel_cached(since_ms, until_ms):
    return data.funnel(since_ms, until_ms)


@st.cache_data(ttl=60, show_spinner=False)
def web_cached(since, until):
    return data.web(since, until)


@st.cache_data(ttl=30, show_spinner=False)
def people_cached(since, until):
    return data.people(since, until)


@st.cache_data(ttl=10, show_spinner=False)
def paid_cached(since, until):
    return data.paid_checkouts(since, until)


@st.cache_data(ttl=60, show_spinner=False)
def paid_reconcile_cached():
    return data.paid_reconcile()


@st.cache_data(ttl=60, show_spinner=False)
def ga_cached():
    return data.ga()


@st.cache_data(ttl=60, show_spinner=False)
def refusals_cached(days):
    return data.refusals(days)


@st.cache_data(ttl=60, show_spinner=False)
def errors_cached():
    return data.errors_today()


@st.cache_data(ttl=300, show_spinner=False)
def cohorts_cached(days):
    return data.weekly_cohorts(days)


# --- page header and window picker ------------------------------------------

st.markdown("# dl.new — launch funnel")
st.caption("Every number from our own data. Times in Singapore. Refreshes every 5 seconds.")

WINDOW_LABELS = ["Since launch", "Today (SGT)", "Last hour", "Past week", "Past month", "Past 90 days", "Custom range"]
WINDOW_KEYS = {"Since launch": "launch", "Today (SGT)": "today", "Last hour": "hour", "Past week": "7d", "Past month": "30d", "Past 90 days": "90d", "Custom range": "custom"}

choice = st.segmented_control(
    "Window", WINDOW_LABELS, default="Today (SGT)", label_visibility="collapsed", key="window"
)
if choice is None:
    choice = "Today (SGT)"
window = WINDOW_KEYS[choice]
if window in ("7d", "30d", "90d", "custom"):
    st.caption("Before 2 Dec 13:56 SGT there is no event log, so sign-in, key and first-request steps only count from then. Cloudflare keeps about 30 days, so page views and installs stop at 30 days. Accounts and payments go back to the start.")

custom = None
if window == "custom":
    launch_sgt = data.LAUNCH.astimezone(SGT)
    now_sgt = dt.datetime.now(SGT).replace(second=0, microsecond=0)
    c1, c2, c3, c4 = st.columns(4)
    from_date = c1.date_input("From date (SGT)", value=launch_sgt.date(), key="from_date")
    from_time = c2.time_input("From time", value=launch_sgt.time(), step=60, key="from_time")
    until_date = c3.date_input("Until date (SGT)", value=now_sgt.date(), key="until_date")
    until_time = c4.time_input("Until time", value=now_sgt.time(), step=60, key="until_time")
    custom = (
        dt.datetime.combine(from_date, from_time, tzinfo=SGT),
        dt.datetime.combine(until_date, until_time, tzinfo=SGT),
    )


# --- live body --------------------------------------------------------------


@st.fragment(run_every=5)
def dashboard(window, custom):
    now = dt.datetime.now(dt.timezone.utc)
    since, until = data.window_bounds(window, now, custom)
    until_minute = until.replace(second=0, microsecond=0)

    # Key the cache on the window floored to a 5-second step, so the 5s refresh
    # hits the cache instead of calling the admin API on every run.
    fr = funnel_cached(data.floor5s(data.ms(since)), data.floor5s(data.ms(until)))
    w = web_cached(since, until_minute)
    ppl = people_cached(since, until_minute)
    pay = paid_cached(since, until_minute)
    rec = paid_reconcile_cached()

    new_accounts = len(ppl["people"]) if ppl.get("ok") else None

    steps = data.funnel_steps(
        w,
        new_accounts,
        fr,
        stripe_paid=len(pay["paid"]) if pay.get("ok") else None,
        log_limited=since < FUNNEL_LOG_START,
    )

    cols = st.columns(len(steps), gap="small")
    for i, step in enumerate(steps):
        name = step["name"]
        value = step["value"]
        pct = step["pct"]
        if value is None:
            missing = "not tracked yet"
            if name in ("Visits", "Installs", "Sign-ins"):
                missing = "source unavailable"
            body = f'<div class="funnel-note">{missing}</div>'
            shown = "—"
        else:
            shown = fmt(value)
            if i == 0:
                body = '<div class="funnel-conv">window start</div>'
            elif step.get("sub"):
                body = f'<div class="funnel-conv">{step["sub"]}</div>'
            elif pct is None:
                body = '<div class="funnel-conv">—</div>'
            else:
                body = f'<div class="funnel-conv">{pct:.0f}% of {step["of"]}</div>'
            if step.get("note"):
                body += f'<div class="funnel-note">{step["note"]}</div>'
        with cols[i]:
            st.markdown(
                f'<div class="funnel-card" title="{step["title"]}">'
                f'<div class="funnel-label">{name}</div>'
                f'<div class="funnel-value">{shown}</div>{body}</div>',
                unsafe_allow_html=True,
            )

    window_note = f"{since.astimezone(SGT):%-d %b %H:%M} → {until.astimezone(SGT):%-d %b %H:%M} SGT"
    st.caption(f"Updated {dt.datetime.now(SGT):%H:%M:%S} SGT · {window_note} · auto every 5s")
    unit_note = (
        "Visits, installs and sign-ins: Cloudflare. New accounts: admin people list. From Key made on: "
        "distinct accounts in the funnel event log, with each % from the backend's account-based "
        "conversion map (GET /admin/funnel); Checkout started shows the sessions behind its accounts."
    )
    if since < FUNNEL_LOG_START:
        unit_note += (
            " The funnel event log starts 2 Dec 14:00 SGT, so those steps count only from then; in a "
            "window that starts before it, Paid shows Stripe first payments instead (every payment in "
            "the window is in the Payments table)."
        )
    st.caption(unit_note)

    if not fr.get("ok"):
        st.caption(f"Funnel events unavailable: {fr.get('error')}")

    st.markdown("#### Joined funnel by source/campaign")
    joined = fr.get("joined") if fr.get("ok") else None
    coverage = data.joined_coverage(joined)
    joined_rows = data.joined_table(joined)
    if not fr.get("ok"):
        st.caption("Joined funnel unavailable: funnel events did not load.")
    elif coverage is None:
        st.caption("Joined funnel unavailable: the backend returned no joined block yet (needs ENG-988 deployed).")
    else:
        if coverage["signUps"] > 0:
            st.caption(
                f"Coverage: {coverage['withVisitor']:,} of {coverage['signUps']:,} sign-ups carry a visitor id "
                f"({coverage['visitorShare']:.1f}%), {coverage['withInstall']:,} an install id "
                f"({coverage['installShare']:.1f}%), and {coverage['unknownSource']:,} have no source "
                f"({coverage['unknownSourceShare']:.1f}%)."
            )
        else:
            st.caption("Coverage: no sign-ups in this window.")
        joined_config = {
            label: st.column_config.NumberColumn(format="$%.2f" if label == "MRR (list)" else "%d")
            for _, label in data.JOINED_COLUMNS
        }
        if joined_rows:
            st.dataframe(joined_rows, hide_index=True, width="stretch", column_config=joined_config)
            st.caption(
                "Path is the row's most common first-visit landing path. Accounts created in the window placed by "
                "first touch (stored touch, then signup source/campaign, then the visitor first visit tags, then "
                "unknown). Visits and copied count distinct visitors; install ids are per machine and can exceed "
                "one per account."
            )
        else:
            st.caption("No joined funnel rows in this window.")
        st.markdown("**By landing path**")
        path_rows = data.joined_path_table(joined)
        if path_rows:
            st.dataframe(path_rows, hide_index=True, width="stretch", column_config=joined_config)
            st.caption("Same counts grouped by the visitor's first landing path in the window; — means no path recorded.")
        else:
            st.caption("No landing-path rows in this window.")

    # --- new accounts -------------------------------------------------------
    st.markdown("#### New accounts")
    funnel_accounts = {a.get("account"): a for a in fr.get("newAccounts") or []}
    rows = []
    for person in sorted(ppl.get("people") or [], key=lambda p: p.get("admittedAt") or 0, reverse=True):
        event_row = funnel_accounts.get(person.get("account")) or {}
        first = event_row.get("firstRequestAt")
        rows.append(
            {
                "Created (SGT)": sgt_time(person["admittedAt"]),
                "Account": person.get("login") or str(person.get("account")),
                "Plan": plan_of(person),
                "Via": person.get("via") or "—",
                "Keys": person.get("keys") or 0,
                "First request (SGT)": sgt_time(first) if first else "—",
                "Tool": event_row.get("tool") or "—",
                "Tokens": person.get("tokens") or 0,
            }
        )

    if not ppl.get("ok"):
        st.caption(f"Accounts unavailable: {ppl.get('error')}")
    elif not rows:
        st.caption("No new accounts in this window.")
    else:
        shown_rows = rows[:200]
        st.dataframe(
            shown_rows,
            hide_index=True,
            width="stretch",
            column_config={
                "Keys": st.column_config.NumberColumn(format="%d"),
                "Tokens": st.column_config.NumberColumn(format="%d"),
            },
        )
        if len(rows) > len(shown_rows):
            st.caption(f"Showing the newest {len(shown_rows)} of {len(rows)} accounts.")
        st.caption(
            "Tokens = this week's tokens across the account's model budgets. First request and tool come from the "
            "funnel log, so accounts created before it show —."
        )

    # --- payments -----------------------------------------------------------
    st.markdown("#### Payments")
    if not pay.get("ok"):
        st.caption(f"Stripe payments unavailable: {pay.get('error')}")
    elif not pay["paid"]:
        st.caption("No payments in this window.")
    else:
        st.dataframe(
            [
                {
                    "Paid (SGT)": sgt_time(data.ms(p["paidAt"])),
                    "Account": p["account"],
                    "Plan": p["plan"].capitalize(),
                    "Amount": "$%.2f" % (p["amountCents"] / 100),
                }
                for p in pay["paid"]
            ],
            hide_index=True,
            width="stretch",
        )

    # Stripe against our own records: every payment Stripe took must be here, whether or not a
    # webhook arrived. Shown in every window, so a missed one can never be read past.
    if not rec.get("ok"):
        st.caption(f"Stripe cross-check unavailable: {rec.get('error')}")
    elif rec.get("match"):
        st.caption("Cross-check with Stripe: every payment Stripe has (%d) is recorded here." % rec["stripePaid"])
    else:
        ids = ", ".join(m.get("sessionId") or "?" for m in rec["missing"]) or "none"
        st.error(
            "Stripe cross-check: Stripe has %d payments, our records have %d. Not recorded here: %s. "
            "That is a missed webhook: it needs recording, not reading past." % (rec["stripePaid"], rec["recorded"], ids)
        )

    # --- failures -----------------------------------------------------------
    st.markdown("#### Failures")
    days = max(3, min(60, (now - since).days + 2))
    refusals = refusals_cached(days)
    errors = errors_cached()
    keys_no_request = [a for a in fr.get("newAccounts") or [] if (a.get("keys") or 0) > 0 and not a.get("firstRequestAt")]
    login_by_account = {p.get("account"): p.get("login") for p in ppl.get("people") or []}

    f1, f2, f3 = st.columns([2, 1, 1])
    with f1:
        st.markdown("**Free sign-in refusals by reason**")
        if refusals.get("ok") and refusals.get("byReason"):
            st.dataframe(
                [{"Reason": pretty_reason(r["reason"]), "Count": r["count"]} for r in refusals["byReason"]],
                hide_index=True,
                width="stretch",
                column_config={"Count": st.column_config.NumberColumn(format="%d")},
            )
            st.caption(f"Sign-in gate, last {days} days.")
        elif refusals.get("ok"):
            st.caption("None in the last few days.")
        else:
            st.caption(f"Unavailable: {refusals.get('error')}")
    with f2:
        st.metric("Keys made, no first request", fmt(len(keys_no_request)))
        if keys_no_request:
            names = [login_by_account.get(a.get("account")) or str(a.get("account")) for a in keys_no_request[:8]]
            st.caption(", ".join(names) + ("…" if len(keys_no_request) > 8 else ""))
        else:
            st.caption("None in this window.")
    with f3:
        st.metric("Request errors today (UTC)", fmt(errors.get("errors")))
        if errors.get("ok"):
            st.caption(f"{fmt(errors.get('errorEvents'))} error events.")
        else:
            st.caption(f"Unavailable: {errors.get('error')}")

    # --- GA -----------------------------------------------------------------
    st.markdown("#### Traffic now")
    g = ga_cached()
    g1, g2 = st.columns([1, 1])
    with g1:
        if g.get("ok"):
            realtime = g["realtime"] or {}
            active = realtime.get("activeUsers30m")
            st.metric("Active users, last 30 min", fmt(active))
            by_country = realtime.get("byCountry") or []
            if by_country:
                st.dataframe(
                    [{"Country": c.get("name") or "—", "Users": c.get("n")} for c in by_country],
                    hide_index=True,
                    width="stretch",
                    column_config={"Users": st.column_config.NumberColumn(format="%d")},
                )
        else:
            st.caption(f"GA unavailable: {g.get('error')}")
    with g2:
        if g.get("ok"):
            today = g["today"] or {}
            st.metric("Sessions today (UTC)", fmt(today.get("sessionsToday")))
            by_source = (today.get("bySource") or [])[:8]
            if by_source:
                st.dataframe(
                    [{"Source": s.get("name") or "(direct)", "Sessions": s.get("n")} for s in by_source],
                    hide_index=True,
                    width="stretch",
                    column_config={"Sessions": st.column_config.NumberColumn(format="%d")},
                )
        else:
            st.caption(f"GA unavailable: {g.get('error')}")

    # --- filters and cohorts ------------------------------------------------
    with st.expander("More: filters and weekly cohorts"):
        sources = sorted({r["Via"] for r in rows})
        tools = sorted({r["Tool"] for r in rows})
        plans = sorted({r["Plan"] for r in rows})
        k1, k2, k3 = st.columns(3)
        pick_source = k1.multiselect("Source (via)", sources)
        pick_tool = k2.multiselect("Tool", tools)
        pick_plan = k3.multiselect("Plan", plans)

        filtered = [
            r
            for r in rows
            if (not pick_source or r["Via"] in pick_source)
            and (not pick_tool or r["Tool"] in pick_tool)
            and (not pick_plan or r["Plan"] in pick_plan)
        ]
        st.caption(f"{len(filtered)} of {len(rows)} accounts match these filters.")
        if filtered:
            st.dataframe(
                filtered[:200],
                hide_index=True,
                width="stretch",
                column_config={
                    "Keys": st.column_config.NumberColumn(format="%d"),
                    "Tokens": st.column_config.NumberColumn(format="%d"),
                },
            )

        st.markdown("**Weekly cohorts**")
        cohorts = cohorts_cached(56)
        if cohorts.get("ok") and cohorts.get("weeks"):
            st.dataframe(
                [
                    {
                        "Week starting (UTC)": c["weekStart"],
                        "New accounts": c["accounts"],
                        "Active day 0": f"{c['d0'] * 100:.0f}%" if c.get("d0") is not None else "—",
                        "Active day 1": f"{c['d1'] * 100:.0f}%" if c.get("d1") is not None else "—",
                        "Active day 3": f"{c['d3'] * 100:.0f}%" if c.get("d3") is not None else "—",
                        "Active day 7": f"{c['d7'] * 100:.0f}%" if c.get("d7") is not None else "—",
                    }
                    for c in cohorts["weeks"]
                ],
                hide_index=True,
                width="stretch",
                column_config={"New accounts": st.column_config.NumberColumn(format="%d")},
            )
        else:
            st.caption(cohorts.get("error") or "No cohorts yet.")

    if not fr.get("ok") or not w.get("ok") or not ppl.get("ok"):
        problems = [name for name, ok in (("funnel", fr.get("ok")), ("cloudflare", w.get("ok")), ("accounts", ppl.get("ok"))) if not ok]
        st.caption(f"Sources down this refresh: {', '.join(problems)}.")


dashboard(window, custom)
