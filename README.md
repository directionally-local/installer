# Directionally Local installer

<img align="right" width="100" src="assets/mascot.png" alt="">

[![npm downloads per month](https://img.shields.io/npm/dm/directionallylocal?label=npm%20downloads)](https://www.npmjs.com/package/directionallylocal)
[![npm version](https://img.shields.io/npm/v/directionallylocal)](https://www.npmjs.com/package/directionallylocal)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE)

[dl.new](https://dl.new) · [Pricing](https://dl.new/pricing) · [Trust & safety](https://dl.new/trust) · [Roadmap](docs/ROADMAP.md)

dl gives your coding agent open models (DeepSeek, Kimi) on one flat plan. It's a router: run `dl`, sign in through the browser, and it opens the coding agent you already use (Claude Code, OpenCode, Pi, T3 Code, Cursor, Cline, Zed, Codex CLI, Aider, Goose…) on your [dl.new](https://dl.new) plan. [Autopilot](https://github.com/directionally-local/autopilot), dl's own open-source agent, is optional.

On your own server, dl also runs background tasks: each runs in its own [Hotcell](https://github.com/directionally-local/hotcell) sandbox, driven by Autopilot, and comes back as a pull request, even with your laptop closed. On an Nvidia GPU you own, `dl model` sets up an open model, tests it, and connects dl to it; see [On your own GPUs](docs/gpus.md).

Where this is going: [the roadmap](docs/ROADMAP.md).

<img src="assets/demo-claude.gif" width="640" alt="dl claude: Claude Code running on DeepSeek through dl">

## Start on your laptop

```sh
curl -fsSL https://dl.new | sh     # or: npm install -g directionallylocal
dl
```

Whichever way you install, the command is `dl`: `npm install -g directionallylocal` gives you `dl` too, so you never type the long name.

`dl` is the router for your own coding agent. There's nothing to set up first: no Docker, no sandbox, no GitHub token.

1. **Sign in.** The first `dl` signs you in (or up) at dl.new in your browser and keeps your `dl_sk_` key on this computer.
2. **Pick your agent.** dl looks for the coding agents installed on this computer (it only reads directory listings and runs nothing) and asks which one to use: Autopilot, our own agent, first as the recommendation (included in your plan), then *"I also found these on your computer"* with what it found.
3. **It opens on your plan.** Claude Code, OpenCode, Pi, Codex CLI and T3 Code open straight on your key, with your plan's models: DeepSeek V4.1 Flash on Free and Starter, plus Kimi K3.1 on Plus and Max (in OpenCode, Pi and Codex both are under the `dl` provider). For any other agent (Cursor, Cline, Zed, Roo Code, Kilo Code, Continue, Aider…), dl prints the exact setup: your key and the base URLs `https://api.dl.new/v1` (OpenAI-style) and `https://api.dl.new/anthropic` (Anthropic-style).
4. **It remembers.** The last agent you used is on top next time ("Back to Claude Code"), so Enter opens it in a new session. `dl -c` continues that agent's latest session.

Open one directly with `dl claude`, `dl opencode`, `dl pi`, `dl codex`, `dl grok`, `dl cline` or `dl t3`. `dl api-key` prints your key and both base URLs again. No agent installed? dl offers Autopilot first, or asks which one you use.

**Autopilot is optional.** It's dl's own open-source agent, listed first as the recommendation. dl downloads it the first time you pick it (or run `dl autopilot`) into `~/.directionallylocal/autopilot`, and `dl update` keeps it on the version dl pins. Background tasks, servers and GPU boxes still use Autopilot; see [install and setup](docs/install.md#background-tasks) and [your own GPUs](docs/gpus.md).

Update: `dl update`. It updates `dl` when npm has a newer one, with the same installer you used (the install script or npm, so rerunning `curl -fsSL https://dl.new | sh` still works too; for the install script it runs the copy that shipped in the installed `dl` package, never one downloaded at update time), and makes sure the Autopilot it pins is installed. `dl update --check` only says whether there's a newer `dl`. Every "update dl" hint, Autopilot's included, says `dl update`. dl also checks for a newer version itself once a day, before `dl` starts an agent (`dl claude`, `dl codex`, `dl opencode` and the like), and installs it; it never touches a paired server, and `DL_NO_AUTO_UPDATE=1` turns the check off.

### Windows

```powershell
irm https://dl.new/install.ps1 | iex
```

If Node.js 22 or newer is missing, the script offers to install it with winget, and if Windows blocks PowerShell scripts it sets the RemoteSigned policy for the current user (no admin).

Then `dl claude` (or `dl opencode`, `dl codex`, `dl pi`, `dl grok`, `dl cline`, `dl t3`). It needs Node 22+. Claude Code, OpenCode and Codex all run natively on Windows, and Git for Windows is optional (it only adds the Bash tool). See [Install and setup](docs/install.md#windows) for what the script does, [background tasks](docs/install.md#background-tasks) for servers, and [your own GPUs](docs/gpus.md).

## Common commands

| Command | What it does |
| --- | --- |
| `dl` | Open the coding agent you pick on your dl plan (the last one used is on top). On a server: its session. |
| `dl claude` / `dl opencode` / `dl codex` / `dl pi` / `dl grok` / `dl cline` / `dl t3` | Start that agent on your dl plan, with your own settings untouched. |
| `dl api-key [NAME]` | Your dl key and base URLs (`https://api.dl.new/v1`, `https://api.dl.new/anthropic`) for any other tool: Cursor, Cline, Zed, Aider… |
| `dl run "TASK"` | Run a background task in a sandbox; it ends in a pull request. |
| `dl status` | Where agents run, their provider, model and versions, what they're doing. |
| `dl usage` | This week at dl.new: your plan, each model's tokens used and left, top-ups, when the week resets. |
| `dl update` | Update `dl` when npm has a newer one, and update the default place. |

More: [all commands](docs/commands.md) · [coding agents and tools](docs/agents.md) · [install and setup](docs/install.md) · [on your own GPUs](docs/gpus.md)

## Development

```sh
npm install
npm test          # node:test through tsx; a simulated server exercises up, doctor, and uninstall
npm run typecheck
npm run build
npm run sync:site-script   # after editing install.sh
```

To test the whole flow with unpublished builds of Autopilot or Hotcell, set `DL_AUTOPILOT_SPEC` and/or `DL_HOTCELL_SPEC` to an npm spec or a path to a `.tgz` (`npm pack` in their checkouts). Local setup, `dl up` on a server and the sandbox image build then install those instead of `autopilot-ai@<pinned version>` / `hotcell@<pinned version>`; the release is named `dev` and is reinstalled and rebuilt on every run, since a dev build may have changed. The versions the builds report end up in the state file.

```sh
DL_AUTOPILOT_SPEC=~/autopilot/autopilot-ai-3.1.0.tgz DL_HOTCELL_SPEC=~/hotcell/hotcell-1.5.0.tgz dl
```

## Community

Questions, ideas, or something you built with it: email nicole.l@directionallylocal.com.

## License

Apache-2.0. See [LICENSE](LICENSE).
