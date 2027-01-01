# Coding agents and tools

dl runs your own coding agent on your plan, without changing its settings: Claude Code, OpenCode, Pi, Codex CLI, Grok Build and T3 Code open straight on your dl key; desktop apps and editors get a proxy or an ACP command; any other tool gets an API key and base URL.

## Claude Code with free tokens: dl claude

`dl claude` starts the Claude Code you already have, on the free tier instead of your Anthropic
account. Every argument after `claude` goes to it unchanged (`dl claude -p "fix the test"`,
`dl claude --resume`), and its exit code is dl's.

- **Sign-in:** the same free tier sign-in as `dl` and Autopilot. If you aren't signed in, it runs
  that sign-in first (which also makes the free tier Autopilot's provider; `/provider` changes it).
- **Claude Code itself:** dl never installs it. Without `claude` on your PATH it prints the
  official install command (`curl -fsSL https://claude.ai/install.sh | bash`) and stops.
- **The model:** DeepSeek V4.1 Flash for every request, whatever model Claude Code names.
- **Only while dl claude runs:** dl gets a key that lasts 15 minutes, refreshes it while Claude
  Code runs and ends it when Claude Code exits. It never reaches Claude Code: the run has its own
  loopback proxy (`http://127.0.0.1:<port>`, a random local token per run), and Claude Code talks
  to that. If the free tier refuses the key (the 15-minute key is capped at 24 hours in total, or
  it was revoked), the proxy makes a new one on your sign-in and sends the request again, so an
  open session keeps going. Free tokens don't work in Claude Code started any other way, except
  through `dl proxy` (below).
- **The full free allowance:** Claude Code gets your whole weekly free allowance (and the
  new-user trial), the same as Autopilot, counting everything you used that week. With dl Pro,
  Claude Code gets your whole Pro allowance; top-ups work as in any other agent.
- **Your settings stay yours:** nothing under `~/.claude` is read or changed. For this run only,
  Claude Code gets `ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_MODEL`,
  `ANTHROPIC_DEFAULT_MODEL`, `ANTHROPIC_DEFAULT_OPUS_MODEL`,
  `ANTHROPIC_DEFAULT_SONNET_MODEL`, `ANTHROPIC_DEFAULT_HAIKU_MODEL`,
  `ANTHROPIC_DEFAULT_FABLE_MODEL` (each with its `_NAME` and `_DESCRIPTION`),
  `ANTHROPIC_SMALL_FAST_MODEL`, `CLAUDE_CODE_SUBAGENT_MODEL`,
  `DISABLE_AUTOUPDATER=1`, `DISABLE_TELEMETRY=1`, `DISABLE_ERROR_REPORTING=1` and
  `CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS=1` (not the bundle flag
  `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`, which also switches off Claude Code features such
  as `/advisor`, `/import` and `/skill-doctor`).
  Every `/model` row is named `dl / <Model> (<Plan>)` (for example
  `dl / DeepSeek V4.1 Flash (Free)`); on Free all four family rows are the same DeepSeek model,
  and each description says which role it is and that they are the same model (Claude Code keys
  its duplicate-row check on the role alias, so they don't collapse). Claude Code orders its own
  rows and reads no ordering variable from dl; the Default row's description is Claude Code's own
  (it names the model dl sets there).
  Your own `ANTHROPIC_API_KEY`, `ANTHROPIC_BASE_URL` and similar variables are left out of
  Claude Code's environment for that run, and dl says which. A settings file's `env` block or
  `apiKeyHelper` would win over them, so before it starts, dl reads (never writes)
  `~/.claude/settings.json`, `$CLAUDE_CONFIG_DIR/settings.json` and this folder's
  `.claude/settings.json` and `.claude/settings.local.json`. If one sets `env.ANTHROPIC_API_KEY`,
  `env.ANTHROPIC_AUTH_TOKEN`, `env.CLAUDE_CODE_OAUTH_TOKEN` or `apiKeyHelper`, `dl claude` doesn't
  start and names the file and setting (never the value), so your Anthropic key isn't sent to the
  free tier. It also doesn't start if one sets env keys that redirect Claude Code:
  `env.ANTHROPIC_BASE_URL`, `env.ANTHROPIC_MODEL` and the `env.ANTHROPIC_DEFAULT_*` model keys,
  `env.ANTHROPIC_SMALL_FAST_MODEL`, `env.CLAUDE_CODE_SUBAGENT_MODEL`, or
  `env.CLAUDE_CODE_USE_BEDROCK`/`VERTEX`/`FOUNDRY`. Remove it to use `dl claude`, or set
  `DL_ALLOW_CLAUDE_SETTINGS_KEY=1` to start anyway; `DL_ALLOW_CLAUDE_SETTINGS_ENV=1` overrides the
  redirect check (credentials are still refused). `dl t3`, and Claude Code opened on a box's own
  model, check the same.
- **What dl sends:** a session start and end (counts only, as Autopilot does), and a refresh every
  few minutes. With `DL_NO_TELEMETRY=1`, `DO_NOT_TRACK=1` or a `CI` variable, only a bare session
  start (its id and time, again every 6 hours), which the free tier needs to tell dl's use of free
  tokens from another tool's; no session end, OS or duration. Prompts and code go to the model, never into dl's logs. To prevent abuse, the free
  tier keeps a short automated description of each session and a safety label, made from your
  latest message and kept for 90 days.
- **Images and PDFs:** DeepSeek V4.1 Flash reads images, and text PDFs are sent as their extracted
  text. Scanned (image-only) PDFs aren't read.
- **Not supported:** Anthropic's server tools such as web search, and prompt caching controls (the
  provider caches on its own).
## Desktop apps with free tokens: dl proxy and dl conductor

Desktop apps that dl doesn't start, such as [Conductor](https://conductor.build) (which runs Claude
Code in git worktrees), can't get the short-lived key `dl claude` gives Claude Code. `dl proxy`
covers them: a small server on this computer that holds your free tier sign-in and forwards the
app's requests to the free tier.

