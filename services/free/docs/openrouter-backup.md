# OpenRouter last-resort backup (ENG-816)

This registry route is for Standard DeepSeek V4.1 Flash 1214 only. It is not a performance-ranked first choice. Existing ready upstreams are tried first, even if an OpenRouter measurement is faster. Ultra Fast does not use this backup.

## Defaults

- `providerStatus.openrouter`: `paused`
- `providerCredit.openrouter`: `0`
- `providerWeeklyCredit.openrouter`: `0`
- `providerModels.openrouter`: `["deepseek/deepseek-v4.1-flash-1214"]`
- Uses the existing `OPENROUTER_API_KEY` binding. No new secret is needed.

Deploying the code does not enable the registry route. Enabling requires an explicit runtime configuration decision and funded provider and weekly budgets. Do not enable it merely because an API key exists.

## Before enabling

1. Obtain approval to use the credits and set the budgets.
2. Confirm the OpenRouter account enforces **ZDR only** for open models, excludes Safety Retention endpoints, opts out of training, and has input/output logging disabled.
3. Confirm DeepInfra is still disclosed on the trust page and its requested model endpoint is eligible for ZDR. A non-ZDR endpoint must fail closed; do not relax the pin to make a request succeed.
4. Verify the request body pins both `provider.only` and `provider.order` to `["DeepInfra"]`, with `allow_fallbacks: false`, `data_collection: "deny"`, and `zdr: true`.
5. Verify the first enabled request records OpenRouter's reported `usage.cost` in the request record, provider-attempt ledger, and weekly provider spend. Zero is a valid reported cash charge.

The registry request builder allowlists inference fields and omits client `user`, metadata, session identifiers, and cache identifiers. Client routing/privacy overrides are rejected on this route. Probes use the same request builder and the registry status and budget gates.

The explicit legacy `PRIMARY_UPSTREAM=openrouter` path remains separate. Its existence is not permission to bypass the new registry route's activation checks.
