# On your own GPUs

`dl model` runs an open model on an Nvidia GPU you own and keeps it updated safely. `dl model up` checks the GPU, Docker and the Nvidia container toolkit, lets you pick a model that fits, starts it with vLLM in Docker, tests that it answers correctly, and points Autopilot at it. `dl model update` tests a new model next to the old one and switches only if it passes; `dl model rollback` undoes it. Your code, prompts and weights stay on your hardware.

It needs an Nvidia driver, Docker, and the Nvidia container toolkit; `dl model up` checks all three and says what's missing. Most catalog models run on one GPU, so what fits them is decided per GPU; the multi-GPU entries count every GPU (or the `--gpus` ones) and say how they'll be split.

| Command | What it does |
| --- | --- |
| `dl model up [MODEL] [--dry-run]` | Show the GPU and driver, list the catalog models that fit, ask for the context length and port (8000), and start `vllm/vllm-openai` as `dl-model-1` with the catalog's flags and a shared Hugging Face cache. Progress shows the download and vLLM starting, then four tests: chat, speed, a tool call and JSON. The first answer from a freshly started vLLM may take up to 120 seconds. When they pass, it saves the deployment and sets Autopilot's `vllm` provider to `http://127.0.0.1:<port>/v1`. |
| `dl model update [MODEL] [--dry-run]` | Start the replacement as the other container on port+1 when the GPU has room for both; otherwise warn about downtime and ask. Test the new one, re-test the old one, compare their speed over 512 tokens, run [your evals](#your-own-evals) on both when they're set (`--skip-evals` skips them), then switch the provider and stop the old container, keeping its config for rollback. If the new one fails, the old one keeps serving. |
| `dl model rollback` | Restart the previous deployment and switch the provider back. |
| `dl model status` | The running model, its address, the GPU and its free memory, and the last test results. |
| `dl model bench` | Time to first token (p50 and p95) and decode speed with 1, 8 and 32 requests at once, plus the prefix cache hit rate from vLLM's logs. |
| `dl model list` | Every deployment on this machine: name, model, engine, GPUs, port, status, and its sandbox if it has one. |
| `dl model up MODEL --workspace DIR [--allow-internet]` | Also run Autopilot in a Hotcell sandbox that sees only `DIR` and reaches only the model. See [One box: the model and a sandboxed agent](#one-box-the-model-and-a-sandboxed-agent). |
| `dl model attach [-- ARGS]` | Open Autopilot in that sandbox (`dl model attach -- -c` continues the last session). |
| `dl model down` | Stop and remove the deployment's containers, and its sandbox and networks; `DIR` is kept. |
| `dl model up MODEL --plan [--hardware DIR]` | Print the exact `docker run` command, the GPUs it would use, the parallel layout and the memory math (weights per GPU, KV cache, buffers, host RAM for offloaded weights, disk), and whether it fits, without running, downloading or writing anything. It reads `nvidia-smi`, `/proc/meminfo`, `df` and the weights' size from the Hugging Face API (never Docker). `--hardware DIR` plans for another machine from its command output (the format of `src/test-support/fixtures/gpu`), with no probes and the catalog's recorded weight size. Exits 1 when it doesn't fit. |

Options: `--name NAME` makes or picks a separate deployment (update, rollback, status and bench then target it); `--gpus 0,1` pins it to those GPUs; `--port PORT` and `--context TOKENS` answer the questions up and update ask.

Before anything downloads, `up` and `update` check that a model with known sizes fits (VRAM per GPU, host RAM, disk, driver) and say exactly what's short and the nearest option that fits. `--dry-run` prints every Docker command without running it. The catalog lives in `src/model-catalog.ts`: each entry pins the Hugging Face repo, minimum GPU memory, the engine's image tag, and flags (tool-call parser, reasoning parser, max model length, quantization). Today it has two Qwen 3 4B versions (an older and a newer one, handy for trying `update`), both tested end to end on a real GPU, and GLM-4.7-Flash for a 48 GB card, not yet tested. For several GPUs it has DeepSeek V4.1 Flash (1017) in FP8 (vLLM, Engram tables in host RAM) and FP4 (SGLang; planned only until an engine release loads it), and GLM-5.3-Flash; these are untested on real hardware, and each flag cites its source in the catalog.

```sh
dl model up                 # pick from what fits; defaults to port 8000
dl model update qwen-old    # test another model, then switch
dl model rollback           # back to the previous one
dl model status
dl model bench
```

**When something fails.** The first line says which step failed and why. A container that started is kept running so you can look at it (`docker logs dl-model-1`), with the command to remove it, and running the same command again reuses it while it still answers. A failed test also prints a `curl` line that sends the same request, so you can reproduce it by hand. Autopilot's provider and the saved state are put back as they were. Every `dl model` run writes a log to `~/.directionallylocal/logs` (a failed one includes the end of vLLM's own log), and the error names the file.

**From Autopilot's first run.** When `dl` starts Autopilot for the first time on a machine with an Nvidia card of 24 GB or more, Autopilot offers to run a private model on it. A yes runs this same setup: it checks Docker, offers to install the Nvidia container toolkit when it's missing (Ubuntu and Debian, with sudo), shows every catalog model with whether it fits this GPU and whether it was tested, and then runs `dl model up` with the default context and port. A failure opens a menu to retry, see what failed, pick another model, or carry on without a local model. Autopilot's **Use your own GPUs** answer also covers GPUs elsewhere: run `dl model up` on another server of yours and reach it through an SSH tunnel, or enter the address of a vLLM or other OpenAI-compatible server you already run.

## One box: the model and a sandboxed agent

On a GPU server set up with `sudo dl up`, one command runs the model and Autopilot next to it, isolated to one project directory:

```sh
sudo dl model up deepseek-v4.1-flash-fp8 --workspace /srv/project --plan   # both halves, nothing run
sudo dl model up deepseek-v4.1-flash-fp8 --workspace /srv/project
sudo dl model attach                                                      # Autopilot, in /srv/project
```

It first checks the sandbox's needs: dl's server install, Hotcell 0.1.40 or newer, root, and a workspace outside home and system directories. Then it starts the model exactly as `dl model up` does, with the same preflight, layout, `docker run` and tests. Once the tests pass, it adds the sandbox:

- **Two host directories.** A Hotcell cell (container driver, the image `dl up` builds for agent sessions) gets `DIR` bind-mounted read-write at `/workspace`, and the agent's home, `/var/lib/directionallylocal/workspaces/NAME/home`, read-write at `/home/agent`; nothing else from the host: no host home directory, no Docker socket, no GPU. dl adds `DIR` to Hotcell's `HOTCELL_WORKSPACE_ROOTS` and `/var/lib/directionallylocal/workspaces` to `HOTCELL_HOME_ROOTS` (Hotcell refuses any other directory) and restarts `hotcell.service`.
- **The folder's owner.** The agent runs as the uid:gid that owns `DIR` (Hotcell's `--user`), so the files it writes are theirs; as root only when root owns `DIR`. `dl model attach` runs Autopilot as that user too. HOME is `/home/agent` and USER is `dl`, so nothing needs a passwd entry for the uid.
- **Only the model.** The cell's only network is `dl-model-net`, a Docker `--internal` network with no host address on it: no route off the box and no host services. The model's container joins it as `model`, so Autopilot's provider is `http://model:8000/v1`, with no key. The model still publishes only on `127.0.0.1`. Hotcell's key gateway isn't wired, so the cell holds no tokens. `--allow-internet` adds a second network, `dl-model-net-egress`, with only the cell on it, for git and npm. Like any container on a bridge, it can then reach host ports bound to all addresses.
- **Nothing dl writes is in `DIR`.** HOME and every XDG directory (Autopilot's config, sessions and caches) are in the agent's home, made by dl before the cell starts, owned by the user, mode 0700: `/var/lib/directionallylocal/workspaces/NAME/home/.config/autopilot/config.json` names the model and `http://model:8000/v1`. A `DIR/.dl` left by dl 0.33.0 is no longer used; dl leaves it alone and says so once.
- **Limits.** 8 GiB of memory, 4 CPUs and 1024 processes. The plan adds the model's `--memory` to show what is left.
- **Checked after start.** `docker inspect` must show the two bind mounts, the planned user, only the planned networks, no GPU and no privileges. The model container must not mount `DIR`. From inside the cell, the agent must be the folder's owner, the model must answer, `/workspace` and its home must be writable, a file it writes in `/workspace` must belong to the owner on the host (dl then removes it), `DIR`'s listing and `git status` must be the same as before, there must be no Docker socket and no `/dev/nvidia*`, and without `--allow-internet` the internet must not answer and there must be no default route. If any check fails, dl removes the sandbox, says what leaked, and leaves the model serving. Running the same command again retries only the sandbox.

`dl model update` and `dl model rollback` move the `model` name to the new container and rewrite the cell's config before the old one stops, so the agent's address never changes. `dl model down` removes the model, the cell, its networks, the agent's home and `DIR`'s entry in `HOTCELL_WORKSPACE_ROOTS`, and never touches `DIR`. Update and rollback read `DIR`'s owner again; if it changed, the cell is made again as the new owner, and dl says so.

## Several GPUs, and two models on one machine

With more than one GPU, dl reads how they're linked (`nvidia-smi topo -m`: NVLink `NV#`, or PCIe `PIX`/`PXB`/`PHB`/`NODE`/`SYS`) and counts all of them (or the `--gpus` ones) for "models that fit". Over NVLink a model runs tensor parallel across its GPUs; over PCIe only, pipeline parallel as vLLM's docs advise for GPUs without NVLink, unless the model's own recipe documents tensor parallel (the DeepSeek V4.1 and GLM-5.3 entries do). A catalog entry picks its engine: vLLM, or SGLang (`lmsysorg/sglang`), behind the same checks.

Two models can share a machine, each on its own GPUs:

```sh
dl model up deepseek-v4.1-flash-fp8 --name big --gpus 0,1,2,3 --port 8000
dl model up qwen-new --name small --gpus 4 --port 8010
dl model list
dl model update glm-5.3-flash --name big
```

Each deployment has its own containers (`dl-model-NAME-1` and `-2` for updates), port and state entry; the unnamed one keeps `dl-model-1`/`-2`. Docker's `--gpus "device=…"` limits a container to its GPUs (renumbered from 0 inside; dl doesn't set `CUDA_VISIBLE_DEVICES`, whose host numbers would be wrong there), and dl refuses a GPU or port another deployment already has.