```sh
dl conductor        # starts dl proxy if needed and prints the settings below, with your token
```

In Conductor, Settings → Environment:

```
ANTHROPIC_BASE_URL=http://127.0.0.1:4789
ANTHROPIC_AUTH_TOKEN=<the local token dl conductor prints>
```

Take out `ANTHROPIC_API_KEY` if it's set there, and leave the model alone: whatever Claude Code
asks for, the free tier answers with DeepSeek V4.1 Flash.

- **Other apps:** Zed, Cline in VS Code and other OpenAI-compatible apps on this computer use base
  URL `http://127.0.0.1:4789/v1`, the local token as API key, and model
  `deepseek/deepseek-v4.1-flash-1214`. Anthropic-format apps use `http://127.0.0.1:4789`.
  **Cursor doesn't work through the proxy:** it sends requests for a custom OpenAI base URL from
  its own servers, which can't reach your computer. Use [`dl api-key`](#use-dls-free-tokens-in-other-tools-dl-api-key)
  for Cursor (or any app): an API key that needs nothing running on your computer.
- **What it serves:** `POST /v1/messages` and `/v1/messages/count_tokens` (Anthropic format,
  counted as Claude Code) and `POST /v1/chat/completions` and `GET /v1/models` (OpenAI format,
  counted as OpenCode). Streams pass through as they come. Like `dl claude` and `dl opencode`,
  these get the full weekly free allowance, the same as any other agent.
- **Keys:** for each format, a 15-minute key from the free tier made on first use, refreshed every
  few minutes while the app uses it, ended after 20 idle minutes and when the proxy stops, with
  session start and end events as `dl claude` sends. The key never leaves the proxy.
- **Who can use it:** only this computer, and only programs that know the local token. It listens
  on 127.0.0.1 only; every request must send the token (a random 256-bit string in
  `~/.local/state/directionallylocal/proxy/token`, mode 0600) as its API key; requests from
  browsers (any `Origin` or `Sec-Fetch-Site` header, CORS preflights) are refused, and the `Host`
  must be `127.0.0.1`, `localhost` or `[::1]` with the proxy's port, so web pages can't reach it,
  DNS rebinding included. The token isn't your free tier sign-in; delete the file and restart the
  proxy to get a new one.
