# Commands

`dl` is short for `directionallylocal`; both work.

## On your laptop

| Command | What it does |
| --- | --- |
| `dl` | On this computer: the router. Signs in through the browser the first time, finds the coding agents installed here and opens the one you pick on your dl plan (the last one used is on top). On a server: inside a GitHub repository, that repository's Autopilot session; anywhere else, a chat; it keeps running when you leave. |
| `dl -c`, `dl --continue` | On this computer, continue the last used agent's latest session. On a server, reopen the latest conversation started from this folder there. |
| `dl --skip-check` | Skip the first run's setup check (your key, a model, one token, and a temp file written and read back) before an agent opens. |
| `dl autopilot [ARGS]` | Autopilot, dl's own open-source agent (optional): downloaded the first time, then kept on the version dl pins. `dl -- ARGS` and `-m` also go to Autopilot. |
| `dl login` / `dl logout` | Sign in to dl.new in the browser (the key is kept in `~/.config/directionallylocal/dl-key.json`), or sign out. |
| `dl --from-claude-code` | Continue this folder's latest Claude Code conversation in a new Autopilot session on this computer (`autopilot --from-claude-code`): it asks first, then sends your last request, the files changed, commands run and Claude's last message as the first message. The transcript is read here and goes only to your model. |
| `dl claude [ARGS]` | Your own Claude Code on your dl plan. See [Claude Code with free tokens: dl claude](agents.md#claude-code-with-free-tokens-dl-claude). |
| `dl opencode [ARGS]` | Your own OpenCode on your dl plan. See [OpenCode with free tokens: dl opencode](agents.md#opencode-with-free-tokens-dl-opencode). |
| `dl pi [ARGS]` | Your own Pi on your dl plan. See [Pi with free tokens: dl pi](agents.md#pi-with-free-tokens-dl-pi). |
| `dl codex [ARGS]` | Your own Codex CLI on your dl plan. See [Codex CLI on your plan: dl codex](agents.md#codex-cli-on-your-plan-dl-codex). |
| `dl grok [ARGS]` | Your own Grok Build (xAI's `grok` CLI) on your dl plan. See [Grok Build on your plan: dl grok](agents.md#grok-build-on-your-plan-dl-grok). |
| `dl api-key [NAME]` | Your dl key for any other tool (Cursor, Cline, Roo, Kilo, Continue, Zed, Aider, OpenCode…), with the base URLs `https://api.dl.new/v1` and `https://api.dl.new/anthropic`. More keys at [dl.new/keys](https://dl.new/keys). `dl api-key list`, `dl api-key revoke ID`. See [Use dl's free tokens in other tools](agents.md#use-dls-free-tokens-in-other-tools-dl-api-key). |
| `dl conductor` | [Conductor](https://conductor.build) (and Zed, Cline and other desktop apps) on dl's free tokens: starts `dl proxy` if it isn't running and prints the settings to paste into the app. See [Desktop apps with free tokens: dl proxy and dl conductor](agents.md#desktop-apps-with-free-tokens-dl-proxy-and-dl-conductor). |
| `dl proxy start` / `stop` / `status` | A local proxy on `127.0.0.1:4789` that desktop apps use for the free tier, with a local token as their API key. `dl proxy run` runs it in the terminal; `dl proxy install` / `uninstall` start it at login (macOS LaunchAgent, Linux systemd user service). |
| `dl zed` | Add dl (Autopilot) to [Zed](https://zed.dev) as an external agent: signs in to the free tier first if Autopilot has no provider, backs up Zed's `settings.json` and adds one `agent_servers` entry, changing nothing else. `dl zed remove` takes it out; `dl zed --print` shows the entry. See [Editors: dl zed and dl acp](agents.md#editors-dl-zed-and-dl-acp). |
| `dl acp [ARGS]` | Autopilot as an ACP (Agent Client Protocol) agent on stdio: the command an editor runs (Zed, T3 Code's "Local ACP command", JetBrains). |
| `dl t3` | The T3 Code desktop app on macOS: dl adds "dl claude" to it (your plan's models), signs in the first time and opens it; running it again brings an already set-up app to the front. dl never installs the app: install it from [the releases page](https://github.com/pingdotgg/t3code/releases). See [T3 Code with free tokens: dl t3](agents.md#t3-code-with-free-tokens-dl-t3). |
| `dl claude-code hook install` / `remove` | Opt in to a Claude Code hook that, when Claude Code stops on a usage or rate limit, shows `Claude Code hit its limit. Continue in dl: dl --from-claude-code` as a terminal notification and window title. Shows the entry and asks before adding it to `~/.claude/settings.json`, backs the file up first, and merges into it; `remove` takes out only dl's entry. |
| `dl opencode hook install` / `remove` | Opt in to an OpenCode 2 plugin that, when the user's own provider stops on a usage or rate limit (status 429, or OpenCode's quota/budget limit error types), switches the session to dl (DeepSeek V4.1 Flash) and retries the same turn there. Writes one file, `~/.config/opencode/plugins/dl-limit-switch.ts`, after asking and only with a dl key saved (`dl login`); the plugin registers the `dl` provider itself from `~/.config/directionallylocal/dl-key.json` (no key in the file), so nothing else in OpenCode's config is changed. `remove` deletes dl's file only; `dl uninstall` takes it out too. OpenCode 2 only (OpenCode 1 has no retry hook). |
| `dl pi hook install` / `remove` | Opt in to a Pi extension that, when the user's own provider stops on a usage or rate limit (HTTP status 429 or 402), switches the current Pi session to dl (DeepSeek V4.1 Flash) and retries the same prompt there. Writes one file, `~/.pi/agent/extensions/dl-limit-switch.ts` (under `$PI_CODING_AGENT_DIR` when set), after asking and only with a dl key saved (`dl login`); the extension registers a `dl` provider itself from `~/.config/directionallylocal/dl-key.json` (no key in the file), leaves an existing `dl` provider (such as `dl pi`'s) alone, and changes nothing else in Pi's config. `remove` deletes dl's file only; `dl uninstall` takes it out too. Tested with Pi 1.10.0. |
| `dl codex hook install` / `remove` | Opt in to a Codex CLI hook (`PostModelRequest` in `~/.codex/hooks.json`, or under `$CODEX_HOME`) that, when a request fails on a usage or rate limit, shows `Codex hit its limit. Continue in dl: dl codex` as a terminal notification and window title. Shows the entry and asks before changing the file, backs it up first and merges into it; Codex asks you to trust a new hook once with `/hooks` (or `--dangerously-bypass-hook-trust` for one run). `remove` takes out only dl's entry; `dl uninstall` takes it out too. |
| `dl grok hook install` / `remove` | Opt in to a Grok Build hook (`StopFailure`, matcher `rate_limit`) that shows `Grok hit its limit. Continue in dl: dl grok` as a terminal notification and window title. Writes one file, `~/.grok/hooks/dl-limit-note.json`, after asking; `remove` deletes dl's file only; `dl uninstall` takes it out too. |
| `dl cursor hook install` / `remove` | Opt in to Cursor hooks (`stop` and `sessionEnd` in `~/.cursor/hooks.json`) that show `Cursor hit its limit. Continue in dl: dl api-key cursor` when Cursor stops on an error whose message says the provider hit a usage or rate limit. Shows the entries and asks before changing the file, backs it up first and merges into it; `remove` takes out only dl's entries; `dl uninstall` takes it out too. |
| `dl cline hook install` / `remove` | Opt in to a Cline file hook (`~/.cline/hooks/TaskError.sh`) that shows `Cline hit its limit. Continue in dl: dl conductor` when a Cline task fails on a usage or rate limit. Writes the script after asking; Cline turns hooks off in `--yolo`. `remove` deletes dl's script only; `dl uninstall` takes it out too. |
| `dl setup` | Set up or repair where background tasks run. Safe to re-run. `--identity FILE` names the SSH key to use. |
| `dl new` | The same as bare `dl`: a new session here. Kept as an alias for a release. |
| `dl status` | Where your agents run, their provider, model and Autopilot and Hotcell versions (next to this laptop's pins), and what they're doing. Works anywhere. |
| `dl usage` | This week at dl.new: your plan, the shared weekly budget (used %, left/spent in real tokens at the plan mix, the models' rates), each model's tokens used, the weekly real-token ceiling (real DeepSeek tokens used of the cap, this week's cache share, and when DeepSeek pauses at the ceiling), Kimi as its own allowance, the GPT-6 bonus, top-ups, extra plan copies and when the week resets — the same numbers as [dl.new/account](https://dl.new/account). `dl usage --json` for scripts. Reads the same sign-in `dl` uses (or Autopilot's free tier sign-in). |
| `dl connect URL` | Connect to a server someone else set up; approve the code it shows. |
| `dl run "TASK"` | Run a task in a sandbox on the place, in the background, from inside a GitHub repository; it ends in a pull request. Ctrl-C stops watching, not the task. The first time, it asks where tasks run and sets that up. |
| `dl runs` | Your tasks and their pull requests. `--json` for scripts. |
| `dl watch ID` / `dl cancel ID` | Follow a task, or stop one. |
| `dl pull ID` | Check out a task's branch here. |
| `dl preview ID` | Deploy a task's Workers branch on the server with Serverless Objects and open it here, over the SSH tunnel. |
| `dl servers` | Where agents run. `dl servers rename OLD NEW`, `dl servers remove NAME`. |
| `dl use [NAME]` | Where tasks and bare `dl` go without `--server`. With no name, shows it. |
| `dl provider` | The provider and GitHub token on each place. `dl provider set` picks another provider, key and model in Autopilot's list; `dl provider github` replaces the GitHub token. `--server NAME` picks the place. `dl keys` is the same command. |
| `dl model [ID]` | The model for tasks and sessions on a place. With no ID, Autopilot's own model picker. For a model served on this machine's GPU, see `dl model up` below. |
| `dl models` | The free tier's models: provider, context, access ("Plus/Max" marks a model only the Plus and Max plans include, e.g. Kimi K3.1 Pro; "plan" marks a paid-plan model, e.g. GLM 5.3 Flash and Hy4 Flash, on Starter, Plus and Max), status, and the speed and first-token time measured every 10 minutes (`GET /v1/providers`). `--json` for scripts. |
| `dl model up` / `update` / `rollback` / `status` / `bench` / `list` | Serve a curated open model on this machine's Nvidia GPUs with vLLM or SGLang, test it, and point Autopilot at it. See [On your own GPUs](gpus.md). |
| `dl evals set "COMMAND"` / `--data PATH` / `run` / `show` / `clear` | Your own eval command, run once per model with `OPENAI_BASE_URL` pointed at it, or your eval data (promptfoo configs and tests, JSONL, CSV, OpenAI Evals, Braintrust, LangSmith), run with promptfoo; `dl model update` switches only if the new model holds up. See [Your own evals](gpus.md#your-own-evals). |
| `dl ui` / `share` / `invite` / `approve` / `status` / `logs` / `down` | Open WebUI as your team's chat, next to the models on this machine. See [Team chat: dl ui](gpus.md#team-chat-dl-ui). |
| `dl update` | Update `dl` itself when npm has a newer one (the install script or npm, however it was installed; `--check` only reports), make sure the Autopilot it pins is installed, then update the default place as `dl update NAME` does. |
| `dl update NAME` | Update a place's Autopilot, Hotcell and sandbox image to the versions `dl` pins. A server over SSH (its `dl` first), this computer in place. `--wait` waits for running tasks instead of asking; with no terminal it waits anyway. |
| `dl local status` | Agents running on this computer: running?, where, how many fit. |
| `dl local uninstall [--purge]` | Stop and remove them. `--purge` also deletes keys and data. |
| `dl uninstall [--purge] [--yes]` | Remove dl from this computer. Lists what it will remove and asks first (`--yes` doesn't ask; with no terminal it needs `--yes`). Signs out of the free tier, stops agents set up with `dl setup` on this computer, takes dl's hook out of Claude Code's settings, removes the two lines the install script added to your shell startup file (keeping a `.dl-uninstall.bak` copy), the `dl` links in `~/.local/bin` and `~/bin` that point into `~/.directionallylocal`, `~/.config/directionallylocal`, and `~/.directionallylocal` itself (or `DL_HOME`). `--purge` also removes Autopilot's settings, sign-ins and history (`~/.config/autopilot`, `~/.local/share/autopilot`, `~/.local/state/autopilot`); projects' `.autopilot` folders stay. |

Run options: `--server NAME`, `-m/--model MODEL`, `--repo OWNER/NAME`, `--detach`.

## On the server

On a machine set up with `DL_MODE=server` (or `dl up`), run these as root. `dl` on its own shows what this is, whether it's healthy, the connected laptops, and the runs.

| Command | What it does |
| --- | --- |
| `dl up` | Install or repair everything. Safe to re-run: it keeps your keys and generated secrets and skips work that's already done. |
| `dl up --dry-run` | Print what `up` would change, without changing anything. |
| `dl connect-laptop` | How to connect a laptop, and a link to approve it in a browser. `dl connect-laptop CODE` approves the code a laptop shows. |
| `dl laptops` | Connected laptops. `dl laptops remove NAME` disconnects one. |
| `dl runs` | Tasks running or done, with their pull requests. |
| `dl logs [hotcell\|autopilot] [-f]` | The services' logs. |
| `dl preview ID [--remove]` | Deploy a task's branch as a preview, or stop it. Needs `DL_PREVIEWS_BUCKET`. |
| `dl previews` | Live previews: task, port, branch. |
| `dl doctor` | Check every part, with a fix for each failure; the provider's route must be active in Hotcell. |
| `dl keys [set <provider>\|github]` | Which keys are set, or replace one (hidden input). Any Autopilot provider id works (`openrouter`, `deepseek`, `openai`, `ollama`, …); a custom one takes `--base-url URL` (and `--auth-header H --auth-format F` when it isn't Bearer). |
| `dl status` | Show the installed versions and where to reach the server. |
| `dl uninstall` | Remove the services and software but keep configuration and data. Add `--purge` to delete those too, plus the service accounts and the sandbox image. |

`dl doctor` also reports leftover by-hand setup that redirects plain `claude`, `codex`, or T3 Code to dl — a `base_url` in `~/.codex/config.toml`, an `env` block in `~/.claude/settings.json`, or exported variables in your shell profile. It never edits anything; it prints the file and line to remove.
