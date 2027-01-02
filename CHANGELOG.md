# Changelog

## [0.101.0](https://github.com/directionally-local/installer/compare/v0.100.0...v0.101.0) (2027-01-02)


### Features

* **cli:** every agent dl launches sends its dl version in x-dl-cli-version ([#1258](https://github.com/directionally-local/installer/issues/1258)) ([a06874a](https://github.com/directionally-local/installer/commit/a06874ae098cd8e18c015eaf13eb2be82f999a45))
* **free:** activation + experiment-reach rollup on the off-Directory VITALS row (ENG-1237) ([#1234](https://github.com/directionally-local/installer/issues/1234)) ([1d4aa22](https://github.com/directionally-local/installer/commit/1d4aa22b70484499d0bb46062118982f86b7b8b4))
* **free:** add bounded account daily request count read (ENG-1270) ([#1270](https://github.com/directionally-local/installer/issues/1270)) ([3737494](https://github.com/directionally-local/installer/commit/373749491757480b80b738986fe4beb11e2582f9))
* **free:** add last-resort OpenRouter runtime access and Fast guard (ENG-1223) ([#1247](https://github.com/directionally-local/installer/issues/1247)) ([6b363b5](https://github.com/directionally-local/installer/commit/6b363b5bb3ee740e09e460ac90a32b22058d5a9e))
* **free:** add POST /admin/paid/cancel to cancel a subscription with no refund (ENG-1236) ([#1286](https://github.com/directionally-local/installer/issues/1286)) ([3ea8ae0](https://github.com/directionally-local/installer/commit/3ea8ae0535795f9bacf5eaf662f01525da008c27))
* **free:** admin GET /admin/analytics/customer-map.json for the ENG-1228 account merge ([#1278](https://github.com/directionally-local/installer/issues/1278)) ([10559a1](https://github.com/directionally-local/installer/commit/10559a1a02999a59159754701af34d7dc37d29a4))
* **free:** analytics request + usage_day events into the outbox (ENG-1227) ([#1224](https://github.com/directionally-local/installer/issues/1224)) ([30d4cc0](https://github.com/directionally-local/installer/commit/30d4cc030b183b24a8e8bc169245dbeb444c9858))
* **free:** Autoloops as an ordinary hidden first-choice upstream (ENG-1152) ([#1236](https://github.com/directionally-local/installer/issues/1236)) ([6c64770](https://github.com/directionally-local/installer/commit/6c64770ab12965cb65e5fc9c8c040df84f6e5f7a))
* **free:** backfill usage_day for past UTC days + keep outbox timestamps exact (ENG-1288) ([#1284](https://github.com/directionally-local/installer/issues/1284)) ([2a82c5a](https://github.com/directionally-local/installer/commit/2a82c5ab08efc5ceac66db0ef52aeb249bb4a1a2))
* **free:** block_changed analytics event + PostHog blocked person property (ENG-1291) ([#1288](https://github.com/directionally-local/installer/issues/1288)) ([1c5592e](https://github.com/directionally-local/installer/commit/1c5592e6fd0404282bdc98c87d754f85cc8e264e))
* **free:** bounded account token totals and top N read (ENG-1277) ([#1273](https://github.com/directionally-local/installer/issues/1273)) ([beef408](https://github.com/directionally-local/installer/commit/beef4085c9803a8a1ab7672022ae51628a905dc9))
* **free:** ENG-1230 fraud levels (5) + scorer in a new FraudLevelObject ([#1265](https://github.com/directionally-local/installer/issues/1265)) ([03b2c5e](https://github.com/directionally-local/installer/commit/03b2c5e699479c34da68620977778cc2925cbc15))
* **free:** ENG-1230 one-off seed route POST /admin/fraud-levels/seed ([#1274](https://github.com/directionally-local/installer/issues/1274)) ([749e902](https://github.com/directionally-local/installer/commit/749e902648f648cf4b23ca935bbfcd0b5cf9825a))
* **free:** ENG-1231 follow-up: country on funnel events, $geoip_disable on every event ([#1255](https://github.com/directionally-local/installer/issues/1255)) ([f5774bd](https://github.com/directionally-local/installer/commit/f5774bdab175a19d2e919ce07bf1921f33e0bc94))
* **free:** ENG-1231 funnel PostHog backfill from the R2 archive ([#1280](https://github.com/directionally-local/installer/issues/1280)) ([5d02416](https://github.com/directionally-local/installer/commit/5d0241682d2f3d9abc4120fc7ae3414451c27ca5))
* **free:** light daily errors rollup on the off-Directory VITALS row (ENG-1164) ([#1250](https://github.com/directionally-local/installer/issues/1250)) ([b745fe6](https://github.com/directionally-local/installer/commit/b745fe6d6e0cf16154d12e5a0ea0d0489f906f83))
* **free:** mirror funnel_events to PostHog server-side (ENG-1231) ([#1229](https://github.com/directionally-local/installer/issues/1229)) ([9c9878a](https://github.com/directionally-local/installer/commit/9c9878a3b5fd9a1f9f849a0117e47697451a20ff))
* **free:** OpenRouter as an allowlisted registry first-choice upstream for DeepSeek 1214, GLM 5.3 Flash and Hy4.1 Flash (ENG-1223) ([#1245](https://github.com/directionally-local/installer/issues/1245)) ([a89e06d](https://github.com/directionally-local/installer/commit/a89e06d02aaf5ee731d3e94d6915ddc36de8151d))
* **free:** put live stripe_* analytics behind runtime flag stripeAnalyticsLive, off by default (ENG-1228) ([#1240](https://github.com/directionally-local/installer/issues/1240)) ([1fc67ca](https://github.com/directionally-local/installer/commit/1fc67cae858f691e8e31e7614ddddd36ff10c4c0))
* **free:** raw event archive in R2, vendor-neutral (ENG-1259) ([#1266](https://github.com/directionally-local/installer/issues/1266)) ([60f517d](https://github.com/directionally-local/installer/commit/60f517d2076c6a8e2b3db3abf00e36a2cfb6eed9))
* **free:** record elapsed time and stage at disconnect on abandoned settles (ENG-1263) ([#1260](https://github.com/directionally-local/installer/issues/1260)) ([2608321](https://github.com/directionally-local/installer/commit/260832146acdb165baebb26f05817b0d168c0b6c))
* **free:** referred friends' 24h first request on the activation rollup, rewarded vs not (ENG-1237) ([#1261](https://github.com/directionally-local/installer/issues/1261)) ([5c51274](https://github.com/directionally-local/installer/commit/5c512748a53ca39c2b8ba0e2f24aca8ddb68bf0f))
* **free:** referred sign-ups by the friend's sign-up day on the activation rollup (ENG-1237) ([#1239](https://github.com/directionally-local/installer/issues/1239)) ([765cdfd](https://github.com/directionally-local/installer/commit/765cdfd4c1278cc930635707c63c51d5df4ff12e))
* **free:** shadow payment-review decisions (ENG-1256) ([#1259](https://github.com/directionally-local/installer/issues/1259)) ([69af208](https://github.com/directionally-local/installer/commit/69af2089c4629b72a53d562ae9a6a31301cbf043))
* **free:** split failed attempts by upstream_error in the errors rollup (ENG-1164) ([#1256](https://github.com/directionally-local/installer/issues/1256)) ([acc856e](https://github.com/directionally-local/installer/commit/acc856e3beb69f66b3b8aeea532ad5f5ca2896b9))
* **free:** usage_day_cost companion event (source day_cost) for the pre-ENG-1292 days (ENG-1292) ([#1292](https://github.com/directionally-local/installer/issues/1292)) ([6cceab8](https://github.com/directionally-local/installer/commit/6cceab8033dc4812cb0e8beab872c8a2a4383c48))


### Bug Fixes

* **auth:** reject observed disposable domains on new email signups ([#1276](https://github.com/directionally-local/installer/issues/1276)) ([8210d02](https://github.com/directionally-local/installer/commit/8210d0265e8959e08cf4d8f5a428611198c1e135))
* **cli:** dl up and the laptop setup give Autopilot's local API a random password (ENG-422) ([#1238](https://github.com/directionally-local/installer/issues/1238)) ([c2baf52](https://github.com/directionally-local/installer/commit/c2baf5255d56a045ccfb6c45442ae4b36c518755))
* **cli:** warn when the local server password is missing (ENG-1245) ([#1241](https://github.com/directionally-local/installer/issues/1241)) ([376ecb8](https://github.com/directionally-local/installer/commit/376ecb8b1cbac7d09b70d9ae167ee0cf17ffa245))
* **deploy:** base DO method detection on the last deployed commit, not HEAD^1 (ENG-1280) ([#1277](https://github.com/directionally-local/installer/issues/1277)) ([6efe694](https://github.com/directionally-local/installer/commit/6efe69450ffd02bb4b68f60db0449a99638b31f5))
* **free:** $geoip_disable on every outbox event, drop any $ip (ENG-1227) ([#1252](https://github.com/directionally-local/installer/issues/1252)) ([01dacee](https://github.com/directionally-local/installer/commit/01dacee5cb71a4bc938fe7c413f423e586bd2a23))
* **free:** arm the outbox drain alarm from the request and usage_day paths (ENG-1226) ([#1251](https://github.com/directionally-local/installer/issues/1251)) ([6f51465](https://github.com/directionally-local/installer/commit/6f5146595b17c92f2c954fa792de7c99abc7f501))
* **free:** backfill ended only for canceled subs; subscription events carry stripe_subscription (ENG-1249) ([#1246](https://github.com/directionally-local/installer/issues/1246)) ([802b376](https://github.com/directionally-local/installer/commit/802b376aaf0eccc632838dfe390cbb2f48d1d90e))
* **free:** count previous_attributes.cancel_at null as unset in subscription.updated (ENG-1228) ([#1281](https://github.com/directionally-local/installer/issues/1281)) ([ca87434](https://github.com/directionally-local/installer/commit/ca874348a737f4b4d470ca735a8f7f07735319a9))
* **free:** detect pending DO migrations, verify rollbacks live, warn on smoke fallback (ENG-1275) ([#1272](https://github.com/directionally-local/installer/issues/1272)) ([d3550ea](https://github.com/directionally-local/installer/commit/d3550ea79a3d7d92dcb1497794f88ae497b64bb7))
* **free:** drain bounded batches per analytics alarm (ENG-1264) ([#1268](https://github.com/directionally-local/installer/issues/1268)) ([d5c8134](https://github.com/directionally-local/installer/commit/d5c813481b953690893bda912e2142a6d85b86c4))
* **free:** ENG-1231 visit props: store and forward utm_*, referrer_host, hero_variant, landing_path ([#1257](https://github.com/directionally-local/installer/issues/1257)) ([52b512b](https://github.com/directionally-local/installer/commit/52b512bf1673f27aabf99f96eafe4529a691b918))
* **free:** explicit guard on the request row id insert (ENG-1227 follow-up) ([#1249](https://github.com/directionally-local/installer/issues/1249)) ([e865963](https://github.com/directionally-local/installer/commit/e86596303d220f5103454eff7868745c0b287d07))
* **free:** fail over to the fallback model's live route when its own provider is not ready (ENG-1164) ([#1267](https://github.com/directionally-local/installer/issues/1267)) ([27b5f35](https://github.com/directionally-local/installer/commit/27b5f357e7ab890bc0fbaa88250d075261667b8b))
* **free:** hold payment review on 2+ distinct failed card fingerprints for the customer in 24h (ENG-1283) ([#1282](https://github.com/directionally-local/installer/issues/1282)) ([184c43b](https://github.com/directionally-local/installer/commit/184c43bbfb2a1551105fdd7db04cc141d373133d))
* **free:** link stripe:&lt;customer&gt; to the account at Checkout claim (ENG-1228) ([#1287](https://github.com/directionally-local/installer/issues/1287)) ([a7ee94f](https://github.com/directionally-local/installer/commit/a7ee94fa5dc169745cb5daad756c07554820ec84))
* **free:** mark firstRequestRecorded by ENG-88's start date (ENG-1237) ([#1242](https://github.com/directionally-local/installer/issues/1242)) ([67ea93c](https://github.com/directionally-local/installer/commit/67ea93ccf915516818c79e4b0f303639b405267e))
* **free:** mark one-time Directory startup backfills and time initialization ([#1248](https://github.com/directionally-local/installer/issues/1248)) ([75846ea](https://github.com/directionally-local/installer/commit/75846ea019d579ba71b58ec7e0b64eb7d0f89d7d))
* **free:** name the Stripe HTTP status in payment-review-auto lookup failures (ENG-1284) ([#1283](https://github.com/directionally-local/installer/issues/1283)) ([c8b4cf2](https://github.com/directionally-local/installer/commit/c8b4cf2a8a2b540ee95b060f214bd244988d41d9))
* **free:** one uuid rule for backfill sends + state-file guard (ENG-1228) ([#1263](https://github.com/directionally-local/installer/issues/1263)) ([b824ed8](https://github.com/directionally-local/installer/commit/b824ed8ea8f51bff4e4311b78ec8937f53cfa593))
* **free:** record a client close after the usage chunk as ok, not stream_error (ENG-1164) ([#1264](https://github.com/directionally-local/installer/issues/1264)) ([a91c161](https://github.com/directionally-local/installer/commit/a91c16160588b4b88d4db2a2edef1b1df03cfc45))
* **free:** retain Autoloops pilot gate until explicit rollout ([#1244](https://github.com/directionally-local/installer/issues/1244)) ([1be197a](https://github.com/directionally-local/installer/commit/1be197af84e0ff920b48ab2dafb6f87c68400948))
* **free:** retry once on Directory DO overload for idempotent reads and chat before any upstream byte (ENG-1240) ([#1254](https://github.com/directionally-local/installer/issues/1254)) ([9cb3ef1](https://github.com/directionally-local/installer/commit/9cb3ef100e8606db7009e05aaec2ceeb5b7eb78e))
* **free:** send Stripe expand as expand[] (live 400s Invalid array) (ENG-1228) ([#1231](https://github.com/directionally-local/installer/issues/1231)) ([5a8287f](https://github.com/directionally-local/installer/commit/5a8287fc68fc89dc22e07f27573947062544e96c))
* **free:** serialize alarm and cron outbox drains ([#1271](https://github.com/directionally-local/installer/issues/1271)) ([cdc74c7](https://github.com/directionally-local/installer/commit/cdc74c7080ee0cc624ed1ef0d6a85dfead473ab0))
* **free:** skip cancel_why for refund, fraud and admin cancellations (ENG-1295) ([#1293](https://github.com/directionally-local/installer/issues/1293)) ([2cd1c75](https://github.com/directionally-local/installer/commit/2cd1c75aad6a2b53f2d659941a2eae19bb8fedfa))
* **free:** sum an account's person_daily rows into one usage_day event (ENG-1290) ([#1285](https://github.com/directionally-local/installer/issues/1285)) ([52f0f5f](https://github.com/directionally-local/installer/commit/52f0f5fa5098a326bf5b7f14ae25e783180f300c))
* **free:** usage_day cost_list_nano and cost_credit_nano were both the allowance charge (ENG-1292) ([#1289](https://github.com/directionally-local/installer/issues/1289)) ([52de13a](https://github.com/directionally-local/installer/commit/52de13a5fbf7ec801d98940482d8e073bf971873))
* **free:** write sent cancel_why emails to the shared email log (ENG-1220) ([#1230](https://github.com/directionally-local/installer/issues/1230)) ([b719da0](https://github.com/directionally-local/installer/commit/b719da07a188a16a77266a888f850ae383920ed3))

## [0.100.0](https://github.com/directionally-local/installer/compare/v0.99.0...v0.100.0) (2027-01-01)


### Features

* **ci:** send Cloudflare Access service-token headers from staging smoke and seed check (ENG-1067) ([#1219](https://github.com/directionally-local/installer/issues/1219)) ([0671a97](https://github.com/directionally-local/installer/commit/0671a97de759077f7e9ffd7e8682e97221ce729a))
* **cli:** dl cline starts the Cline CLI on your dl plan (ENG-1051) ([#1217](https://github.com/directionally-local/installer/issues/1217)) ([3f08a1a](https://github.com/directionally-local/installer/commit/3f08a1a15c8292963e98d6b21cf6d1fdb20bd0e2))
* **dl:** rename Hy4 Flash to Hy4.1 Flash and write the new id in agent configs (ENG-1187) ([#1174](https://github.com/directionally-local/installer/issues/1174)) ([5b29ed0](https://github.com/directionally-local/installer/commit/5b29ed032a2dfa0656b32e1702eba29a20c898c2))
* **free:** analytics outbox for durable money + usage events (ENG-1226) ([#1225](https://github.com/directionally-local/installer/issues/1225)) ([4683c05](https://github.com/directionally-local/installer/commit/4683c05a7f8037d964c546ea745c3d76dcf189ad))
* **free:** auto-refund a charge on a Stripe early fraud warning (ENG-1213) ([#1204](https://github.com/directionally-local/installer/issues/1204)) ([eaf3ce7](https://github.com/directionally-local/installer/commit/eaf3ce7124486724fd9d8e0c00a4750ae19bf5a8))
* **free:** daily Free pool dollar series, 60-day per-account supplier cost, metrics costBasis (ENG-1148) ([#1152](https://github.com/directionally-local/installer/issues/1152)) ([e2ec757](https://github.com/directionally-local/installer/commit/e2ec7577f7bf10c9a1f9cbb736a63682282ae00a))
* **free:** GET /v1/health/dl-test heartbeat freshness for the uptime dashboard (ENG-1210) ([#1199](https://github.com/directionally-local/installer/issues/1199)) ([5b18ddc](https://github.com/directionally-local/installer/commit/5b18ddc9b72c55b8f688b9936601e025f38c94ba))
* **free:** light GET /admin/supplier-cost-daily.json from the kept rollup (ENG-1197) ([#1186](https://github.com/directionally-local/installer/issues/1186)) ([532266a](https://github.com/directionally-local/installer/commit/532266a3834c2b151bad793f8b8c279b7fe0d339))
* **free:** log Directory DO calls per minute by route and method (ENG-1180) ([#1187](https://github.com/directionally-local/installer/issues/1187)) ([3e846ea](https://github.com/directionally-local/installer/commit/3e846eaa86f5e7806128f1d6247714b6799bc16d))
* **free:** off-box dl-test dead-man heartbeat endpoint and 2-min watcher (ENG-1204) ([#1193](https://github.com/directionally-local/installer/issues/1193)) ([d8de51d](https://github.com/directionally-local/installer/commit/d8de51d1ac5ee3b6d5f0a8f10b2f1c3d01082192))
* **free:** rename Hy4 Flash to Hy4.1 Flash on tencent/hy4.1-flash (ENG-1185) ([#1175](https://github.com/directionally-local/installer/issues/1175)) ([8360864](https://github.com/directionally-local/installer/commit/83608641d50f1ab3926c041f8465217d27635ae7))
* **free:** renewal billing emails: payment failed, day-2 before Free downgrade, plan restored (ENG-1003) ([#1091](https://github.com/directionally-local/installer/issues/1091)) ([4b2bd3c](https://github.com/directionally-local/installer/commit/4b2bd3c18d7868921b73e768f475f9c3636615b1))
* **free:** serve allowlisted custom API hostnames as API-only hosts (ENG-1171) ([#1163](https://github.com/directionally-local/installer/issues/1163)) ([7d6a905](https://github.com/directionally-local/installer/commit/7d6a90507b21243453c1689b6816790f5e1c4090))
* **free:** stripe_* analytics events from the de-duplicated webhook (ENG-1228) ([#1212](https://github.com/directionally-local/installer/issues/1212)) ([a80bc7d](https://github.com/directionally-local/installer/commit/a80bc7df95ccafd118ca5ad2a62b63b9511e2c62))


### Bug Fixes

* **cli:** exchange a refused harness key through a per-run loopback proxy, no restart (ENG-1090) ([#1228](https://github.com/directionally-local/installer/issues/1228)) ([90b88f7](https://github.com/directionally-local/installer/commit/90b88f759e76fbdb5fe74a0c3f12bd36e62a05f9))
* **cli:** raise launch /v1/me key-check timeout from 2s to 10s (ENG-1209) ([#1196](https://github.com/directionally-local/installer/issues/1196)) ([014c549](https://github.com/directionally-local/installer/commit/014c54927468389c300cab5d4036a1b2db98b92a))
* **deploy:** drain and warm the Directory DO around every services/free traffic switch (ENG-1180) ([#1177](https://github.com/directionally-local/installer/issues/1177)) ([259d107](https://github.com/directionally-local/installer/commit/259d107f3c5440edd1d0d86b61251329c8cf8e9c))
* **deploy:** force a full deploy when a Durable Object RPC method changes (ENG-1166, ENG-1148) ([#1161](https://github.com/directionally-local/installer/issues/1161)) ([47d02bb](https://github.com/directionally-local/installer/commit/47d02bb1a3088e6d7a51c06a28d3793457866035))
* **deploy:** full/migration deploy ships with wrangler deploy, not versions upload (ENG-1207) ([#1194](https://github.com/directionally-local/installer/issues/1194)) ([d648035](https://github.com/directionally-local/installer/commit/d648035e077332153ad06afb24b34dabe0fd665f))
* **deploy:** stop merges from auto-deploying services/free while FREE_CI_DEPLOY_FREEZE is on (ENG-1180) ([#1179](https://github.com/directionally-local/installer/issues/1179)) ([0f9bbfe](https://github.com/directionally-local/installer/commit/0f9bbfebb3a205dfeea7de7df6ed95a632edb390))
* **dl:** Grok Build (formerly Cursor) in help, picker and setup text, detect the renamed app (ENG-131) ([#1226](https://github.com/directionally-local/installer/issues/1226)) ([25b1d2f](https://github.com/directionally-local/installer/commit/25b1d2f0b7ae7428fbc88c2908d0930b2515c5e2))
* **free:** /v1/health/dl-test read key only as Authorization: Bearer or x-dl-heartbeat-key, no ?key= (ENG-1210) ([#1207](https://github.com/directionally-local/installer/issues/1207)) ([82db9b0](https://github.com/directionally-local/installer/commit/82db9b0e47edee6a30bb663343fd53d2c6cec06b))
* **free:** block signed-out Checkout for 24h after 3 failed payments in 1h (ENG-1135) ([#1147](https://github.com/directionally-local/installer/issues/1147)) ([d7288e9](https://github.com/directionally-local/installer/commit/d7288e92e03eee75f1b77be411faa53c8b1de137))
* **free:** bound each backup export page by time and rows, alarm on slow export calls (ENG-1184) ([#1172](https://github.com/directionally-local/installer/issues/1172)) ([0a60b26](https://github.com/directionally-local/installer/commit/0a60b260b49dd7ed23ebbfad73349d991f832c7f))
* **free:** bound the low-cache tick query so it cannot stall the Directory DO (ENG-1179) ([#1167](https://github.com/directionally-local/installer/issues/1167)) ([637742f](https://github.com/directionally-local/installer/commit/637742f6385f1e753861bc806a3c6eb3128344a8))
* **free:** cache the Directory gate for 30 s per isolate so a Directory reset does not overload it (ENG-1180) ([#1188](https://github.com/directionally-local/installer/issues/1188)) ([a1e0e45](https://github.com/directionally-local/installer/commit/a1e0e451cbe254d914540029696932308dc22475))
* **free:** call Directory DO RPC methods with Reflect.apply so the retry proxy works on real stubs (ENG-1180) ([#1182](https://github.com/directionally-local/installer/issues/1182)) ([3e725cc](https://github.com/directionally-local/installer/commit/3e725cc271619601ba5e19a1640bde93984da68c))
* **free:** canonicalise model-list overrides applied from an old Directory DO (ENG-1180) ([#1181](https://github.com/directionally-local/installer/issues/1181)) ([799bae5](https://github.com/directionally-local/installer/commit/799bae5bd1e1c2b30f8ae243fd4097be697c6524))
* **free:** clamp /admin/funnel to 24h and index funnel_events(account) (ENG-1156) ([#1156](https://github.com/directionally-local/installer/issues/1156)) ([ec5d83e](https://github.com/directionally-local/installer/commit/ec5d83ed3d5f1e8621727989962f1d5627b3d466))
* **free:** clamp /admin/provider-report.json to 24h and cut its requests passes to 5 (ENG-1161) ([#1157](https://github.com/directionally-local/installer/issues/1157)) ([bff2424](https://github.com/directionally-local/installer/commit/bff24240846045e5ee6c76a7599fdd3b5c5fedaf))
* **free:** clamp and memoise GET /admin/providers on the Directory DO (ENG-1173) ([#1165](https://github.com/directionally-local/installer/issues/1165)) ([6170ab8](https://github.com/directionally-local/installer/commit/6170ab80e57803b5178d6cf12c4afd3d898107ea))
* **free:** confirm a held portal upgrade only on a paid invoice (ENG-1130) ([#1142](https://github.com/directionally-local/installer/issues/1142)) ([4950786](https://github.com/directionally-local/installer/commit/4950786d0677f608383b832be8bc5600836f4fd1))
* **free:** dailyDigest reads installs and queue waiting directly instead of dashboardData (ENG-1180) ([#1218](https://github.com/directionally-local/installer/issues/1218)) ([f3e4fbb](https://github.com/directionally-local/installer/commit/f3e4fbb99151970b0550b7becebc6f2f54dbaa0c))
* **free:** delete old synthetic new-user accounts; exclude admin traffic from speed measures (ENG-1115) ([#1131](https://github.com/directionally-local/installer/issues/1131)) ([50d47df](https://github.com/directionally-local/installer/commit/50d47df02870795c4232ce837deba0cf2b3eb05a))
* **free:** don't grant an in-app upgrade when its invoice takes no payment (ENG-1130) ([#1143](https://github.com/directionally-local/installer/issues/1143)) ([e0a5e17](https://github.com/directionally-local/installer/commit/e0a5e17504d6b82f958db3e53b6416503ff7bb14))
* **free:** drop the low-cache pass from the 10-minute tick (ENG-1235) ([#1216](https://github.com/directionally-local/installer/issues/1216)) ([ad22697](https://github.com/directionally-local/installer/commit/ad2269711ec1084599a0bfbe82d6ee02dfc1cd46))
* **free:** ENG-1135 checkout guards — required billing address, 2/network/hour and 3/account/day Checkout caps, runtime throwaway-domain blocklist ([#1190](https://github.com/directionally-local/installer/issues/1190)) ([f0458ed](https://github.com/directionally-local/installer/commit/f0458ed27baef5ad603d730eb1426d38c377130f))
* **free:** GLM deploy smoke plan probe uses max_tokens 256 (ENG-1106) ([#1138](https://github.com/directionally-local/installer/issues/1138)) ([39e5f2f](https://github.com/directionally-local/installer/commit/39e5f2f01e1aeb9b0e3b2f17d48e07d7e644abd6))
* **free:** hold a new subscription for payment review on a failed CVC or country mismatch (ENG-1135) ([#1189](https://github.com/directionally-local/installer/issues/1189)) ([b6443b1](https://github.com/directionally-local/installer/commit/b6443b15df5c18ef9386eef8366c36a141321d4d))
* **free:** hold a portal plan upgrade until its invoice is paid (ENG-1130) ([#1140](https://github.com/directionally-local/installer/issues/1140)) ([945df35](https://github.com/directionally-local/installer/commit/945df35017de33a28e808ad0f604a585313d69df))
* **free:** link web sign-in across methods by verified email (ENG-1138) ([#1144](https://github.com/directionally-local/installer/issues/1144)) ([10b3c21](https://github.com/directionally-local/installer/commit/10b3c21f940f98fcec067d7dfc1ae438a663434f))
* **free:** memoise gate() read-only sub-results per DirectoryObject instance, 2 s TTL (ENG-1180) ([#1195](https://github.com/directionally-local/installer/issues/1195)) ([3202251](https://github.com/directionally-local/installer/commit/32022511c4692d8d213cea8ec1ae17a8f0906eba))
* **free:** move the daily low-cache pass off the 01:00 UTC digest cron and bound it (ENG-1180) ([#1201](https://github.com/directionally-local/installer/issues/1201)) ([62bd59c](https://github.com/directionally-local/installer/commit/62bd59c4b6b99bdcce6bd00b0c6c11f9a206338d))
* **free:** notices go only in x-dl-notice, never in the model's answer (ENG-1136) ([#1148](https://github.com/directionally-local/installer/issues/1148)) ([eec1240](https://github.com/directionally-local/installer/commit/eec1240218bf70d180d6e5aa244807e39d123014))
* **free:** off-Directory usage rollup, counted in SQL and refreshed hourly, served at /v1/admin/rollup-usage.json (ENG-1131) ([#1209](https://github.com/directionally-local/installer/issues/1209)) ([30d447f](https://github.com/directionally-local/installer/commit/30d447f78b5409571808719cb3110291c9c3440f))
* **free:** paged backup export freezes the account id list and names deleted people (ENG-1157) ([#1155](https://github.com/directionally-local/installer/issues/1155)) ([d4f5663](https://github.com/directionally-local/installer/commit/d4f5663d6991d99e070265f0529382561bc09bee))
* **free:** paid first-byte wait never undercuts the provider's streaming floor (ENG-1164) ([#1160](https://github.com/directionally-local/installer/issues/1160)) ([3af56ed](https://github.com/directionally-local/installer/commit/3af56ed488f0d5373db039b0ccd06b61a31cefa2))
* **free:** provider_attempts.plan carries the real plan tier; report aggregates per plan (ENG-1199) ([#1202](https://github.com/directionally-local/installer/issues/1202)) ([b91ca23](https://github.com/directionally-local/installer/commit/b91ca236cf1ca79ca4b41df4d7e61dfd8452a412))
* **free:** raise daily user-email budget default to 1500 so paid welcomes are not dropped (ENG-1107) ([#1139](https://github.com/directionally-local/installer/issues/1139)) ([5cf181f](https://github.com/directionally-local/installer/commit/5cf181f4c2419d28b574d17e3f7856944931c90d))
* **free:** rank a ready allowlisted pilot ahead of the firstChoicePercent split (ENG-1198) ([#1183](https://github.com/directionally-local/installer/issues/1183)) ([bea39c1](https://github.com/directionally-local/installer/commit/bea39c19719fe7b575b88bb6457ed313fa782b99))
* **free:** reach a GitHub-made account from email code or Google by its verified GitHub email (ENG-1138) ([#1146](https://github.com/directionally-local/installer/issues/1146)) ([fc92d94](https://github.com/directionally-local/installer/commit/fc92d9483d6d545053a79410d01829ac887e8cf9))
* **free:** reconcile provider prices with invoices (ENG-1196) ([#1184](https://github.com/directionally-local/installer/issues/1184)) ([2069682](https://github.com/directionally-local/installer/commit/206968273065ed3c6c044ee35349f0ad025c7e04))
* **free:** referral copy reads 10M and the 3-friend cap from config (ENG-1150) ([#1151](https://github.com/directionally-local/installer/issues/1151)) ([a5b874a](https://github.com/directionally-local/installer/commit/a5b874a55902c453637e456fe2f1bad2601a62c3))
* **free:** refuse switch for heavy admin report reads (ENG-1180) ([#1173](https://github.com/directionally-local/installer/issues/1173)) ([0347d7a](https://github.com/directionally-local/installer/commit/0347d7ad34c430832f4161c4655c5da4005ecc8a))
* **free:** retry Directory DO calls through the overload error of a version reset (ENG-1180) ([#1180](https://github.com/directionally-local/installer/issues/1180)) ([24690c5](https://github.com/directionally-local/installer/commit/24690c5285bc4bc24df6b22389b57f2fcc0c23da))
* **free:** retry once on the Directory DO code-update reset for reads; chat only before any upstream byte (ENG-1240) ([#1227](https://github.com/directionally-local/installer/issues/1227)) ([240f75e](https://github.com/directionally-local/installer/commit/240f75e1bf50d1b354b3fbd003872ece5aa0389f))
* **free:** retry the gate read longer through a deploy-switch DO overload (ENG-1180 step 4) ([#1192](https://github.com/directionally-local/installer/issues/1192)) ([afea4c4](https://github.com/directionally-local/installer/commit/afea4c4b80d1e835e4c59ea1033f5e879299cb85))
* **free:** shared-budget 402 names the weekly budget and per-model split (ENG-1212) ([#1208](https://github.com/directionally-local/installer/issues/1208)) ([9513b41](https://github.com/directionally-local/installer/commit/9513b41fdcc9117d19f49a651452a582f75df8e3))
* **free:** show the short label "Hy4.1" in plan copy and the budget hint (ENG-1185) ([#1176](https://github.com/directionally-local/installer/issues/1176)) ([dfc6904](https://github.com/directionally-local/installer/commit/dfc6904d70cc239528b463989e61bae614e7048f))
* **free:** size free and internal first-byte and first-content waits by prompt (ENG-1101) ([#1141](https://github.com/directionally-local/installer/issues/1141)) ([5e20371](https://github.com/directionally-local/installer/commit/5e2037146b26d0591a57e430b8b87e0c5c14cf04))
* **free:** skip relace as first choice for large GitHub Copilot prompts (ENG-1164) ([#1162](https://github.com/directionally-local/installer/issues/1162)) ([39a8c47](https://github.com/directionally-local/installer/commit/39a8c478304e098269b3a6fbaca029aa1837bcb2))
* **free:** stagger the 10-min and 5-min crons, and cut heavy cron Directory work (ENG-1180 step 2) ([#1191](https://github.com/directionally-local/installer/issues/1191)) ([dfa9a5e](https://github.com/directionally-local/installer/commit/dfa9a5ec750295c9708dd111695e62dd33b18765))
* **free:** staging seed never copies prod's paused provider status (ENG-1182) ([#1170](https://github.com/directionally-local/installer/issues/1170)) ([85e2c3b](https://github.com/directionally-local/installer/commit/85e2c3ba5ec7d9141c34e986b6fda1631ee6a7d9))
* **free:** stop sharing the in-flight gate read across requests (ENG-1180 hotfix) ([#1205](https://github.com/directionally-local/installer/issues/1205)) ([30b2627](https://github.com/directionally-local/installer/commit/30b2627d251e103741d7b5aa41af5b3b40ea08be))
* **free:** store plan_tier per request; free/paid splits read it (ENG-1195) ([#1185](https://github.com/directionally-local/installer/issues/1185)) ([1b06d5d](https://github.com/directionally-local/installer/commit/1b06d5d1ab7325bbbf578cf2ea6d04d5b8cacd65))
* **free:** Stripe subscription reconcile ignores internal and [@synthetic](https://github.com/synthetic).dl.new accounts (ENG-1221) ([#1210](https://github.com/directionally-local/installer/issues/1210)) ([92d7738](https://github.com/directionally-local/installer/commit/92d7738cf5cab2b85011265314bbf9cc28e0ff9d))
* **free:** uncapped test guard latch ends the uncapped path only (ENG-1119) ([#1134](https://github.com/directionally-local/installer/issues/1134)) ([345ae21](https://github.com/directionally-local/installer/commit/345ae21ad59dc42d1076d4b4217b84a00b5175ac))
* **free:** write the EFW pending-cancel marker before re-marking the claim (ENG-1213) ([#1206](https://github.com/directionally-local/installer/issues/1206)) ([c2d36e3](https://github.com/directionally-local/installer/commit/c2d36e36688203c74025b51141f2362f434a02ea))
* **monitor:** make the synthetic new-user key step safe to repeat (ENG-1172) ([#1164](https://github.com/directionally-local/installer/issues/1164)) ([fcfd061](https://github.com/directionally-local/installer/commit/fcfd0619ef6a567c8f643f81138fbd7cdb7497f7))
* **monitor:** synthetic new-user check reuses one test account instead of a fresh account per run ([#1136](https://github.com/directionally-local/installer/issues/1136)) ([a497d56](https://github.com/directionally-local/installer/commit/a497d56c9150628fe2f3cf618b20daa89a034de1))
* **stats:** 503 when stats.json is partial or the usage section is stale (ENG-1180, ENG-1131) ([#1197](https://github.com/directionally-local/installer/issues/1197)) ([e242db4](https://github.com/directionally-local/installer/commit/e242db40ae3296806cf8bd18b36c5b4489eeba99))
* **status:** probe tiered first-choice upstreams for Standard DeepSeek (ENG-1182) ([#1171](https://github.com/directionally-local/installer/issues/1171)) ([b81fdf8](https://github.com/directionally-local/installer/commit/b81fdf8948caf4c8429c77c4b7b5df29c650a61a))

## [0.99.0](https://github.com/directionally-local/installer/compare/v0.98.0...v0.99.0) (2026-12-24)


### Features

* **free:** Autoloops as an internal-only DeepSeek pilot via providerAllowlist.autoloops (ENG-1089) ([#1129](https://github.com/directionally-local/installer/issues/1129)) ([0c9b47d](https://github.com/directionally-local/installer/commit/0c9b47d3c23cd7cf8b33c84da8223cd78ce770ac))
* **free:** POST /admin/people/:id/reset-week resets one account's plan week meter (ENG-1119) ([#1132](https://github.com/directionally-local/installer/issues/1132)) ([60f662b](https://github.com/directionally-local/installer/commit/60f662baa5f84aae5a36b18fa557531e1e1c72db))
* **monitor:** read the shared adm.py admin session in synthetic-new-user (ENG-1100) ([#1125](https://github.com/directionally-local/installer/issues/1125)) ([3d62e9f](https://github.com/directionally-local/installer/commit/3d62e9f2b81637c7bcaedb1424a0e0d65bf25d81))


### Bug Fixes

* **dl:** dl usage shows the normal plan bar in real tokens for ENG-514 test accounts, never "Uncapped" (ENG-1121) ([#1133](https://github.com/directionally-local/installer/issues/1133)) ([2c0451c](https://github.com/directionally-local/installer/commit/2c0451c9b33eb88a41b6cf50efc90dc3b314b3ec))
* **free:** daily digest headline uses external signups and active (ENG-1113) ([#1130](https://github.com/directionally-local/installer/issues/1130)) ([6b1291e](https://github.com/directionally-local/installer/commit/6b1291e08878389a44372f30a70cb92909498792))
* **free:** propagate client cancel through withNotices so metered streams settle (ENG-1098) ([#1128](https://github.com/directionally-local/installer/issues/1128)) ([0f9ebb1](https://github.com/directionally-local/installer/commit/0f9ebb1bdf54fa6074ca18a376416ba80cb8eb19))
* **smoke:** probe the Free plan path in deploy smoke and canary (ENG-982) ([#1053](https://github.com/directionally-local/installer/issues/1053)) ([cdaff7a](https://github.com/directionally-local/installer/commit/cdaff7aaf1404e53e237f0c9177f1c1f1e87aab3))

## [0.98.0](https://github.com/directionally-local/installer/compare/v0.97.0...v0.98.0) (2026-12-23)


### Features

* **dashboard:** joined funnel by source/campaign with coverage (ENG-988) ([#1059](https://github.com/directionally-local/installer/issues/1059)) ([69d1540](https://github.com/directionally-local/installer/commit/69d1540ed3b1c83c548821c66added67c811dac7))
* **dl:** dl usage shows the holiday boost and when it ends (ENG-1046) ([#1104](https://github.com/directionally-local/installer/issues/1104)) ([8d460e7](https://github.com/directionally-local/installer/commit/8d460e7d1120ae6f8e48f99ec35813b380a2823c))
* **dl:** dl usage shows the shared weekly budget, shared-row left, Kimi separate, plan copies (ENG-985) ([#1047](https://github.com/directionally-local/installer/issues/1047)) ([61b41cd](https://github.com/directionally-local/installer/commit/61b41cd74eaf4cc997c91705659a91d1f2f1c090))
* **dl:** send the install page's first-touch campaign in the try-key source (ENG-963) ([#1029](https://github.com/directionally-local/installer/issues/1029)) ([ea7f1f9](https://github.com/directionally-local/installer/commit/ea7f1f90afcc9938dc96e335dd01ba5c1ed737aa))
* **free:** #support lines to Nicole for new paid subs; paid accounts skip tips_d0 and nudge_d1 (ENG-1054) ([#1119](https://github.com/directionally-local/installer/issues/1119)) ([0d03c85](https://github.com/directionally-local/installer/commit/0d03c8527f2c6fb74484302e507d4d5678711a00))
* **free:** alarm when &gt;2% of paid DeepSeek traffic in an hour is served off the paid list (ENG-1035) ([#1099](https://github.com/directionally-local/installer/issues/1099)) ([1333d01](https://github.com/directionally-local/installer/commit/1333d0131f8105769cd9ff8194faf027d0d91b03))
* **free:** always stream from providers, buffer server-side for non-stream clients, first-content guard (ENG-1036) ([#1102](https://github.com/directionally-local/installer/issues/1102)) ([97b9b76](https://github.com/directionally-local/installer/commit/97b9b76e860752aad4be75df09d50fc824f875b1))
* **free:** create_key returns base URLs and models; paid accounts hold 100 API keys ([#1105](https://github.com/directionally-local/installer/issues/1105)) ([ea13b23](https://github.com/directionally-local/installer/commit/ea13b2366520e6229f48f1a9b3f7398e9e997135))
* **free:** end-to-end funnel join — carry the visitor id from landing to paid (ENG-988) ([#1051](https://github.com/directionally-local/installer/issues/1051)) ([25b2124](https://github.com/directionally-local/installer/commit/25b2124ae38f460580ca38fb049476d66d7cdc26))
* **free:** expose the Free weekly pool in /admin/spend, alert at 80%/100%, count free_capacity_full by day (ENG-980) ([#1056](https://github.com/directionally-local/installer/issues/1056)) ([08cb33a](https://github.com/directionally-local/installer/commit/08cb33a6a73f8d811367f2f0f1a8ede239d04567))
* **free:** external-only metrics headline and retention cuts by plan/source/agent (ENG-892) ([#1060](https://github.com/directionally-local/installer/issues/1060)) ([90e5c19](https://github.com/directionally-local/installer/commit/90e5c198be7b7bfdccb2ee3e354c719bfc7367c9))
* **free:** GET /admin/account?id=acct_... returns one account's usage view and last 50 requests (ENG-340) ([#1038](https://github.com/directionally-local/installer/issues/1038)) ([e99d381](https://github.com/directionally-local/installer/commit/e99d381a027c0e1502674fa8bb99a309636075da))
* **free:** holidayBoost runtime setting doubles every paid plan's weekly limits inside a window (ENG-1012) ([#1077](https://github.com/directionally-local/installer/issues/1077)) ([c5db44f](https://github.com/directionally-local/installer/commit/c5db44fb635234156caa90c00204a862911a4cf6))
* **free:** HttpOnly web session cookie on api.dl.new/web/* with bearer compat (ENG-1073) ([#1122](https://github.com/directionally-local/installer/issues/1122)) ([fdb826e](https://github.com/directionally-local/installer/commit/fdb826efdcddeca86f60e0aa54bfac96488d8cdf))
* **free:** joined funnel stickiness per source/path row — d1Request and week1Active (ENG-995) ([#1073](https://github.com/directionally-local/installer/issues/1073)) ([3430404](https://github.com/directionally-local/installer/commit/3430404122ae462827f12183f4e8b5cd17af6850))
* **free:** management keys and hosted MCP endpoint for API key management (ENG-970) ([#1034](https://github.com/directionally-local/installer/issues/1034)) ([dc60947](https://github.com/directionally-local/installer/commit/dc60947045cbe66c4595a6edcfc52b39a9415182))
* **free:** name the common tool:other clients as agents (ENG-728) ([#1070](https://github.com/directionally-local/installer/issues/1070)) ([1431ce6](https://github.com/directionally-local/installer/commit/1431ce6d65393f5a7664fbeab47a49c97436a689))
* **free:** per-account event joins in /admin/funnel (ENG-997) ([#1086](https://github.com/directionally-local/installer/issues/1086)) ([4b19d38](https://github.com/directionally-local/installer/commit/4b19d38ec6ee7d00f5de98a3df53a5b92d6105bd))
* **free:** per-account hourly burn-rate alert on the 10-minute cron (ENG-986) ([#1054](https://github.com/directionally-local/installer/issues/1054)) ([3c5a67a](https://github.com/directionally-local/installer/commit/3c5a67a0874ed6c8bab52b135d8c59962199c5b8))
* **free:** post paid_review moderation flags to #dl-feedback tagging Nicole (ENG-1022) ([#1094](https://github.com/directionally-local/installer/issues/1094)) ([72fb0eb](https://github.com/directionally-local/installer/commit/72fb0eb6e3048b5b231cd31d74be97848b976f95))
* **free:** read-only request_finance backfill status for scheduled ticks (ENG-924) ([#1118](https://github.com/directionally-local/installer/issues/1118)) ([5114cb4](https://github.com/directionally-local/installer/commit/5114cb49f1d50eea8e0c8cb20ab1992f00c41ffa))
* **free:** record provider cache-failure signals per DeepSeek request and expose them to admin (ENG-992) ([#1058](https://github.com/directionally-local/installer/issues/1058)) ([0876fbc](https://github.com/directionally-local/installer/commit/0876fbce5b1dedf23fa6f557c2dce5606a7acf26))
* **free:** send the shared weekly budget in /web/account (ENG-444) ([#1039](https://github.com/directionally-local/installer/issues/1039)) ([f456ec9](https://github.com/directionally-local/installer/commit/f456ec9c0325d4ec174abd0e088e09f2e5f52f57))
* **free:** send the shared weekly budget on /v1/usage, /web/usage and /admin/account (ENG-882) ([#1057](https://github.com/directionally-local/installer/issues/1057)) ([2cfce3a](https://github.com/directionally-local/installer/commit/2cfce3ab2ad9a2560465f2152d473a735cd8e2a4))
* **free:** show how sign-ups with no campaign tag found dl ([#1049](https://github.com/directionally-local/installer/issues/1049)) ([6e801da](https://github.com/directionally-local/installer/commit/6e801daff830f97d060195c82a2017187f33bf2d))
* **free:** synthetic new Free user check, transition alert to #dl-feedback (ENG-981) ([#1068](https://github.com/directionally-local/installer/issues/1068)) ([7383bb6](https://github.com/directionally-local/installer/commit/7383bb6fd2aad25a1280ab4af04864dd5e62c3b7))
* **free:** turn on tiered TTFT gates by default (ENG-966) ([#1033](https://github.com/directionally-local/installer/issues/1033)) ([aac6fd9](https://github.com/directionally-local/installer/commit/aac6fd9aac6fd16768b2bf3a24bbf1ce30543d4c))
* **free:** warm retry on Inferact, prompt-size paid first-byte timeout, 2-provider paid chain and p90 backup order (ENG-1038) ([#1103](https://github.com/directionally-local/installer/issues/1103)) ([2a8a895](https://github.com/directionally-local/installer/commit/2a8a895fabc0d3a95e7df6272b0c9a3be69b54ee))


### Bug Fixes

* **ci:** create missing Workers routes after canary promote (ENG-977) ([#1041](https://github.com/directionally-local/installer/issues/1041)) ([de5b7d2](https://github.com/directionally-local/installer/commit/de5b7d28157271197d2c66f50a3735717c94dc24))
* **ci:** resolve and guard the deploy target before deploying (ENG-962) ([#1021](https://github.com/directionally-local/installer/issues/1021)) ([5785854](https://github.com/directionally-local/installer/commit/5785854e6ac5fb0292365415a7e37deb3be5974f))
* **cli:** dl acp starts Autopilot unsigned when an editor starts it (ENG-967) ([#1083](https://github.com/directionally-local/installer/issues/1083)) ([b9a07c6](https://github.com/directionally-local/installer/commit/b9a07c6f82ef3fd534a9967368017542fa3b14ba))
* **dashboard:** funnel tiles count accounts and use the backend conversion map (ENG-398) ([#1036](https://github.com/directionally-local/installer/issues/1036)) ([ff7f1f1](https://github.com/directionally-local/installer/commit/ff7f1f1044bed5cf3c60698c7e693f164b2f5f53))
* **dashboard:** weekly cohorts show day 1 and day 3, and span 56 days (ENG-337) ([#1082](https://github.com/directionally-local/installer/issues/1082)) ([31888a9](https://github.com/directionally-local/installer/commit/31888a9a5dddd05b061e6c4f0e55b6faf7c7a228))
* **deps:** install Autopilot 3.41.1 ([#1076](https://github.com/directionally-local/installer/issues/1076)) ([5e0c370](https://github.com/directionally-local/installer/commit/5e0c370ecbb0a68ea9a2f740552c211c1b58f506))
* **dl:** Claude Code limit note points to dl claude --continue (ENG-1001) ([#1085](https://github.com/directionally-local/installer/issues/1085)) ([fa1db49](https://github.com/directionally-local/installer/commit/fa1db49fce4fc62c4e67a2a804089a11b909aa49))
* **dl:** dl claude preflight refuses settings env keys that redirect Claude Code (ENG-536) ([#1037](https://github.com/directionally-local/installer/issues/1037)) ([ea98bd3](https://github.com/directionally-local/installer/commit/ea98bd31b3352bf9c51e78ebf72fba02cd964fa4))
* **dl:** say what the picker, launch note and typos really mean ([#1046](https://github.com/directionally-local/installer/issues/1046)) ([2f55df8](https://github.com/directionally-local/installer/commit/2f55df887f58e01f332b035fbaa9bfb2930c10f2))
* **free:** accept acct_ public ids in /admin/people/:id admin routes (ENG-1009) ([#1084](https://github.com/directionally-local/installer/issues/1084)) ([a17209f](https://github.com/directionally-local/installer/commit/a17209f851c50a10fc2810e6d6c5ae5d4ce3638c))
* **free:** add visitor_id to cli_login_issuance on existing AuthObjects (ENG-988) ([#1064](https://github.com/directionally-local/installer/issues/1064)) ([4eef839](https://github.com/directionally-local/installer/commit/4eef839f9585717713681dfbb79cb8daff1e443a))
* **free:** admin session exchange refuses rotated refresh tokens; replay ends live sessions (ENG-1064) ([#1109](https://github.com/directionally-local/installer/issues/1109)) ([18e3f62](https://github.com/directionally-local/installer/commit/18e3f624ee7280e030b92c52ec0b28efe427d71a))
* **free:** allowlist chat request fields forwarded to upstream providers (ENG-440) ([#1088](https://github.com/directionally-local/installer/issues/1088)) ([e44bc34](https://github.com/directionally-local/installer/commit/e44bc3420ab58764715a187259b7750b91dc1abe))
* **free:** auto-rollback a failed plain staging deploy + DO upgrade-path test (ENG-999) ([#1093](https://github.com/directionally-local/installer/issues/1093)) ([922ccd9](https://github.com/directionally-local/installer/commit/922ccd94bde0b2d8822755801761b3be743b163d))
* **free:** bill the prompt estimate for streams cancelled after headers (ENG-1074) ([#1114](https://github.com/directionally-local/installer/issues/1114)) ([c79892a](https://github.com/directionally-local/installer/commit/c79892af6f3f8da45117a7f7bbb3e256debe7a4a))
* **free:** book first-content head-guard cuts as provider failures (ENG-1103) ([#1124](https://github.com/directionally-local/installer/issues/1124)) ([c03dc8f](https://github.com/directionally-local/installer/commit/c03dc8f89189915625e6d1fd8426120d6a07ef64))
* **free:** burn-rate alert posts to #product-eng only, never emails the owner (ENG-1014) ([#1078](https://github.com/directionally-local/installer/issues/1078)) ([446eacd](https://github.com/directionally-local/installer/commit/446eacd3fd8e5b48a6fda5f1cfb71e1ea8c4f745))
* **free:** clear timeout streak on success and check cold-emergency block after limit refusals (ENG-1031) ([#1097](https://github.com/directionally-local/installer/issues/1097)) ([44bc297](https://github.com/directionally-local/installer/commit/44bc297c4faf160fe8f4bd1e311d8c74c6cac3c9))
* **free:** create funnel_events_visitor after its column is added on existing DOs (ENG-988) ([#1062](https://github.com/directionally-local/installer/issues/1062)) ([b063042](https://github.com/directionally-local/installer/commit/b063042ed7dc0bcb80c8bb03a5252dad18cb28a9))
* **free:** exclude raw-log tables from the export and add a paged export mode (ENG-937) ([#1030](https://github.com/directionally-local/installer/issues/1030)) ([da6b475](https://github.com/directionally-local/installer/commit/da6b475e70758e6c2ee3d38334f9aa3c08d625a4))
* **free:** fail the staging smoke fast when a required status target has no serving provider (ENG-918) ([#1045](https://github.com/directionally-local/installer/issues/1045)) ([4d2b815](https://github.com/directionally-local/installer/commit/4d2b81584c5782c6c2a1a5f2365999925eee519a))
* **free:** first-content guard counts reasoning as content and never cuts a reasoning-only stream (ENG-1036) ([#1121](https://github.com/directionally-local/installer/issues/1121)) ([2a91cc0](https://github.com/directionally-local/installer/commit/2a91cc0b8c6776e732e5f3c6f7526981d5a99cac))
* **free:** flat per-model providers list on /v1/providers; GLM/Hy4 access plan (ENG-1005) ([#1071](https://github.com/directionally-local/installer/issues/1071)) ([3e2971d](https://github.com/directionally-local/installer/commit/3e2971d6828e327aa7bd7688db20ee07ffd702f2))
* **free:** free-plan web sign-in returns the /web/signin hand-off (ENG-445) ([#1092](https://github.com/directionally-local/installer/issues/1092)) ([02df5f9](https://github.com/directionally-local/installer/commit/02df5f92fb74d9b6b699a68ff023e59e6559c3e3))
* **free:** freeze account count per paged export so header counts match (ENG-975) ([#1042](https://github.com/directionally-local/installer/issues/1042)) ([2857ff0](https://github.com/directionally-local/installer/commit/2857ff0e72aa0cdfda4380fd389484c66318111f))
* **free:** hold in-flight prompt at the cached share plus reserved output on the plan meter (ENG-1075) ([#1110](https://github.com/directionally-local/installer/issues/1110)) ([d1f347a](https://github.com/directionally-local/installer/commit/d1f347af46f0fbc9b0d32b7369c35f77c7a7b338))
* **free:** invalid provider status env pauses that provider and logs instead of 500 (ENG-383) ([#1087](https://github.com/directionally-local/installer/issues/1087)) ([b1b6039](https://github.com/directionally-local/installer/commit/b1b6039aa1afb155e813e062a7649a26ee90d903))
* **free:** key-safety alert falls back to SLACK_ALERT_WEBHOOK_URL when PRODUCT_ENG_WEBHOOK_URL is unset (ENG-883) ([#1075](https://github.com/directionally-local/installer/issues/1075)) ([0ee3e8e](https://github.com/directionally-local/installer/commit/0ee3e8e9dac68b7fb36972380b8f921fe43988d4))
* **free:** key-safety alerts go to #product-eng only, never the owner alert email (ENG-883) ([#1079](https://github.com/directionally-local/installer/issues/1079)) ([9cac1f8](https://github.com/directionally-local/installer/commit/9cac1f839260cec799be10f1cfa5689df258bf63))
* **free:** key-safety new-network Slack alerts off by default (ENG-1023) ([#1095](https://github.com/directionally-local/installer/issues/1095)) ([651ce69](https://github.com/directionally-local/installer/commit/651ce69ca28356003f47f11b0fc48a9bab4e7ab7))
* **free:** neutral /v1/providers order under performance and tiered routing (ENG-783) ([#1035](https://github.com/directionally-local/installer/issues/1035)) ([c06585d](https://github.com/directionally-local/installer/commit/c06585d93ab24d1cce2a4eb166b4527d781942ad))
* **free:** never auto-block paying accounts in moderation; alert for manual review (ENG-976) ([#1066](https://github.com/directionally-local/installer/issues/1066)) ([d1430a5](https://github.com/directionally-local/installer/commit/d1430a5f835d038b2cd11254a435f64da39cfe0a))
* **free:** new conversation on a cooldown swap keeps no home (ENG-1035) ([#1100](https://github.com/directionally-local/installer/issues/1100)) ([0cb364e](https://github.com/directionally-local/installer/commit/0cb364e8b4f5e22060997abf9a87601d7292f4e3))
* **free:** non-stream and budget-clipped timeouts never count toward cooldown (ENG-1037) ([#1101](https://github.com/directionally-local/installer/issues/1101)) ([6c106e0](https://github.com/directionally-local/installer/commit/6c106e07e6791ae70156fb10f07b9dd92d6defc5))
* **free:** own rate-limit buckets for broadcasts and monitor control calls (ENG-1050 follow-up) ([#1107](https://github.com/directionally-local/installer/issues/1107)) ([d4f63ea](https://github.com/directionally-local/installer/commit/d4f63ea22c30d2b2a51fad32347b27adcadb3d34))
* **free:** past_due grace is 3 days, then the account lapses to Free while Stripe retries (ENG-872) ([#1055](https://github.com/directionally-local/installer/issues/1055)) ([d9213bb](https://github.com/directionally-local/installer/commit/d9213bbbdc6c9ff6978c855c5d4fdfc4bdb36d6d))
* **free:** per-session admin rate limit bucket and 429 backoff in synthetic monitor (ENG-1050) ([#1106](https://github.com/directionally-local/installer/issues/1106)) ([90543bd](https://github.com/directionally-local/installer/commit/90543bd868fad40baf073fee4293b276192d07e6))
* **free:** plain error messages for limits and upstream refusals; Kimi K3.1 name (ENG-822) ([#1067](https://github.com/directionally-local/installer/issues/1067)) ([5a56933](https://github.com/directionally-local/installer/commit/5a5693348ffe9ee339860b2189987f31293eba53))
* **free:** provider 4xx refusals fail over to the next upstream (ENG-978) ([#1044](https://github.com/directionally-local/installer/issues/1044)) ([6c89147](https://github.com/directionally-local/installer/commit/6c89147b6182220e442f39c7e874f1cb46dbe043))
* **free:** provider-side failures return a retryable 503, never limit or billing wording (ENG-1047) ([#1108](https://github.com/directionally-local/installer/issues/1108)) ([807d3e8](https://github.com/directionally-local/installer/commit/807d3e8f096d4f8e9a757abb85aec4278535318f))
* **free:** put the cost-guard refusal back on the live message, drop the unreleased ceiling link (ENG-993) ([#1061](https://github.com/directionally-local/installer/issues/1061)) ([3223a97](https://github.com/directionally-local/installer/commit/3223a9790c3df6ac4e9aa84fcbc3f47f5c2314af))
* **free:** refuse new Free sign-ups while the weekly pool is full (ENG-983) ([#1050](https://github.com/directionally-local/installer/issues/1050)) ([2677c65](https://github.com/directionally-local/installer/commit/2677c654807193ed43f40c5aa5217abe617f492f))
* **free:** release a reasoning-only stream head after a 500 ms hold instead of waiting for content (ENG-922) ([#1040](https://github.com/directionally-local/installer/issues/1040)) ([7cd007a](https://github.com/directionally-local/installer/commit/7cd007a3d0fb896e01dedecad494dd186ed51a22))
* **free:** retry split canary deploy on transient Cloudflare 100146 (ENG-959) ([#1069](https://github.com/directionally-local/installer/issues/1069)) ([6f1fdca](https://github.com/directionally-local/installer/commit/6f1fdcaa4eb3f7f964817e3763a5ae077d473f62))
* **free:** S256 PKCE binding for web sign-in code exchange (ENG-1065) ([#1120](https://github.com/directionally-local/installer/issues/1120)) ([58138a3](https://github.com/directionally-local/installer/commit/58138a398edced653f25898388bb570a3bf85331))
* **free:** security hardening + ENG-1066 (admin cookie same-origin, readJson 1 MiB cap) ([#1117](https://github.com/directionally-local/installer/issues/1117)) ([b5763ef](https://github.com/directionally-local/installer/commit/b5763efd62ffb9d69c394453fc24fbd22c4309e7))
* **free:** security hardening + ENG-1066 (email sign-in caps, export limiter order) ([#1116](https://github.com/directionally-local/installer/issues/1116)) ([523e227](https://github.com/directionally-local/installer/commit/523e2271a0aeae45fbe583cafe9a33071e901a69))
* **free:** store GitHub signals from the Free web sign-in gate on the people row (ENG-955) ([#1043](https://github.com/directionally-local/installer/issues/1043)) ([5588a83](https://github.com/directionally-local/installer/commit/5588a832cef2c088598fce7d363f94baa93bda7e))
* **free:** streak-based timeout cooldown and no cold below-floor emergency for paid (ENG-1031) ([#1096](https://github.com/directionally-local/installer/issues/1096)) ([9251cc6](https://github.com/directionally-local/installer/commit/9251cc6fe421497d9f61227cb82ae486f848cb06))
* **free:** synthetic new-user check uses the free host and the numeric account id (ENG-981) ([#1074](https://github.com/directionally-local/installer/issues/1074)) ([b1a70f8](https://github.com/directionally-local/installer/commit/b1a70f81c1e587ddc39b523c509006ee223362e7))
* **free:** wait out Durable Object code-update skew in the canary (ENG-958) ([#1020](https://github.com/directionally-local/installer/issues/1020)) ([6ed99ab](https://github.com/directionally-local/installer/commit/6ed99ab9401108615eb7522fd747235bbce53b7e))
* **monitor:** cache the admin access token across monitor runs (ENG-1064) ([#1113](https://github.com/directionally-local/installer/issues/1113)) ([f94f716](https://github.com/directionally-local/installer/commit/f94f7162f33eeab8bbeff0d2d38dc899469b9823))
* **security:** sign dl-bundles.txt with minisign and verify it in install.sh (ENG-1071) ([#1115](https://github.com/directionally-local/installer/issues/1115)) ([53c8692](https://github.com/directionally-local/installer/commit/53c86923c55b54ed41c5453019edc5707062e6b2))
* **smoke:** scale the plans check by the active holidayBoost multiplier (ENG-1020) ([#1081](https://github.com/directionally-local/installer/issues/1081)) ([d8c15c5](https://github.com/directionally-local/installer/commit/d8c15c5979f81d8696e013ad3819023767f986b4))

## [0.97.0](https://github.com/directionally-local/installer/compare/v0.96.0...v0.97.0) (2026-12-22)


### Features

* **free:** first-choice dwell for the shadow selector (ENG-815) ([#1023](https://github.com/directionally-local/installer/issues/1023)) ([da9081f](https://github.com/directionally-local/installer/commit/da9081f6b476bcf79c0a5b2466c51800e2d74438))
* **free:** fold TTFT into the tiered speed floor and prefer traffic TTFT (ENG-966) ([#1028](https://github.com/directionally-local/installer/issues/1028)) ([5892e0d](https://github.com/directionally-local/installer/commit/5892e0d11c73996cb647400d667e11c55dbbd4c4))


### Bug Fixes

* **deps:** install Autopilot 3.41.0 ([#1026](https://github.com/directionally-local/installer/issues/1026)) ([78175e6](https://github.com/directionally-local/installer/commit/78175e656913c3753399ac68b00dd314a03c9ca7))
* **free:** cooldown serves the backup for one request only; split switch reasons by cause (ENG-815) ([#1024](https://github.com/directionally-local/installer/issues/1024)) ([310b5eb](https://github.com/directionally-local/installer/commit/310b5eb52ce0072d72837fe5fa76e58614c12078))
* **free:** do not alert provenance on canary rollback deployments (ENG-957) ([#1015](https://github.com/directionally-local/installer/issues/1015)) ([76b2ee2](https://github.com/directionally-local/installer/commit/76b2ee25942bdc2dd1a85bd9ba53c1b3f50a9003))
* **free:** new conversation keeps no home after a failover (ENG-965) ([#1027](https://github.com/directionally-local/installer/issues/1027)) ([500d0a4](https://github.com/directionally-local/installer/commit/500d0a4fb6e64a0464bfd284206a29736f777dd2))
* **free:** non-stream 2xx error/unreadable bodies in openaiChat and legacy openRouterChat retry or fail, never bill or pass as 200 (ENG-948) ([#1019](https://github.com/directionally-local/installer/issues/1019)) ([47a9e6a](https://github.com/directionally-local/installer/commit/47a9e6af1612c1661cb2574a6589e48d50ccfaa1))
* **free:** retry transient 5xx on 1-token plan-model smoke probes (ENG-878) ([#1031](https://github.com/directionally-local/installer/issues/1031)) ([643b8bf](https://github.com/directionally-local/installer/commit/643b8bf33138bdbd67085f8dd393cefe41a8cc6a))

## [0.96.0](https://github.com/directionally-local/installer/compare/v0.95.1...v0.96.0) (2026-12-21)


### Features

* **free:** automatic activation nudge email at 24-48h to sign-ups with no request (ENG-951) ([#1013](https://github.com/directionally-local/installer/issues/1013)) ([ac126c9](https://github.com/directionally-local/installer/commit/ac126c98aa60690b7c0fb5eaefe445edf077aa07))
* **free:** record where each try key came from — referrer, UTM first-touch, dl version, OS, country (ENG-935) ([#1017](https://github.com/directionally-local/installer/issues/1017)) ([0b0abd8](https://github.com/directionally-local/installer/commit/0b0abd8700f668233e1dddad231aebe5b2e6e32f))
* **free:** swap Joe's final copy into the ENG-951 activation nudge ([#1016](https://github.com/directionally-local/installer/issues/1016)) ([619a42e](https://github.com/directionally-local/installer/commit/619a42ed06b1f087a907ccb9e02d60b94f1f8c11))


### Bug Fixes

* **free:** admin routing-shadow enabled follows the runtime override (ENG-815) ([#1014](https://github.com/directionally-local/installer/issues/1014)) ([f46de8e](https://github.com/directionally-local/installer/commit/f46de8ea8f161c3a181ddbb1fd80d79e7652f81f))
* **free:** make observational first-byte timeout notices Slack-only ([#1018](https://github.com/directionally-local/installer/issues/1018)) ([8689df1](https://github.com/directionally-local/installer/commit/8689df1b6c0d456cb7d990e2e443575ead6c382d))
* **free:** per-attempt selector speed samples need at least 100 completion tokens (ENG-815) ([#1022](https://github.com/directionally-local/installer/issues/1022)) ([d8d1e17](https://github.com/directionally-local/installer/commit/d8d1e1761631d538582a853d6d21fb41cb0ec53b))
* **free:** report latency_ms 0 for missing-key smoke checks (ENG-954) ([#1011](https://github.com/directionally-local/installer/issues/1011)) ([3518675](https://github.com/directionally-local/installer/commit/3518675f3a5821bda1287a26a25f855d679034b3))

## [0.95.1](https://github.com/directionally-local/installer/compare/v0.95.0...v0.95.1) (2026-12-21)


### Bug Fixes

* **auth:** make CLI login key issuance collision-safe ([#963](https://github.com/directionally-local/installer/issues/963)) ([81c00a4](https://github.com/directionally-local/installer/commit/81c00a45d81f4ac86b8476156021bc1ec78cb32c))
* **deps:** install Autopilot 3.40.4 ([#1010](https://github.com/directionally-local/installer/issues/1010)) ([83affc3](https://github.com/directionally-local/installer/commit/83affc3b3524a864a8146edc339e1c7f842699a6))
* **free:** never 500 chat or Anthropic routes when the Directory has no conversationProvider yet (ENG-815) ([#1008](https://github.com/directionally-local/installer/issues/1008)) ([60fe97e](https://github.com/directionally-local/installer/commit/60fe97e1a0b534a2067cd6d5eb3fce8dbacbe21c))

## [0.95.0](https://github.com/directionally-local/installer/compare/v0.94.0...v0.95.0) (2026-12-21)


### Features

* **dl:** dl logout revokes the key server-side; dl api-key revoke-all (ENG-883) ([#980](https://github.com/directionally-local/installer/issues/980)) ([285abe5](https://github.com/directionally-local/installer/commit/285abe5b92c4aacca996b55af793a6b67bb85ed4))
* **free:** adaptive routing selector in shadow mode (ENG-815) ([#1004](https://github.com/directionally-local/installer/issues/1004)) ([73fbfeb](https://github.com/directionally-local/installer/commit/73fbfebac3a855c80ac43dbdda63824e55ce6ce3))
* **free:** add terminal funnel firstOk success step on first_ok_request (ENG-934) ([#997](https://github.com/directionally-local/installer/issues/997)) ([4de0d60](https://github.com/directionally-local/installer/commit/4de0d6081e89a03721123c4d3654290dde590edf))
* **free:** cache-aware routing: conversation affinity, 25% switch margin, failover returns home (ENG-815) ([#1006](https://github.com/directionally-local/installer/issues/1006)) ([7e4a5b7](https://github.com/directionally-local/installer/commit/7e4a5b74d14b66599ffd30d221d1021de679173a))
* **free:** expose signupSource/signupCampaign on admin people endpoints (ENG-941) ([#1001](https://github.com/directionally-local/installer/issues/1001)) ([2ae0c3d](https://github.com/directionally-local/installer/commit/2ae0c3d5829934a26856ddcb4a526732b7d9d1c5))
* **free:** invite-link checkout picks one offer, no stacking (ENG-932) ([#993](https://github.com/directionally-local/installer/issues/993)) ([8dd034a](https://github.com/directionally-local/installer/commit/8dd034a98e39b6e1f6473d2330cbe5cc76100191))
* **free:** per-key weekly real-token limits for API keys (ENG-942) ([#998](https://github.com/directionally-local/installer/issues/998)) ([e05c67a](https://github.com/directionally-local/installer/commit/e05c67a9b1c008a77da206aec4ea5c818e9d0cca))
* **free:** public typical tok/s per plan tier (GET /v1/speed, speed on /v1/plans and /web/plans) (ENG-940) ([#1000](https://github.com/directionally-local/installer/issues/1000)) ([7e530b8](https://github.com/directionally-local/installer/commit/7e530b85f81e519b40e8c74c8341a3f9de4c1a70))
* **free:** tell Free users paid runs on the faster route in CLI and cap-hit message (ENG-940) ([#1005](https://github.com/directionally-local/installer/issues/1005)) ([c5b12d7](https://github.com/directionally-local/installer/commit/c5b12d7d82e92909d787ab7517398994eb82609b))


### Bug Fixes

* **free:** auto-pause alerts state the provider-wide scope and affected models (ENG-897) ([#1003](https://github.com/directionally-local/installer/issues/1003)) ([e832a0f](https://github.com/directionally-local/installer/commit/e832a0f53b6750ac151ed7acf57099fb55734a28))
* **free:** bound stalled streams after response headers (ENG-896) ([#991](https://github.com/directionally-local/installer/issues/991)) ([48b4aad](https://github.com/directionally-local/installer/commit/48b4aad42d62e397f53457558bb4b7057001d21d))
* **free:** cut first-byte timeouts for Open Relay, DeepInfra, Inferact and Relace to 12 s (ENG-817) ([#996](https://github.com/directionally-local/installer/issues/996)) ([c628bd3](https://github.com/directionally-local/installer/commit/c628bd367ab46b12725027257a2dc912a385484f))
* **free:** demote a provider failing in the recent window instead of trusting 24h probes (ENG-939) ([#1002](https://github.com/directionally-local/installer/issues/1002)) ([04e7e23](https://github.com/directionally-local/installer/commit/04e7e23af0bbc74a27b9b4585a22ddbe067b1ba2))
* **free:** dl's own words for upstream errors on streams and 2xx bodies; hide ConfigError detail (ENG-887) ([#984](https://github.com/directionally-local/installer/issues/984)) ([c3e5e1d](https://github.com/directionally-local/installer/commit/c3e5e1d52be5896196b65f4c030fb518ce6bf47a))
* **free:** never 500 /v1/plans, /v1/speed or /web/plans when the Directory has no publicSpeed yet (ENG-940) ([#1007](https://github.com/directionally-local/installer/issues/1007)) ([9fd97e3](https://github.com/directionally-local/installer/commit/9fd97e3eaccdf6f18a0b517635366070002366b7))
* **free:** retry or reject malformed non-stream 2xx answers instead of billing or passing them (ENG-895) ([#995](https://github.com/directionally-local/installer/issues/995)) ([e161363](https://github.com/directionally-local/installer/commit/e1613630324fd29042d3fe668ab0b096a98e4c28))
* **free:** scale failover budget to first-byte timeouts and count budget refusals as user-visible errors (ENG-894) ([#994](https://github.com/directionally-local/installer/issues/994)) ([dbe9498](https://github.com/directionally-local/installer/commit/dbe9498ac01e7c05cb44059b3942eef3b49e46e3))
* **free:** Stripe refund/dispute webhooks, unclaimed-checkout expiry sweep, subscription reconcile + past_due grace test (ENG-873, ENG-872) ([#982](https://github.com/directionally-local/installer/issues/982)) ([449ddf4](https://github.com/directionally-local/installer/commit/449ddf4352c373cdb2ff7bac11f62beb03a2e35c))
* **free:** truthful upstream/plan/Pro-model messages; no-route 503 names the real cause (ENG-881, ENG-886, ENG-898) ([#983](https://github.com/directionally-local/installer/issues/983)) ([6a0ffea](https://github.com/directionally-local/installer/commit/6a0ffea2dfceb4564a0d4ff39c20eb8828a17962))

## [0.94.0](https://github.com/directionally-local/installer/compare/v0.93.0...v0.94.0) (2026-12-21)


### Features

* **free:** cache heavy admin dashboard CSVs from the 10-min tick (ENG-926) ([#989](https://github.com/directionally-local/installer/issues/989)) ([744cb90](https://github.com/directionally-local/installer/commit/744cb90e7c629d5af77020a820fe55dc893ebce4))
* **free:** price-drift alarm for provider billed cost over models.ts table (ENG-912) ([#969](https://github.com/directionally-local/installer/issues/969)) ([25957c8](https://github.com/directionally-local/installer/commit/25957c84088a355ab9542fef829464730eafc262))


### Bug Fixes

* **deps:** install Autopilot 3.40.3 ([#987](https://github.com/directionally-local/installer/issues/987)) ([bad9d05](https://github.com/directionally-local/installer/commit/bad9d05ac20d78c3d89228ce0a9806dbea29fa1c))
* **free:** enforce the top-up pack weekly limit at webhook grant time (ENG-874) ([#990](https://github.com/directionally-local/installer/issues/990)) ([eb01576](https://github.com/directionally-local/installer/commit/eb01576a814990381617c15f5cf0f4b7da42a89d))
* **free:** join a terminal sign-up to its account per person (ENG-889) ([#985](https://github.com/directionally-local/installer/issues/985)) ([43963bf](https://github.com/directionally-local/installer/commit/43963bfc4ce66d8252ee9be24f1e31e6b10e823d))
* **free:** pin canary provenance to checked-out sha, run id and job window (ENG-921) ([#981](https://github.com/directionally-local/installer/issues/981)) ([b72f188](https://github.com/directionally-local/installer/commit/b72f1882aba1c0e2ff0f85d258534507e0416666))
* **free:** report the first successful (200) request separately from first attempt (ENG-890) ([#986](https://github.com/directionally-local/installer/issues/986)) ([17941c3](https://github.com/directionally-local/installer/commit/17941c33039ab36b8e5f7b8c64defc009b1dba1d))
* **free:** staging smoke uses a unique smoke-&lt;id&gt; address, not a +tag that normalizes to one (ENG-936) ([#992](https://github.com/directionally-local/installer/issues/992)) ([c53b5cd](https://github.com/directionally-local/installer/commit/c53b5cde307caea7751342cfe98a155b79d4c1a0))

## [0.93.0](https://github.com/directionally-local/installer/compare/v0.92.0...v0.93.0) (2026-12-20)


### Features

* **free:** add disabled Inferact DeepSeek 1214 backup (ENG-824) ([#954](https://github.com/directionally-local/installer/issues/954)) ([c0b3899](https://github.com/directionally-local/installer/commit/c0b389903a46f1d033b6916c4c2a5f9c6aa13577))
* **free:** add disabled pinned OpenRouter backup (ENG-816) ([#952](https://github.com/directionally-local/installer/issues/952)) ([29ff37d](https://github.com/directionally-local/installer/commit/29ff37dbbea2f72a1c6fc3190b1781a390be1d19))
* **free:** add disabled Relace upstream (ENG-819) ([#951](https://github.com/directionally-local/installer/issues/951)) ([8723452](https://github.com/directionally-local/installer/commit/87234529d4ee097126dcf9ff99c1127448cadaaf))
* **free:** canary prod deploy with forced probes, traffic gate and auto-rollback (ENG-803) ([#956](https://github.com/directionally-local/installer/issues/956)) ([d389575](https://github.com/directionally-local/installer/commit/d389575299a7d2fe53a4bb28f410762d8479f570))
* **free:** expose ttftMs and latencyMs on GET /admin/requests (ENG-862) ([#970](https://github.com/directionally-local/installer/issues/970)) ([5106cc8](https://github.com/directionally-local/installer/commit/5106cc8ea96b4d8961742f4a4b9342f69d273e11))
* **free:** one DeepSeek model — DeepSeek V4.1 Flash 1214 with hidden 1017 alias (ENG-785) ([#939](https://github.com/directionally-local/installer/issues/939)) ([0b80c6c](https://github.com/directionally-local/installer/commit/0b80c6c6cb6caf26f4bfde9aea8353b96fef779a))
* **free:** preserve content-free per-request financial detail beyond raw-log pruning (ENG-902) ([#976](https://github.com/directionally-local/installer/issues/976)) ([60d29c8](https://github.com/directionally-local/installer/commit/60d29c8971b1cccb8c5676404b59ddaf0ca4a835))
* **free:** prod canary logs deployment Source and alerts on unmatched deployments (ENG-909) ([#971](https://github.com/directionally-local/installer/issues/971)) ([0b9126e](https://github.com/directionally-local/installer/commit/0b9126ef8f3a98fe43685af9519af102e02b1950))
* **free:** read-only customer supplier-cost aggregate for token economics (ENG-831) ([#958](https://github.com/directionally-local/installer/issues/958)) ([e9038fc](https://github.com/directionally-local/installer/commit/e9038fc8a07063a7805f5700398b4b099d1f7f9b))
* **free:** record caller speed tier and show observed speed per tier on /admin/providers (ENG-914) ([#975](https://github.com/directionally-local/installer/issues/975)) ([0870f08](https://github.com/directionally-local/installer/commit/0870f0848bb734f3a8d5801967a72e260d4173e4))
* **free:** record per-attempt request timings and expose them on /admin/requests (ENG-862) ([#973](https://github.com/directionally-local/installer/issues/973)) ([02d9a91](https://github.com/directionally-local/installer/commit/02d9a9138bb4ce9523c8fb97008499fe5249e462))
* **free:** split customer supplier cost by paid and group by account (ENG-859) ([#966](https://github.com/directionally-local/installer/issues/966)) ([3681926](https://github.com/directionally-local/installer/commit/368192678bb65e89de84be2983f8021b1ca7b7de))
* **free:** staging config seed, 1-token plan-model smoke, staging admin token (ENG-802) ([#943](https://github.com/directionally-local/installer/issues/943)) ([adc9514](https://github.com/directionally-local/installer/commit/adc95147914ddcbb9228c1f9d69e6d32eaf34f10))
* **free:** staging-only sign-in email capture inbox for CLI login exercise (ENG-908) ([#972](https://github.com/directionally-local/installer/issues/972)) ([165feed](https://github.com/directionally-local/installer/commit/165feed50b59c7a381d2e7df6d3cb3d61436cef9))
* **free:** tiered minimum-speed routing for Standard DeepSeek (ENG-904) ([#968](https://github.com/directionally-local/installer/issues/968)) ([bcafab4](https://github.com/directionally-local/installer/commit/bcafab4b02d0ce8dc72797710f94eea3974be94c))
* **smoke:** probe every plan model id on OpenAI and Anthropic routes + 15-min prod watch (ENG-828) ([#977](https://github.com/directionally-local/installer/issues/977)) ([c8bfceb](https://github.com/directionally-local/installer/commit/c8bfcebef5ce3863aaa753fe86c569cefbbb3352))


### Bug Fixes

* **cli:** recover dl sign-in before agent launches (ENG-848) ([#964](https://github.com/directionally-local/installer/issues/964)) ([2b6919c](https://github.com/directionally-local/installer/commit/2b6919c064e3fb01013cc73fb177796ce0bc9b2b))
* **deps:** install Autopilot 3.40.2 ([#961](https://github.com/directionally-local/installer/issues/961)) ([fa8f59f](https://github.com/directionally-local/installer/commit/fa8f59f13b044595ec685b448523349467ff466b))
* **free:** let the promo offer run with no end date (ENG-857) ([#965](https://github.com/directionally-local/installer/issues/965)) ([7742ca1](https://github.com/directionally-local/installer/commit/7742ca131b5f0c53518a51efa2e40590eb3fef7d))
* **free:** measure Ultra Fast in recurring probes (ENG-920) ([#974](https://github.com/directionally-local/installer/issues/974)) ([6170112](https://github.com/directionally-local/installer/commit/61701125fa5a831124292eb48f07725892e4faf0))
* **free:** merge 1017→1214 rows instead of renaming, never throw from the DO migration (ENG-807) ([#945](https://github.com/directionally-local/installer/issues/945)) ([4a96c29](https://github.com/directionally-local/installer/commit/4a96c29d721a2a88caa15253284e65b4398f7747))
* **free:** no credit-exhausted alert for a provider switched off with credit 0 (ENG-834) ([#962](https://github.com/directionally-local/installer/issues/962)) ([5e36d56](https://github.com/directionally-local/installer/commit/5e36d566ac283fa56a866a2931eb1e6b6341c10e))
* **free:** preserve 90s provider first-byte timeouts ([#960](https://github.com/directionally-local/installer/issues/960)) ([22f5962](https://github.com/directionally-local/installer/commit/22f596242a6a8c3f76c38ba91217cab16ea53f68))
* **free:** preserve referral codes on Free device sign-in ([#950](https://github.com/directionally-local/installer/issues/950)) ([53a7863](https://github.com/directionally-local/installer/commit/53a786349a026242c83f2cbbcc26e088e4a70dc4))
* **free:** report model availability and provider budget alerts (ENG-821) ([#959](https://github.com/directionally-local/installer/issues/959)) ([fed28cc](https://github.com/directionally-local/installer/commit/fed28cc70a54f82a1a20300958ce39b22b9dd8f8))
* **free:** route staging /admin and /web to the staging Worker (ENG-802) ([#947](https://github.com/directionally-local/installer/issues/947)) ([727a757](https://github.com/directionally-local/installer/commit/727a757e50b37d1b47e787024a8be4e6c9f9acdf))
* **free:** route the abuse reviewer through the live DeepSeek providers, retry once, alert when down (ENG-806) ([#942](https://github.com/directionally-local/installer/issues/942)) ([430ccb4](https://github.com/directionally-local/installer/commit/430ccb469e815ccbc0881e6a65bc1ccc346b50aa))
* **free:** route-aware last-upstream guard (ENG-880) ([#967](https://github.com/directionally-local/installer/issues/967)) ([2c56698](https://github.com/directionally-local/installer/commit/2c5669864e09f6f78f9a7734ebba26e7dca70ca5))
* **free:** smoke reads the Fast plan from /v1/usage, not /v1/me (ENG-802) ([#948](https://github.com/directionally-local/installer/issues/948)) ([af78a64](https://github.com/directionally-local/installer/commit/af78a64c2a246b5440e0c48c7870301f9b5caa5b))
* **free:** staging checkout skip only until SMOKE_STRIPE_TEST_KEY is set (ENG-802) ([#944](https://github.com/directionally-local/installer/issues/944)) ([45c14b4](https://github.com/directionally-local/installer/commit/45c14b45c5037b0d0dc7e1ac7f7ea4245fd4376e))
* **free:** staging smoke uses a unique CLI device name and revokes the issued key (ENG-908) ([#978](https://github.com/directionally-local/installer/issues/978)) ([3ef0e24](https://github.com/directionally-local/installer/commit/3ef0e2439a3d005d9d4b55b47af1aeb6fb5e6200))
* **free:** unique plus-free exercise emails so runs do not share one staging account (ENG-908) ([#979](https://github.com/directionally-local/installer/issues/979)) ([e03a668](https://github.com/directionally-local/installer/commit/e03a66800c0580a67314910e25abb282e621bc9d))

## [0.92.0](https://github.com/directionally-local/installer/compare/v0.91.0...v0.92.0) (2026-12-19)


### Features

* **free:** account email hashes admin query for outbound exclusion list (ENG-769) ([#933](https://github.com/directionally-local/installer/issues/933)) ([c2b14e7](https://github.com/directionally-local/installer/commit/c2b14e7fd955403e2251940614b4a246f4125cb9))
* **free:** multiple paid subscriptions on one account — summed allowances, second-plan checkout and claim (ENG-753) ([#925](https://github.com/directionally-local/installer/issues/925)) ([227edef](https://github.com/directionally-local/installer/commit/227edef00944227008a9ef385bde6c1d582345b6))
* **free:** name omp and MiniMax Code; show the X-Title behind library User-Agents (ENG-477) ([#924](https://github.com/directionally-local/installer/issues/924)) ([df21b2a](https://github.com/directionally-local/installer/commit/df21b2a7675f5bf2e85816de2c14bf8d32eaa1c7))
* **free:** name plain Pi and DeepSeek Harness in tool tracking (ENG-477) ([#930](https://github.com/directionally-local/installer/issues/930)) ([cb29df8](https://github.com/directionally-local/installer/commit/cb29df8c178baf6c4196f2ed56a9615d507d7758))
* **free:** per-arm experiment outcomes for A1 and R1 (ENG-771) ([#928](https://github.com/directionally-local/installer/issues/928)) ([c28b5b3](https://github.com/directionally-local/installer/commit/c28b5b3618d47769d7515414299621124935beb6))
* **free:** performance-based provider routing behind a flag (ENG-781) ([#934](https://github.com/directionally-local/installer/issues/934)) ([7bf29d6](https://github.com/directionally-local/installer/commit/7bf29d632d0f7a8613ce3c3042860798b2358a3e))
* **free:** record library/SDK clients under their own name in agent tracking (ENG-788) ([#937](https://github.com/directionally-local/installer/issues/937)) ([d86dcb7](https://github.com/directionally-local/installer/commit/d86dcb75e6f617c74866f65b74a8747b4b7aa477))
* **free:** sign-up route × first-touch source per week in metrics (ENG-721) ([#927](https://github.com/directionally-local/installer/issues/927)) ([b97e8b7](https://github.com/directionally-local/installer/commit/b97e8b737d426d045394294a9d846823fa6a8c07))
* **free:** speed-exposure admin query for per-account DeepSeek provider mix and latency (ENG-774) ([#926](https://github.com/directionally-local/installer/issues/926)) ([961369e](https://github.com/directionally-local/installer/commit/961369e26b9bbdf305dac8bfcb76c674c747cfc9))
* **tools:** DeepSeek V4.1 Flash provider speed benchmark harness (ENG-782) ([#935](https://github.com/directionally-local/installer/issues/935)) ([00bf038](https://github.com/directionally-local/installer/commit/00bf038f2ded0e4a42e748fbf125dacfa6e0d848))


### Bug Fixes

* **deps:** install Autopilot 3.40.1 ([#929](https://github.com/directionally-local/installer/issues/929)) ([d12eede](https://github.com/directionally-local/installer/commit/d12eedebbc2bb010527dcd06487ba458277599c3))
* **free:** exclude internal accounts from experiment outcome cohorts (ENG-771) ([#932](https://github.com/directionally-local/installer/issues/932)) ([5ac2675](https://github.com/directionally-local/installer/commit/5ac26753a19baa3bfdc7ded75a32b9d862ceeba6))
* **free:** Open Relay DeepSeek credit prices to the live Sync rate (ENG-770) ([#922](https://github.com/directionally-local/installer/issues/922)) ([be480ea](https://github.com/directionally-local/installer/commit/be480ea6a2f500b4edc9a284340e842a2be5397f))
* **free:** read Fireworks real balance for low-balance alert (ENG-767) ([#921](https://github.com/directionally-local/installer/issues/921)) ([5d52d21](https://github.com/directionally-local/installer/commit/5d52d212127dd95eb0c6cda4cf095c63c8010778))
* **free:** split account-email-hashes queries for DO SQLite compound-SELECT limit (ENG-769) ([#936](https://github.com/directionally-local/installer/issues/936)) ([1af97be](https://github.com/directionally-local/installer/commit/1af97bef52eb68e1f83bf28e5342ca91b5327fec))
* **free:** status uptime probes for reasoning models; probe Ultra Fast on Fireworks (ENG-766) ([#931](https://github.com/directionally-local/installer/issues/931)) ([d2bcf61](https://github.com/directionally-local/installer/commit/d2bcf6162242b27237c5eecebed8f8a55ee35a56))

## [0.91.0](https://github.com/directionally-local/installer/compare/v0.90.0...v0.91.0) (2026-12-18)


### Features

* **dl:** dl pi hook install|remove — continue in dl when Pi's provider hits its limit (ENG-749) ([#915](https://github.com/directionally-local/installer/issues/915)) ([631d913](https://github.com/directionally-local/installer/commit/631d913d9508c63edfaa881a9f5f2b74cdd7a57a))
* **dl:** note-only limit handoffs for Codex, Grok, Cursor and Cline (ENG-749) ([#917](https://github.com/directionally-local/installer/issues/917)) ([99b49fb](https://github.com/directionally-local/installer/commit/99b49fbcdead24c98b58ad30f5f9740107a217ed))
* **free:** CI deploy workflow with secret preflight and prod rollback (ENG-405) ([#912](https://github.com/directionally-local/installer/issues/912)) ([7b2f1fb](https://github.com/directionally-local/installer/commit/7b2f1fb2f28221a882dd9ec0b7224a2f9e19e798))
* **free:** show the email calendar link in broadcast dry run and confirm panel (ENG-763) ([#920](https://github.com/directionally-local/installer/issues/920)) ([4d70cd6](https://github.com/directionally-local/installer/commit/4d70cd6337f1001344c30115822f54680a4f5ff7))
* **free:** Ultra Fast and Standard at once — two DeepSeek entries and kept plans on a Fast↔Standard switch (ENG-751) ([#904](https://github.com/directionally-local/installer/issues/904)) ([410ba1c](https://github.com/directionally-local/installer/commit/410ba1cc8de46e6ad458ffba56fbf39b5ec6eda6))
* **free:** waiveCap on POST /admin/emails/broadcast for one-off security emails (ENG-762) ([#919](https://github.com/directionally-local/installer/issues/919)) ([8e1a375](https://github.com/directionally-local/installer/commit/8e1a37526c66803d704c74e338ae98e8b05eae7a))


### Bug Fixes

* **deps:** install Autopilot 3.40.0 ([#914](https://github.com/directionally-local/installer/issues/914)) ([efe7fa0](https://github.com/directionally-local/installer/commit/efe7fa086539276fe97f55b632b5c083aad2e6ba))
* **dl:** require Node 26.15.1 for CVE-2026-143945 in the Node advisory (ENG-760) ([#913](https://github.com/directionally-local/installer/issues/913)) ([9deab68](https://github.com/directionally-local/installer/commit/9deab686c0c358e8576d8b99ef38da07d453f334))
* **free:** cost-guard refusal names the real-token cap and carries the top-up offer (ENG-512) ([#873](https://github.com/directionally-local/installer/issues/873)) ([b168c32](https://github.com/directionally-local/installer/commit/b168c32900e1f7573de75610017d1a144a947afd))
* **free:** remove Liquid Inference from routing (ENG-302) ([#911](https://github.com/directionally-local/installer/issues/911)) ([bbed5d0](https://github.com/directionally-local/installer/commit/bbed5d08ccab4ea58a1db31d633c6420b386ba0c))
* **free:** smoke suite expects the ENG-751 Ultra Fast model id on Fast plans (ENG-765) ([#918](https://github.com/directionally-local/installer/issues/918)) ([c482c12](https://github.com/directionally-local/installer/commit/c482c12b806b792efdbe1e6fae639128cb246ed5))

## [0.90.0](https://github.com/directionally-local/installer/compare/v0.89.0...v0.90.0) (2026-12-18)


### Features

* **free:** named read-only cross-account queries for agents (ENG-727) ([#899](https://github.com/directionally-local/installer/issues/899)) ([947b027](https://github.com/directionally-local/installer/commit/947b027f676a1c907db8753d3f345462578da578))
* **free:** Retention tab: DAU/WAU/MAU graph and weekly cohort retention (ENG-738, ENG-746) ([#893](https://github.com/directionally-local/installer/issues/893)) ([d61afde](https://github.com/directionally-local/installer/commit/d61afdec7d24d2ffa88f3aad10b8148d86fc9cb1))
* **free:** self-service sign out everywhere and revoke all keys (ENG-713) ([#909](https://github.com/directionally-local/installer/issues/909)) ([3eef419](https://github.com/directionally-local/installer/commit/3eef419b8132438778311e3ebd9df449e8b11e6b))
* **free:** Token burn and Cache tabs with durable burn_daily rollup (ENG-739) ([#895](https://github.com/directionally-local/installer/issues/895)) ([e020e56](https://github.com/directionally-local/installer/commit/e020e56f2bbc4b45a428d909bb6b5fc5b160e86d))
* **opencode:** dl opencode hook install/remove — continue on dl when OpenCode's provider hits its limit (ENG-733) ([#896](https://github.com/directionally-local/installer/issues/896)) ([51dc0f6](https://github.com/directionally-local/installer/commit/51dc0f696feed054e9f30615bce4f4747923282b))
* **opencode:** run-only limit-switch plugin for dl opencode; skip existing dl provider; uninstall plan checks plugin marker (ENG-744) ([#898](https://github.com/directionally-local/installer/issues/898)) ([2e78edf](https://github.com/directionally-local/installer/commit/2e78edf5c301621ba6863292741992a9858dcea0))
* **smoke:** read-only dl.new smoke suite for staging and prod (ENG-405) ([#900](https://github.com/directionally-local/installer/issues/900)) ([ad92163](https://github.com/directionally-local/installer/commit/ad921635bbdbcb909fc64de1e98f2d687fc0e970))
* **stats:** serve the stats feed from api.dl.new/stats.json (ENG-406) ([#902](https://github.com/directionally-local/installer/issues/902)) ([21fcc70](https://github.com/directionally-local/installer/commit/21fcc709d2deaa4c2c2ae3a8e686bfd29e179e4d))


### Bug Fixes

* **free:** derive /v1/providers from live routing config (ENG-754) ([#903](https://github.com/directionally-local/installer/issues/903)) ([026128c](https://github.com/directionally-local/installer/commit/026128cfb2bbab145cb7eab03f887d2a35974eed))
* **free:** ENG-739 review fixes — repeat-settle guard, seg-3 contrast, burn_daily is_admin ([#901](https://github.com/directionally-local/installer/issues/901)) ([bad982d](https://github.com/directionally-local/installer/commit/bad982d5034623c6215b0a77768e1c33a0df48e1))
* **free:** exempt Cloudflare WARP egress from the try-key datacenter check (ENG-725) ([#907](https://github.com/directionally-local/installer/issues/907)) ([a22a859](https://github.com/directionally-local/installer/commit/a22a859a65ddf56285885c0557de3afb6b007aaf))
* **free:** name more coding agents and label unknown tool clients (ENG-477) ([#908](https://github.com/directionally-local/installer/issues/908)) ([4e2a405](https://github.com/directionally-local/installer/commit/4e2a405cc6b56856784391d3a39c293a1910995e))
* **free:** plan-change alert direction by list price; sync subscription metadata plan (ENG-747) ([#897](https://github.com/directionally-local/installer/issues/897)) ([454f9f1](https://github.com/directionally-local/installer/commit/454f9f1774d88d0d2f2af0ef8fed75a52fa1d533))
* **free:** rename user-facing "seats" error strings to "teams" (ENG-757) ([#905](https://github.com/directionally-local/installer/issues/905)) ([9315d5d](https://github.com/directionally-local/installer/commit/9315d5df41732876ed68d87bf7a0af188eb038e5))

## [0.89.0](https://github.com/directionally-local/installer/compare/v0.88.0...v0.89.0) (2026-12-17)


### Features

* **free:** admin console on admin.directionallylocal.com, keep free host (ENG-736) ([#888](https://github.com/directionally-local/installer/issues/888)) ([470a41e](https://github.com/directionally-local/installer/commit/470a41eda50ae4669fa85539b8f14d3ec885c0ba))
* **free:** full grant history on GET /admin/people/:id/plan (ENG-726) ([#887](https://github.com/directionally-local/installer/issues/887)) ([4605a6f](https://github.com/directionally-local/installer/commit/4605a6f923b4947b21a9ba33c0ebe62bdf699612))
* **free:** live business dashboard at GET /live (ENG-720) ([#883](https://github.com/directionally-local/installer/issues/883)) ([a5bb128](https://github.com/directionally-local/installer/commit/a5bb1285ac125fd3ebc78c3eb40dc49c0af76c91))
* **free:** live dashboard v2 tabs, date range and sign-up growth chart (ENG-737) ([#890](https://github.com/directionally-local/installer/issues/890)) ([88b0075](https://github.com/directionally-local/installer/commit/88b0075eb6d4dfe1dc378de9d403b37660429bb8))
* **free:** referral page joined friends, credit earned and reward terms (ENG-172) ([#879](https://github.com/directionally-local/installer/issues/879)) ([0022467](https://github.com/directionally-local/installer/commit/00224674b0d3a10ea46f84fb729d2bc88b449a66))
* **free:** seats: quantity-N stacked memberships on one subscription (ENG-745) ([#892](https://github.com/directionally-local/installer/issues/892)) ([0b96fe7](https://github.com/directionally-local/installer/commit/0b96fe7bdfd1296192eb808a60ee093017519ce3))
* **free:** try-key windowed funnel and refusal counts for the daily report (ENG-723) ([#880](https://github.com/directionally-local/installer/issues/880)) ([6d8630a](https://github.com/directionally-local/installer/commit/6d8630a2403f780b31dc574a0e3aa69f3996b375))


### Bug Fixes

* **codex:** pass --no-daemon so dl codex doesn't warn about the shared background server (ENG-714) ([#882](https://github.com/directionally-local/installer/issues/882)) ([2572ff2](https://github.com/directionally-local/installer/commit/2572ff22bcb8e236ed1d9e41163b4e1254699760))
* **free:** drop checkpoint date from DeepSeek display name (ENG-743) ([#891](https://github.com/directionally-local/installer/issues/891)) ([933cff2](https://github.com/directionally-local/installer/commit/933cff2ba94f3be630c07036b13a39073f3df425))
* **free:** readable grant notice count and cheap pending-grant flag (ENG-719) ([#886](https://github.com/directionally-local/installer/issues/886)) ([d011129](https://github.com/directionally-local/installer/commit/d011129f8d9526689da1fe5272508573ddd4e1b6))
* **free:** real-token grant rows in dl usage and one-time in-tool grant notice (ENG-719) ([#884](https://github.com/directionally-local/installer/issues/884)) ([70dcd25](https://github.com/directionally-local/installer/commit/70dcd251f28e714099744f67b1ac556245939547))
* **free:** refuse Tor traffic on the try-key issue endpoint (ENG-706) ([#885](https://github.com/directionally-local/installer/issues/885)) ([e6d9f5e](https://github.com/directionally-local/installer/commit/e6d9f5e04befb0d8db427895ba604d7d7765a099))

## [0.88.0](https://github.com/directionally-local/installer/compare/v0.87.0...v0.88.0) (2026-12-16)


### Features

* dl invite command (CLI) and invite_shown surfaces for dl invite and /invite (ENG-699) ([#874](https://github.com/directionally-local/installer/issues/874)) ([9666898](https://github.com/directionally-local/installer/commit/9666898b9b5b031a5318022a9a1615cb6b6740d8))
* **dl:** try dl with no sign-in via an unclaimed try key (ENG-706) ([#861](https://github.com/directionally-local/installer/issues/861)) ([5fd8b38](https://github.com/directionally-local/installer/commit/5fd8b38fe5050e808bbaf27ba5bddbda79eedf43))
* **free:** a per-plan mode for the real-token guard (ENG-631) ([#833](https://github.com/directionally-local/installer/issues/833)) ([17fb9e0](https://github.com/directionally-local/installer/commit/17fb9e06cec1b394ca48f61c470446ed89481634))
* **free:** admin email stats endpoint for unsubscribes and volume (ENG-703) ([#878](https://github.com/directionally-local/installer/issues/878)) ([7a2c40b](https://github.com/directionally-local/installer/commit/7a2c40b88b9266ed248e57daabacb6e6485cee36))
* **free:** cursor pagination on GET /admin/requests (ENG-679) ([#853](https://github.com/directionally-local/installer/issues/853)) ([14baf8f](https://github.com/directionally-local/installer/commit/14baf8f493a50e1fc28b734f4961434c78b897ee))
* **free:** free_tip at 80% for low-cache Free accounts, guide-first, in Sina's shape (ENG-666) ([#835](https://github.com/directionally-local/installer/issues/835)) ([108d8f6](https://github.com/directionally-local/installer/commit/108d8f6a81ff96790b21b7e4a7d845dc7489f18d))
* **free:** Lite top-up pack, $2 per 50M real DeepSeek (ENG-454) ([#813](https://github.com/directionally-local/installer/issues/813)) ([cd222e6](https://github.com/directionally-local/installer/commit/cd222e620c1e05f989517c86dcf6939842dab1cf))
* **free:** low-cache warning fires early on cache share, no holdout (ENG-665) ([#836](https://github.com/directionally-local/installer/issues/836)) ([24c29a2](https://github.com/directionally-local/installer/commit/24c29a2159b7e548ce0d7682c3f40e5ff9aa99db))
* **free:** low-cache warning fires on the last two 10-request windows under 80% cached (ENG-676) ([#844](https://github.com/directionally-local/installer/issues/844)) ([1847688](https://github.com/directionally-local/installer/commit/184768828d5dc214ab5b6fe0aec372246c5eda13))
* **free:** optional 'how did you hear about dl?' answer on the account (ENG-697) ([#867](https://github.com/directionally-local/installer/issues/867)) ([78d772f](https://github.com/directionally-local/installer/commit/78d772ffb5410b710aad5362f3194659ba18cd93))
* **free:** optional html body on POST /admin/emails/broadcast (ENG-700) ([#860](https://github.com/directionally-local/installer/issues/860)) ([8b93224](https://github.com/directionally-local/installer/commit/8b93224a28cd0caf6f1cd28d74f19f32611deb44))
* **free:** owner payment alerts name the customer and their billing country (ENG-671) ([#870](https://github.com/directionally-local/installer/issues/870)) ([e95b3d7](https://github.com/directionally-local/installer/commit/e95b3d72298279f9d5035f510969f16ae3181e2c))
* **free:** paid referrals earn free months (ENG-695) ([#857](https://github.com/directionally-local/installer/issues/857)) ([517e872](https://github.com/directionally-local/installer/commit/517e8723a6ec1ed32c68e7c2044310207cff9856))
* **free:** per-person email frequency cap (ENG-704) ([#865](https://github.com/directionally-local/installer/issues/865)) ([8bbb1a2](https://github.com/directionally-local/installer/commit/8bbb1a20b9620261099e01c02f54f8b8c681bad4))
* **free:** put the referral invite line in 200 chat answers for old clients (ENG-687) ([#850](https://github.com/directionally-local/installer/issues/850)) ([52d26d6](https://github.com/directionally-local/installer/commit/52d26d6f79170ce65d917314843d86075d8170f2))
* **free:** read-only report on how the early low-cache email did (ENG-665) ([#842](https://github.com/directionally-local/installer/issues/842)) ([216cb5e](https://github.com/directionally-local/installer/commit/216cb5e9f911802bf67584a39582a5f30bfaa00e))
* **free:** record the asked model on each request row and return it in /admin/requests (ENG-509, ENG-508) ([#872](https://github.com/directionally-local/installer/issues/872)) ([cb31b0a](https://github.com/directionally-local/installer/commit/cb31b0a9871f8b5601b00ec7b0d3ffca90c09df3))
* **free:** record the plan page's checkout click and redirect in the funnel (ENG-658) ([#825](https://github.com/directionally-local/installer/issues/825)) ([51c8752](https://github.com/directionally-local/installer/commit/51c87526edbb7af3c1b97b19c508ebe95492c5f9))
* **free:** referrals CSV paid counts and weekly cap-hit history (ENG-688) ([#855](https://github.com/directionally-local/installer/issues/855)) ([c97672f](https://github.com/directionally-local/installer/commit/c97672f207d40b0157034108d4ba9e3c458417fc))
* **free:** route a short-prompt share of DeepSeek to Luminal first (ENG-709) ([#877](https://github.com/directionally-local/installer/issues/877)) ([dc2b30b](https://github.com/directionally-local/installer/commit/dc2b30b6befdf81b6d1f09128c5ba5c08050733b))
* **free:** shared email log table, token routes and broadcast writes (ENG-674) ([#845](https://github.com/directionally-local/installer/issues/845)) ([713217f](https://github.com/directionally-local/installer/commit/713217fcad1f3c3246c66223c14c61061bcaae4f))
* **free:** store the upstream's own request id and add failed-request samples to the provider report (ENG-668) ([#843](https://github.com/directionally-local/installer/issues/843)) ([d26c235](https://github.com/directionally-local/installer/commit/d26c2351d1ca28c01a9c6c6c940b12bfb8cbda47))
* **free:** try dl with no sign-in, an unclaimed try key (ENG-706) ([#866](https://github.com/directionally-local/installer/issues/866)) ([13efffe](https://github.com/directionally-local/installer/commit/13efffe86d8b93c800183718de53d7b39b5ce131))
* **free:** welcome and day-0 emails add the caching tip and dl.new/caching link (ENG-685) ([#849](https://github.com/directionally-local/installer/issues/849)) ([2b3d925](https://github.com/directionally-local/installer/commit/2b3d925695cb7b4e1be774ab4c8f1e76bbbf7276))


### Bug Fixes

* **deps:** bump autopilot-ai ([#852](https://github.com/directionally-local/installer/issues/852)) ([9b76239](https://github.com/directionally-local/installer/commit/9b76239d771a7949a30963017d470555315c53d2))
* **free:** a paid Checkout that drops off gets its claim email and its account (ENG-675) ([#847](https://github.com/directionally-local/installer/issues/847)) ([b1fda34](https://github.com/directionally-local/installer/commit/b1fda34e7ebbec191b9a48f7075791571abc7b69))
* **free:** admin paid subscriptions tolerate an unreadable Stripe coupon (ENG-638) ([#871](https://github.com/directionally-local/installer/issues/871)) ([87f53f8](https://github.com/directionally-local/installer/commit/87f53f840012fffd8375abf9c17fecd4f6bcc931))
* **free:** below-mix sentence says the token cost, quiet at the 95.5% label ([#838](https://github.com/directionally-local/installer/issues/838)) ([cef9c0e](https://github.com/directionally-local/installer/commit/cef9c0ef4ab54597136e284ee1ff4d8b2e24e74f))
* **free:** bound the Autoloops empty-completion head wait with a deadline (ENG-378) ([#876](https://github.com/directionally-local/installer/issues/876)) ([36cd025](https://github.com/directionally-local/installer/commit/36cd02570d359840beda8c581f1ad5fabd38ac7d))
* **free:** broadcast html footer inside &lt;/body&gt; and refuse dash entities (ENG-700) ([#864](https://github.com/directionally-local/installer/issues/864)) ([f96a99c](https://github.com/directionally-local/installer/commit/f96a99cb419e833e1de47b96f96593fad0b1c0c7))
* **free:** C1 per-model Free budgets and an active-trial check (ENG-495) ([#812](https://github.com/directionally-local/installer/issues/812)) ([f096b0c](https://github.com/directionally-local/installer/commit/f096b0cb888f4cade282bfb5939a28fc0e3d0134))
* **free:** chunk the backup export so no DO RPC return exceeds 32MiB (ENG-691) ([#856](https://github.com/directionally-local/installer/issues/856)) ([0696074](https://github.com/directionally-local/installer/commit/069607460716ff6285c31b5cc8ef60b453960f7d))
* **free:** cool an upstream down per model after a first-byte timeout (ENG-662) ([#831](https://github.com/directionally-local/installer/issues/831)) ([3aa8c8d](https://github.com/directionally-local/installer/commit/3aa8c8d9de9bf4bf5aa0760e6f2d765d201b3c44))
* **free:** Fireworks 1214 Ultra-fast credit price is 1.20/0.024/4.80 per Mtok, same as 1017 (ENG-686) ([#868](https://github.com/directionally-local/installer/issues/868)) ([1f45745](https://github.com/directionally-local/installer/commit/1f457459fb4e36c2224cf545876e19d8252fa39e))
* **free:** Free plan warn→cap ordering and same-subject email repeats (ENG-702) ([#859](https://github.com/directionally-local/installer/issues/859)) ([629e385](https://github.com/directionally-local/installer/commit/629e38540e50b0f0d9e17b6a6f03d6713a586009))
* **free:** grant plans and top-ups paid by a delayed method (ENG-633) ([#829](https://github.com/directionally-local/installer/issues/829)) ([3fb72c3](https://github.com/directionally-local/installer/commit/3fb72c3f8fd3360bdcff2338f14fa2d35b90f011))
* **free:** include grant and top-up-paid usage in /usage display (ENG-689) ([#854](https://github.com/directionally-local/installer/issues/854)) ([4da34d6](https://github.com/directionally-local/installer/commit/4da34d609d0c50120246306dce31cd9671dcc394))
* **free:** keep a long prompt on its first upstream, bound failover only (ENG-518) ([#830](https://github.com/directionally-local/installer/issues/830)) ([694e357](https://github.com/directionally-local/installer/commit/694e3572be65a98ecc9045085d9354bbd38c2eb9))
* **free:** low-cache Free copy shows the user's own tokens, never a plan figure (ENG-490) ([#822](https://github.com/directionally-local/installer/issues/822)) ([5363b56](https://github.com/directionally-local/installer/commit/5363b56e9e5758e80402d70591ae9198107692e0))
* **free:** never send a prompt past an upstream's window, and bound a request's failover (ENG-518) ([#826](https://github.com/directionally-local/installer/issues/826)) ([be5a4ff](https://github.com/directionally-local/installer/commit/be5a4ff2c94f18ca10c7d36b1bf7d2546aff76e0))
* **free:** pin Checkout to USD with Adaptive Pricing off (ENG-660) ([#828](https://github.com/directionally-local/installer/issues/828)) ([49bb7de](https://github.com/directionally-local/installer/commit/49bb7deafc68448fccd53abb1876641972d14e65))
* **free:** referral free months claim path, trial conversion and no coupon stacking (ENG-695) ([#858](https://github.com/directionally-local/installer/issues/858)) ([fa6ab87](https://github.com/directionally-local/installer/commit/fa6ab8707ea746826ead17a5f1995a4299d24f56))
* **free:** retry try-key carry after a failed claim, exempt home ISPs, drop dead var (ENG-706) ([#869](https://github.com/directionally-local/installer/issues/869)) ([d5feebe](https://github.com/directionally-local/installer/commit/d5feebed0b166e1cfbe31907368b94888f18ad2f))
* **free:** run the low-cache check on the 10-minute tick (ENG-676) ([#848](https://github.com/directionally-local/installer/issues/848)) ([56c11bf](https://github.com/directionally-local/installer/commit/56c11bf9634eab20c7e9ebd7c92c749f7015baa5))
* **free:** serve DeepSeek V4.1 Flash 1214 on Luminal, DeepInfra and Fireworks (ENG-686) ([#863](https://github.com/directionally-local/installer/issues/863)) ([cd9a041](https://github.com/directionally-local/installer/commit/cd9a041dc6e1d0764878e9ccde8b088140c87c66))
* **free:** user-visible error notices only, 15% over 15 minutes, out of #dl-feedback (ENG-571) ([#827](https://github.com/directionally-local/installer/issues/827)) ([4b28420](https://github.com/directionally-local/installer/commit/4b284205aca936c573155e4b89922918047d6973))
* **plans:** a below-mix cache week gets its own numbers, never a bigger plan's figure (ENG-490) ([#834](https://github.com/directionally-local/installer/issues/834)) ([759211a](https://github.com/directionally-local/installer/commit/759211ab0162291c26e4660e662011a2bf749ca1))
* **repo:** stop tracking the symlinked services/free/node_modules ([#832](https://github.com/directionally-local/installer/issues/832)) ([49a509f](https://github.com/directionally-local/installer/commit/49a509fd07d3366175933b0f71a80a9fd6563c9a))

## [0.87.0](https://github.com/directionally-local/installer/compare/v0.86.0...v0.87.0) (2026-12-15)


### Features

* **free:** campaign readout by first and last touch (ENG-609) ([#805](https://github.com/directionally-local/installer/issues/805)) ([4fec23b](https://github.com/directionally-local/installer/commit/4fec23b128c84dcce056ad4888f4e92925d8696e))
* **free:** low-cache warning email, a 50/50 holdout, dark behind a flag (ENG-495) ([#809](https://github.com/directionally-local/installer/issues/809)) ([aa00d2f](https://github.com/directionally-local/installer/commit/aa00d2f5f04c726bef7875ca012e8b2875dd9a2f))


### Bug Fixes

* **cli:** the first-run self-test shows the service's refusal, not a connection hint (ENG-481) ([#811](https://github.com/directionally-local/installer/issues/811)) ([9a32113](https://github.com/directionally-local/installer/commit/9a321132dc4ace02292d8e7896ed8c0f9859f84d))
* **deps:** install Autopilot 3.38.1 ([#798](https://github.com/directionally-local/installer/issues/798)) ([f3df2eb](https://github.com/directionally-local/installer/commit/f3df2ebc3ae7d2764d279a04900e1718abd335d7))
* **free:** a cancelled subscription stops at its period end, with no grace (ENG-470) ([#818](https://github.com/directionally-local/installer/issues/818)) ([8b0db19](https://github.com/directionally-local/installer/commit/8b0db197be7a656cd78b276e189cd9cbc9ddbf04))
* **free:** a family cap of zero blocks top-up and credit in reserve() (ENG-52) ([#810](https://github.com/directionally-local/installer/issues/810)) ([0c2aa92](https://github.com/directionally-local/installer/commit/0c2aa92f15ed363184f72a774a4ffd695698c02f))
* **free:** a top-up pack serves to its expiry after the plan ends (ENG-651) ([#821](https://github.com/directionally-local/installer/issues/821)) ([7077bab](https://github.com/directionally-local/installer/commit/7077babf9626db3b2f64315588e9e02251873321))
* **free:** keep the portability check passing on main (comment wording) ([#814](https://github.com/directionally-local/installer/issues/814)) ([e8db96c](https://github.com/directionally-local/installer/commit/e8db96cd1bc1357da5666fdd5cdec7f64e1bd7a4))
* **free:** no launch coupon on a trial switched to Lite or Fast (ENG-581) ([#819](https://github.com/directionally-local/installer/issues/819)) ([a8f61d1](https://github.com/directionally-local/installer/commit/a8f61d11028811674651e7150860b3cacf9c9c66))
* **free:** no second moderation email for an already-blocked account (ENG-628) ([#807](https://github.com/directionally-local/installer/issues/807)) ([bfcf774](https://github.com/directionally-local/installer/commit/bfcf77489869e6cba78fd7e3e418430805a06c49))
* **free:** write a Checkout's touches only after the claim lands (ENG-607) ([#820](https://github.com/directionally-local/installer/issues/820)) ([a1896b8](https://github.com/directionally-local/installer/commit/a1896b87f26988bd8c329580fc46c694ca9c06ab))

## [0.86.0](https://github.com/directionally-local/installer/compare/v0.85.0...v0.86.0) (2026-12-14)


### Features

* **free:** Lite plan — $3/mo, 25M real DeepSeek/week, DeepSeek only (ENG-454) ([#793](https://github.com/directionally-local/installer/issues/793)) ([445f354](https://github.com/directionally-local/installer/commit/445f35494775bddc138e4d20b8d152fa3d52cf9a))
* **free:** store first and last touch on every sign-up route (ENG-607) ([#804](https://github.com/directionally-local/installer/issues/804)) ([86864f0](https://github.com/directionally-local/installer/commit/86864f0745540a58797e19425d66cb0ede762303))


### Bug Fixes

* **free:** one strict setting per request, strip schema regex keywords, drop empty assistant messages (ENG-623) ([#801](https://github.com/directionally-local/installer/issues/801)) ([3292629](https://github.com/directionally-local/installer/commit/32926296d218963aaa58ba61aadb74e356166f7b))

## [0.85.0](https://github.com/directionally-local/installer/compare/v0.84.0...v0.85.0) (2026-12-14)


### Features

* **cli:** daily auto-update so a dl release reaches users (ENG-594) ([#782](https://github.com/directionally-local/installer/issues/782)) ([f28bf40](https://github.com/directionally-local/installer/commit/f28bf40f5d099e0b9b509de0c01c23fd0385eb1d))


### Bug Fixes

* **free:** cool down an upstream per model on a 429 (ENG-618) ([#799](https://github.com/directionally-local/installer/issues/799)) ([cb264ee](https://github.com/directionally-local/installer/commit/cb264ee2135ba45038462dad3af19859f11ee643))

## [0.84.0](https://github.com/directionally-local/installer/compare/v0.83.0...v0.84.0) (2026-12-14)


### Features

* **free:** /web/account lists every bonus row with tokens left and expiry (ENG-121) ([#797](https://github.com/directionally-local/installer/issues/797)) ([b5df912](https://github.com/directionally-local/installer/commit/b5df9123165a7b315d72d567a5581fe7d7da5970))
* **free:** ENG-514 copy — uncapped, pack-refusal and guard-hit lines ([#792](https://github.com/directionally-local/installer/issues/792)) ([f082271](https://github.com/directionally-local/installer/commit/f0822714df3489ddbb5ae2e9c0a27f03b9d75592))
* **free:** ENG-514 slice 2 — provider-attempt ledger, $400 stop-loss, ENG-567 fixes ([#786](https://github.com/directionally-local/installer/issues/786)) ([e31a512](https://github.com/directionally-local/installer/commit/e31a512e22f887a0772add1c3c7beea7343c3f2b))
* **free:** Fireworks as Hy4 Flash's second upstream, with a low-balance alert (ENG-604) ([#791](https://github.com/directionally-local/installer/issues/791)) ([066d9c6](https://github.com/directionally-local/installer/commit/066d9c6cb689022b563b454fb61d3f659be7a9bb))
* **free:** provider refusals counted by reason, status and account (ENG-615) ([#796](https://github.com/directionally-local/installer/issues/796)) ([0dee78f](https://github.com/directionally-local/installer/commit/0dee78f3fe9b359ec7083b73180e0d3ef479ca2e))
* **free:** read the uncapped state on /usage and /account, no pack while the ENG-514 test holds ([#783](https://github.com/directionally-local/installer/issues/783)) ([0572d4e](https://github.com/directionally-local/installer/commit/0572d4ec87d71c4d03affcc3b80f11bc1b289a39))
* **services:** admin-only Durable Object export endpoint for the nightly backup (ENG-574) ([#776](https://github.com/directionally-local/installer/issues/776)) ([dee784d](https://github.com/directionally-local/installer/commit/dee784d8ddf107a803ef588a85f78cab61405f5e))


### Bug Fixes

* **free:** keep raw telemetry out of the Directory export, one table per call (ENG-603) ([#788](https://github.com/directionally-local/installer/issues/788)) ([01a61cc](https://github.com/directionally-local/installer/commit/01a61cc381d6ac9b76205f7419601b2834597c08))
* **free:** never pause a model's last upstream, nor every upstream at once (ENG-588) ([#784](https://github.com/directionally-local/installer/issues/784)) ([5a3c57c](https://github.com/directionally-local/installer/commit/5a3c57ca2970f1e2415c0fd2f2f7d8e1576daa47))
* **free:** the ENG-514 admin report's day rows use a non-reserved SQL alias (ENG-514) ([#787](https://github.com/directionally-local/installer/issues/787)) ([8492294](https://github.com/directionally-local/installer/commit/84922944a22b760f25cf3ed40c77448a1ef075bb))

## [0.83.0](https://github.com/directionally-local/installer/compare/v0.82.0...v0.83.0) (2026-12-13)


### Features

* **free:** founder follow-up email on paid-plan cancellation (cancel_why) ([#777](https://github.com/directionally-local/installer/issues/777)) ([7cf49d1](https://github.com/directionally-local/installer/commit/7cf49d198bd838d8d85b89ce91dfad2404fe23ab))
* send dl version on session.start and add the weekly dl version share (ENG-594) ([#781](https://github.com/directionally-local/installer/issues/781)) ([20c24d3](https://github.com/directionally-local/installer/commit/20c24d3913ca80ddbbdad8c848c986cc14941af4))


### Bug Fixes

* **deps:** bump autopilot-ai ([#773](https://github.com/directionally-local/installer/issues/773)) ([422f195](https://github.com/directionally-local/installer/commit/422f195341b4ada38d369baa5262f86bc210d47e))
* **free:** backfill: a scheduled cancellation counts as cancelling, not renewing ([#779](https://github.com/directionally-local/installer/issues/779)) ([20771c9](https://github.com/directionally-local/installer/commit/20771c99836decdf5f93a45f6772331c4b0c7807))
* **free:** read a scheduled cancellation from cancel_at (ENG-590) ([#780](https://github.com/directionally-local/installer/issues/780)) ([8ceef43](https://github.com/directionally-local/installer/commit/8ceef43ec4f49e75d1debe9db81778d530b3fb7f))

## [0.82.0](https://github.com/directionally-local/installer/compare/v0.81.0...v0.82.0) (2026-12-11)


### Features

* **free:** flag an existing account internal, and keep internal accounts out of the funnel (ENG-566) ([#768](https://github.com/directionally-local/installer/issues/768)) ([9c2d16e](https://github.com/directionally-local/installer/commit/9c2d16ead7ffdccc580b4955884a409317ec8b6f))
* **free:** Plus/Max no-DeepSeek-cap test, dark behind a flag (ENG-514) ([#769](https://github.com/directionally-local/installer/issues/769)) ([273a801](https://github.com/directionally-local/installer/commit/273a801c501791845530b2a694d5e74b82df594c))
* **free:** refunds post one #growth line, marked not revenue (ENG-560) ([#766](https://github.com/directionally-local/installer/issues/766)) ([7bbe2f8](https://github.com/directionally-local/installer/commit/7bbe2f8a3688d33fd847c5208fdc3545acdcfaa5))

## [0.81.0](https://github.com/directionally-local/installer/compare/v0.80.0...v0.81.0) (2026-12-11)


### Features

* **free:** money alerts never go silent — tag Valerie and prove the owner-alert path (ENG-485) ([#763](https://github.com/directionally-local/installer/issues/763)) ([20d2f7a](https://github.com/directionally-local/installer/commit/20d2f7a2409630c2138a3caa2ad7bb30af99ea74))
* **free:** serve GET /anthropic/v1/models for Anthropic clients (ENG-474) ([#739](https://github.com/directionally-local/installer/issues/739)) ([1334149](https://github.com/directionally-local/installer/commit/1334149b45cff00b9a038c53d6464200b5ab5e03))
* **free:** show the invite link in the CLI once a week and on /usage (ENG-479) ([#762](https://github.com/directionally-local/installer/issues/762)) ([3dda2c8](https://github.com/directionally-local/installer/commit/3dda2c825c2e28efc7fed146774ba439ff8d6dec))


### Bug Fixes

* **uninstall:** undo dl's T3, grok and setup-remote changes (ENG-270) ([#620](https://github.com/directionally-local/installer/issues/620)) ([a2a5077](https://github.com/directionally-local/installer/commit/a2a5077cbc83cee77c6d1c4a74c25478434b96b4))

## [0.80.0](https://github.com/directionally-local/installer/compare/v0.79.0...v0.80.0) (2026-12-11)


### Features

* **free:** +30 min no-first-request nudge email, 50/50 holdout (A1) ([#740](https://github.com/directionally-local/installer/issues/740)) ([4eb3191](https://github.com/directionally-local/installer/commit/4eb31914ab44b89ca41f733e89fc0dabb5d9261f))
* **free:** per-account plan, weekly real tokens and cap hit for the feed (ENG-477) ([#746](https://github.com/directionally-local/installer/issues/746)) ([602dad1](https://github.com/directionally-local/installer/commit/602dad1f38b3cff8c640947fb7f974dfad97b2e8))


### Bug Fixes

* **free:** a first-touch source for sign-ups with no utm tags (ENG-477) ([#747](https://github.com/directionally-local/installer/issues/747)) ([a8fbe08](https://github.com/directionally-local/installer/commit/a8fbe08e1a2f6ad18eb3e0e5d68cfe9dcdf2b8fc))
* **free:** a referral code matching the account's own stored login is self (ENG-477) ([#748](https://github.com/directionally-local/installer/issues/748)) ([826f80d](https://github.com/directionally-local/installer/commit/826f80ddc95903fc55b4a4826aae444bbc8533f2))
* **free:** a token grant raises a Free winner spend cap so a prize is spendable (ENG-546) ([#759](https://github.com/directionally-local/installer/issues/759)) ([6c9d3a5](https://github.com/directionally-local/installer/commit/6c9d3a513344f0fa2517f3bae981e8441c25fb21))
* **free:** assign R1 only from a client that shows the line, and report trials and the shared budget (ENG-478) ([#754](https://github.com/directionally-local/installer/issues/754)) ([c118be0](https://github.com/directionally-local/installer/commit/c118be0d671bd40bbced21e5d2557038f2d44df4))
* **free:** bind internalAmong as one JSON parameter so admin metrics fits the 100-variable limit (ENG-478) ([#752](https://github.com/directionally-local/installer/issues/752)) ([18c0ae9](https://github.com/directionally-local/installer/commit/18c0ae90bfaf3b463432cbb037efe6e3ce65b4a3))
* **free:** device sign-in works in in-app browsers that send no origin information (ENG-555) ([#761](https://github.com/directionally-local/installer/issues/761)) ([7782bff](https://github.com/directionally-local/installer/commit/7782bff8244af11a565cad3208450ff3f284cb4d))
* **free:** name old Autopilot, ZCode and claude/ requests, and stop folding real agents into other (ENG-477) ([#749](https://github.com/directionally-local/installer/issues/749)) ([ef1812f](https://github.com/directionally-local/installer/commit/ef1812fa186d403c8fc4cc7ffa1f933027694f3d))
* **free:** quote the install.ps1 link on the nudge's irm line so a bare & doesn't break the paste (ENG-343) ([#753](https://github.com/directionally-local/installer/issues/753)) ([6e36570](https://github.com/directionally-local/installer/commit/6e365702e39b64c50daf2550d13c5d95b8bf4249))
* **free:** stop blocked accounts poisoning the creation-batch gate, and make the refusal reason readable (ENG-561) ([#764](https://github.com/directionally-local/installer/issues/764)) ([5540414](https://github.com/directionally-local/installer/commit/5540414551a6deeda6b56f447a2a6bd9a35d9061))
* **free:** the sign-in confirm page may post to GitHub (form-action), so terminal sign-in works again ([#760](https://github.com/directionally-local/installer/issues/760)) ([3ba3f12](https://github.com/directionally-local/installer/commit/3ba3f125a03b654d6609484c25b1a628657d3072))
* **laptop:** set autoupdate/telemetry flags directly instead of CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC (ENG-528) ([#758](https://github.com/directionally-local/installer/issues/758)) ([a09ecfd](https://github.com/directionally-local/installer/commit/a09ecfd3d20c2d82c884aaad21178d1fa4f34749))

## [0.79.0](https://github.com/directionally-local/installer/compare/v0.78.0...v0.79.0) (2026-12-10)


### Features

* **cli:** show the real-token weekly meter in experiment R1 (ENG-478) ([#742](https://github.com/directionally-local/installer/issues/742)) ([5c1fe39](https://github.com/directionally-local/installer/commit/5c1fe39f9a9b465cce87b2164043da665bb5269e))
* **free:** admin referrals per week and recent rows for hand checks (ENG-477) ([#745](https://github.com/directionally-local/installer/issues/745)) ([0281157](https://github.com/directionally-local/installer/commit/0281157704fe9eadeda22672267046085db4ec54))


### Bug Fixes

* **free:** keep the sign-up link's campaign on a Free web sign-up (ENG-477) ([#741](https://github.com/directionally-local/installer/issues/741)) ([f57c710](https://github.com/directionally-local/installer/commit/f57c7107a74dd5f739c0aaae94e0249d5341ea9e))
* **free:** Luminal's first-byte wait grows with the prompt (ENG-511) ([#743](https://github.com/directionally-local/installer/issues/743)) ([560a62e](https://github.com/directionally-local/installer/commit/560a62e287a72f2db50b34f8561db2504230acaa))

## [0.78.0](https://github.com/directionally-local/installer/compare/v0.77.1...v0.78.0) (2026-12-09)


### Features

* **free:** a stable DeepSeek prompt cache key on Open Relay (ENG-488) ([#736](https://github.com/directionally-local/installer/issues/736)) ([8849a9f](https://github.com/directionally-local/installer/commit/8849a9f9b23bbc4b8ce16e77f699e96770e2dfa6))
* **free:** a weekly real-token guard on the standard plans (ENG-317) ([#728](https://github.com/directionally-local/installer/issues/728)) ([22d15f4](https://github.com/directionally-local/installer/commit/22d15f49740f937c15967f4f401811b91670cce2))
* **free:** one top-up pack per account per week (ENG-471) ([#726](https://github.com/directionally-local/installer/issues/726)) ([805403b](https://github.com/directionally-local/installer/commit/805403b507b6e7607a26665e408193947d861e04))
* **free:** read-only GET /admin/requests for per-request rows (ENG-489) ([#735](https://github.com/directionally-local/installer/issues/735)) ([b6831aa](https://github.com/directionally-local/installer/commit/b6831aad82145f46bc29eceb4b71bb3e154d58bd))


### Bug Fixes

* **free:** a serve notice names the model asked for and shows once per session (ENG-504) ([#731](https://github.com/directionally-local/installer/issues/731)) ([72a6832](https://github.com/directionally-local/installer/commit/72a6832b9c2f6cc654564bb292472166ce6e2437))
* **laptop:** pin autopilot-ai 3.37.5 so the ACP SDK fix reaches users (ENG-476) ([#738](https://github.com/directionally-local/installer/issues/738)) ([456eafa](https://github.com/directionally-local/installer/commit/456eafa81372e812e7eb20a9eb3d6685a1f616cd))
* **laptop:** pin OpenCode's small model to DeepSeek for every hidden agent (ENG-504) ([#734](https://github.com/directionally-local/installer/issues/734)) ([a1930a6](https://github.com/directionally-local/installer/commit/a1930a6a5ae393cb9f5cb7b63282fa13f241615d))

## [0.77.1](https://github.com/directionally-local/installer/compare/v0.77.0...v0.77.1) (2026-12-09)


### Bug Fixes

* **status:** headline uptime over the last day, not 90 (ENG-386) ([#682](https://github.com/directionally-local/installer/issues/682)) ([4290004](https://github.com/directionally-local/installer/commit/4290004f762f57232b15b389099469f45255b310))

## [0.77.0](https://github.com/directionally-local/installer/compare/v0.76.0...v0.77.0) (2026-12-09)


### Features

* **free:** e2e-only admin shortcuts for the sign-up walkthrough (ENG-480) ([#722](https://github.com/directionally-local/installer/issues/722)) ([984d5fa](https://github.com/directionally-local/installer/commit/984d5fabdbf3c01b88731da21d6604fead4500fb))
* **free:** e2eAllowlist is a runtime setting (ENG-480) ([#724](https://github.com/directionally-local/installer/issues/724)) ([0b9a7dc](https://github.com/directionally-local/installer/commit/0b9a7dcd19e1f67885645a402281c6da1e1a7727))
* **free:** GET /admin/cache-share, cached share per coding agent, model and upstream (ENG-486) ([#723](https://github.com/directionally-local/installer/issues/723)) ([89b90ea](https://github.com/directionally-local/installer/commit/89b90ea217fc831dd26aac7d2d17c57ac0e64e57))
* **free:** pro-rata mid-period upgrade allowance (ENG-416) ([#706](https://github.com/directionally-local/installer/issues/706)) ([635a450](https://github.com/directionally-local/installer/commit/635a450bbe8979ce4966726a9677b641ced1492a))
* **free:** team DeepSeek routes to Luminal then Autoloops (ENG-189) ([#716](https://github.com/directionally-local/installer/issues/716)) ([515f917](https://github.com/directionally-local/installer/commit/515f917bffbddb9eacc99bc97ef7c728b4ee5ea7))
* **free:** team invites by email (ENG-189) ([#714](https://github.com/directionally-local/installer/issues/714)) ([f065454](https://github.com/directionally-local/installer/commit/f06545491a6f3cc137a72c3cb49a42dee8e03c6a))
* **free:** the account view lists the DeepSeek top-up packs (ENG-366) ([#707](https://github.com/directionally-local/installer/issues/707)) ([6a7a0a6](https://github.com/directionally-local/installer/commit/6a7a0a6601bf06ce551e2f724d4899fca762aace))
* **free:** the account view says how many extra tokens are left (ENG-428) ([#699](https://github.com/directionally-local/installer/issues/699)) ([7f436b8](https://github.com/directionally-local/installer/commit/7f436b82fd8057dad8970625adffa054114546a8))
* **free:** the cap-hit 402 offers the DeepSeek pack, and the cap-hit email (ENG-366) ([#715](https://github.com/directionally-local/installer/issues/715)) ([0682d75](https://github.com/directionally-local/installer/commit/0682d75145f954d37eec9618c7a9859fce22f8bc))
* **free:** topupPacks is a runtime setting, so the pack sizes and prices are changeable live (ENG-366) ([#710](https://github.com/directionally-local/installer/issues/710)) ([2eb31eb](https://github.com/directionally-local/installer/commit/2eb31ebdef6bef3d9da61a10690bc050474c0ed2))
* **t3:** make dl t3 open the desktop app only, drop the localhost flow (ENG-198) ([#721](https://github.com/directionally-local/installer/issues/721)) ([d1d27a4](https://github.com/directionally-local/installer/commit/d1d27a48db97f939762af39f9d96517e8ca4cba9))


### Bug Fixes

* **free:** a team delete ignores stale subscriptions, and create confirms a paying owner (ENG-462) ([#717](https://github.com/directionally-local/installer/issues/717)) ([9cf2e50](https://github.com/directionally-local/installer/commit/9cf2e50084d62bed41199b4708f5a2f07a3aaabd))
* **free:** ENG-410 device sign-in confirm + consent, admin session-only (rebased) ([#698](https://github.com/directionally-local/installer/issues/698)) ([9bd084d](https://github.com/directionally-local/installer/commit/9bd084d229ce5868a85b6156f05f27901d50e0ce))
* **free:** team slice 1 review: confirm moving a paying account, delete a team (ENG-189) ([#713](https://github.com/directionally-local/installer/issues/713)) ([9d42831](https://github.com/directionally-local/installer/commit/9d42831e42517c168a1945cee7c99fee045a4956))
* **free:** the account view lists the packs from the runtime config (ENG-366) ([#709](https://github.com/directionally-local/installer/issues/709)) ([b8da795](https://github.com/directionally-local/installer/commit/b8da795260757aeb4f9d75274a29a053ed361d62))
* **prompt:** keep the typing caret visible on the selected inline row (ENG-239) ([#720](https://github.com/directionally-local/installer/issues/720)) ([f9cee5e](https://github.com/directionally-local/installer/commit/f9cee5e73a3d2253cf13d4d9631d4c278497e3af))

## [0.76.0](https://github.com/directionally-local/installer/compare/v0.75.0...v0.76.0) (2026-12-08)


### Features

* **free:** canary a new first-choice share, retry empty answers, auto-pause a failing upstream (ENG-385) ([#696](https://github.com/directionally-local/installer/issues/696)) ([f06a8df](https://github.com/directionally-local/installer/commit/f06a8dfd16d0bbc3c2330d0629374b0a89e083c4))


### Bug Fixes

* **free:** bill missing-usage requests a fully fresh prompt (ENG-412) ([#693](https://github.com/directionally-local/installer/issues/693)) ([840413e](https://github.com/directionally-local/installer/commit/840413ecd058f08c29eedb8a12ec67ca3e51a570))
* **free:** bill what a degenerate-cut stream delivered (ENG-411) ([#695](https://github.com/directionally-local/installer/issues/695)) ([9aa943a](https://github.com/directionally-local/installer/commit/9aa943a89a817113aa0eb305439bbac583b85252))

## [0.75.0](https://github.com/directionally-local/installer/compare/v0.74.0...v0.75.0) (2026-12-08)


### Features

* **admin:** include real tokens, requests and admin flag in metrics cacheByPerson ([#662](https://github.com/directionally-local/installer/issues/662)) ([dc6c32f](https://github.com/directionally-local/installer/commit/dc6c32f203f0fb85e995f2801d78c4d33acd6d4b))
* **free:** add Autoloops as a DeepSeek V4.1 Flash upstream, off by default (ENG-364) ([#665](https://github.com/directionally-local/installer/issues/665)) ([1a20743](https://github.com/directionally-local/installer/commit/1a20743e228fecc5925e00bf96343b14915c7923))
* **free:** an admin route for one account's plan meters (ENG-428) ([#685](https://github.com/directionally-local/installer/issues/685)) ([ab352b1](https://github.com/directionally-local/installer/commit/ab352b1a8b9a326a4eeae0e5df6c8dcfbc6b90b5))
* **free:** read-only GET /admin/provider-report.json for per-provider weekly figures (ENG-382) ([#675](https://github.com/directionally-local/installer/issues/675)) ([8a3235f](https://github.com/directionally-local/installer/commit/8a3235fbb7a0ee3f76e61dd772571def1e8c65c3))
* **free:** the DeepSeek top-up pack backend (ENG-366) ([#694](https://github.com/directionally-local/installer/issues/694)) ([3f00b3d](https://github.com/directionally-local/installer/commit/3f00b3dbe36015b797dd07f34df720edeaba9e2c))
* **free:** the plan view also draws each model as the customer's page does (ENG-428) ([#686](https://github.com/directionally-local/installer/issues/686)) ([80b9446](https://github.com/directionally-local/installer/commit/80b94465f5f07852fbd07bea8c8edcc6bdc96e54))
* **free:** the weekly budget draws at the rate of the model asked for (ENG-428) ([#690](https://github.com/directionally-local/installer/issues/690)) ([f2efb97](https://github.com/directionally-local/installer/commit/f2efb97856dde9c02a94886f93a33d4f0ca81830))
* **status:** an admin can void a window of status rollups (ENG-386) ([#681](https://github.com/directionally-local/installer/issues/681)) ([9007816](https://github.com/directionally-local/installer/commit/9007816af81d2bb002cb1bd058cad4ed57b1057a))
* **status:** per-minute per-model status probe and 90-day uptime rollups (ENG-386) ([#669](https://github.com/directionally-local/installer/issues/669)) ([f84f0b4](https://github.com/directionally-local/installer/commit/f84f0b41d470dac2a5cc7c89aa7ec860a44ae773))
* **status:** the admin view names each row's latest probe error (ENG-386) ([#678](https://github.com/directionally-local/installer/issues/678)) ([017505f](https://github.com/directionally-local/installer/commit/017505f008eafd12b2d0b09fb6a5fb44e1e66db8))


### Bug Fixes

* **doctor:** render leftover setup once, with a single codex tail (ENG-267) ([#619](https://github.com/directionally-local/installer/issues/619)) ([004aac8](https://github.com/directionally-local/installer/commit/004aac8b672a753c4b7d773c4c2b571f2b91ca65))
* **free:** 80% budget warning shows only the percentage used (ENG-334) ([#656](https://github.com/directionally-local/installer/issues/656)) ([da9b7ae](https://github.com/directionally-local/installer/commit/da9b7aeff37a6548d6256f4d5c220dfd1c658f66))
* **free:** a cap-hit refusal names the model that hit its cap and what is still served (ENG-369) ([#664](https://github.com/directionally-local/installer/issues/664)) ([9e13f5b](https://github.com/directionally-local/installer/commit/9e13f5bf09205c995ad3fa75ac149cbef4468595))
* **free:** a token grant is real tokens, stored as their counted room (ENG-436) ([#688](https://github.com/directionally-local/installer/issues/688)) ([3a94dd5](https://github.com/directionally-local/installer/commit/3a94dd5e8d1f3a27be2c6c828ac7d47775fadf4b))
* **free:** allow upstream_timings.ok in the dashboard column allowlist (ENG-375) ([#668](https://github.com/directionally-local/installer/issues/668)) ([2b1727a](https://github.com/directionally-local/installer/commit/2b1727ab838e8610d4e40affa23fb0b6120a0957))
* **free:** cut Luminal's first-byte wait to 12s, and measure its p99 (ENG-351) ([#659](https://github.com/directionally-local/installer/issues/659)) ([61fd28f](https://github.com/directionally-local/installer/commit/61fd28f011b8df159d72c9cc10a9f8f6fda3b68a))
* **free:** default autoloops provider credit to zero (ENG-364) ([#672](https://github.com/directionally-local/installer/issues/672)) ([9803338](https://github.com/directionally-local/installer/commit/98033385cdc0d3befc170729d288b1120d323680))
* **free:** export StatusObject from the Worker entry so the deploy bundles (ENG-386) ([#671](https://github.com/directionally-local/installer/issues/671)) ([459eeb0](https://github.com/directionally-local/installer/commit/459eeb00250b82647448ba824d1769387c2b5fe2))
* **free:** include email/Google accounts in owner broadcasts (ENG-325) ([#667](https://github.com/directionally-local/installer/issues/667)) ([81037a1](https://github.com/directionally-local/installer/commit/81037a195e7c10a9ff17a0ce82372fbb4dcf4780))
* **free:** name every upstream in slow-down alerts and report the real block (ENG-351) ([#660](https://github.com/directionally-local/installer/issues/660)) ([c23e312](https://github.com/directionally-local/installer/commit/c23e312c81f3963ee39a1033d46fce2ef4167df5))
* **free:** order DeepSeek upstreams Open Relay -&gt; DeepInfra -&gt; Luminal (ENG-353) ([#666](https://github.com/directionally-local/installer/issues/666)) ([03c10bc](https://github.com/directionally-local/installer/commit/03c10bc66ed6fadc157292437637fcba88c8e11d))
* **free:** reject non-boolean stream and bill unreadable replies (ENG-413) ([#692](https://github.com/directionally-local/installer/issues/692)) ([7619efd](https://github.com/directionally-local/installer/commit/7619efd03e92abe33ffd6b3adc6ae876265d7b2d))
* **free:** the budget refusal explains the one shared budget (ENG-428) ([#689](https://github.com/directionally-local/installer/issues/689)) ([55c1df0](https://github.com/directionally-local/installer/commit/55c1df05768903d326193cf1a494b62157ea8d39))
* **laptop:** pick dl's models in Codex ([#647](https://github.com/directionally-local/installer/issues/647)) ([1217322](https://github.com/directionally-local/installer/commit/12173228ab056d44be72bafb3f81898f0aa41e88))
* **status:** a dead probe is visible, not silent (ENG-386) ([#676](https://github.com/directionally-local/installer/issues/676)) ([596b27a](https://github.com/directionally-local/installer/commit/596b27aff7561ab799acff60751f495bf10a24f3))
* **status:** probe every upstream people get, name history rows, row for the Fast pilot (ENG-386) ([#674](https://github.com/directionally-local/installer/issues/674)) ([1962a20](https://github.com/directionally-local/installer/commit/1962a20d942e6d08ab3d33b222a8176f4ceb4f8e))
* **status:** the probe alarm names the real error it saw (ENG-386) ([#677](https://github.com/directionally-local/installer/issues/677)) ([a488d1f](https://github.com/directionally-local/installer/commit/a488d1ff13aed6498ceae9050962bc325091394e))
* **status:** the uptime views read the live routing, and history rows keep their names (ENG-386) ([#680](https://github.com/directionally-local/installer/issues/680)) ([c1bdd38](https://github.com/directionally-local/installer/commit/c1bdd3814cb279a5754e4d7f7e55682f4567b376))
* **windows:** keep the window open and log failures on Windows 10 (ENG-403) ([#683](https://github.com/directionally-local/installer/issues/683)) ([cd6d28b](https://github.com/directionally-local/installer/commit/cd6d28b239e92e2a71a1d80bc9859320dc9c3d26))
* **windows:** make the one-liner work on a Restricted policy and without Node (ENG-370) ([#663](https://github.com/directionally-local/installer/issues/663)) ([71e2ce8](https://github.com/directionally-local/installer/commit/71e2ce8d88b158a9ad78d69192d38f9f82a83563))
* **zed:** hand Autopilot the dl key, so the editor picker lists the plan's models (ENG-320) ([#650](https://github.com/directionally-local/installer/issues/650)) ([34da202](https://github.com/directionally-local/installer/commit/34da2027e7a410dacf31088bf001dffdfb1d65a4))

## [0.74.0](https://github.com/directionally-local/installer/compare/v0.73.0...v0.74.0) (2026-12-06)


### Features

* **free:** Ultra Fast $500, and retire Fast $20 for new buyers (ENG-346) ([#657](https://github.com/directionally-local/installer/issues/657)) ([39e3f04](https://github.com/directionally-local/installer/commit/39e3f048acd3e1c26d76af49aa00a079d9b77e20))
* **services/free:** per-account planStackedUntil keeps per-model caps (ENG-331) ([#652](https://github.com/directionally-local/installer/issues/652)) ([baf4df8](https://github.com/directionally-local/installer/commit/baf4df816e7af75452ea65f3325d3288aeb21aef))
* **services/free:** post every Stripe payment to #growth (ENG-290) ([#655](https://github.com/directionally-local/installer/issues/655)) ([e189884](https://github.com/directionally-local/installer/commit/e189884a8c25f7ca3ccc873e5c905cb8c3cd0759))


### Bug Fixes

* **free:** budget rates 2/3 and 10/3, Starter budget fits its published allowances (ENG-334) ([#654](https://github.com/directionally-local/installer/issues/654)) ([2dc4a13](https://github.com/directionally-local/installer/commit/2dc4a1334db91b213e3f92273af92f4896059a9f))

## [0.73.0](https://github.com/directionally-local/installer/compare/v0.72.1...v0.73.0) (2026-12-06)


### Features

* **free:** admin list of paid subscriptions for the dashboard (ENG-314) ([#644](https://github.com/directionally-local/installer/issues/644)) ([0ef2a54](https://github.com/directionally-local/installer/commit/0ef2a54dde03c8bf0b6ea39fbd9af584b47f2b48))


### Bug Fixes

* **free:** plan text says allowances, not units and rates (ENG-315) ([#645](https://github.com/directionally-local/installer/issues/645)) ([caf499d](https://github.com/directionally-local/installer/commit/caf499d56a7fd5a291449bb3ef920d0ed7ac1706))
* **laptop:** find the T3 Code app again (any T3 Code*.app) and never fall back silently (ENG-323) ([abbb699](https://github.com/directionally-local/installer/commit/abbb699a614987e73a416befb739e6e90b8ca2d4))

## [0.72.1](https://github.com/directionally-local/installer/compare/v0.72.0...v0.72.1) (2026-12-06)


### Bug Fixes

* **laptop:** Hy4 and GLM in Claude Code's model picker (ENG-294) ([#646](https://github.com/directionally-local/installer/issues/646)) ([aedccd6](https://github.com/directionally-local/installer/commit/aedccd6baa5d9f43c126a549aac8b574a6e6e5a1))

## [0.72.0](https://github.com/directionally-local/installer/compare/v0.71.0...v0.72.0) (2026-12-06)


### Features

* **free:** admin view of one account's own plan meter ([#642](https://github.com/directionally-local/installer/issues/642)) ([4954c67](https://github.com/directionally-local/installer/commit/4954c671eb6943bdac795941e1397b59ad8d4711))
* **free:** one weekly budget per plan, the models converting at their cost rates (ENG-281) ([#637](https://github.com/directionally-local/installer/issues/637)) ([18a0aeb](https://github.com/directionally-local/installer/commit/18a0aeb52d07cfff5ebbabc50301cbeed1153599))
* **free:** one-budget allowance copy in emails, plans and trial mail (ENG-281) ([#639](https://github.com/directionally-local/installer/issues/639)) ([fb3b5d7](https://github.com/directionally-local/installer/commit/fb3b5d77563c5fa6e24553506c1ac029f3c38ccb))


### Bug Fixes

* **free:** Kimi is its own weekly allowance, outside the shared budget (ENG-310) ([#643](https://github.com/directionally-local/installer/issues/643)) ([d7c8286](https://github.com/directionally-local/installer/commit/d7c8286b3ecb7e321443a1925c289f2b05dcb545))
* **free:** one rate order in the budget refusal message (ENG-281) ([#640](https://github.com/directionally-local/installer/issues/640)) ([db906f2](https://github.com/directionally-local/installer/commit/db906f2e253204863d2855db58504a38567344c5))
* **free:** plan cards say the one budget and the rate, not a per-model allowance (ENG-281) ([#641](https://github.com/directionally-local/installer/issues/641)) ([691227c](https://github.com/directionally-local/installer/commit/691227cd9a657001a117626707cf1fec45c49061))
* **free:** the launch offer never discounts the Ultra Fast plans ([#635](https://github.com/directionally-local/installer/issues/635)) ([74c446d](https://github.com/directionally-local/installer/commit/74c446dfc470ddbd34130699e0ffa68d10825d7f))
* **laptop:** launch agents on Windows ([#632](https://github.com/directionally-local/installer/issues/632)) ([d786ffa](https://github.com/directionally-local/installer/commit/d786ffa66b2e9721a2cfbbb9ba290fd9c5d1272a))

## [0.71.0](https://github.com/directionally-local/installer/compare/v0.70.1...v0.71.0) (2026-12-06)


### Features

* **site:** Windows install.ps1 and /install.ps1 route (ENG-246) ([#630](https://github.com/directionally-local/installer/issues/630)) ([0745524](https://github.com/directionally-local/installer/commit/0745524bfbb1798acb4cfe891d364f5e0fbaa69d))

## [0.70.1](https://github.com/directionally-local/installer/compare/v0.70.0...v0.70.1) (2026-12-06)


### Bug Fixes

* **local:** Windows routes agents, hosting stays macOS/Linux (ENG-246) ([#629](https://github.com/directionally-local/installer/issues/629)) ([17b713a](https://github.com/directionally-local/installer/commit/17b713ab18c0d28ecc4d2b8170ea0b41d04566ec))

## [0.70.0](https://github.com/directionally-local/installer/compare/v0.69.1...v0.70.0) (2026-12-05)


### Features

* **doctor:** flag leftover by-hand setup that hijacks claude, codex or T3 Code (ENG-267) ([#618](https://github.com/directionally-local/installer/issues/618)) ([fdd0538](https://github.com/directionally-local/installer/commit/fdd05389532778ae8c1aec5183778e4ed9b74443))
* **free:** Fast plans with ultra-fast routing (ENG-274) ([#622](https://github.com/directionally-local/installer/issues/622)) ([b5bc72f](https://github.com/directionally-local/installer/commit/b5bc72f9f334746a150fd3af51b0cd1a16828ca1))
* **free:** invite-only pilot signup (ENG-266) ([#625](https://github.com/directionally-local/installer/issues/625)) ([c7be614](https://github.com/directionally-local/installer/commit/c7be6148953e9808d6edcbc8148ab802c4162538))
* **free:** per-person Fireworks Ultra-fast route (ENG-266) ([#613](https://github.com/directionally-local/installer/issues/613)) ([413f1fe](https://github.com/directionally-local/installer/commit/413f1fed64eaa878698805b056df6fddbce6fb29))
* **free:** serve Hy4 Flash and GLM 5.3 Flash on DeepInfra with per-plan caps (ENG-287) ([#627](https://github.com/directionally-local/installer/issues/627)) ([d2dd386](https://github.com/directionally-local/installer/commit/d2dd386f02f318a40812db37da71e71bb046cf3b))


### Bug Fixes

* **free:** explain the model_not_allowed refusal and pin t3 remove cleanup (ENG-268) ([#616](https://github.com/directionally-local/installer/issues/616)) ([239a851](https://github.com/directionally-local/installer/commit/239a85127375ad3c986dd71b1960ea1986fe3d7b))
* **free:** list DeepSeek only to Free plan accounts (ENG-287) ([#628](https://github.com/directionally-local/installer/issues/628)) ([d3fe07a](https://github.com/directionally-local/installer/commit/d3fe07aa5cc2f3ba5f4d4d169eb7a1c2743d8bbd))
* **free:** name the plans Ultra Fast (ENG-274) ([#624](https://github.com/directionally-local/installer/issues/624)) ([1fe8915](https://github.com/directionally-local/installer/commit/1fe8915059538717fb3d0f3df1ebfbefa54b435f))

## [0.69.1](https://github.com/directionally-local/installer/compare/v0.69.0...v0.69.1) (2026-12-04)


### Bug Fixes

* **dl:** dl t3 restarts a running T3 Code so it loads dl claude ([#611](https://github.com/directionally-local/installer/issues/611)) ([a06bde2](https://github.com/directionally-local/installer/commit/a06bde255ab760a0990f5b14c334c5a8454ba3b7))

## [0.69.0](https://github.com/directionally-local/installer/compare/v0.68.0...v0.69.0) (2026-12-04)


### Features

* **free:** cap message shows exact gap and Plus upgrade (ENG-192) ([#607](https://github.com/directionally-local/installer/issues/607)) ([f02723d](https://github.com/directionally-local/installer/commit/f02723d54c82c12c8df2ab82065fcba260b543d5))


### Bug Fixes

* **free:** return personal notice out of band (ENG-234) ([#608](https://github.com/directionally-local/installer/issues/608)) ([14cfc9d](https://github.com/directionally-local/installer/commit/14cfc9d441e32528776b917ade1bb0d87c62d0ec))

## [0.68.0](https://github.com/directionally-local/installer/compare/v0.67.0...v0.68.0) (2026-12-04)


### Features

* **cli:** dl usage — plan, per-model used/left, GPT-6 bonus and reset time (ENG-55) ([#600](https://github.com/directionally-local/installer/issues/600)) ([78158d2](https://github.com/directionally-local/installer/commit/78158d243e1114350b19208a403a8991158c0b19))
* **free:** admin route to revoke a token grant (ENG-141) ([#601](https://github.com/directionally-local/installer/issues/601)) ([b5f2fbc](https://github.com/directionally-local/installer/commit/b5f2fbc33fd1a078d91726395161cf569d3ab7c3))
* **free:** return contact email and unsubscribe state on admin person detail (ENG-254) ([#606](https://github.com/directionally-local/installer/issues/606)) ([a5f40e5](https://github.com/directionally-local/installer/commit/a5f40e520f23d1c167c78607a99fbac5d3c61edb))
* **free:** show email unsubscribe state in admin people list (ENG-212) ([#602](https://github.com/directionally-local/installer/issues/602)) ([b72d453](https://github.com/directionally-local/installer/commit/b72d453f937f7b31ac26f28d48619842ae9478ba))


### Bug Fixes

* **deps:** install Autopilot 3.37.4 (ENG-55) ([#603](https://github.com/directionally-local/installer/issues/603)) ([31c3b79](https://github.com/directionally-local/installer/commit/31c3b79c11b774b79dd4f326abe15cc00452d3d7))
* **free:** refuse non-grant rows and keep the audit line when revoking a grant (ENG-141) ([#605](https://github.com/directionally-local/installer/issues/605)) ([e3638b4](https://github.com/directionally-local/installer/commit/e3638b42afd3d00ea50440af8f768c425e88c9f4))

## [0.67.0](https://github.com/directionally-local/installer/compare/v0.66.0...v0.67.0) (2026-12-04)


### Features

* **free:** count install_copied rows by method at GET /admin/funnel/copies (ENG-222) ([#598](https://github.com/directionally-local/installer/issues/598)) ([5b2bffb](https://github.com/directionally-local/installer/commit/5b2bffb9b5ced8ad4eb53f8e639231142c272c88))
* **free:** keep the install method on install_copied funnel rows (ENG-222) ([#595](https://github.com/directionally-local/installer/issues/595)) ([37270c9](https://github.com/directionally-local/installer/commit/37270c9aaa935ebd92d4b9ffac33ba8e3aece44d))
* **free:** store time to first request and each sign-up's first touch (ENG-88) ([#599](https://github.com/directionally-local/installer/issues/599)) ([430df63](https://github.com/directionally-local/installer/commit/430df63fa0a8116f05c1b3775f9bfeea5fb175f3))
* **laptop:** make the agent picker's selection obvious (ENG-210) ([#594](https://github.com/directionally-local/installer/issues/594)) ([8733492](https://github.com/directionally-local/installer/commit/87334920a5020765942c78dfdc731c623a33fd12))


### Bug Fixes

* **free:** send the FEEDBACK_EMAIL_TO feedback copy through Resend when Email Routing refuses it (ENG-202) ([#591](https://github.com/directionally-local/installer/issues/591)) ([9971ca0](https://github.com/directionally-local/installer/commit/9971ca0672397d0984563c7eab0dbcf03f37e764))

## [0.66.0](https://github.com/directionally-local/installer/compare/v0.65.0...v0.66.0) (2026-12-03)


### Features

* **free:** count web sign-in refusals by reason (ENG-134) ([#585](https://github.com/directionally-local/installer/issues/585)) ([bcd9b1d](https://github.com/directionally-local/installer/commit/bcd9b1dd9bef2252b1d07e67e352fb063df78b20))
* **free:** DeepInfra as the second upstream for DeepSeek and Kimi (ENG-197) ([#577](https://github.com/directionally-local/installer/issues/577)) ([3b13c16](https://github.com/directionally-local/installer/commit/3b13c16f77c4586ab25814b9ebf1876319541968))
* **laptop:** compact OpenCode sooner with a 256K context limit (ENG-155) ([#582](https://github.com/directionally-local/installer/issues/582)) ([68a9c1f](https://github.com/directionally-local/installer/commit/68a9c1f12c7c7f6b4c984fca8911646d774e4279))
* **laptop:** first-run setup check before the agent opens (ENG-166) ([#574](https://github.com/directionally-local/installer/issues/574)) ([7129390](https://github.com/directionally-local/installer/commit/71293900f28820d8b5dea745b204470be4fc8a6d))


### Bug Fixes

* **deps:** bump autopilot-ai ([#563](https://github.com/directionally-local/installer/issues/563)) ([701511b](https://github.com/directionally-local/installer/commit/701511b006438e2f0b7d45669dd13f43c66244ff))
* **free:** write the request record inside the settle so a charge can't land without it (ENG-142) ([#587](https://github.com/directionally-local/installer/issues/587)) ([51a7cee](https://github.com/directionally-local/installer/commit/51a7cee3f521cc239292bbaa74656fa7b56520cf))

## [0.65.0](https://github.com/directionally-local/installer/compare/v0.64.1...v0.65.0) (2026-12-03)


### Features

* **free:** report request prompt sizes per agent for admins (ENG-155) ([#575](https://github.com/directionally-local/installer/issues/575)) ([66c79a6](https://github.com/directionally-local/installer/commit/66c79a6ad4682299cae688ebc81abf17cbefd376))
* **laptop:** dl t3 sets up dl claude and opens the T3 Code app (ENG-179) ([#583](https://github.com/directionally-local/installer/issues/583)) ([a1ec770](https://github.com/directionally-local/installer/commit/a1ec770c6d83fcb0723a5fb788f045f97ce2adae))

## [0.64.1](https://github.com/directionally-local/installer/compare/v0.64.0...v0.64.1) (2026-12-03)


### Bug Fixes

* **laptop:** dl t3 setup finds the macOS desktop app by its server (ENG-179) ([#579](https://github.com/directionally-local/installer/issues/579)) ([f6d716d](https://github.com/directionally-local/installer/commit/f6d716df948a127fb0a4bb0630aa24ff4ab5b4b3))

## [0.64.0](https://github.com/directionally-local/installer/compare/v0.63.0...v0.64.0) (2026-12-03)


### Features

* **laptop:** dl t3 setup v2: dl claude with DeepSeek/Kimi, preselected, auto-restart (ENG-179) ([#576](https://github.com/directionally-local/installer/issues/576)) ([1c0fdad](https://github.com/directionally-local/installer/commit/1c0fdad9aa1b6e4955fde94e4bb3a43417b65b25))

## [0.63.0](https://github.com/directionally-local/installer/compare/v0.62.0...v0.63.0) (2026-12-03)


### Features

* **dashboard:** cross-check payments against Stripe (ENG-178) ([#570](https://github.com/directionally-local/installer/issues/570)) ([8202e63](https://github.com/directionally-local/installer/commit/8202e638902b83a0a6b3704ddc6b1fe5cfcb4a05))
* **free:** also email feedback to FEEDBACK_EMAIL_TO (ENG-196) ([#573](https://github.com/directionally-local/installer/issues/573)) ([badbe69](https://github.com/directionally-local/installer/commit/badbe69a6aa9013929052cd822cfcb42b35575bb))
* **free:** weekly actives with blocked accounts left out, alongside all accounts ([#567](https://github.com/directionally-local/installer/issues/567)) ([5595318](https://github.com/directionally-local/installer/commit/559531810167273a22e55a10d9d1c1e420796a8f))
* **laptop:** dl t3 setup puts dl.new in T3 Code's settings (ENG-179) ([#572](https://github.com/directionally-local/installer/issues/572)) ([f7a3f8e](https://github.com/directionally-local/installer/commit/f7a3f8e76732f6a46be0e6e2a9f9fb2f788b3461))


### Bug Fixes

* **dashboard:** count paid from Stripe, not the funnel log (ENG-165) ([#568](https://github.com/directionally-local/installer/issues/568)) ([2d08a67](https://github.com/directionally-local/installer/commit/2d08a674c6215705572b241aa3fd287526a507aa))
* **dashboard:** reconcile payments from launch, not before (ENG-178) ([#571](https://github.com/directionally-local/installer/issues/571)) ([545ea81](https://github.com/directionally-local/installer/commit/545ea812eda42917f8c061caeec41423c6e1287d))

## [0.62.0](https://github.com/directionally-local/installer/compare/v0.61.2...v0.62.0) (2026-12-03)


### Features

* **free:** count website visits and install-command copies in funnel_events (ENG-151) ([#564](https://github.com/directionally-local/installer/issues/564)) ([42bacd8](https://github.com/directionally-local/installer/commit/42bacd8783c69da73f24d35a4848752094b25365))


### Bug Fixes

* **free:** name dl.new web and paid sign-ups in the digest (ENG-164) ([#566](https://github.com/directionally-local/installer/issues/566)) ([e7bd700](https://github.com/directionally-local/installer/commit/e7bd700eb024b941c51c74c9be3ce7001dd939d9))

## [0.61.2](https://github.com/directionally-local/installer/compare/v0.61.1...v0.61.2) (2026-12-02)


### Bug Fixes

* **laptop:** point Grok Build's session titles at dl's default model (ENG-154) ([#561](https://github.com/directionally-local/installer/issues/561)) ([23d4851](https://github.com/directionally-local/installer/commit/23d4851aed41238d7c517032d1722d290f6aeaf7))

## [0.61.1](https://github.com/directionally-local/installer/compare/v0.61.0...v0.61.1) (2026-12-02)


### Bug Fixes

* **laptop:** keep dl grok's tables safe across concurrent runs (ENG-158) ([#560](https://github.com/directionally-local/installer/issues/560)) ([0c76992](https://github.com/directionally-local/installer/commit/0c769928895675ab8fa8bff5be743e4751a1447e))


### Performance Improvements

* **dashboard:** cache the funnel call for 5s and add helper paths once ([#558](https://github.com/directionally-local/installer/issues/558)) ([841ae2f](https://github.com/directionally-local/installer/commit/841ae2f17adde922ef1dec1b87c4b4683552ee6d))

## [0.61.0](https://github.com/directionally-local/installer/compare/v0.60.0...v0.61.0) (2026-12-02)


### Features

* **dashboard:** past week, past month and past 90 days windows ([#557](https://github.com/directionally-local/installer/issues/557)) ([b92a135](https://github.com/directionally-local/installer/commit/b92a135ff4349eece56d4e8aca31b48514147fc0))
* **dashboard:** Streamlit funnel dashboard (ENG-145) ([#553](https://github.com/directionally-local/installer/issues/553)) ([3acd4da](https://github.com/directionally-local/installer/commit/3acd4da6f060c15061858b5374e88338c7dbc980))
* **free:** funnel log part 2: install to paid (ENG-144) ([#551](https://github.com/directionally-local/installer/issues/551)) ([dc91190](https://github.com/directionally-local/installer/commit/dc91190824fc486d6f4a3fff301377cfa0d0efd4))
* **laptop:** dl grok launches Grok Build on your dl plan (ENG-147) ([#555](https://github.com/directionally-local/installer/issues/555)) ([7f280c7](https://github.com/directionally-local/installer/commit/7f280c726c43ccd808bd39fcedbd286e0adf0dec))


### Bug Fixes

* **dashboard:** mark an account Paid only when a real payment is linked ([#556](https://github.com/directionally-local/installer/issues/556)) ([90c85d7](https://github.com/directionally-local/installer/commit/90c85d726eff171bd1fbfd33a482aa8250e907a6))
* **free:** give every install report its own funnel id (ENG-144) ([#554](https://github.com/directionally-local/installer/issues/554)) ([04ce21a](https://github.com/directionally-local/installer/commit/04ce21a395a9c9692a9bf8ec0bf669e774bdad93))

## [0.60.0](https://github.com/directionally-local/installer/compare/v0.59.0...v0.60.0) (2026-12-02)


### Features

* **free:** credit alerts at 50/70/80% for every provider pool (ENG-101) ([#544](https://github.com/directionally-local/installer/issues/544)) ([3bd2dd5](https://github.com/directionally-local/installer/commit/3bd2dd5adea5fc2403fe30061e218bff0ad954b6))
* **free:** Free plan allowlist and clearer refusal (ENG-132) ([#547](https://github.com/directionally-local/installer/issues/547)) ([5252730](https://github.com/directionally-local/installer/commit/52527306f35e4ad827c0425b00e4c7f62d7c44fb))
* **free:** funnel event log and /admin/funnel (ENG-138) ([#549](https://github.com/directionally-local/installer/issues/549)) ([e6d13e8](https://github.com/directionally-local/installer/commit/e6d13e8eabccd6af2fafc564cb151508548b8423))
* **free:** personal in-tool notice and claim API (ENG-97) ([#545](https://github.com/directionally-local/installer/issues/545)) ([17b4fed](https://github.com/directionally-local/installer/commit/17b4fed0dbe4e90c0b36e682626575096be0c9f9))
* **free:** record a browser invite link on Free-plan sign-up (ENG-111) ([#540](https://github.com/directionally-local/installer/issues/540)) ([667a74b](https://github.com/directionally-local/installer/commit/667a74b36e2f0db14e326274e57d7e7e17754c9b))


### Bug Fixes

* **free:** DeepSeek V4.1 Flash reads images ([#542](https://github.com/directionally-local/installer/issues/542)) ([19a5e25](https://github.com/directionally-local/installer/commit/19a5e2588b5aca6bf51f00aed721ad3dc65758dc))
* **free:** drop the activity clause from the Free refusal (ENG-132) ([#548](https://github.com/directionally-local/installer/issues/548)) ([a6e6993](https://github.com/directionally-local/installer/commit/a6e69932d19f1933d4a59cb1c2160c6033c5f506))
* **free:** send PDFs to the model as their text ([#543](https://github.com/directionally-local/installer/issues/543)) ([317bda6](https://github.com/directionally-local/installer/commit/317bda667b02ca8eff3792eba496de4c9f7b1904))
* **free:** skip moderation alerts for internal accounts ([#546](https://github.com/directionally-local/installer/issues/546)) ([910f60d](https://github.com/directionally-local/installer/commit/910f60d2470aa85fcd75ebe65f1fd169f661be90))

## [0.59.0](https://github.com/directionally-local/installer/compare/v0.58.0...v0.59.0) (2026-12-01)


### Features

* **free:** route user emails through Resend and tag every dl.new link (ENG-112) ([#538](https://github.com/directionally-local/installer/issues/538)) ([b73d466](https://github.com/directionally-local/installer/commit/b73d46602a94b29b02e8852b9ea490346b6b8310))

## [0.58.0](https://github.com/directionally-local/installer/compare/v0.57.0...v0.58.0) (2026-11-30)


### Features

* **free:** admin one-time token grant that serves past plan limits (ENG-95) ([#532](https://github.com/directionally-local/installer/issues/532)) ([9b6f2b0](https://github.com/directionally-local/installer/commit/9b6f2b0edb62ac35c619162daa652a442bda6993))
* **free:** auto top-up notice names the configured amount (ENG-104) ([#534](https://github.com/directionally-local/installer/issues/534)) ([2222e22](https://github.com/directionally-local/installer/commit/2222e22e7f460950e02b7a2c9fc0ca2e1dceaab1))
* **free:** automatic +50M top-up at a Free account's weekly cap (ENG-104) ([#533](https://github.com/directionally-local/installer/issues/533)) ([977e5b8](https://github.com/directionally-local/installer/commit/977e5b808bf516b1f9e95c5c96faa937b4b4dda1))
* **free:** day-0 tips email from Nicole an hour after signup ([#531](https://github.com/directionally-local/installer/issues/531)) ([6977080](https://github.com/directionally-local/installer/commit/6977080f3a6cd36840a03443a7c095bbf5f49eab))
* **free:** internal service accounts, protected from reset/delete ([#528](https://github.com/directionally-local/installer/issues/528)) ([4f9a725](https://github.com/directionally-local/installer/commit/4f9a725ce1ba24aa4126beaed40353171dd33e0f))
* **free:** referral reward pays both sides on the first request (ENG-99) ([#537](https://github.com/directionally-local/installer/issues/537)) ([2f3c5c9](https://github.com/directionally-local/installer/commit/2f3c5c93a448507a06a89d54ba5dd45f885549fe))
* **free:** sina's own welcome email for new paid and free accounts (ENG-89) ([#536](https://github.com/directionally-local/installer/issues/536)) ([d521561](https://github.com/directionally-local/installer/commit/d52156146e717e9b42f45c1454f7c26eb05774cf))


### Bug Fixes

* **free:** delete agent picks and agent requests with the account (ENG-84) ([#535](https://github.com/directionally-local/installer/issues/535)) ([6e8fbcf](https://github.com/directionally-local/installer/commit/6e8fbcf71937c1020b6f1e0eccf85baf9643a37e))
* **free:** internal accounts get their own per-account rate limit, no per-key limit ([#530](https://github.com/directionally-local/installer/issues/530)) ([78e4d3b](https://github.com/directionally-local/installer/commit/78e4d3bdcb3e65f3aad2f1f738d70579ff3ab8f8))

## [0.57.0](https://github.com/directionally-local/installer/compare/v0.56.0...v0.57.0) (2026-11-30)


### Features

* **free:** link campaigns count checkouts started and paid (ENG-81) ([#522](https://github.com/directionally-local/installer/issues/522)) ([9b85c3f](https://github.com/directionally-local/installer/commit/9b85c3f78988cb5e4b912e26f963aec876b8f067))
* **free:** sticky per-person DeepSeek split between providers (ENG-11) ([#524](https://github.com/directionally-local/installer/issues/524)) ([7524eaf](https://github.com/directionally-local/installer/commit/7524eafafb886925e872e2afc21b73d57a405a21))


### Bug Fixes

* **claude:** Free /model shows one named row and three marked duplicates (ENG-74) ([#525](https://github.com/directionally-local/installer/issues/525)) ([e9b124b](https://github.com/directionally-local/installer/commit/e9b124b8197ba6e9243ea108a6041c431e9d8f6b))
* **free:** usage By tool uses dl's x-dl-harness ahead of the User-Agent ([#527](https://github.com/directionally-local/installer/issues/527)) ([fddd68b](https://github.com/directionally-local/installer/commit/fddd68b3d57b5fbd651ba8827d5aea73895880b9))
* **laptop:** label Kimi as Plus/Max in dl models (ENG-68) ([#521](https://github.com/directionally-local/installer/issues/521)) ([6bea32c](https://github.com/directionally-local/installer/commit/6bea32c4b6f663903f8ee350bf4b5af2e777a7e6))
* **laptop:** no Free wording on Starter, and one named DeepSeek row in T3 Code ([#526](https://github.com/directionally-local/installer/issues/526)) ([1085e40](https://github.com/directionally-local/installer/commit/1085e4016fcb3816a10130ff1a6279b26d8e4c61))

## [0.56.0](https://github.com/directionally-local/installer/compare/v0.55.0...v0.56.0) (2026-11-29)


### Features

* **free:** admin reset of one person, Stripe included ([#519](https://github.com/directionally-local/installer/issues/519)) ([4f45865](https://github.com/directionally-local/installer/commit/4f45865682eb78548667a623947784b47d380ad7))
* **laptop:** end the install with dl claude, dl codex… instead of starting dl ([#520](https://github.com/directionally-local/installer/issues/520)) ([3978dbe](https://github.com/directionally-local/installer/commit/3978dbe2a87e88e6af2c714e2714a1983af923c3))
* **laptop:** offer the Claude Code limit note on first run ([#517](https://github.com/directionally-local/installer/issues/517)) ([398b5ae](https://github.com/directionally-local/installer/commit/398b5aeff325831acbadf0b7d08c8b22ef520c29))

## [0.55.0](https://github.com/directionally-local/installer/compare/v0.54.1...v0.55.0) (2026-11-29)


### Features

* **free:** admin can delete one person so they can sign up from scratch ([#514](https://github.com/directionally-local/installer/issues/514)) ([9153021](https://github.com/directionally-local/installer/commit/9153021181bdf4f20a0424aee021ae9531336eca))


### Bug Fixes

* **install:** show the install dir as ~/.directionallylocal ([#512](https://github.com/directionally-local/installer/issues/512)) ([eadb55b](https://github.com/directionally-local/installer/commit/eadb55be99cad44f31b6b747111af96d87d62fda))
* **laptop:** hand the terminal back cleanly before starting the agent (macOS kqueue EINVAL) ([#516](https://github.com/directionally-local/installer/issues/516)) ([7560f61](https://github.com/directionally-local/installer/commit/7560f616ad6f03be2fae5c6cd500b14f8e1ea4b6))

## [0.54.1](https://github.com/directionally-local/installer/compare/v0.54.0...v0.54.1) (2026-11-29)


### Bug Fixes

* **deps:** install Autopilot 3.37.1 ([#509](https://github.com/directionally-local/installer/issues/509)) ([fced6b0](https://github.com/directionally-local/installer/commit/fced6b0d0c1da9aac39f48f2998c31c6c05a6955))

## [0.54.0](https://github.com/directionally-local/installer/compare/v0.53.1...v0.54.0) (2026-11-28)


### Features

* **free:** give one person a complimentary plan without Stripe (ENG-26) ([#507](https://github.com/directionally-local/installer/issues/507)) ([d3eec0b](https://github.com/directionally-local/installer/commit/d3eec0be1497e53d376fc1ee212b5bccd813a798))

## [0.53.1](https://github.com/directionally-local/installer/compare/v0.53.0...v0.53.1) (2026-11-28)


### Bug Fixes

* **versions:** pin Autopilot 3.37.0 ([#505](https://github.com/directionally-local/installer/issues/505)) ([362f9d3](https://github.com/directionally-local/installer/commit/362f9d3a1b58b3edda4b1f0c8d610a9f2ffee2e3))

## [0.53.0](https://github.com/directionally-local/installer/compare/v0.52.1...v0.53.0) (2026-11-28)


### Features

* **free:** offer live subscription plans on paywalls ([#504](https://github.com/directionally-local/installer/issues/504)) ([9eb23d8](https://github.com/directionally-local/installer/commit/9eb23d86b16590e3fffc7dee4a081c36ec303b94))


### Bug Fixes

* **deps:** install Autopilot 3.36.3 ([#503](https://github.com/directionally-local/installer/issues/503)) ([92c79c6](https://github.com/directionally-local/installer/commit/92c79c6a5136ef9f7288d93fa038a288511deb2f))
* **free:** a zero weekly budget means off, not spent (ENG-43) ([#494](https://github.com/directionally-local/installer/issues/494)) ([8589acd](https://github.com/directionally-local/installer/commit/8589acd3427da80214063abb40501c391a0a9dec))
* **free:** plan-neutral upstream error messages ([#493](https://github.com/directionally-local/installer/issues/493)) ([ad92264](https://github.com/directionally-local/installer/commit/ad92264d3d35999162e47d14cc430cd8b0eab205))

## [0.52.1](https://github.com/directionally-local/installer/compare/v0.52.0...v0.52.1) (2026-11-27)


### Bug Fixes

* **free:** normalize invite codes that start with DL ([#491](https://github.com/directionally-local/installer/issues/491)) ([8f30f07](https://github.com/directionally-local/installer/commit/8f30f077cff3bf73db79f19dcce6a25bc991cc02))

## [0.52.0](https://github.com/directionally-local/installer/compare/v0.51.0...v0.52.0) (2026-11-27)


### Features

* **free:** post new feedback to Slack ([#486](https://github.com/directionally-local/installer/issues/486)) ([83f87df](https://github.com/directionally-local/installer/commit/83f87df6bf679ea0e6900dfecaf1f02ebf8ffc43))
* **laptop:** name dl's provider for the plan in every agent ([#487](https://github.com/directionally-local/installer/issues/487)) ([59230eb](https://github.com/directionally-local/installer/commit/59230eb7683d95fe3102b5bace9fc7c2a4cef63c))


### Bug Fixes

* **deps:** install Autopilot 3.36.1 ([#489](https://github.com/directionally-local/installer/issues/489)) ([03268eb](https://github.com/directionally-local/installer/commit/03268eb8ec440646977b850b0b114633176ef1cf))
* **free:** retry short rate limits and stop refusals looking like logins ([#488](https://github.com/directionally-local/installer/issues/488)) ([b94cf79](https://github.com/directionally-local/installer/commit/b94cf79d65978027bf44835804aff44645ef4dd3))
* **free:** show our message in Claude Code for plan, dl-only, bar and blocked refusals ([#490](https://github.com/directionally-local/installer/issues/490)) ([75e65c5](https://github.com/directionally-local/installer/commit/75e65c508722bda09854c53decd60cd283b300a5))
* **test:** read npm pack --json from npm 12 as well ([#483](https://github.com/directionally-local/installer/issues/483)) ([66dbd17](https://github.com/directionally-local/installer/commit/66dbd17f6bd7668a6438723a1151949f4c0a50b5))

## [0.51.0](https://github.com/directionally-local/installer/compare/v0.50.0...v0.51.0) (2026-11-27)


### Features

* dl codex and POST /v1/responses, so Codex CLI runs on dl ([#476](https://github.com/directionally-local/installer/issues/476)) ([3569319](https://github.com/directionally-local/installer/commit/3569319622782955e03228df7546250c083a0145))
* **free:** admin credit-tokens route to give back tokens an upstream fault charged ([#474](https://github.com/directionally-local/installer/issues/474)) ([b3299d6](https://github.com/directionally-local/installer/commit/b3299d60c9c85b79ffbe7cb3376b3ab74593b81c))
* **free:** Autopilot-only keys from the dl key, so the GPT-6 launch bonus works in Autopilot launched by dl ([#477](https://github.com/directionally-local/installer/issues/477)) ([b42e850](https://github.com/directionally-local/installer/commit/b42e850803b79718f8b003a2f240e4b41f2bcbaf))
* router tracking: which coding agent people pick, and whether they stay and pay ([#478](https://github.com/directionally-local/installer/issues/478)) ([75bf8e2](https://github.com/directionally-local/installer/commit/75bf8e2356e80a828aff3630f6e1ae0a143e2b30))


### Bug Fixes

* **deps:** pin autopilot-ai 3.35.0 ([#481](https://github.com/directionally-local/installer/issues/481)) ([0391589](https://github.com/directionally-local/installer/commit/03915894bfc94b05575739c8582fb3dd4b6be04b))
* **free:** chat replies keep only OpenAI's top-level fields ([#480](https://github.com/directionally-local/installer/issues/480)) ([bd853e1](https://github.com/directionally-local/installer/commit/bd853e152fa5a1d73c524857e696fb67973e7ea8))
* **free:** keep upstream costs out of client replies ([#475](https://github.com/directionally-local/installer/issues/475)) ([6cb9e07](https://github.com/directionally-local/installer/commit/6cb9e07459b998824f4558afe199027c0b38640f))
* **free:** shape requests to Open Relay's rules and skip it while it asks for a wait ([#471](https://github.com/directionally-local/installer/issues/471)) ([f055785](https://github.com/directionally-local/installer/commit/f0557857aae333f3415f43749e44d35fa1127f7d))
* **install:** install Node, Docker and Tailscale from signed apt repositories ([#473](https://github.com/directionally-local/installer/issues/473)) ([25dd078](https://github.com/directionally-local/installer/commit/25dd078eef6e212e186516dcb4a1878173e53548))
* **laptop:** name dl's models in every agent's picker; Autopilot on any saved dl key ([#482](https://github.com/directionally-local/installer/issues/482)) ([4275a34](https://github.com/directionally-local/installer/commit/4275a345cf7258107dec77b7479775197b8135e3))
* publish npm-shrinkwrap.json so installs pin transitive dependencies ([#472](https://github.com/directionally-local/installer/issues/472)) ([b0159de](https://github.com/directionally-local/installer/commit/b0159de6bb0f93f1e82f997f7967c1cad523bc66))

## [0.50.0](https://github.com/directionally-local/installer/compare/v0.49.1...v0.50.0) (2026-11-27)


### Features

* **laptop:** Autopilot first in the picker; plan models in each agent ([#469](https://github.com/directionally-local/installer/issues/469)) ([940ee02](https://github.com/directionally-local/installer/commit/940ee02976a75b6c5a790e150b1553af2e592528))


### Bug Fixes

* **deps:** pin autopilot-ai 3.34.1 ([#467](https://github.com/directionally-local/installer/issues/467)) ([d93e1af](https://github.com/directionally-local/installer/commit/d93e1aff1b1b5208dbc10be58a095e4eb4a56702))
* **free:** drop degenerate upstream streams and retry on the next upstream ([#470](https://github.com/directionally-local/installer/issues/470)) ([0d94511](https://github.com/directionally-local/installer/commit/0d9451156028a56344a1881142a08212620311ba))
* **free:** never advise discarding the conversation on an unknown refusal ([#465](https://github.com/directionally-local/installer/issues/465)) ([0648cac](https://github.com/directionally-local/installer/commit/0648cac2b97cfae70c1540c5d0dce46ab41c52e6))
* **free:** repair broken tool histories and retry Open Relay's opaque 400 ([#463](https://github.com/directionally-local/installer/issues/463)) ([80680b3](https://github.com/directionally-local/installer/commit/80680b301c8e8bf34269ef273a9605ba86945980))
* **install:** require https for the advertised install command ([#468](https://github.com/directionally-local/installer/issues/468)) ([4ee36bd](https://github.com/directionally-local/installer/commit/4ee36bd003e67b7707078dcb16f764c0289d5977))

## [0.49.1](https://github.com/directionally-local/installer/compare/v0.49.0...v0.49.1) (2026-11-26)


### Bug Fixes

* **deps:** pin autopilot-ai 3.34.0 ([#460](https://github.com/directionally-local/installer/issues/460)) ([775e926](https://github.com/directionally-local/installer/commit/775e926f42a6a752329b31d1b1eac5e8aae6e45b))

## [0.49.0](https://github.com/directionally-local/installer/compare/v0.48.0...v0.49.0) (2026-11-26)


### Features

* **laptop:** small touches on dl's first run, and honest sign-in wording on a headless box ([#458](https://github.com/directionally-local/installer/issues/458)) ([a3fa73d](https://github.com/directionally-local/installer/commit/a3fa73dd1992165d5fe31aeebe1d4176f113a66a))


### Bug Fixes

* **autopilot:** run dl's own Autopilot at the pin, and install 3.33.0 ([#457](https://github.com/directionally-local/installer/issues/457)) ([b80110e](https://github.com/directionally-local/installer/commit/b80110eb1b99934be7be5655240ca6fd06fed344))
* **free:** treat every coding agent the same on the free tier ([#449](https://github.com/directionally-local/installer/issues/449)) ([484d762](https://github.com/directionally-local/installer/commit/484d76272debb362a38d3f1133c70b63f43ae1f4))

## [0.48.0](https://github.com/directionally-local/installer/compare/v0.47.0...v0.48.0) (2026-11-26)


### Features

* **free:** POST /v1/agent-request for coding agents dl doesn't support yet ([#450](https://github.com/directionally-local/installer/issues/450)) ([10b474f](https://github.com/directionally-local/installer/commit/10b474fd705774b0541f4e5393428a44cab9ce7b))
* **laptop:** dl routes your own coding agent; Autopilot becomes optional ([#452](https://github.com/directionally-local/installer/issues/452)) ([b1b3571](https://github.com/directionally-local/installer/commit/b1b35717546f8f475ee1c40a2900ddc1f5ed365e))

## [0.47.0](https://github.com/directionally-local/installer/compare/v0.46.0...v0.47.0) (2026-11-26)


### Features

* dl zed and dl acp, dl's Autopilot in Zed, T3 Code and other ACP editors ([#359](https://github.com/directionally-local/installer/issues/359)) ([b1ac232](https://github.com/directionally-local/installer/commit/b1ac2322604b56aa17a681b853a14ad5d58526c8))
* **free:** /v1/me token limits in real tokens; limit refusals name the limit ([#375](https://github.com/directionally-local/installer/issues/375)) ([9245801](https://github.com/directionally-local/installer/commit/9245801dd7155c830eb6212505b39ed94c8f6cf4))
* **free:** 24-hour refund window, no refund once a weekly limit is reached, terms consent at Checkout ([#362](https://github.com/directionally-local/installer/issues/362)) ([a27b7bd](https://github.com/directionally-local/installer/commit/a27b7bd00381f670956de2d1f0301d3b8fbbfff9))
* **free:** API keys from api.dl.new (/web/keys), lastTool, and the API at api.dl.new ([#355](https://github.com/directionally-local/installer/issues/355)) ([3b94363](https://github.com/directionally-local/installer/commit/3b94363eebf5434951db621b9667f39b011ad36b))
* **free:** dl.new free trials: a card trial on every plan and a no-card trial after GitHub ([#365](https://github.com/directionally-local/installer/issues/365)) ([0aafa10](https://github.com/directionally-local/installer/commit/0aafa10eafd28625d54ff7d742d4c7118d431a95))
* **free:** dl.new launch offer (50% off the first month, 27-30 Nov), freeForever, no public refund promise ([#364](https://github.com/directionally-local/installer/issues/364)) ([d34da3d](https://github.com/directionally-local/installer/commit/d34da3dec01bba83bd50e277e6672a5f0f2e2539))
* **free:** dl.new paid plans: accounts without GitHub, checkout first, dl_sk_ keys, cli-login ([#358](https://github.com/directionally-local/installer/issues/358)) ([fbeee3d](https://github.com/directionally-local/installer/commit/fbeee3d0c9fa934680450fd2532605781b710f40))
* **free:** email the owner on every plan trial, payment, plan change and cancellation ([#373](https://github.com/directionally-local/installer/issues/373)) ([5a36718](https://github.com/directionally-local/installer/commit/5a367182c24ef53291b5753c01d5be6d36c00b11))
* **free:** Free plan behind one switch (freePlan, default off) ([#377](https://github.com/directionally-local/installer/issues/377)) ([23f473c](https://github.com/directionally-local/installer/commit/23f473c0522259ffd14b756576b6d7df0fb79580))
* **free:** hold a verified sign-in with no account until Checkout ([#370](https://github.com/directionally-local/installer/issues/370)) ([c5aa629](https://github.com/directionally-local/installer/commit/c5aa62985ecd80f0214b3ee5a447eef0dff9bd46))
* **free:** old free-tier accounts become Free plan accounts at freeEndsAt ([#423](https://github.com/directionally-local/installer/issues/423)) ([9aa2604](https://github.com/directionally-local/installer/commit/9aa26044cd4570a50df84dbe9157ab3c50704013))
* **free:** paid plans with per-model weekly limits, fallback, 80% warnings, free-tier end and GPT-6 launch bonus ([#357](https://github.com/directionally-local/installer/issues/357)) ([901868b](https://github.com/directionally-local/installer/commit/901868b4368d45f73525360f8d11e87a7b82f3ef))
* **free:** provider inquiry endpoint for dl.new/providers ([#369](https://github.com/directionally-local/installer/issues/369)) ([cbdfe89](https://github.com/directionally-local/installer/commit/cbdfe894e8d28ec19423e2bf0768e41ecb3c3400))
* **free:** send bulk email through Resend, keep codes on the binding ([#371](https://github.com/directionally-local/installer/issues/371)) ([4a3527f](https://github.com/directionally-local/installer/commit/4a3527f31c0bd0c685ecf63c9cd769e4175e8e26))
* **free:** wire dl.new's paid accounts to the plan limits, welcome and Monday emails, email budget ([#361](https://github.com/directionally-local/installer/issues/361)) ([39c43d5](https://github.com/directionally-local/installer/commit/39c43d5f3e839517dbd19c361e6fde27a2927390))


### Bug Fixes

* **cli:** confirm a new server's SSH host key before sending it secrets ([#428](https://github.com/directionally-local/installer/issues/428)) ([17c4a20](https://github.com/directionally-local/installer/commit/17c4a207406401352436a3b091c5911829a4c8f2))
* **cli:** dl -- ARGS without a terminal, T3 Code's OpenCode, dl claude's stdout, api-key URLs ([#368](https://github.com/directionally-local/installer/issues/368)) ([1e19c2b](https://github.com/directionally-local/installer/commit/1e19c2bc95f46d85c38c7cfb39674bccc901418a))
* **cli:** dl t3 asks before turning on OpenCode in T3 Code's settings ([#424](https://github.com/directionally-local/installer/issues/424)) ([44584c6](https://github.com/directionally-local/installer/commit/44584c6815be9a0653d0919678f4ea4df867b6d3))
* **cli:** honour DL_NO_TELEMETRY, DO_NOT_TRACK and CI for session events ([#419](https://github.com/directionally-local/installer/issues/419)) ([db02d03](https://github.com/directionally-local/installer/commit/db02d0378b5e77d99643a6116f5ba3dacd9adf97)), closes [#394](https://github.com/directionally-local/installer/issues/394)
* **cli:** open only http(s) URLs, and never through cmd.exe ([#414](https://github.com/directionally-local/installer/issues/414)) ([403565d](https://github.com/directionally-local/installer/commit/403565db6d4ffcab93090c44eb5588df39b8d9db))
* **cli:** refuse to start Claude Code when its settings hold an Anthropic key ([#433](https://github.com/directionally-local/installer/issues/433)) ([1f023e3](https://github.com/directionally-local/installer/commit/1f023e3f07440c90e106b972c18b67bf4d054a50)), closes [#395](https://github.com/directionally-local/installer/issues/395)
* **cli:** strip control characters from remote strings before printing ([#418](https://github.com/directionally-local/installer/issues/418)) ([2a40b28](https://github.com/directionally-local/installer/commit/2a40b2812c2eb58da36d84dfb5d90c8bc29b03e8))
* **deps:** bump autopilot-ai ([#446](https://github.com/directionally-local/installer/issues/446)) ([bd0af7b](https://github.com/directionally-local/installer/commit/bd0af7b3974622d017ba143d29ba8d508fde64ec))
* **free:** cancel plan subscriptions nobody can use ([#429](https://github.com/directionally-local/installer/issues/429)) ([a1b8a5d](https://github.com/directionally-local/installer/commit/a1b8a5d6d891d5df5d38eef7e369daa6801f159f))
* **free:** cap rawLogKeepDays so it can never mean "keep forever" ([#430](https://github.com/directionally-local/installer/issues/430)) ([ef9baf2](https://github.com/directionally-local/installer/commit/ef9baf25ec016f21c413bcd55dd0bb91c2c083d2))
* **free:** derive per-purpose subkeys of TOKEN_SIGNING_KEY with HKDF ([#442](https://github.com/directionally-local/installer/issues/442)) ([42b1c78](https://github.com/directionally-local/installer/commit/42b1c783a3096e69c713261332fc63e3263436fc))
* **free:** don't promise a card trial to an account that already had one ([#431](https://github.com/directionally-local/installer/issues/431)) ([245b17d](https://github.com/directionally-local/installer/commit/245b17dd55c771f7a80012d9b78189ac6945b680)), closes [#379](https://github.com/directionally-local/installer/issues/379)
* **free:** estimate a cut-off request at the plan mix's cached share until a person's own is known ([#435](https://github.com/directionally-local/installer/issues/435)) ([fc96020](https://github.com/directionally-local/installer/commit/fc96020e9ab8170f4f96ccb8ce8293d9b6e01aaa)), closes [#381](https://github.com/directionally-local/installer/issues/381)
* **free:** hash the network in rate-limit keys and prune refilled buckets ([#422](https://github.com/directionally-local/installer/issues/422)) ([1e42233](https://github.com/directionally-local/installer/commit/1e42233e0850345c6189ed810a9db0791a06d309))
* **free:** honour the 14-day withdrawal right when Checkout had no waiver ([#426](https://github.com/directionally-local/installer/issues/426)) ([e804ec8](https://github.com/directionally-local/installer/commit/e804ec8c1b21971022087643e795ea839490fff6)), closes [#382](https://github.com/directionally-local/installer/issues/382)
* **free:** keep cancel_at_period_end when an event doesn't carry it ([#415](https://github.com/directionally-local/installer/issues/415)) ([9dde8a2](https://github.com/directionally-local/installer/commit/9dde8a21ba91932a32557fe55f89ffea2362ab27)), closes [#383](https://github.com/directionally-local/installer/issues/383)
* **free:** keep quoted prompt text out of stored use descriptions ([#427](https://github.com/directionally-local/installer/issues/427)) ([d187e88](https://github.com/directionally-local/installer/commit/d187e88913be80bacdd7bfeaeb0518f0a94d1dc5))
* **free:** leave card-trial tokens out of the refund's weekly-limit check ([#416](https://github.com/directionally-local/installer/issues/416)) ([e20db63](https://github.com/directionally-local/installer/commit/e20db63ff90d32787de66e06e7cc2c8cb0050259)), closes [#384](https://github.com/directionally-local/installer/issues/384)
* **free:** never echo a provider's refusal message to clients ([#440](https://github.com/directionally-local/installer/issues/440)) ([e8f5d7b](https://github.com/directionally-local/installer/commit/e8f5d7b001517245410c76ab13156f54234555f8)), closes [#389](https://github.com/directionally-local/installer/issues/389)
* **free:** plan-aware wording for provider blocks, plan_limit on a retry's or fallback's reservation ([#439](https://github.com/directionally-local/installer/issues/439)) ([9092e95](https://github.com/directionally-local/installer/commit/9092e959232c416c17c3c9a584fe4657fb9b500f)), closes [#388](https://github.com/directionally-local/installer/issues/388)
* **free:** put the launch coupon on card-trial Checkouts ([#372](https://github.com/directionally-local/installer/issues/372)) ([ed4bfab](https://github.com/directionally-local/installer/commit/ed4bfabdcbcac13f431a784b99ce3034b0a185cf))
* **free:** read x-forwarded-for only behind TRUST_X_FORWARDED_FOR ([#434](https://github.com/directionally-local/installer/issues/434)) ([4dbc377](https://github.com/directionally-local/installer/commit/4dbc37731e1b1cd088aa8f141137dd06a7d36d2c))
* **free:** report the served model on /anthropic, not the claude-* name asked for ([#437](https://github.com/directionally-local/installer/issues/437)) ([9e249d6](https://github.com/directionally-local/installer/commit/9e249d6391fbc0d030cd2a4517749106bf2568e4)), closes [#386](https://github.com/directionally-local/installer/issues/386)
* **free:** set x-dl-fallback when a plan, trial or the Free plan moves a request to DeepSeek ([#436](https://github.com/directionally-local/installer/issues/436)) ([614f784](https://github.com/directionally-local/installer/commit/614f784a2e69c24b1c07da4bd7ebceabee43847f)), closes [#385](https://github.com/directionally-local/installer/issues/385)
* **free:** take an invoice's plan from its charged lines, not a proration credit ([#417](https://github.com/directionally-local/installer/issues/417)) ([5124c7d](https://github.com/directionally-local/installer/commit/5124c7d32573bbe215f0d5edea686ee0d19e1b6a)), closes [#380](https://github.com/directionally-local/installer/issues/380)
* **free:** throttle the device-code browser steps and same-origin /device/deny ([#432](https://github.com/directionally-local/installer/issues/432)) ([165c90c](https://github.com/directionally-local/installer/commit/165c90c2d639d9fd428c2047d1c737293e7a2b22))
* **install:** keep server secrets from vendor installers; npm fallback without dependency scripts; warn on sudo without DL_MODE ([#441](https://github.com/directionally-local/installer/issues/441)) ([11d20f6](https://github.com/directionally-local/installer/commit/11d20f654cb53d4e80f672c726eee58ab99a5769))
* **name:** validate dnsTarget, hide it from public reads, add admin revoke ([#420](https://github.com/directionally-local/installer/issues/420)) ([f77ee06](https://github.com/directionally-local/installer/commit/f77ee062e0907f87d4e0b1581c91db333e04a7ea)), closes [#399](https://github.com/directionally-local/installer/issues/399) [#397](https://github.com/directionally-local/installer/issues/397)
* **remote-install:** bootstrap from a private mktemp -d directory, removed after it runs ([#443](https://github.com/directionally-local/installer/issues/443)) ([77e24ee](https://github.com/directionally-local/installer/commit/77e24ee82235a548be0e99771633b5215507315e))
* **self-update:** run the install script shipped in dl's package, not one fetched at update time ([#445](https://github.com/directionally-local/installer/issues/445)) ([dabea5d](https://github.com/directionally-local/installer/commit/dabea5dd64096eb303daa37a26ea4e8f4e03b39f))
* **site:** show browsers install.sh as plain text at /install.sh ([#444](https://github.com/directionally-local/installer/issues/444)) ([2487024](https://github.com/directionally-local/installer/commit/248702409bff3100fe2629e3903984d3d2bcf0e8))

## [0.46.0](https://github.com/directionally-local/installer/compare/v0.45.1...v0.46.0) (2026-11-24)


### Features

* **free:** API keys for any tool (dl api-key) ([#352](https://github.com/directionally-local/installer/issues/352)) ([a128f13](https://github.com/directionally-local/installer/commit/a128f137888481d62751d61d638b7e209b618c1e))
* **free:** country rules for GPT-6 and embargoed countries ([#345](https://github.com/directionally-local/installer/issues/345)) ([23aabb9](https://github.com/directionally-local/installer/commit/23aabb921f7c6ee543f1901184dcb4ecc1e37ef7))
* **free:** GLM 5.3 Flash on Liquid Inference first, Open Relay as backup ([#347](https://github.com/directionally-local/installer/issues/347)) ([bca46df](https://github.com/directionally-local/installer/commit/bca46df15463d1228dca650920f7c6b8d6e954db))
* **free:** global caps count every provider, runway alerts, access-request email cap ([#349](https://github.com/directionally-local/installer/issues/349)) ([22a503f](https://github.com/directionally-local/installer/commit/22a503f86abe87a98b4b531e0ea6983acbd17d42))
* **free:** Monday "tokens reset" email (weekly_reset) ([#354](https://github.com/directionally-local/installer/issues/354)) ([6c50192](https://github.com/directionally-local/installer/commit/6c50192e5fc5d17c6726e7a97199a71f3f5d020f))
* **free:** Open Relay as a registry provider, GLM 5.3 Flash free for everyone ([#346](https://github.com/directionally-local/installer/issues/346)) ([66baeed](https://github.com/directionally-local/installer/commit/66baeedf6eedc6ec77aa15edb6956c05f16ced64))
* **free:** remove country rules ([#348](https://github.com/directionally-local/installer/issues/348)) ([48fc43a](https://github.com/directionally-local/installer/commit/48fc43a2d161e5cf4c8a8480b2341914f1ee055b))
* **free:** serve GPT-6 in Autopilot only; other agents get DeepSeek ([#342](https://github.com/directionally-local/installer/issues/342)) ([e3bb947](https://github.com/directionally-local/installer/commit/e3bb947c363518ff62ba5181400debee7a386d10))
* **free:** sign-up rules that scale with a busy launch, plus event codes ([#350](https://github.com/directionally-local/installer/issues/350)) ([373e2b0](https://github.com/directionally-local/installer/commit/373e2b08297dbbd8d9e9c36311a7e3f6e233eec6))
* **free:** storage size in metrics, rollups and raw log retention ([#351](https://github.com/directionally-local/installer/issues/351)) ([fd6107d](https://github.com/directionally-local/installer/commit/fd6107d03b3df156f987ba4b251cfc5add00b496))


### Bug Fixes

* **free:** charge failed and cut-off requests a realistic estimate, not the reservation ([#353](https://github.com/directionally-local/installer/issues/353)) ([5e2e224](https://github.com/directionally-local/installer/commit/5e2e2240659f53cf5f450f18fba21a7765aeaef6))

## [0.45.1](https://github.com/directionally-local/installer/compare/v0.45.0...v0.45.1) (2026-11-23)


### Bug Fixes

* **deps:** install Autopilot 3.30.0 ([#340](https://github.com/directionally-local/installer/issues/340)) ([00fed7e](https://github.com/directionally-local/installer/commit/00fed7e0ebe1012c2f807aee2789cc798deee69d))

## [0.45.0](https://github.com/directionally-local/installer/compare/v0.44.0...v0.45.0) (2026-11-23)


### Features

* dl proxy and dl conductor, desktop apps on dl's free tier ([#334](https://github.com/directionally-local/installer/issues/334)) ([073810c](https://github.com/directionally-local/installer/commit/073810c6d58b96b72429be37275bfb8cf2493737))
* **free:** count dl.new link campaigns per day (visits, clicks, sign-ups) ([#337](https://github.com/directionally-local/installer/issues/337)) ([28a2262](https://github.com/directionally-local/installer/commit/28a22629713a3eec300fae909bfc31796f532712))
* **free:** Kimi K3.1 Pro is a dl Pro perk, with a weekly ration stated upfront ([#338](https://github.com/directionally-local/installer/issues/338)) ([46962c9](https://github.com/directionally-local/installer/commit/46962c9d125fdb7134521802d4a547d1d477e926))
* **laptop:** dl t3 runs T3 Code's server with Claude Code and OpenCode on free tokens ([#336](https://github.com/directionally-local/installer/issues/336)) ([9cda9be](https://github.com/directionally-local/installer/commit/9cda9be9f9e5de9d2b234a3191149bfee18fbcc0))


### Bug Fixes

* **deps:** install Autopilot 3.29.0 ([#339](https://github.com/directionally-local/installer/issues/339)) ([deb813a](https://github.com/directionally-local/installer/commit/deb813a8dd1f796da17912ef670a1aad5f4c80e0))

## [0.44.0](https://github.com/directionally-local/installer/compare/v0.43.0...v0.44.0) (2026-11-23)


### Features

* **free:** dl claude / dl opencode say Autopilot gets 2x the free allowance ([#328](https://github.com/directionally-local/installer/issues/328)) ([5496424](https://github.com/directionally-local/installer/commit/54964242925deb021f6bb9eb514d03ada692b744))
* **model:** default to vLLM; hide the experimental engine option for now ([#319](https://github.com/directionally-local/installer/issues/319)) ([316e227](https://github.com/directionally-local/installer/commit/316e2274b4f2a40e913a8bbfe7496c0fdfa2f737))


### Bug Fixes

* **deps:** install Autopilot 3.28.2 ([#329](https://github.com/directionally-local/installer/issues/329)) ([1bf8e05](https://github.com/directionally-local/installer/commit/1bf8e05c9980c6a7af550664e0ea6edd9f2dd180))
* **free:** dl status shows DeepSeek's allowance; precise model and GPT-6 refusals; Claude Code session ids ([#327](https://github.com/directionally-local/installer/issues/327)) ([68ffe4f](https://github.com/directionally-local/installer/commit/68ffe4f83d9cf90751c55026f6873abfc7d52271))

## [0.43.0](https://github.com/directionally-local/installer/compare/v0.42.0...v0.43.0) (2026-11-20)


### Features

* **free:** broadcasts can skip people who got an earlier broadcast (skipIfSent) ([#295](https://github.com/directionally-local/installer/issues/295)) ([044468d](https://github.com/directionally-local/installer/commit/044468db6f03bf6d64ed60c7cf3ef51f2b123a32))
* **free:** keep security work off GPT-6, serve it with DeepSeek only ([#300](https://github.com/directionally-local/installer/issues/300)) ([b616b73](https://github.com/directionally-local/installer/commit/b616b7313740f5a8180872c55ce01bb7a7a38c27))
* **free:** short automated description and safety label per session ([#299](https://github.com/directionally-local/installer/issues/299)) ([8c618ae](https://github.com/directionally-local/installer/commit/8c618ae0144e5a183eef4d054eed0d3397b5f8ab))


### Bug Fixes

* **deps:** install Autopilot 3.28.1 ([#302](https://github.com/directionally-local/installer/issues/302)) ([5ae1d4e](https://github.com/directionally-local/installer/commit/5ae1d4ecc1d08a9e52a6a602b6873bcba5d116f2))
* **free:** default dl opencode to DeepSeek V4.1 Flash ([#301](https://github.com/directionally-local/installer/issues/301)) ([46a8e7b](https://github.com/directionally-local/installer/commit/46a8e7b8977ede3cb7009103678c8c5dec3fabb1))
* **free:** read whole requests for abuse, not just the first 4 KB ([#303](https://github.com/directionally-local/installer/issues/303)) ([661b748](https://github.com/directionally-local/installer/commit/661b74861f3bdcb536e12357db9073d96f724754))
* **free:** start a checkout without a customer saved from an old Stripe account ([#293](https://github.com/directionally-local/installer/issues/293)) ([cbdda3a](https://github.com/directionally-local/installer/commit/cbdda3ae5aab752e7e8f220f75396ddb6e97fce9))

## [0.42.0](https://github.com/directionally-local/installer/compare/v0.41.0...v0.42.0) (2026-11-20)


### Features

* **agent:** pick the coding agent for the GPU box's own model ([#289](https://github.com/directionally-local/installer/issues/289)) ([46ab55a](https://github.com/directionally-local/installer/commit/46ab55ad927866c478905d1e6d3fa19804d34bd7))
* **ui:** team chat from the GPU first run, HTTPS only, admin in the browser, 2FA on ([#278](https://github.com/directionally-local/installer/issues/278)) ([0efd182](https://github.com/directionally-local/installer/commit/0efd1824a358cdf6e766688087ca5430847bbc54))


### Bug Fixes

* **deps:** install Autopilot 3.28.0 ([#292](https://github.com/directionally-local/installer/issues/292)) ([57fa89f](https://github.com/directionally-local/installer/commit/57fa89f68101b21a8479ed4a61d67f0be3422b2f))

## [0.41.0](https://github.com/directionally-local/installer/compare/v0.40.0...v0.41.0) (2026-11-19)


### Features

* dl opencode runs OpenCode on the free tier (every model) ([#288](https://github.com/directionally-local/installer/issues/288)) ([f4bb45e](https://github.com/directionally-local/installer/commit/f4bb45edb13ae28ba5914faad1f66628dd6533a3))


### Bug Fixes

* **free:** accept system-role messages on the Anthropic endpoint ([#285](https://github.com/directionally-local/installer/issues/285)) ([ebb600b](https://github.com/directionally-local/installer/commit/ebb600b31651c6def354c1aea3c4f7e5c5253e0c))
* **free:** DeepSeek requests may ask for up to 65,536 output tokens ([#283](https://github.com/directionally-local/installer/issues/283)) ([ba626a1](https://github.com/directionally-local/installer/commit/ba626a1ad573854cc98cb66d334d7ca5975d8d32))

## [0.40.0](https://github.com/directionally-local/installer/compare/v0.39.0...v0.40.0) (2026-11-19)


### Features

* dl claude runs Claude Code on the free tier (DeepSeek) ([#281](https://github.com/directionally-local/installer/issues/281)) ([ac9d257](https://github.com/directionally-local/installer/commit/ac9d2576dc38927df59262805cffca1c1a3b9e42))
* **model:** engine choice step for models the optimized engine serves ([#279](https://github.com/directionally-local/installer/issues/279)) ([4f43d24](https://github.com/directionally-local/installer/commit/4f43d249f63b0f02d8d2f70b3bbae16405432361))


### Bug Fixes

* **free:** exempt Pro from otherHarnessShare ([#282](https://github.com/directionally-local/installer/issues/282)) ([8c9b621](https://github.com/directionally-local/installer/commit/8c9b621d5f1bac1d99bde8599c93485aec7819ff))

## [0.39.0](https://github.com/directionally-local/installer/compare/v0.38.0...v0.39.0) (2026-11-18)


### Features

* **evals:** bring your data runs on promptfoo ([#276](https://github.com/directionally-local/installer/issues/276)) ([e3a7896](https://github.com/directionally-local/installer/commit/e3a78961290ecc798739973061eda2a8297efe5d))
* **model:** dl evals, bring your data ([#273](https://github.com/directionally-local/installer/issues/273)) ([a0a816e](https://github.com/directionally-local/installer/commit/a0a816e696585e6e78b2cecd821f201076bb9864))
* **ui:** dl ui runs Open WebUI as team chat next to the model ([#275](https://github.com/directionally-local/installer/issues/275)) ([ce63ed5](https://github.com/directionally-local/installer/commit/ce63ed5b7fde314169e3958c32d51f0750b03c8b))


### Bug Fixes

* **deps:** install Autopilot 3.27.0 ([#277](https://github.com/directionally-local/installer/issues/277)) ([450ebbc](https://github.com/directionally-local/installer/commit/450ebbc499e30595ff1b9ee715e72cf2709427fb))

## [0.38.0](https://github.com/directionally-local/installer/compare/v0.37.0...v0.38.0) (2026-11-18)


### Features

* **free:** referral bonus adds to the one-time trial ([#269](https://github.com/directionally-local/installer/issues/269)) ([25f1429](https://github.com/directionally-local/installer/commit/25f14295f049948e7fdb67cf856665274ac6043e))
* **model:** dl evals, bring your command, and the update gate ([#272](https://github.com/directionally-local/installer/issues/272)) ([5dd6bca](https://github.com/directionally-local/installer/commit/5dd6bcafcb0e404bfcb56bc81fedd792d23d3639))

## [0.37.0](https://github.com/directionally-local/installer/compare/v0.36.0...v0.37.0) (2026-11-18)


### Features

* **free:** web sign-up from dl.new with a one-time install command ([#264](https://github.com/directionally-local/installer/issues/264)) ([9a9f555](https://github.com/directionally-local/installer/commit/9a9f5556ca402139142ff8c43a9dfb9b41149461))


### Bug Fixes

* **deps:** install Autopilot 3.26.0 ([#266](https://github.com/directionally-local/installer/issues/266)) ([7068a6b](https://github.com/directionally-local/installer/commit/7068a6ba32ef2e3c37559ff1c442e2c0038498a4))

## [0.36.0](https://github.com/directionally-local/installer/compare/v0.35.1...v0.36.0) (2026-11-17)


### Features

* **free:** one-time trial for new accounts, with a paywall when it runs out ([6baab58](https://github.com/directionally-local/installer/commit/6baab5804902e1aecb779265593895c495bb18ab))
* **free:** one-time trial for new accounts, with a paywall when it runs out ([f165e3b](https://github.com/directionally-local/installer/commit/f165e3b957c5101673ab50efc65b68db42631133))


### Bug Fixes

* **deps:** install Autopilot 3.25.0 ([0c7f452](https://github.com/directionally-local/installer/commit/0c7f452cf88db4656a691dae78456ca40590529a))
* **deps:** install Autopilot 3.25.0 ([8c5c4c4](https://github.com/directionally-local/installer/commit/8c5c4c45b4180f963410638b09a64af4660e5323))

## [0.35.1](https://github.com/directionally-local/installer/compare/v0.35.0...v0.35.1) (2026-11-16)


### Bug Fixes

* **deps:** install Autopilot 3.23.0 ([#257](https://github.com/directionally-local/installer/issues/257)) ([3dcdef4](https://github.com/directionally-local/installer/commit/3dcdef4bfcd9150ae86ae8b4e6e35b6b743e34cc))
* **deps:** install Autopilot 3.24.0 ([566a243](https://github.com/directionally-local/installer/commit/566a243ec097f62bfb85d80013519d5e1e02d444))
* **deps:** install Autopilot 3.24.0 ([6643d92](https://github.com/directionally-local/installer/commit/6643d92e8ce75aa3fb9530d330212ab50512caff))
* **free:** Checkout asks only for the address it needs ([#258](https://github.com/directionally-local/installer/issues/258)) ([3d92df6](https://github.com/directionally-local/installer/commit/3d92df61911d4769f0ae33ec3ace28ee07bc6efc))

## [0.35.0](https://github.com/directionally-local/installer/compare/v0.34.0...v0.35.0) (2026-11-16)


### Features

* **free:** admin home shows the old Kimiflare admin dashboard's data ([#254](https://github.com/directionally-local/installer/issues/254)) ([9646491](https://github.com/directionally-local/installer/commit/9646491e931b31b0a713b79f79c39629b4bf85a1))
* **free:** email the owner when someone pays ([#253](https://github.com/directionally-local/installer/issues/253)) ([903c2bc](https://github.com/directionally-local/installer/commit/903c2bc102bf3c9cc7e33d0ee75a5a75e87578f6))


### Bug Fixes

* **free:** always send our own safety_identifier to OpenAI ([#256](https://github.com/directionally-local/installer/issues/256)) ([100f330](https://github.com/directionally-local/installer/commit/100f330d61f652714375f6e2ca02cf7f7338ded7))
* **free:** home "Who's using it?" uses live budget counters, skips blocked accounts ([#251](https://github.com/directionally-local/installer/issues/251)) ([c8af739](https://github.com/directionally-local/installer/commit/c8af739101912c184a413bbf8219f6d1416ee5dd))

## [0.34.0](https://github.com/directionally-local/installer/compare/v0.33.0...v0.34.0) (2026-11-13)


### Features

* run the --workspace agent as the folder's owner, with its home outside the workspace ([#249](https://github.com/directionally-local/installer/issues/249)) ([fa1a1b6](https://github.com/directionally-local/installer/commit/fa1a1b6793de070965970c65c91d5fc95776eaca))

## [0.33.0](https://github.com/directionally-local/installer/compare/v0.32.0...v0.33.0) (2026-11-13)


### Features

* dl model up --workspace runs Autopilot in a Hotcell sandbox beside the model ([#245](https://github.com/directionally-local/installer/issues/245)) ([92c0e2f](https://github.com/directionally-local/installer/commit/92c0e2f985bb2cffc2de3060fb92e0094cc7317c))

## [0.32.0](https://github.com/directionally-local/installer/compare/v0.31.0...v0.32.0) (2026-11-13)


### Features

* dl model up/update --image runs a catalog entry in another container image ([#243](https://github.com/directionally-local/installer/issues/243)) ([124b53c](https://github.com/directionally-local/installer/commit/124b53c351c130528740a7652fa554a6133c629c))

## [0.31.0](https://github.com/directionally-local/installer/compare/v0.30.1...v0.31.0) (2026-11-13)


### Features

* catalog entries for DeepSeek V4.1 Flash (1017) and GLM-5.3-Flash ([cdb2249](https://github.com/directionally-local/installer/commit/cdb2249ad9b17ba6a93cae02b499bd363a946d61))
* detect every GPU and its links, and pick a multi-GPU layout ([5a9bf53](https://github.com/directionally-local/installer/commit/5a9bf53565f28a91908b4b87acb7ed141ac79cd3))
* dl model up --plan prints the command and memory math, running nothing ([3a47d4f](https://github.com/directionally-local/installer/commit/3a47d4f9d93be0821c10d9910ce04e2256352db2))
* named model deployments, each pinned to its own GPUs ([2254660](https://github.com/directionally-local/installer/commit/22546608f3a49f34e27f286f1b14027e724cf2fe))
* preflight GPU memory, host RAM, disk and driver before any download ([e0bd835](https://github.com/directionally-local/installer/commit/e0bd835287f3d8c6eb8d7119c51f48524409dbfc))
* SGLang as a second engine behind the same interface as vLLM ([82eb6c4](https://github.com/directionally-local/installer/commit/82eb6c4be9d01b8859c3b7efa0e471687e1c9452))

## [0.30.1](https://github.com/directionally-local/installer/compare/v0.30.0...v0.30.1) (2026-11-13)


### Bug Fixes

* model smoke tests share one IPv4 base URL, log every request, and keep the container on failure ([#238](https://github.com/directionally-local/installer/issues/238)) ([5759b6b](https://github.com/directionally-local/installer/commit/5759b6b3981dbff92a5e25fc8c86f766ba7feac3))

## [0.30.0](https://github.com/directionally-local/installer/compare/v0.29.0...v0.30.0) (2026-11-13)


### Features

* **free:** tokens and users per upstream on the admin dashboard, with an all-time view ([#235](https://github.com/directionally-local/installer/issues/235)) ([31c6d10](https://github.com/directionally-local/installer/commit/31c6d101d66440e0117619760e3e7ecf33f67e83))
* **free:** two weekly budgets, generous DeepSeek and tighter GPT-6 ([#237](https://github.com/directionally-local/installer/issues/237)) ([b8561ed](https://github.com/directionally-local/installer/commit/b8561ed5beea878c426ce27097bb1a9ae8db498e))


### Bug Fixes

* **deps:** install Autopilot 3.22.0 ([#239](https://github.com/directionally-local/installer/issues/239)) ([ee565a6](https://github.com/directionally-local/installer/commit/ee565a6bbe3aec6a437e968f9bf6eac2c25bae9a))

## [0.29.0](https://github.com/directionally-local/installer/compare/v0.28.0...v0.29.0) (2026-11-12)


### Features

* **free:** dl Pro at $3.99/month, dollar top-ups, and a bounded admin people list ([#232](https://github.com/directionally-local/installer/issues/232)) ([dcd850c](https://github.com/directionally-local/installer/commit/dcd850cbaa9355a91d0077c9d8e6f19d36136270))


### Bug Fixes

* accept GPU detections whose tool didn't answer in the free tier's GPU counts ([#231](https://github.com/directionally-local/installer/issues/231)) ([cc04c0f](https://github.com/directionally-local/installer/commit/cc04c0f2ca54d2862fc56d0686d4cfd1c836de6c))
* **deps:** install Autopilot 3.21.0 ([#234](https://github.com/directionally-local/installer/issues/234)) ([e757ed0](https://github.com/directionally-local/installer/commit/e757ed09bdf4001e6b36fd7da3e16c7f26e94aff))
* **free:** GET /admin/people no longer starts three Durable Object calls per ([dcd850c](https://github.com/directionally-local/installer/commit/dcd850cbaa9355a91d0077c9d8e6f19d36136270))

## [0.28.0](https://github.com/directionally-local/installer/compare/v0.27.0...v0.28.0) (2026-11-12)


### Features

* **free:** a grant also sets a personal weekly dollar cap ([#227](https://github.com/directionally-local/installer/issues/227)) ([8b671af](https://github.com/directionally-local/installer/commit/8b671afa56c09d05484e824f69e0e9be1385d461))


### Bug Fixes

* **deps:** install Autopilot 3.20.1 ([#230](https://github.com/directionally-local/installer/issues/230)) ([5a1277e](https://github.com/directionally-local/installer/commit/5a1277e040e7749a2a1e046fde8b7e7d0fae9d0c))
* **model:** GPU run findings: thinking-safe smoke tests, progress, picker, short lines, failure details ([#229](https://github.com/directionally-local/installer/issues/229)) ([5a344cf](https://github.com/directionally-local/installer/commit/5a344cf8d7bde6f611d3d9a9da5a9a3bb1f6f658))

## [0.27.0](https://github.com/directionally-local/installer/compare/v0.26.0...v0.27.0) (2026-11-11)


### Features

* keep an optional email with a GPU early-access yes ([#224](https://github.com/directionally-local/installer/issues/224)) ([70940eb](https://github.com/directionally-local/installer/commit/70940eb6965bd1645c8b20ce9a98d437a51eb007))


### Bug Fixes

* **deps:** install Autopilot 3.20.0 ([#226](https://github.com/directionally-local/installer/issues/226)) ([247dfbe](https://github.com/directionally-local/installer/commit/247dfbebf51e54ea436cb97a500eb617fac95a21))

## [0.26.0](https://github.com/directionally-local/installer/compare/v0.25.0...v0.26.0) (2026-11-11)


### Features

* run dl model up from Autopilot's GPU first run, and count it ([#219](https://github.com/directionally-local/installer/issues/219)) ([0cfd965](https://github.com/directionally-local/installer/commit/0cfd9656c827d9bd041d938486e841fdaf908db1))


### Bug Fixes

* **deps:** install Autopilot 3.19.0 ([#220](https://github.com/directionally-local/installer/issues/220)) ([a154505](https://github.com/directionally-local/installer/commit/a154505b7a8d8ed70d63d6d847f20dc6a4adca99))

## [0.25.0](https://github.com/directionally-local/installer/compare/v0.24.0...v0.25.0) (2026-11-11)


### Features

* **free:** a plain-language admin home screen ([#209](https://github.com/directionally-local/installer/issues/209)) ([215161c](https://github.com/directionally-local/installer/commit/215161cd2e8b35e408e10d62fe203483dbef90dc))
* **model:** dl model bench with concurrency sweep\n\n1/8/32 concurrent streaming requests against the active model: TTFT p50/p95\nand aggregate decode tok/s per level, plus prefix cache hit rate from vLLM\nlogs.\n\nCo-authored-by: dl &lt;dl@directionallylocal.com&gt; ([5249a93](https://github.com/directionally-local/installer/commit/5249a933fedbe3df33a54df3bb501dd0db2940eb))
* **model:** per-model GPU reservation and VRAM-aware side-by-side updates ([70ad56a](https://github.com/directionally-local/installer/commit/70ad56a80a70a74008318895b93189b9002f6ada))
* **model:** per-run logs in ~/.directionallylocal/logs ([ed523fd](https://github.com/directionally-local/installer/commit/ed523fd2bb157b0d671edeb86381df63400a091e))


### Bug Fixes

* **free:** close three free tier sign-up farm holes ([#214](https://github.com/directionally-local/installer/issues/214)) ([108f11f](https://github.com/directionally-local/installer/commit/108f11f595186d3b2375e8f40f720e4c6f615f24))
* **free:** look up GitHub users with the OAuth app's credentials ([#212](https://github.com/directionally-local/installer/issues/212)) ([9b3e81e](https://github.com/directionally-local/installer/commit/9b3e81ea6517863073c1015ac27dfa14cfa687ef))
* **free:** make free tier server keys by request ([#216](https://github.com/directionally-local/installer/issues/216)) ([ea3b043](https://github.com/directionally-local/installer/commit/ea3b043d3bea04b64ec3dfb2a1c0061d3548760d))
* **free:** record OpenAI's credit in the daily per-provider spend ([#211](https://github.com/directionally-local/installer/issues/211)) ([adf0fbc](https://github.com/directionally-local/installer/commit/adf0fbc0839da32306880f69689201a00b46e62b))
* **model:** floor the decode window so short replies can't inflate tok/s ([50f1043](https://github.com/directionally-local/installer/commit/50f1043059af862156bd717e2fa8b3f27bf347f1))
* **model:** incumbent smoke re-test warns instead of aborting the switch ([6f29b3e](https://github.com/directionally-local/installer/commit/6f29b3e556e3cbe92f432736d5e66680026dc071))
* **model:** measure decode-only tok/s in the smoke test ([a1fc7cf](https://github.com/directionally-local/installer/commit/a1fc7cf01a9772852c7b6d6ef0d7df5fb42eba8e))
* **model:** probe nvidia-ctk instead of nvidia-container-cli ([1a5d7cd](https://github.com/directionally-local/installer/commit/1a5d7cd8a20e5ce783a152533e8b73ac507d3f1e))
* **model:** route dl model bench to the GPU dispatcher; fix bench output length\n\ndl model bench was swallowed by the model picker. Bench now pins output\nlength with ignore_eos so decode tok/s is measured over a fixed 512-token\nwindow.\n\nCo-authored-by: dl &lt;dl@directionallylocal.com&gt; ([ad2c037](https://github.com/directionally-local/installer/commit/ad2c037924e46b8381c95e71a67a528843451a24))
* **model:** use fixed-length bench for update comparisons ([55f3666](https://github.com/directionally-local/installer/commit/55f3666790cdfe28dee26a8533bca7dfade28467))
* **model:** use fixed-length bench for update comparisons ([ac20d3c](https://github.com/directionally-local/installer/commit/ac20d3c8f9561d48ee3c221bb9beeaa5e4f75ca2))

## [0.24.0](https://github.com/directionally-local/installer/compare/v0.23.0...v0.24.0) (2026-11-10)


### Features

* **free:** Health view on the admin dashboard ([#206](https://github.com/directionally-local/installer/issues/206)) ([8ddcdf4](https://github.com/directionally-local/installer/commit/8ddcdf4bc3a9aad4d34a0f1da424e127ae30a5e1))
* **free:** re-check admin-set Starter accounts when asked ([#200](https://github.com/directionally-local/installer/issues/200)) ([319c0cd](https://github.com/directionally-local/installer/commit/319c0cd2fc5b508ae642b849d3aff061ba527c93))


### Bug Fixes

* **free:** hold in-flight estimates against the weekly dollar cap ([#208](https://github.com/directionally-local/installer/issues/208)) ([3abed56](https://github.com/directionally-local/installer/commit/3abed5694cecfe982bc6a5e5d0d877c3a68e59e5))
* **install:** clear errors on Linux systems nodejs.org's Node can't run, with a reason in the count ([#207](https://github.com/directionally-local/installer/issues/207)) ([04f3a3b](https://github.com/directionally-local/installer/commit/04f3a3bf44c8a71e7ba9f750759758832ab6a6da))
* register vLLM's keyless route with --keyless ([#196](https://github.com/directionally-local/installer/issues/196)) ([976feb3](https://github.com/directionally-local/installer/commit/976feb37ebbfb4a2f1d878f0b5b3c1e5eb120c99))

## [0.23.0](https://github.com/directionally-local/installer/compare/v0.22.1...v0.23.0) (2026-11-10)


### Features

* **free:** basic level, access requests from dl, retention on people who could use dl ([#198](https://github.com/directionally-local/installer/issues/198)) ([84cc6b8](https://github.com/directionally-local/installer/commit/84cc6b81f0d7854ff19a08c0f604e5038168445e))
* **free:** daily cohort retention on the admin dashboard ([#188](https://github.com/directionally-local/installer/issues/188)) ([fbc0453](https://github.com/directionally-local/installer/commit/fbc045367add789217204ba6ac4ce0ee9cc94fbf))
* **free:** link the community discord in the welcome emails ([#193](https://github.com/directionally-local/installer/issues/193)) ([ce37ee5](https://github.com/directionally-local/installer/commit/ce37ee59d8634f3b34739347f78161ce2fe1c98a))
* **free:** send user emails through Cloudflare Email Service ([#190](https://github.com/directionally-local/installer/issues/190)) ([d14d046](https://github.com/directionally-local/installer/commit/d14d04602ee673c6d67a34671c507379af288095))
* **free:** Tools tab to give free tokens by GitHub username and write an email ([#192](https://github.com/directionally-local/installer/issues/192)) ([d6d381f](https://github.com/directionally-local/installer/commit/d6d381fb48c41fbf1ac3628e52c7bb88203d2294))


### Bug Fixes

* **deps:** install Autopilot 3.17.0 ([#199](https://github.com/directionally-local/installer/issues/199)) ([d9cc0e2](https://github.com/directionally-local/installer/commit/d9cc0e2f2acc9f3a5c3dca60e4a82fe407ae4d7c))
* **free:** one Spend card across providers on the admin dashboard ([#195](https://github.com/directionally-local/installer/issues/195)) ([8b331b8](https://github.com/directionally-local/installer/commit/8b331b8ffee0e5fe7c70a5295bc4928ead63af0b))

## [0.22.1](https://github.com/directionally-local/installer/compare/v0.22.0...v0.22.1) (2026-11-09)


### Bug Fixes

* **free:** send GPT-6 through OpenAI's Responses API so tools and reasoning work together ([#186](https://github.com/directionally-local/installer/issues/186)) ([2c65501](https://github.com/directionally-local/installer/commit/2c655012b605a29f34f52963dcc7dc318354fb3d))

## [0.22.0](https://github.com/directionally-local/installer/compare/v0.21.0...v0.22.0) (2026-11-09)


### Features

* add dl model up/update/rollback/status for local vLLM ([93e39cd](https://github.com/directionally-local/installer/commit/93e39cd2a60273bc783bee3fea476a5fa2a0296e))
* add dl model up/update/rollback/status for local vLLM ([8c965d1](https://github.com/directionally-local/installer/commit/8c965d1cf956423f570780e672e71e3e08c608c6))
* **free:** accounts below the bar are told who free tokens are for and how to ask for credits ([#181](https://github.com/directionally-local/installer/issues/181)) ([e16c6cb](https://github.com/directionally-local/installer/commit/e16c6cb2767c4094662c6e0814c36440cec5e314))
* **free:** additional account signals with private thresholds for Full ([#183](https://github.com/directionally-local/installer/issues/183)) ([34083dc](https://github.com/directionally-local/installer/commit/34083dc486e919137855f218fd7dd581e401a002))
* **free:** an email at each spend milestone: $50, $100, $200 and on ([#182](https://github.com/directionally-local/installer/issues/182)) ([2fc8607](https://github.com/directionally-local/installer/commit/2fc8607048365ba0d77fe73690dcda6ed08a176f))


### Bug Fixes

* **deps:** install Autopilot 3.16.0 ([#184](https://github.com/directionally-local/installer/issues/184)) ([56840b2](https://github.com/directionally-local/installer/commit/56840b281fd3413dd9a37a8dfa7375b0317eea18))
* **free:** one free account per inbox, blocked inboxes and domains, and a daily cap per email domain ([#180](https://github.com/directionally-local/installer/issues/180)) ([d3ebc96](https://github.com/directionally-local/installer/commit/d3ebc969f9643d05abd760d5659f1d28d387cd64))
* **setup:** reuse Autopilot's provider instead of asking again ([62870c8](https://github.com/directionally-local/installer/commit/62870c8d2d2183742411da76ab086a9b95468dca))
* **setup:** reuse Autopilot's provider instead of asking again ([5243507](https://github.com/directionally-local/installer/commit/5243507c20f249cf763c9ad1769179581c65767c)), closes [#103](https://github.com/directionally-local/installer/issues/103) [#111](https://github.com/directionally-local/installer/issues/111)

## [0.21.0](https://github.com/directionally-local/installer/compare/v0.20.0...v0.21.0) (2026-11-08)


### Features

* **free:** a simple admin view, readable at a glance ([74bd4fc](https://github.com/directionally-local/installer/commit/74bd4fca6c3be46c0643dc7686a4d1ee1ccdf20a))
* **free:** a simple admin view, readable at a glance ([56119f3](https://github.com/directionally-local/installer/commit/56119f38ca54d327f2fbd6f7831448a777bcb1ef))
* **free:** emails to users through Resend ([ecb6167](https://github.com/directionally-local/installer/commit/ecb616731a46ef7b248b602411ad9369b9e9214b))
* **free:** free tokens inside dl only ([62f359d](https://github.com/directionally-local/installer/commit/62f359dbb001e9a914934042c8bf6d574d355a18))
* **free:** free tokens inside dl only ([a39a72c](https://github.com/directionally-local/installer/commit/a39a72c9ba60de6392a7986d7df6664047708858))


### Bug Fixes

* **deps:** bump autopilot-ai ([#169](https://github.com/directionally-local/installer/issues/169)) ([89aeebf](https://github.com/directionally-local/installer/commit/89aeebf7d1d8bd62438ad35cc07b431cf731bb8d))
* **deps:** install Autopilot 3.15.0 ([a82f2e5](https://github.com/directionally-local/installer/commit/a82f2e55c877459837c1daf03459a93c32a54bb0))
* **free:** a request the caller hung up on is no longer OpenRouter cash or a full charge ([74fb285](https://github.com/directionally-local/installer/commit/74fb2855287024aece1de9bef328c2e6297285cc))
* **free:** a second session of the same sign-in isn't signed out when it refreshes late ([751a498](https://github.com/directionally-local/installer/commit/751a498a4f11b3e760810fe0b1e9bc5c1c77ecf6))

## [0.20.0](https://github.com/directionally-local/installer/compare/v0.19.1...v0.20.0) (2026-11-06)


### Features

* **free:** account levels make farming unprofitable without turning away developers ([0418a5b](https://github.com/directionally-local/installer/commit/0418a5ba9b4afc8d6a7c3f3c7a95b064d2bac2ee))
* **free:** OpenAI is the default provider, with DeepSeek as the fallback ([e28a6e0](https://github.com/directionally-local/installer/commit/e28a6e0c6bc96e0f991f860e447ba9c5f91682d0))
* **free:** OpenAI is the default provider, with DeepSeek as the fallback ([c4f064f](https://github.com/directionally-local/installer/commit/c4f064fc879e27849551692f11e3a8ce687eb6ae))
* **free:** sign-in asks for a contact email, and Starter can redeem an invite ([905d735](https://github.com/directionally-local/installer/commit/905d73541091c9f8e0b69f46ad3d7041bc6be9cb))
* **free:** Starter accounts are served, not refused ([5b63266](https://github.com/directionally-local/installer/commit/5b63266ed736ecbf83e16f0bf277aa8926d170f4))


### Bug Fixes

* **deps:** install Autopilot 3.14.0 ([85ce6ba](https://github.com/directionally-local/installer/commit/85ce6bae93b0adec09e4be799f6fe4eedd546ce6))
* **free:** Sol and Astra fall back to DeepSeek too, and the cap is $20 ([f9908f1](https://github.com/directionally-local/installer/commit/f9908f1668f88dfee156efb56b889f649834b181))
* **free:** the dashboard's Block and "Serve from" buttons work again ([869621c](https://github.com/directionally-local/installer/commit/869621c7d4237cf780c6071559c62a82aea88498))
* **free:** the dashboard's Block and "Serve from" buttons work again ([8739562](https://github.com/directionally-local/installer/commit/8739562e55b353a44babf05765d9ddef9542b902))
* **free:** the Luminal slow-down email needs at least 3 failures ([15afb30](https://github.com/directionally-local/installer/commit/15afb30f8a663e7e203c17a9c6f1751c74e0f42f))
* **free:** the Luminal slow-down email needs at least 3 failures ([8a2d3c4](https://github.com/directionally-local/installer/commit/8a2d3c4e37a320aca43d8b22c325a38463dc00fe))

## [0.19.1](https://github.com/directionally-local/installer/compare/v0.19.0...v0.19.1) (2026-11-06)


### Bug Fixes

* everything a user's machine fetches or runs goes through dl.new ([0bdaa3e](https://github.com/directionally-local/installer/commit/0bdaa3e8613ef6e7c2b886b7cc2e3b0ad3d738cd))

## [0.19.0](https://github.com/directionally-local/installer/compare/v0.18.1...v0.19.0) (2026-11-05)


### Features

* **free:** a public /v1/status says whether new users get free tokens, a waitlist, or a pause ([0cce1b9](https://github.com/directionally-local/installer/commit/0cce1b9ca27b5bd3dd5a6d0f9140f1570126a205))


### Bug Fixes

* **deps:** install Autopilot 3.13.0 ([e7a2648](https://github.com/directionally-local/installer/commit/e7a26480ae83db18ab0901a26495343872858820))
* **deps:** install Autopilot 3.13.0 ([74e7175](https://github.com/directionally-local/installer/commit/74e71755eb58187b68d0e9986dfa0d84a9014702))

## [0.18.1](https://github.com/directionally-local/installer/compare/v0.18.0...v0.18.1) (2026-11-05)


### Bug Fixes

* **deps:** install Autopilot 3.12.0 ([7d7c8aa](https://github.com/directionally-local/installer/commit/7d7c8aa1eb46ccbd03b7d0cc6357d6696db51a04))

## [0.18.0](https://github.com/directionally-local/installer/compare/v0.17.0...v0.18.0) (2026-11-05)


### Features

* dl uninstall works on laptops; a read-only shell rc no longer fails the install ([87fdcf2](https://github.com/directionally-local/installer/commit/87fdcf28318d8a28306e43fc925ff58991b32b0c))
* dl uninstall works on laptops; a read-only shell rc no longer fails the install ([1e1578c](https://github.com/directionally-local/installer/commit/1e1578c99658fca3b00b78ef8a875a9772f4020b))
* dl update updates dl, and every update hint says dl update ([19ba2d3](https://github.com/directionally-local/installer/commit/19ba2d3986c50532e245590d002029f09ee30f08))
* **free:** email fast when Luminal slows people down, and switch upstream from /admin ([5d8ac08](https://github.com/directionally-local/installer/commit/5d8ac081b69728a237d8efedbe55ae627dd56ed2))
* **free:** POST /v1/feedback emails the owner, with replies going to the person ([ff5433f](https://github.com/directionally-local/installer/commit/ff5433f3d30b8d9f63e9265fb6c3a5a70aa32c2f))


### Bug Fixes

* **deps:** install Autopilot 3.11.0 ([c79debf](https://github.com/directionally-local/installer/commit/c79debfbb33e35d2d4132ceda3e2cdbf2d68c054))

## [0.17.0](https://github.com/directionally-local/installer/compare/v0.16.0...v0.17.0) (2026-11-05)


### Features

* **install:** root gets the coding agent like everyone; the server setup only with DL_MODE=server ([574ed19](https://github.com/directionally-local/installer/commit/574ed1921690d5f45e8a4b3bc03f193d0b1bcf52))
* **install:** root gets the coding agent like everyone; the server setup only with DL_MODE=server ([01b91e8](https://github.com/directionally-local/installer/commit/01b91e87c8ae3bf033303badeaaf3199810159d7))

## [0.16.0](https://github.com/directionally-local/installer/compare/v0.15.0...v0.16.0) (2026-11-05)


### Features

* **free:** admin in the dl brand, credit-only budget, abuse section with block ([c6fa1f1](https://github.com/directionally-local/installer/commit/c6fa1f104255407979a46ab0085b04ebbed6ac66))
* **free:** admin in the dl brand, credit-only budget, abuse section with block ([b221151](https://github.com/directionally-local/installer/commit/b2211511eb06177e2f19675446ce9af3b732bb81))
* **free:** email the first sign-up and a daily digest ([e34326c](https://github.com/directionally-local/installer/commit/e34326c7a67a38ecff644e064fd558696e683845))
* **free:** email the first sign-up and a daily digest ([dc09b43](https://github.com/directionally-local/installer/commit/dc09b431a7924caa083eaff46f8d4ece024db59f))


### Bug Fixes

* **deps:** install Autopilot 3.10.1 ([b3dbfea](https://github.com/directionally-local/installer/commit/b3dbfeafd66b49edc2fd4b252b2f0801597e8925))
* **deps:** install Autopilot 3.10.1 ([984b2a8](https://github.com/directionally-local/installer/commit/984b2a828f49f704b8be105e436b54eff26cd9ee))
* **free:** digest money lines in Luminal credit only ([b2fba25](https://github.com/directionally-local/installer/commit/b2fba25d8d937692604de7e253f9173e1c087035))
* **free:** the free tier calls OpenRouter only if the service has an OpenRouter key ([df0d5ef](https://github.com/directionally-local/installer/commit/df0d5eff5f7ceaf30fd3296597e87b0d77e27642))
* **free:** the free tier calls OpenRouter only if the service has an OpenRouter key ([89201cf](https://github.com/directionally-local/installer/commit/89201cf6512e87b6631e877d4d55baa781baa860))

## [0.15.0](https://github.com/directionally-local/installer/compare/v0.14.0...v0.15.0) (2026-11-05)


### Features

* **free:** dl brand for the sign-in pages ([58930d9](https://github.com/directionally-local/installer/commit/58930d96aa7b5eb1d8cb18a598eb2a52184904a0))
* **free:** dl brand for the sign-in pages ([e40f065](https://github.com/directionally-local/installer/commit/e40f065d3106f78e034fc21f70c7c1350e3d1ceb))
* **free:** key per-IP limits on the IPv6 /64 and require some GitHub activity ([5a309cf](https://github.com/directionally-local/installer/commit/5a309cf68d7159f808eb88a4366b8f48ba90806d))
* **free:** the consent notice is one line with the full list a click away, and says dl ([363e037](https://github.com/directionally-local/installer/commit/363e037c47274182a624c79cc6b20ded7eca4353))


### Bug Fixes

* **deps:** install Autopilot 3.10.0, and tell it dl's version and update command ([87a1000](https://github.com/directionally-local/installer/commit/87a10008dfa647334804f664463d4178b7603090))
* **deps:** install Autopilot 3.10.0, and tell it dl's version and update command ([f6170e7](https://github.com/directionally-local/installer/commit/f6170e7b9f1069ba491fa65fed6ef4540c0d7490))
* **deps:** install Autopilot 3.9.0 ([3677e0a](https://github.com/directionally-local/installer/commit/3677e0a46da7e249f8abceeeeb897aa133f98447))
* **free:** a top-up's checkout returns to the success page with product=topup ([2de6642](https://github.com/directionally-local/installer/commit/2de66424a9d170fb0f6d3e4fd8d3c5e6264b7c44))
* **free:** a top-up's checkout returns with product=topup ([f8c01d2](https://github.com/directionally-local/installer/commit/f8c01d27badbd18dfe5a7a3e8898a19d5239f3f7))

## [0.14.0](https://github.com/directionally-local/installer/compare/v0.13.0...v0.14.0) (2026-11-04)


### Features

* count install script downloads and finished installs for the funnel ([6a2abdd](https://github.com/directionally-local/installer/commit/6a2abdd433b24e89de758e95dfbf8eb652d49b1c))
* **free:** show the invite link on the sign-in success page ([b2e8957](https://github.com/directionally-local/installer/commit/b2e89572bbba79729e0c7763e906728205410a8e))
* **free:** show the invite link on the sign-in success page ([0b530c2](https://github.com/directionally-local/installer/commit/0b530c2f7f3bd09736726c526bd342b62f1f726b))
* install funnel — count script downloads and finished installs ([bd2fcb0](https://github.com/directionally-local/installer/commit/bd2fcb0ad9eb5bfd888ce38b370b44a0ec281f56))
* **install:** install dl from one prebuilt bundle per platform ([1f9f228](https://github.com/directionally-local/installer/commit/1f9f2280fb5354375c8723d84a025df6e1a10f87))
* **install:** show what the install is doing, and download less on a laptop ([5d104d2](https://github.com/directionally-local/installer/commit/5d104d281b5ae133660c9870b784801e7d30f5c0))
* **install:** show what the install is doing, and download less on a laptop ([7519ba4](https://github.com/directionally-local/installer/commit/7519ba4bdd20c80e1aa7f0cfcaf0ae3262cfb004))


### Bug Fixes

* **deps:** install Autopilot 3.8.0 ([1eab8cd](https://github.com/directionally-local/installer/commit/1eab8cde37cb141ccbbd8a5c678f3735c11d88c0))
* install.sh's exit trap is a function, for shellcheck ([a5cc5c2](https://github.com/directionally-local/installer/commit/a5cc5c2d92088f0e90bb80021b63b82295348360))

## [0.13.0](https://github.com/directionally-local/installer/compare/v0.12.0...v0.13.0) (2026-11-04)


### Features

* **free:** land Stripe billing ([#117](https://github.com/directionally-local/installer/issues/117)) and the Luminal upstream ([#119](https://github.com/directionally-local/installer/issues/119)) on main ([52887dc](https://github.com/directionally-local/installer/commit/52887dcdd83ae2360ffe4a577379d52eb639bd8b))
* **free:** link the privacy policy and terms on the sign-in pages ([e0f93c9](https://github.com/directionally-local/installer/commit/e0f93c9d96dc06bf775728f9e14cc417df317139))
* **free:** open sign-up with a queue, referrals, spend alerts and launch dashboard ([76d26a7](https://github.com/directionally-local/installer/commit/76d26a71a5991cec1cecd0203c6909f8433bad47))
* **free:** serve the free tier from Luminal on prepaid credit ([579c869](https://github.com/directionally-local/installer/commit/579c8695df705d9f3cf36e049ed6c1ce44003a2d))
* **laptop:** pass an invite link's DL_REFERRAL through to Autopilot ([79149ef](https://github.com/directionally-local/installer/commit/79149ef56eeaef53332d8856ffab88c20cf2e1a3))


### Bug Fixes

* **deps:** install Autopilot 3.7.0 ([577a17b](https://github.com/directionally-local/installer/commit/577a17ba0fc184383ea3bb388e1d2cbfc1b38cc4))
* **deps:** install Autopilot 3.7.0 ([f3f8f2e](https://github.com/directionally-local/installer/commit/f3f8f2e1b50bee0cf58cf18e623e8930c58a7788))

## [0.12.0](https://github.com/directionally-local/installer/compare/v0.11.0...v0.12.0) (2026-11-04)


### Features

* **free:** steer around a failing OpenRouter host; sign-in codes last 15 minutes ([c58af05](https://github.com/directionally-local/installer/commit/c58af0583327e59748ae434a6b0e64b4ce7c2717))
* **free:** steer around a failing OpenRouter host; sign-in codes last 15 minutes ([f3435b5](https://github.com/directionally-local/installer/commit/f3435b58f66c739e9b80005b8a6c81c4ad70da1a))
* **laptop:** dl status shows the free tier account ([38ac660](https://github.com/directionally-local/installer/commit/38ac660a212b847958da5dfabbef8c832123929d))
* **laptop:** dl status shows the free tier account ([2b491f2](https://github.com/directionally-local/installer/commit/2b491f2dfb548673c82aeabfcad4dfae4db3de15))


### Bug Fixes

* **deps:** install Autopilot 3.6.0 ([bae53ab](https://github.com/directionally-local/installer/commit/bae53ab9ea244602fc89b0c7785d7b3e640d0040))
* **deps:** install Autopilot 3.6.0 ([bb74c31](https://github.com/directionally-local/installer/commit/bb74c31fdcdfc19e39e279284a857c8de8333489))
* **laptop:** dl status says when sign-in is unfinished; one PATH hint after install ([40c5b36](https://github.com/directionally-local/installer/commit/40c5b361fbdeccb4f9ec6a4dbfa83c878f9e323d))
* **laptop:** dl status says when sign-in is unfinished; one PATH hint after install ([6b33842](https://github.com/directionally-local/installer/commit/6b33842d82cf1f4375d1440d9b3c99dfee42baf3))

## [0.11.0](https://github.com/directionally-local/installer/compare/v0.10.1...v0.11.0) (2026-11-03)


### Features

* dl --from-claude-code and an opt-in Claude Code limit hook ([93d1af8](https://github.com/directionally-local/installer/commit/93d1af87d5813f4b2c286bec98af2ea473a6bdb1))
* **free:** admin dashboard for weekly actives, retention, cost and limits ([c5bc449](https://github.com/directionally-local/installer/commit/c5bc4496fd2bbc9d169d5f70eab88dc3158617b1))


### Bug Fixes

* **deps:** install Autopilot 3.5.0 ([104bac9](https://github.com/directionally-local/installer/commit/104bac904f6505ebd7d0effa81631d0d8be0bc5a))
* **free:** admin sign-in uses the registered OAuth callback ([7ee6bff](https://github.com/directionally-local/installer/commit/7ee6bffdebe3b25b0fd27e7e2a42bd67a11d7590))
* **laptop:** clearer dl run question, never downgrade a server, install-aware update hints ([379271f](https://github.com/directionally-local/installer/commit/379271fc85ac2d8b37463b9f4897416dabcbf440))

## [0.10.1](https://github.com/directionally-local/installer/compare/v0.10.0...v0.10.1) (2026-11-03)


### Bug Fixes

* **deps:** install Autopilot 3.3.0 ([90d648f](https://github.com/directionally-local/installer/commit/90d648ffe248cd498390f01452c81a566dec49cd))
* **install:** dl works in the same terminal, one Node copy, no leftover caches ([79428de](https://github.com/directionally-local/installer/commit/79428dec17b918163e3c406223e95be0c37355ae))
* **install:** spell out the PATH check as an if, for older shellcheck ([b24936d](https://github.com/directionally-local/installer/commit/b24936d3d76b1fd01e31577779fb42fc4d2deb22))
* **laptop:** dl status reports a laptop install; tell Autopilot dl launched it ([acb4aef](https://github.com/directionally-local/installer/commit/acb4aefbc2a25bc54d6969cba97b987d2c616def))

## [0.10.0](https://github.com/directionally-local/installer/compare/v0.9.4...v0.10.0) (2026-11-03)


### Features

* **free:** cached tokens at real cost, sign-out that revokes, server keys ([#95](https://github.com/directionally-local/installer/issues/95)) ([096dbfe](https://github.com/directionally-local/installer/commit/096dbfe859196ffca4e5aeac5bb31adc4e8a9c9c))
* **free:** free managed tier service MVP ([#84](https://github.com/directionally-local/installer/issues/84)) ([1e2f1f6](https://github.com/directionally-local/installer/commit/1e2f1f61c2a566278c49a7390e6d42a83ff414a3))
* **free:** open admission, distinct refusals, runtime limits, pause wording ([#91](https://github.com/directionally-local/installer/issues/91)) ([f944453](https://github.com/directionally-local/installer/commit/f944453a1590e0a3c78595575079e01d41e26af0))
* **free:** route to the cheapest full-precision host that doesn't collect prompts ([#96](https://github.com/directionally-local/installer/issues/96)) ([27e80cf](https://github.com/directionally-local/installer/commit/27e80cf74d17ef8b6bc26eb077eb7c3838732580))
* **install:** laptops in install.sh, and the laptop's dl version on servers ([#93](https://github.com/directionally-local/installer/issues/93)) ([a216370](https://github.com/directionally-local/installer/commit/a2163709e1c2f021c517e671b569531f3155b062))
* **laptop:** first run with nothing to set up ([#90](https://github.com/directionally-local/installer/issues/90)) ([4c0eff7](https://github.com/directionally-local/installer/commit/4c0eff7517f8f74d8763f9049ce5578e4e3d3c8d))
* on a laptop, dl runs plain Autopilot ([#83](https://github.com/directionally-local/installer/issues/83)) ([1f09cbf](https://github.com/directionally-local/installer/commit/1f09cbff0b3b16e6d078860f595dd8d50f38e1a9)), closes [#72](https://github.com/directionally-local/installer/issues/72)


### Bug Fixes

* **deps:** install Autopilot 3.2.0 ([#97](https://github.com/directionally-local/installer/issues/97)) ([9db816e](https://github.com/directionally-local/installer/commit/9db816ebc5b7c07c9c63f8f6a3271a1ed2276b8a))
* **deps:** pin Hotcell exactly, like Autopilot ([#79](https://github.com/directionally-local/installer/issues/79)) ([901bf61](https://github.com/directionally-local/installer/commit/901bf61fa57f1d062ca0311ad888b084745ec1f1))

## [0.9.4](https://github.com/directionally-local/installer/compare/v0.9.3...v0.9.4) (2026-10-30)


### Bug Fixes

* **session:** reopen a saved chat without creation flags ([#68](https://github.com/directionally-local/installer/issues/68)) ([3cc2f2f](https://github.com/directionally-local/installer/commit/3cc2f2f30d06cfab6ddd88769ce1b19e2d8badee))

## [0.9.3](https://github.com/directionally-local/installer/compare/v0.9.2...v0.9.3) (2026-10-30)


### Bug Fixes

* **deps:** ship autopilot-ai 3.1.0 so new installs use autopilot folders ([#65](https://github.com/directionally-local/installer/issues/65)) ([99a8067](https://github.com/directionally-local/installer/commit/99a8067842de6b886ce2ad55a30343110fb7ea7f))
* **deps:** ship autopilot-ai 3.1.1 ([c1abc15](https://github.com/directionally-local/installer/commit/c1abc15872abac8988b914d96266c0c27cb7b739))
* **deps:** ship autopilot-ai 3.1.1 ([c3571ee](https://github.com/directionally-local/installer/commit/c3571eebed405092d286de308c0184544e71251c))

## [0.9.2](https://github.com/directionally-local/installer/compare/v0.9.1...v0.9.2) (2026-10-30)


### Bug Fixes

* **deps:** ship autopilot-ai 3.0.4 ([#64](https://github.com/directionally-local/installer/issues/64)) ([2c939a5](https://github.com/directionally-local/installer/commit/2c939a5db6351a0863fba5a9e63ef84d208a58f3))
* read Autopilot's config from autopilot/ before the old kimiflare/ folder ([2eca447](https://github.com/directionally-local/installer/commit/2eca447418e659dd60dc16cc1e612c889de65577))
* read Hotcell's routes by name, so a configured provider is seen ([996d5c4](https://github.com/directionally-local/installer/commit/996d5c40f5d3b2110104b95090e065943fa8e8c7))
* read Hotcell's routes by name, so a configured provider is seen ([ffacae3](https://github.com/directionally-local/installer/commit/ffacae3a91ea9b8104278d4b251bffb02fea0354))

## [0.9.1](https://github.com/directionally-local/installer/compare/v0.9.0...v0.9.1) (2026-10-30)


### Bug Fixes

* **deps:** ship autopilot-ai 3.0.3 so setup opens Autopilot's provider picker ([d3d867e](https://github.com/directionally-local/installer/commit/d3d867eaff81c57279bc06dd8f9dfae20324c6db))
* **deps:** ship autopilot-ai 3.0.3 so setup opens Autopilot's provider picker ([8953f47](https://github.com/directionally-local/installer/commit/8953f47b2e9eec3a1890258f6e84b34db0c92630))

## [0.9.0](https://github.com/directionally-local/installer/compare/v0.8.2...v0.9.0) (2026-10-30)


### Features

* hand provider and model choice to Autopilot and open a session after setup ([#55](https://github.com/directionally-local/installer/issues/55)) ([65b9238](https://github.com/directionally-local/installer/commit/65b9238fb8c8dcb27e607697fa1cd748bc0cfcb9))

## [0.8.2](https://github.com/directionally-local/installer/compare/v0.8.1...v0.8.2) (2026-10-29)


### Bug Fixes

* bundle Autopilot 3 and require a patched Node ([d6f1493](https://github.com/directionally-local/installer/commit/d6f149319189b8d012017acece5a01f819a2ed19))
* bundle Autopilot 3 and require a patched Node ([bacc7be](https://github.com/directionally-local/installer/commit/bacc7be92b3556fd8573f26c951176c6bec90c58))

## [0.8.1](https://github.com/directionally-local/installer/compare/v0.8.0...v0.8.1) (2026-10-29)


### Bug Fixes

* offer this computer as the default, and don't offer it on Windows ([877d4b3](https://github.com/directionally-local/installer/commit/877d4b33085a01b9a041cc590e4771870afa78d7))
* offer this computer as the default, and don't offer it on Windows ([1809d1d](https://github.com/directionally-local/installer/commit/1809d1d931ea69e05addafe54ef559ddfaf6634d))

## [0.8.0](https://github.com/directionally-local/installer/compare/v0.7.0...v0.8.0) (2026-10-29)


### Features

* dl preview, Phase 1 of preview deploys ([14a5f21](https://github.com/directionally-local/installer/commit/14a5f21a50b4df306d86bf8a8ad4c11a431c5606))
* dl preview, Phase 1 of preview deploys ([60f150b](https://github.com/directionally-local/installer/commit/60f150b515da702b98b1a78b3fae86eacd39a1af)), closes [#28](https://github.com/directionally-local/installer/issues/28)

## [0.7.0](https://github.com/directionally-local/installer/compare/v0.6.0...v0.7.0) (2026-10-29)


### Features

* dl update, and never restart a server under a running task ([aedb26d](https://github.com/directionally-local/installer/commit/aedb26d1d3e4dc52b7a3bb204f4ea2451e57a7cb))
* dl update, and never restart a server under a running task ([4e54da6](https://github.com/directionally-local/installer/commit/4e54da6704496e8377ec4f5f15f63c791a97f08e)), closes [#34](https://github.com/directionally-local/installer/issues/34)
* **services:** add the shared library and the name service skeleton ([979d969](https://github.com/directionally-local/installer/commit/979d96904a4ee833332fb49ba80957a412c611a4)), closes [#29](https://github.com/directionally-local/installer/issues/29)
* **services:** add the shared library and the name service skeleton (Phase 1a of [#29](https://github.com/directionally-local/installer/issues/29)) ([b09a703](https://github.com/directionally-local/installer/commit/b09a7035232a202b7b5fa2c54c12b70d440c0a37))


### Bug Fixes

* show why a task failed ([edb7a52](https://github.com/directionally-local/installer/commit/edb7a524f108e443f01d6abd5fee1b774e01e78f))
* show why a task failed ([497cbc0](https://github.com/directionally-local/installer/commit/497cbc01b1800245a97a1ba9c92caf1e3d9709c8)), closes [#33](https://github.com/directionally-local/installer/issues/33)

## [0.6.0](https://github.com/directionally-local/installer/compare/v0.5.0...v0.6.0) (2026-10-29)


### Features

* choose the model in dl setup and with dl model; default to DeepSeek V4.1 Flash ([94ed5f4](https://github.com/directionally-local/installer/commit/94ed5f41430c4420f4426cd440f45a4b96598ec4))
* choose the model in dl setup and with dl model; default to DeepSeek V4.1 Flash ([ef6e8cb](https://github.com/directionally-local/installer/commit/ef6e8cb529e898b74fd320cd9514b5182defa108))

## [0.5.0](https://github.com/directionally-local/installer/compare/v0.4.1...v0.5.0) (2026-10-29)


### Features

* open an agent session when dl is typed inside a GitHub project ([d2e0820](https://github.com/directionally-local/installer/commit/d2e0820e0f34dde5119e03b7422c6b16e2659842))

## [0.4.1](https://github.com/directionally-local/installer/compare/v0.4.0...v0.4.1) (2026-10-29)


### Bug Fixes

* give Hotcell current model prices so spend-capped tasks aren't refused ([84542f2](https://github.com/directionally-local/installer/commit/84542f22e53d68eec07750c104c644bbeecc39b5))
* give Hotcell OpenRouter's model prices so spend-capped tasks can run ([256736b](https://github.com/directionally-local/installer/commit/256736b7f99ec65f367b2a387f35fb6c1ce1fb74))

## [0.4.0](https://github.com/directionally-local/installer/compare/v0.3.0...v0.4.0) (2026-10-29)


### Features

* dl keys replaces the OpenRouter key or GitHub token where agents run ([564debe](https://github.com/directionally-local/installer/commit/564debed90c6ee31d9322c0a4115e879acc5008a))


### Bug Fixes

* pick a sensible model, add dl use for a default target, and reword help ([b6d3bc0](https://github.com/directionally-local/installer/commit/b6d3bc0cd3717a1f17b0646c7770ca0b0cac593b))
* try SSH keys quietly, name servers after their hostname, clearer access step ([10403b1](https://github.com/directionally-local/installer/commit/10403b16bf4ed9f4c37725a544a07a5cd03cece3))
* v0.3.1: sensible model, quiet SSH key search, server names, dl use, dl keys ([f83330e](https://github.com/directionally-local/installer/commit/f83330e0eeb12da9810abe17ff6461e51964fad6))

## [0.3.0](https://github.com/directionally-local/installer/compare/v0.2.0...v0.3.0) (2026-10-28)


### Features

* start from the laptop: dl sets up your server over SSH, or runs agents on this computer ([e1e3411](https://github.com/directionally-local/installer/commit/e1e3411d476958f3cd95fa78a10392fd8afdafe6))


### Bug Fixes

* report a finished install.sh step under its starting label in plain output ([02e2e57](https://github.com/directionally-local/installer/commit/02e2e57c58264ed3b53cfd6561e88806c4e4545f))

## [0.2.0](https://github.com/directionally-local/installer/compare/v0.1.2...v0.2.0) (2026-10-28)


### Features

* server side of the laptop-first setup (ssh access, JSON events, needs, pair) ([b316b16](https://github.com/directionally-local/installer/commit/b316b164b822cf9162914601f8bb7d658e69b886))
* server side of the laptop-first setup (ssh access, JSON events, needs, pair) ([bdd64af](https://github.com/directionally-local/installer/commit/bdd64af5ab61d72bac74aab2f9124925b5c25b62))

## [0.1.2](https://github.com/directionally-local/installer/compare/v0.1.1...v0.1.2) (2026-10-28)


### Bug Fixes

* **package:** name the repository so npm accepts the release's provenance ([7aa1dce](https://github.com/directionally-local/installer/commit/7aa1dceae1a5c366c568f432f2064ac0992a60f6))
* **package:** name the repository so npm accepts the release's provenance ([8cab252](https://github.com/directionally-local/installer/commit/8cab2526f31c07899fb1fde646881667d36c5847))

## [0.1.1](https://github.com/directionally-local/installer/compare/v0.1.0...v0.1.1) (2026-10-28)


### Bug Fixes

* animate install.sh's bootstrap steps, and show only the failed step's output ([cf5fc13](https://github.com/directionally-local/installer/commit/cf5fc13627741ab0b823c6396f93f67025259885))
* animate install.sh's bootstrap steps, and show only the failed step's output ([5bde95e](https://github.com/directionally-local/installer/commit/5bde95e63f9f1a703dd21322b44a82b223fc8efe))