Models that keep weights in host RAM (DeepSeek V4.1's Engram tables) get a memory limit, so one can't starve the other: `--memory` = the offloaded bytes (one copy per deployment: vLLM keeps "one host copy per replica", sharded over its tensor-parallel ranks) + 8 GiB per GPU worker (dl's allowance for each engine process, not an engine figure), with the same `--memory-swap` so it can't spill to swap. For DeepSeek V4.1 Flash on 4 GPUs that's 189.1 GiB + 32 GiB = 222 GiB, so on a 256 GB machine only one such deployment fits; `dl model up --plan` shows the math.

All deployments share one Hugging Face cache volume (`dl-model-hf-cache`), read-write. That is safe: the cache is content-addressed, and Hugging Face's client takes a lock per file (`.locks/` at the cache root) so two containers never download the same blob at once; dl never deletes from it. A read-only mount would be safer still but breaks the first download, and the engines' images aren't verified to load from a read-only cache, so it isn't used. Two separate Docker setups (separate daemons) each have their own volume anyway.

## Your own evals

`dl evals` runs the eval command your team already has (pytest or DeepEval, promptfoo, Inspect, a script) against each model, so an update has to pass your tests, not just dl's smoke tests. Nothing to convert.

```sh
cd ~/project
dl evals set "pytest evals/ -q --junitxml=junit.xml"   # saved with this folder; --threshold 0.02 --results GLOB --timeout 30m
dl evals run                  # once per deployment here: pass/fail, score, time
dl model update qwen-new      # smoke tests, bench, then your evals on the old and new model side by side
dl model update qwen-new --skip-evals
```

The command runs in your shell, in the folder `dl evals set` ran in, once per model, with `OPENAI_BASE_URL` (and `OPENAI_API_BASE`) set to that model's `/v1` address, `OPENAI_API_KEY` set to a placeholder (dl's vLLM and SGLang need no key), `OPENAI_MODEL` and `DL_EVAL_MODEL` set to the served model id, `DL_EVAL_ENDPOINT` to the server address without `/v1`, `DL_EVAL_DEPLOYMENT` to the deployment's name, and during an update `DL_EVAL_ROLE` to `incumbent` or `candidate`. Its output goes to a log in `~/.directionallylocal/logs`. Exit code 0 is a pass. A timeout (30 minutes by default) is a fail.

A score, from 0 to 1, comes from the results files the run wrote (files it didn't write this time are ignored): JUnit XML (pytest `--junitxml`: passed over run), promptfoo's `-o FILE.json` (successes over all), Inspect logs in `logs/` (`.eval` or `.json`: the first scorer's accuracy, else mean), DeepEval's `.deepeval/.latest_test_run.json` (test cases passed), or any JSON `{"score": n}` (0–1, or up to 100 as a percentage). Without `--results`, dl looks only at `junit.xml`, `report.xml`, `test-results.xml`, `results.json`, `output.json`, `promptfoo-output.json`, `logs/*.eval`, `logs/*.json` and `.deepeval/.latest_test_run.json`. Several files: their mean. A file dl can't read is listed as "not read".

`dl model update` runs the evals after the smoke tests and bench, on both models, and switches only if the new one passes where the old one passed and scores at least the old score minus the threshold (0.02 by default). Without scores, pass or fail decides. A command that fails on both models with no score blocks the update: the command is broken, not the model. When the old model had to stop to make room, only the new one runs and must pass. On a block, the old model keeps serving and dl says why in one line. The command is saved in `~/.local/state/directionallylocal/evals.json`, one per machine.

### Bring your data

No eval command? Point dl at the eval files you already have. dl doesn't score them itself: it runs them with [promptfoo](https://github.com/promptfoo/promptfoo) (MIT), the open-source eval tool, so the checks behave exactly as promptfoo documents them. A file, a folder (every `.jsonl`, `.json`, `.csv`, `.tsv`, `.yaml` in it) or a glob; the format is recognized by content, so nothing needs converting.

```sh
dl evals set --data evals/qa.jsonl          # or a folder: --data evals/, or a glob: --data 'evals/*.csv'
dl evals set "pytest evals/ -q --junitxml=junit.xml" --data evals/   # both: both must pass
dl evals run
dl evals set --data ""                     # take the data off again
```

What dl hands promptfoo as is:

- **promptfoo configs** (`promptfooconfig.yaml`): prompts, tests, `defaultTest`, assertions and all, with dl's provider in place of the config's `providers`. A config that names its own provider for a test or an assertion is refused, since that could reach a hosted model.
- **promptfoo test files**: CSV with `__expected` columns, or JSON, JSONL or YAML tests with `vars` and `assert`. The var named `input`, `prompt` or `question` (or the only var) is the prompt.

What dl translates into promptfoo tests (the input as a var, the expected answer as an `__expected` value):

- **JSONL or JSON rows** with an input (`input`, `prompt`, `question`, `query`, `instruction`) and an expected answer (`expected`, `ideal`, `answer`, `output`, `target`): `{"question": "Capital of France?", "answer": "Paris"}`
- **OpenAI Evals**: `{"input": [{"role": "user", "content": "Largest planet?"}], "ideal": ["Jupiter"]}`, and chat transcripts, where the last assistant turn is the answer: `{"messages": [{"role": "user", "content": "Opposite of hot?"}, {"role": "assistant", "content": "cold"}]}`. Chat goes to the model as chat.
- **Braintrust dataset exports** (JSON or JSONL): `{"id": "bt-1", "input": {"question": "Who painted the Mona Lisa?"}, "expected": "Leonardo da Vinci", "metadata": {}}`; an object input or expected uses its obvious field
- **LangSmith dataset exports**: `{"inputs": {"question": "Legs on a spider?"}, "outputs": {"answer": "8"}}`, or a CSV with `inputs.question,outputs.answer` columns
- **CSV or TSV** with a header using the same names (`question,answer`)

Rows without an expected answer are skipped and counted; anything else is an error that says what dl expected (in a folder or a glob, such files are listed as skipped).

An expected answer follows promptfoo's [`__expected` syntax](https://www.promptfoo.dev/docs/configuration/expected-outputs/): a plain value means `equals`, the exact answer; a prefix picks another check. Several right answers (OpenAI Evals' `ideal` list): any one passes.

```csv
question,__expected
What is the capital of France?,Paris
What is the capital of France?,contains:Paris
What is the capital of France?,factuality:Paris is the capital of France
Is this reply polite?,llm-rubric:is polite
```

The same values work in an `answer` or `expected` field of a JSONL row. `equals` is strict: "The capital of France is Paris." doesn't equal `Paris`. When most failures are like that, dl says so in one line and suggests `contains:` or `factuality:`; it never loosens the score itself.

Model-graded checks (`llm-rubric`, `factuality`, `model-graded-closedqa` and the like) are judged by your own model, never a hosted one: during `dl model update` the old model judges both, so the two are graded by the same judge; `dl evals run` uses the first deployment (the default one) as judge for every model and says so. `similar` needs an embeddings endpoint, which dl's chat deployments don't serve, so it reports an error.

Each model gets promptfoo's OpenAI provider pointed at its `/v1` with its served model id, temperature 0, at most 1024 tokens, thinking turned off (as in dl's smoke tests: `chat_template_kwargs.enable_thinking: false`, reasoning not shown as part of the answer, a `<think>` block left in the answer stripped), four requests at a time, within `--timeout` for the whole run. promptfoo runs with no API keys or provider URLs from your shell, with telemetry, update checks and sharing off, and writes nothing outside dl's logs.

promptfoo itself is pinned (0.125.1) and downloaded from npm the first time it's needed, into `~/.cache/directionallylocal/promptfoo-0.125.1` (`npm install --ignore-scripts`, a few hundred MB, once); it isn't part of dl's package. It needs Node 22.22 or newer and npm; offline, the first run says so.

The score is promptfoo's: tests passed over tests run (an error, like no answer, counts as a fail). The table shows it per model, then a summary ("41 of 44 passed · 1 error"), the first five failing cases in one line each (input, expected, the check, and what the model said), and promptfoo's JSON output in `~/.directionallylocal/logs`, next to the config dl wrote, so you can rerun or inspect it with promptfoo yourself. A data run fails only when no case got an answer (the endpoint is down) or the time ran out; otherwise the score decides at the gate, exactly as for a command. With both a command and data, both must pass and the score is the mean of the command's score (when it wrote one) and the data's.

The model's state is kept separately from a server install, in `~/.local/state/directionallylocal/model.json` (or `$XDG_STATE_HOME`), so `dl model` works on a laptop or a server without touching `/etc/directionallylocal/state.json`.

Today: tested end to end with small models on one Nvidia GPU. Models that need several GPUs, SGLang, and several models on one machine are in, planned and checked with `--plan`, but not yet run on real multi-GPU hardware. AMD and Huawei Ascend GPUs are on the roadmap.

## Your coding agent on the model: dl agent

On a GPU box, the terminal agent can be Autopilot or a coding CLI you already use, on the box's own model. On the GPU first run, after **Terminal agent** or **Both**, Autopilot asks **"Which coding agent?"**:

- **Autopilot (recommended)**, the default: comes with dl, made for local models.
- **Claude Code**: Anthropic's CLI, on your model through its Messages API.
- **OpenCode**: open-source agent, on your model as an OpenAI-compatible provider.
- **Pi**: minimal open-source agent, on your model as an OpenAI-compatible provider.

An agent whose CLI isn't on your PATH is marked **(install first)**; picking it saves the choice and prints the official install command, and dl stops there (run `dl` again once it's installed). dl never installs these CLIs. An agent that can't work on the model isn't offered (Claude Code needs a 32k context).

