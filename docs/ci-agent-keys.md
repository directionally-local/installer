# dl keys on a CI runner (PR review agents)

A dl key works headless in both common CI review agents. Measured 4 Dec 2026 against the live
service with Claude Code 2.1.332 and OpenCode 1.19.6, from a fresh home directory with no
interactive setup and no provider config beyond the base URL and the key.

## 1. Does it work?

| Agent | Base URL | Key sent as | Result |
|---|---|---|---|
| Claude Code (print mode, `claude-code-action`) | `https://api.dl.new/anthropic` | `x-api-key: <key>` or `Authorization: Bearer <key>` | 200, answered |
| OpenCode (`opencode run`, OpenAI-compatible) | `https://api.dl.new/v1` | `Authorization: Bearer <key>` | 200, answered |

- Any Claude model name the client asks for is served by DeepSeek (`x-dl-served-model:
  deepseek/deepseek-v4.1-flash-1214`), so a workflow needs no model configuration. Asking for
  `deepseek/deepseek-v4.1-flash-1214` by name works too (the CLI prints a harmless
  `unrecognized_model` warning on stderr).
- `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN` both authenticate: the service reads `x-api-key`
  and `Authorization: Bearer`.
- Usage is the person's plan usage: the same weekly allowance, caps and refusals as any other
  agent.

### Claude Code: `anthropics/claude-code-action`

The action does not check the key format, and it passes the workflow's `ANTHROPIC_BASE_URL` to
the Claude Code it runs (`action.yml`), so a dl key and base URL are enough:

```yaml
name: Claude review
on:
  pull_request:
    types: [opened, synchronize]
jobs:
  review:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      pull-requests: write
      id-token: write
    env:
      ANTHROPIC_BASE_URL: https://api.dl.new/anthropic
    steps:
      - uses: actions/checkout@v6
        with:
          fetch-depth: 1
      - uses: anthropics/claude-code-action@v1
        with:
          anthropic_api_key: ${{ secrets.DL_KEY }}
          prompt: |
            REPO: ${{ github.repository }}
            PR NUMBER: ${{ github.event.pull_request.number }}
            Review this pull request for bugs and security issues.
            Use `gh pr comment` for top-level feedback.
          claude_args: |
            --allowedTools "Bash(gh pr comment:*),Bash(gh pr diff:*),Bash(gh pr view:*)"
```

A custom `ANTHROPIC_BASE_URL` turns off the action's automatic permission mode
(`src/modes/permission-mode.ts`), so list the tools the review needs in `claude_args
--allowedTools`.

### OpenCode: the GitHub agent

OpenCode reads a repo `opencode.json`, so the dl provider travels with the repo. This is the
same provider block `dl opencode` writes; the key comes from an env var, never the file:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "model": "dl/deepseek/deepseek-v4.1-flash-1214",
  "small_model": "dl/deepseek/deepseek-v4.1-flash-1214",
  "provider": {
    "dl": {
      "name": "dl",
      "npm": "@ai-sdk/openai-compatible",
      "options": {
        "baseURL": "https://api.dl.new/v1",
        "apiKey": "{env:DL_KEY}",
        "includeUsage": true
      },
      "models": {
        "deepseek/deepseek-v4.1-flash-1214": {
          "name": "DeepSeek V4.1 Flash 1214",
          "tool_call": true,
          "limit": { "context": 262144, "output": 32000 }
        }
      }
    }
  }
}
```

```yaml
      - uses: anomalyco/opencode/github@latest
        with:
          model: dl/deepseek/deepseek-v4.1-flash-1214
          use_github_token: true
        env:
          DL_KEY: ${{ secrets.DL_KEY }}
```

## 2. One key per team?

No. The terms say a plan is for one person:

- "Each plan is for one person. Your plan's keys work in dl and in other tools."
- "A plan is for one person. Don't share it, resell it, or use several accounts or trials to get
  around the limits."
- Prohibited: "get around the limits, for example with several accounts, shared accounts or
  several people on one account", and "resell your plan, trial or keys, or offer access to them
  to others as part of a product or service".

A runner key that reviews a whole team's pull requests is several people on one account, so each
engineer needs their own plan and their own key. There is a technical reason too: a key has its
own rate limit, so one team key is a single shared bucket for every review running at once.

## 3. Tokens per PR review

One review of a real 303-line, 5-file pull request in this repo (a `directory-object.ts` change
plus its test), run headless with the repo checked out:

| Agent | requests | fresh input | cached input | output | counted |
|---|---|---|---|---|---|
| Claude Code, prompt with the diff (default tools) | 52 | 58,654 | 1,565,440 | 29,767 | ~120,000 |
| Claude Code, told to read only touched files, still exploring at a 30-turn cap | 31 | 54,338 | 1,256,192 | 18,745 | ~98,000 |
| OpenCode, `run --agent plan`, read freely until it answered | 85 | 115,885 | 7,310,080 | 7,121 | ~269,000 |

Counted tokens are what dl's limits count: fresh input 100%, cached input 2%, output 100%
(`cachedTokenWeight` 0.02). DeepSeek reports prompt-cache hits through the service, so the cached
share is real and large (the 52-request Claude Code run moved about 1.6M real tokens).

**Rule of thumb: about 120,000 counted tokens (1.5-2M real) per review of a 300-line diff; an
agent that reads widely or loops can use 2-3x that.** A bigger diff, more files read or inline
comment tools cost more; a small diff costs less.

At a flat 150,000 counted tokens a review, the DeepSeek allowance covers roughly:

| Plan | DeepSeek tokens/week | counted/week | reviews/week |
|---|---|---|---|
| Starter $7 | 62M | 3,974,200 | ~26 |
| Plus $20 | 300M | 19,230,000 | ~128 |
| Max $60 | 1B | 64,100,000 | ~427 |

A review that explores like the OpenCode run above (~270,000 counted) would roughly halve those
numbers. The allowance is per person and shared with that person's own coding.

Measured 4 Dec 2026 against api.dl.new; numbers move with the model, the diff and the prompt.
