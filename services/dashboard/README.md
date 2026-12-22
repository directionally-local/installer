# Launch funnel dashboard

One calm screen for launch day: the funnel, new accounts, failures, traffic and weekly
cohorts. Streamlit, localhost only.

```
streamlit run services/dashboard/app.py --server.address 127.0.0.1 --server.port 8601 --server.headless true
```

It expects the server's helpers where they live on dl-test: `/root/work/tools/adm.py` (admin
API) and `/root/work/seo/spacesheep/{push_funnel,ga}.py` (Cloudflare and GA). They are imported
inside the functions, so `test_data.py` runs anywhere:

```
python3 -m unittest services/dashboard/test_data.py
```

Data sources, all our own:

| Screen | Source |
| --- | --- |
| Visits, installs, sign-ins | Cloudflare request logs (`push_funnel.visits/installs/installs_distinct/signins`) |
| New accounts | `GET /v1/admin/people`, filtered to the window by `admittedAt` |
| Key made, first request, checkout started, paid | `GET /admin/funnel` (the funnel event log, live since 2 Dec): distinct accounts, with step percentages from its account-based conversion map; Checkout started also shows the Checkout Session count, and Paid falls back to Stripe first payments in windows starting before the funnel log |
| Joined funnel by source/campaign and by landing path (visits to paid, coverage) | GET /admin/funnel joined block (ENG-988): accounts created in the window by first touch (with each row's most common first-visit path) and the same counts by the visitor's first landing path; visits and copied count distinct visitors |
| Free sign-in refusals by reason, request errors, cohorts | `GET /admin/metrics` |
| Sessions now and today | GA4 (`ga.realtime`, `ga.today_sources`) |

Steps the funnel log does not have yet show "not tracked yet", never 0.