The choice is kept for the box (`~/.local/state/directionallylocal/agent.json`, beside the model's state): plain `dl` opens that agent from then on, `dl -c` continues its latest session (each CLI's `-c`), and `dl -- ARGS` passes ARGS to it. `dl agent` shows it and offers the same menu; `dl agent set autopilot|claude-code|opencode|pi` changes it; `dl status` shows it. With no model on the box, dl opens Autopilot and says why.

Each agent runs on the local model for that one run, and none of their own config files are read or written:

| Agent | How dl points it at the model |
|---|---|
| Autopilot | its `vllm` provider, set by `dl model up` (as before) |
| Claude Code | the engine's own Anthropic Messages API (vLLM 0.11.1+ and SGLang 0.5.9+ serve `/v1/messages`; every catalog image is newer): `ANTHROPIC_BASE_URL=http://127.0.0.1:PORT`, a dummy `ANTHROPIC_AUTH_TOKEN`, every model role (`ANTHROPIC_MODEL`, the opus/sonnet/haiku defaults, `CLAUDE_CODE_SUBAGENT_MODEL`) on the served model, `CLAUDE_CODE_MAX_CONTEXT_TOKENS` and `CLAUDE_CODE_MAX_OUTPUT_TOKENS`, and `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`. Your own `ANTHROPIC_*` variables are left out for that run (dl says which) |
| OpenCode | `OPENCODE_CONFIG_CONTENT`: an `@ai-sdk/openai-compatible` provider at `http://127.0.0.1:PORT/v1` with the served model, its output limit and a 256K context limit (OpenCode only compacts near the limit, so a 1M window would let long sessions resend 200K+ tokens a turn; ENG-155), chosen as the model. It ranks above your own config files for that run. With OpenCode 2, dl adds `--standalone`, so a private server reads it instead of the shared background one |
| Pi | a one-run extension (`pi -e FILE`, in a private temporary folder removed afterwards) that registers the endpoint as an OpenAI-compatible provider with the served model and its limits, then `--provider dl-local --model MODEL`. Your `~/.pi` settings, sign-ins and extensions stay as they are |