- **Running it:** `dl proxy start` runs it in the background (log in
  `~/.local/state/directionallylocal/proxy/proxy.log`: method, path, status and time only, never
  content), `dl proxy stop` stops it, `dl proxy status` says what it has served. `dl proxy run`
  keeps it in the terminal. `dl proxy install` starts it at login (a LaunchAgent on macOS, a
  systemd user service on Linux; on a Linux box without a desktop login, also
  `loginctl enable-linger`); `dl proxy uninstall` removes that. `--port N` (or `DL_PROXY_PORT`)
  picks another port.
## Use dl's free tokens in other tools: dl api-key

If dl's sign-up gave you free tokens, you can use them in any tool that speaks OpenAI's or
Anthropic's API (Cursor, Cline, Roo Code, Kilo Code, Continue, Zed, Aider, OpenCode…), with no dl
running and from the same weekly allowance.

```sh
dl api-key cursor   # makes an API key named "cursor" and prints it once, with the settings below
```

| your tool speaks | base URL | API key | model |
|---|---|---|---|
| OpenAI's API | `https://api.dl.new/v1` | the `dlk_…` key | `deepseek/deepseek-v4.1-flash-1214` |
| Anthropic's API | `https://api.dl.new/anthropic` | the `dlk_…` key | any: DeepSeek answers |

Try it in one line:

```sh
curl https://api.dl.new/v1/chat/completions -H "Authorization: Bearer $DL_API_KEY" \
  -H "content-type: application/json" -d '{"model":"deepseek/deepseek-v4.1-flash-1214","messages":[{"role":"user","content":"hi"}]}'
```

- **Models:** DeepSeek V4.1 Flash, and the free tier's other models except GPT-6
  (`GET /v1/models` lists them). GPT-6.1 Sol is available in Autopilot for now.
- **Allowance:** the same full weekly free allowance as every other agent.
- **Managing keys:** `dl api-key list` shows your keys (never their secrets), `dl api-key revoke
  ID` deletes one and it stops working at once. At most 3. Unlike `dl proxy`, nothing has to run
  on your computer, so Cursor works too.
- **Who can make one:** anyone whose account has free tokens; not for blocked accounts. The usual
  rules hold: no account-pooling routers, and the same automated abuse checks as in dl.
- **Your dl sign-in stays dl's:** the sign-in token Autopilot keeps is for Autopilot; other
  tools get their own API key instead, so each can be revoked on its own.
- **Limit note (Cursor, Cline):** `dl cursor hook install` adds `stop` and `sessionEnd` hooks to `~/.cursor/hooks.json` (after asking; backs it up) that show `Cursor hit its limit. Continue in dl: dl api-key cursor` when Cursor stops on a usage or rate limit error; `dl cline hook install` writes `~/.cline/hooks/TaskError.sh` (after asking) that shows `Cline hit its limit. Continue in dl: dl conductor` when a Cline task fails on a limit (Cline turns hooks off in `--yolo`). `dl cursor hook remove` and `dl cline hook remove` take them out.
## OpenCode with free tokens: dl opencode