The output limit each agent is told is a quarter of the context, at most 32,000 tokens. No free tier sign-in is needed and no free tier key is used: the model is the box's own, on 127.0.0.1. (`dl claude` is the other way round: Claude Code on the free tier.) Codex isn't offered yet.

## Your GPU as an API: dl model endpoint

`dl model endpoint` makes the box's model an OpenAI-compatible API any coding tool can use, behind API keys dl generates. It prints the base URL, the model id, the key (masked; `--show-key` for the full key) and copy-paste setup for OpenAI-compatible tools (`OPENAI_BASE_URL` / `OPENAI_API_KEY`), Autopilot (`AUTOPILOT_BASE_URL`), OpenCode (`opencode.json`), Cursor, and Claude Code when dl can already run it on that model (the engine's Messages API, a 32k context).

```sh
dl model endpoint             # on: http://127.0.0.1:8800/v1, this machine only, a key required (--port PORT)
dl model share --lan          # your network: 0.0.0.0:8800 (firewall it if the box has a public IP)
dl model share --tailscale    # your tailnet only: https://box.tail1234.ts.net:8443/v1 (tailscale serve, never Funnel)
dl model share --public       # the internet, through a Cloudflare quick tunnel (testing only, see below)
dl model share --off          # this machine only again
dl model keys                 # the keys, masked; add NAME, revoke ID; --show-key
dl model endpoint --off       # stop it (the keys are kept)
```

- **How:** the engine stays as `dl model up` runs it (127.0.0.1, no key, for Autopilot, the team chat and the agents dl opens). In front of it a small key-checking proxy runs in its own container (`dl-model-api`, Node, read-only, no capabilities, as your user). It forwards `/v1` paths only, GET and POST only, so the engines' admin and metrics endpoints stay private, and it takes `Authorization: Bearer KEY` or `x-api-key: KEY`. A key is required in every mode.
- **Keys:** kept in full in `~/.local/state/directionallylocal/api.json` (0600); the proxy sees only their SHA-256 hashes. `dl model keys add NAME` and `revoke` take effect on the next request, without restarting the model or the proxy. Changing who can reach it restarts only the proxy.
- **It follows the model:** after `dl model up`, `update`, `rollback` or `down` the endpoint serves the box's current model (the default deployment). `dl model status` shows where it's reachable.
- **`--public`** runs `cloudflared tunnel --url` in a container (`dl-model-api-tunnel`). The URL is public and only the key protects it. Cloudflare's quick tunnels are for testing: no uptime guarantee, a new URL whenever the tunnel restarts, and no Server-Sent Events, so streamed answers may not work. For daily use from outside, `--tailscale`. Cursor calls custom URLs from its own servers, so it needs a public URL.

## Team chat: dl ui