`dl opencode` starts the [OpenCode](https://opencode.ai) you already have, on the free tier.
Every argument after `opencode` goes to it unchanged (`dl opencode run "fix the test"`,
`dl opencode --continue`), and its exit code is dl's.

- **Sign-in:** the same free tier sign-in as `dl` and Autopilot, run first if you aren't signed in.
- **OpenCode itself:** dl never installs it. Without `opencode` on your PATH it prints the
  official install command (`curl -fsSL https://opencode.ai/v2/install | bash`, or
  `npm install -g @opencode/cli`) and stops.
- **The models:** the free tier serves DeepSeek V4.1 Flash, as provider "dl" in OpenCode's
  `/models` (the default, with its context and output limits); session titles use it too.
  Free GPT-6 (Luna, Sol, Astra) is available in Autopilot for now. In OpenCode, you can use
  GPT-6 with your own OpenAI or OpenRouter key, as one of your own providers. Your
  own providers stay in `/models`, on your own keys.
  Only listed models can be picked: `dl opencode -m dl/<a model the free tier doesn't serve>` fails
  inside OpenCode ("Model unavailable", or "UnknownError … Unexpected server error" in older
  versions) before any request is sent. OpenCode has no option to pass unlisted models through to a
  provider, so use one of the `dl/…` models in `/models`, or your own provider for anything else.
- **Only while dl opencode runs:** the same 15-minute key as `dl claude`, refreshed while OpenCode
  runs and ended when it exits; free tokens don't work in OpenCode started any other way.
- **The full free allowance:** OpenCode, like Claude Code and Autopilot, gets your whole weekly
  free allowance (see `dl claude` above).
- **Your settings stay yours:** no OpenCode file is read or changed. For this run only, OpenCode
  gets `OPENCODE_CONFIG_CONTENT` (inline config that adds the "dl" provider and makes
  `dl/deepseek/deepseek-v4.1-flash-1214` the model, merged above your global and project config) and the key in
  `DL_FREE_TIER_KEY`, which that config reads; a `OPENCODE_CONFIG_CONTENT` of your own is left out
  for that run, and dl says so.
- **Limit switch (OpenCode 2):** for this run only, dl passes OpenCode 2 a small plugin from a
  temporary directory (removed when OpenCode exits). If one of your own providers stops on a
  usage or rate limit, the same conversation switches to DeepSeek V4.1 Flash on dl and the turn
  is retried there; a limit on dl itself just fails as usual. OpenCode 1 gets no plugin (it has
  no retry hook). `dl opencode hook install` saves the same plugin for every OpenCode run.
- **A private OpenCode server:** OpenCode 2 normally runs sessions in a shared background server,
  which wouldn't see that config, so dl starts it with `--standalone` (OpenCode 1 needs nothing).
  `--server URL` can't be used with `dl opencode`.
- **What dl sends:** a session start and end (counts only), and a refresh every few minutes.
  Prompts and code go to the model, never into dl's logs. To prevent abuse, the free tier keeps a
  short automated description of each session and a safety label, made from your latest message
  and kept for 90 days.
## Pi with free tokens: dl pi

`dl pi` starts the [Pi](https://github.com/earendil-works/pi) you already have, on the free tier.
Every argument after `pi` goes to it unchanged (`dl pi -p "fix the test"`, `dl pi -c`), and its
exit code is dl's.

- **Pi itself:** dl never installs it. Without `pi` on your PATH it prints
  `npm install -g @earendil-works/pi-coding-agent` and stops.
- **The models:** provider "dl" in Pi's `/model`, DeepSeek V4.1 Flash (GPT-6.1 Sol is available in
  Autopilot for now). Pass your own `--model`, `--models` or `--provider` and
  dl leaves the choice to you; your own providers stay in `/model`, on your own keys.
- **Only while dl pi runs, on the full free allowance:** the same 15-minute key, allowance and rules
  as `dl opencode`.
- **Your settings stay yours:** nothing under `~/.pi` is read or changed. For this run only, Pi
  loads a small extension (`pi -e`, a temporary file removed when Pi exits) that adds the "dl"
  provider; the key is in `DL_FREE_TIER_KEY`, never in a file or on the command line.
- **Limit switch (plain `pi`):** `dl pi hook install` writes a small Pi extension (`~/.pi/agent/extensions/dl-limit-switch.ts`) that, when one of your own providers stops on a usage or rate limit (HTTP 429 or 402), switches the same Pi session to DeepSeek V4.1 Flash on dl and retries the same prompt there; a limit on dl itself just fails as usual. The extension registers a `dl` provider from your saved dl key (no key in the file) and leaves an existing `dl` provider (such as `dl pi`'s) alone. `dl pi hook remove` takes it out. `dl pi` runs start on dl already, so they don't need it. Tested with Pi 1.10.0.
- **What dl sends:** the same as `dl opencode`; each Pi session's id goes with its requests.
## Codex CLI on your plan: dl codex

`dl codex` starts the [Codex CLI](https://github.com/openai/codex) you already have, on your dl
plan. Every argument after `codex` goes to it unchanged (`dl codex exec "fix the test"`,
`dl codex resume --last`), and its exit code is dl's.

- **Codex itself:** dl never installs it. Without `codex` on your PATH it prints
  `npm install -g @openai/codex` and stops.
- **How it talks to dl:** Codex speaks only the OpenAI Responses API, which dl serves at
  `https://api.dl.new/v1/responses` on the same plan, limits and models as every other agent.
- **The models:** provider "dl", DeepSeek V4.1 Flash by default, the plan's others (Kimi K3.1 on
  Plus and Max) by id in `/model` or `-m`. Pass your own `-m`/`--model`, `--oss`, `-p`/`--profile`
  or `-c model_provider=…` and dl leaves that choice to you. Codex warns once that it has no
  metadata for the model; that's expected for any model it doesn't ship with.
- **Your settings stay yours:** `~/.codex/config.toml` isn't read or changed. For this run only,
  dl passes Codex `-c` overrides that add the "dl" provider (`wire_api = "responses"`) and turn
  off hosted web search (dl has none); your sessions, `codex resume`, MCP servers and AGENTS.md
  work as before. The key is in `DL_API_KEY`, never in a file or on the command line; like
  `dl claude`, the run goes through its own loopback proxy with a random local token, so a key
  the free tier refuses (its 24-hour lifetime cap) is replaced without restarting Codex.
- **Limit note:** `dl codex hook install` adds a `PostModelRequest` hook to `~/.codex/hooks.json` (after asking; backs the file up) that shows `Codex hit its limit. Continue in dl: dl codex` as a terminal notification and window title when a request fails on a usage or rate limit; Codex asks you to trust a new hook once with `/hooks`. `dl codex hook remove` takes it out.
- **By hand:** the same provider in `~/.codex/config.toml`, with your key from `dl api-key` in
  `DL_API_KEY`:

  ```toml
  model = "deepseek/deepseek-v4.1-flash-1214"
  model_provider = "dl"
  web_search = "disabled"

  [model_providers.dl]
  name = "dl"
  base_url = "https://api.dl.new/v1"
  env_key = "DL_API_KEY"
  wire_api = "responses"
  ```

- **Not supported:** `previous_response_id` (dl keeps no responses; Codex always sends the whole
  conversation, so it isn't needed), hosted tools (web search, image generation) and remote
  compaction (Codex compacts locally with a custom provider).
## Grok Build on your plan: dl grok

`dl grok` starts [Grok Build](https://github.com/xai-org/grok-build) (xAI's `grok` CLI, formerly
Cursor's CLI) that you already have, on your dl plan. Every argument after `grok` goes to it
unchanged (`dl grok -p "fix the test"`), and its exit code is dl's.

- **Grok itself:** dl never installs it. Without `grok` on your PATH it prints the official
  install line (`curl -fsSL https://x.ai/cli/install.sh | bash`) and stops.
- **The models:** Grok Build takes custom models in `~/.grok/config.toml`, one `[model.<name>]`
  table each. For this run dl writes `[model.dl-deepseek]` (DeepSeek V4.1 Flash) and, on Plus and
  Max, `[model.dl-kimi]` (Kimi K3.1), marked `# managed by dl (dl grok)`, and starts Grok with
  `-m dl-deepseek`. Pass your own `-m`/`--model` and dl leaves that choice to you; inside Grok,
  `/model` switches.
- **Your settings stay yours:** your other tables and your `[models] default` aren't touched. dl's
  tables are removed when `dl grok` exits (a run that crashed is cleaned by the next one), and the
  first change copies your file to `config.toml.dl-backup`.
- **The key:** in `DL_GROK_API_KEY` in Grok's environment, named by each table's `env_key`, never
  written into the file or onto the command line. Like `dl claude`, the run goes through its own
  loopback proxy (a random local token per run), so a key the free tier refuses (its 24-hour
  lifetime cap) is replaced without restarting Grok Build.
- **By hand:** the same table in `~/.grok/config.toml`, with your key from `dl api-key` in
  `DL_GROK_API_KEY`, then `grok -m dl-deepseek`:

  ```toml
  [model.dl-deepseek]
  model = "deepseek/deepseek-v4.1-flash-1214"
  base_url = "https://api.dl.new/v1"
  name = "dl / DeepSeek V4.1 Flash"
  env_key = "DL_GROK_API_KEY"
  api_backend = "chat_completions"
  context_window = 1048576
  extra_headers = { "x-dl-harness" = "grok" }
  ```
- **Limit note:** `dl grok hook install` writes `~/.grok/hooks/dl-limit-note.json` (after asking) with a `StopFailure` hook matched on `rate_limit` that shows `Grok hit its limit. Continue in dl: dl grok` as a terminal notification and window title; `dl grok hook remove` takes it out.
## T3 Code with free tokens: dl t3

`dl t3` sets up and opens the [T3 Code](https://github.com/pingdotgg/t3code) desktop app on macOS
on your dl plan. The first time it adds "dl claude" to the app (your plan's models: DeepSeek V4.1
Flash, plus Kimi K3.1, Hy4.1 Flash and GLM 5.3 Flash when your plan lists them), signs in if needed
(nothing to paste), and opens it; new threads start on DeepSeek. Running it again brings an
already set-up app to the front.

- **T3 Code itself:** dl never installs the app. Without it, `dl t3` says so and how to install it:
  download it from https://github.com/pingdotgg/t3code/releases, then run `dl t3` again.
- **Picking the model:** T3 Code's Claude picker names its rows `dl / <Model> (<Plan>)`
  (`dl / DeepSeek V4.1 Flash (Free)`, or `dl / Kimi K3.1 (Plus)` for Opus on Plus and Max);
  whichever row you pick, the free tier serves it with that model.
- **Your settings stay yours:** dl writes one provider instance, "dl-claude", to
  `~/.t3/userdata/settings.json` and makes it the model new threads start on. Every other key is
  kept, and the first change keeps a backup (`settings.json.bak`). If the app is open it is
  restarted so it loads the change (macOS).
- **Undoing it:** `dl t3 remove` takes dl claude out again and puts back the default model it
  replaced.
## Editors: dl zed and dl acp

`dl acp` is `autopilot acp` with the Autopilot dl comes with: Autopilot as an
[Agent Client Protocol](https://agentclientprotocol.com) agent, which editors start and talk to
over stdio. It is Autopilot itself, not another agent on dl's free tokens: your own Autopilot
config, provider and model, hooks, MCP servers and sessions, and on the free tier its requests are
Autopilot's own, with Autopilot's whole allowance. Threads are Autopilot sessions
(`dl -- resume ID` reopens one in the terminal).

- **Zed:** `dl zed` adds it under `agent_servers` in Zed's `settings.json` (`~/.config/zed`, or
  `%APPDATA%\Zed` on Windows) as this Node running dl's script with `acp`, so it starts whatever
  PATH Zed sees. It backs the file up first (`settings.json.dl-backup-…`), keeps your comments and
  other settings, and writes through a symlinked file. Run it again after moving Node (a new nvm
  version). If Autopilot has no provider yet it runs the free tier sign-in first; otherwise Zed
  uses the provider Autopilot already has. Then pick **Autopilot by dl.new** in Zed's Agent Panel.
- **T3 Code and other ACP clients:** use `dl acp` as the agent command (T3 Code: add a provider,
  **Local ACP command**). The README of [Autopilot](https://github.com/directionally-local/autopilot#use-dl-in-zed-acp)
  lists what works over ACP.
- With no provider set up, the editor offers **Sign in to dl**: `dl acp --login` in a terminal
  (the free tier's GitHub sign-in), or in the browser.
- `dl acp` starts Autopilot without stopping to sign in when there is no usable saved dl key, so
  the editor always gets Autopilot's sign-in methods (`initialize` authMethods) and drives
  sign-in itself.