`dl ui` runs [Open WebUI](https://github.com/open-webui/open-webui) (v0.12.5, pinned by digest) in Docker as your team's chat, talking to every `dl model` deployment on this machine. It listens on `127.0.0.1:4800` only. Your team reaches it over HTTPS only: a private link on your Tailscale network. There is no plain-HTTP network mode.

**On the GPU first run** (`curl -fsSL https://dl.new/i/… | sh` with "My Nvidia GPU", or `dl` on a GPU box): once the model passes its tests, Autopilot asks "How will your team use it?": **Browser chat (you and your team)**, **Terminal agent**, **Both** or **API endpoint (any coding tool)**. Terminal opens the agent on the model, as before. API endpoint runs `dl model endpoint` (below) and prints the base URL, key and setup for other tools. Browser chat and Both set up the chat for you:

1. **Tailscale.** Installed if it's missing (the same install as `dl up`). If this machine isn't signed in, dl runs `tailscale up --qr`, which prints a sign-in link and a QR code: open it on your laptop or phone and sign in with Google, Microsoft or GitHub (or your org's existing Tailscale account). If your tailnet has HTTPS certificates off, dl shows the admin-console link ([login.tailscale.com/admin/dns](https://login.tailscale.com/admin/dns), HTTPS Certificates, Enable) and waits until they're on. Not running as root, these use `sudo` once, and your login becomes Tailscale's operator so later `dl ui` commands don't need sudo.
2. **`dl ui up` and `dl ui share`.**
3. **The admin link, in red.** Open WebUI makes its first account the admin, so whoever opens the link first becomes the admin: open it at once, yourself. dl waits until the account exists (Ctrl-C stops waiting; everything keeps running), then restarts Open WebUI once so your team can sign up. Both then opens the agent.

If Tailscale can't be used, dl says why and what to do next, and stops; it never falls back to plain HTTP.

```sh
dl ui up                      # Open WebUI on 127.0.0.1:4800
dl ui share                   # one link for your team: https://box.tail1234.ts.net
dl ui invite ana@company.com raj@company.com   # makes their accounts; prints what to send each person
dl ui approve                 # who signed up and waits; dl ui approve EMAIL... (or all)
dl ui status · dl ui logs -f · dl ui down [--purge]
```

- **Sharing:** with Tailscale signed in and HTTPS certificates on, `dl ui share` runs `tailscale serve --bg` (HTTPS with a real certificate on this machine's tailnet name, reachable only from your tailnet; never Funnel). On a server where `dl up` already serves the agent on port 443, the chat gets `:8443`. Each person needs the Tailscale app. `dl ui share --off` stops sharing. Without Tailscale, the chat is for you alone, through an SSH tunnel from your laptop: `ssh -N -L 4800:127.0.0.1:4800 you@box`, then open `http://127.0.0.1:4800`.
- **The admin:** the first account made in the browser. dl never creates it by default and never keeps an admin password. `dl ui up --admin-email you@company.com` makes it from the terminal instead and shows its password once (dl doesn't keep it).
- **Two-factor sign-in, for everyone** (`ENABLE_MFA=true`): each person sets up an authenticator app the first time they sign in. Open WebUI encrypts the 2FA secrets with a key derived from its `WEBUI_SECRET_KEY`, which it generates once into the `dl-ui-data` volume, so it survives restarts and updates.
- **Who gets in:** anyone who opens the link can ask for an account; it waits until an admin approves it (Admin Panel > Users, or `dl ui approve`). `dl ui invite` creates active accounts with a one-time password for you to pass on; dl sends no email and doesn't keep those passwords.
- **`invite` and `approve` use an admin's API key**, never a password: the first time, dl asks for one (make it in the chat: your name > Settings > Account > API Key > Create; or pass `DL_UI_ADMIN_KEY`), checks that it's an admin's and keeps it in `~/.local/state/directionallylocal/ui.json` (mode 0600). Open WebUI accepts API keys only on its user-management endpoints (`API_KEYS_ALLOWED_ENDPOINTS=/api/v1/users,/api/v1/auths/add`), so a leaked key can't read chats. A key Open WebUI no longer accepts is dropped and dl asks again. Without a key, `dl status` just doesn't show how many people are waiting.
- **It follows the models:** after `dl model up`, `update`, `rollback` or `down`, a running chat picks up the change by itself, with the same link and accounts.
- **After logout and reboot:** everything keeps running. Open WebUI runs with `--restart unless-stopped`, a model gets the same policy once it passes its tests (one that failed is kept stopped for inspection), tailscaled keeps `tailscale serve --bg`'s config, and Docker and tailscaled start at boot.
- **Settings:** dl sets them on every start (`ENABLE_PERSISTENT_CONFIG=false`), so changes made in the Admin Panel's settings last until the next restart; accounts, chats and model access stay in the `dl-ui-data` volume. Off: Ollama, web search, image generation, community sharing, browser-added connections, Hugging Face downloads and the version check (`OFFLINE_MODE`), analytics (`SCARF_NO_ANALYTICS`, `DO_NOT_TRACK`, `ANONYMIZED_TELEMETRY=false`).
- **`dl status` on a GPU box** starts with what runs there: each model (port, healthy or not), the coding agent plain `dl` opens, the team chat (its link, and how many wait for approval when dl has an admin key), the agent server, and Tailscale (signed in, HTTPS on). Plain `dl` prints the same lines before it opens the agent.
- **Next:** a guided invite step after the admin's first sign-in; a public link and your own domain; sign-in with Google or Microsoft through Open WebUI's OIDC support.
