# installer — project instructions for coding agents

> Project context for coding agents working in this repo. Keep it about stable facts and conventions; check the code when a claim may have drifted.

## What this repo is

Two products in one repo:

- **`dl` CLI** (`src/`): the installer and launcher (`npm i -g directionallylocal`, `curl -fsSL https://dl.new | sh`) that puts open models on the user's coding agent.
- **The dl router** (`services/free/`): the Cloudflare Worker `directionallylocal-free` that serves `api.dl.new/v1/*`, `api.dl.new/anthropic/*` and free.directionallylocal.com. Models in `services/free/src/models.ts`, providers in `services/free/src/providers.ts`, plans in `services/free/src/plan-prices.ts`, caching weight in `services/free/src/config.ts`.

Also here: `site/` (Worker `directionallylocal-run`, serves the server install script) and `services/name`, `services/shared`, `services/types`, `services/dashboard` (smaller Workers and shared code the router is built from).

## Commands

| Command | What it does |
| --- | --- |
| `npm ci --ignore-scripts` | Install dependencies |
| `npm run typecheck` | `tsc --noEmit` for `src/`, `site/` and `services/` — run this before calling a change done |
| `npx tsc -p services/tsconfig.json --noEmit` | Router only, when you touched `services/` |
| `npx tsx --test <test files>` | Run only the tests you touched, e.g. `npx tsx --test services/free/test/growth-payments.test.ts` |
| `npm run build` | Compiled CLI build (`tsc -p tsconfig.build.json`) |
| `npm run check:portable` | Portability gate: forbids `waitUntil`, `process`, `Buffer`, etc. in `services/` (they also build for serverless-objects) |
| `npm run check:free-deploy` | Post-deploy smoke check: secret presence + `/v1/plans` 200. Needs the Cloudflare environment. Only after a real deploy. |
| `npm run sync:site-script` | Regenerates `site/install-script-ps1.ts` from `install.ps1`; a test fails while they are out of sync |

**Never run the full `npm test` in an agent checkout, and never run the installer or install-script tests (`src/install-script.test.ts`, `test/windows/install-script.ps1`) anywhere except CI or a throwaway VM.** They run `install.sh` and fake npm prefixes; on a machine that already has `dl` installed globally they overwrite or upgrade it. Run the specific `*.test.ts` files your change touches, plus `npm run typecheck`.

## Layout

- `src/` — CLI TypeScript: `cli.ts` (entry), `detect.ts` (find agents), `doctor.ts`, and per-agent launchers/helpers as `<agent>.ts` with a co-located `<agent>.test.ts`.
- `services/free/src/` — router Worker: Durable Object classes (account, directory), `app.ts` (routes), billing, sign-in (`paid-web.ts`), growth payment posts.
- `services/free/test/` — router tests, one file per area; a fake `Env` and in-memory DO doubles are set up the same way as in `admin.test.ts` and `units.test.ts`.
- `site/` — the server install Worker.
- `scripts/` — repo tooling, including `check-portable-apis.mjs`.

## Conventions

- TypeScript, ESM. Tests use `node:test` + `node:assert` via `tsx`; keep tests co-located in `src/` and under `services/*/test/`.
- A test must assert something. A test with no `assert` passes and proves nothing.
- Never hide a failing command behind a pipe: `cmd | tail` returns `tail`'s exit code, not `cmd`'s. Check exit codes directly.
- `tsx --test` does not typecheck. A test with an implicit `any` callback (TS7006) can pass every test and fail `npm run typecheck`. Always run typecheck too.
- Do not write literal placeholder text such as `<redacted>` into files or tests. When you copy a line that holds a credential, replace the value with an obvious dummy (`sk_test_dummy`) instead of copying a mask.
- Router code must stay portable (`npm run check:portable`): no `waitUntil`, no `process`, no `Buffer`. Deferred work goes in a DO alarm or a DO-to-DO call.
- Any `wrangler` change that deletes or renames a Durable Object class needs Sina's approval first (ENG-574). Losing a class is the one change the nightly backup cannot undo.
- Any new sign-up or account-creation path must go through `signIn` in `services/free/src/paid-web.ts` and dedupe identities (a second path left unlinked makes a duplicate account for the same person).
- PR titles are Conventional Commits (`feat(…): …`, `fix(…): …`); release-please builds the changelog from them. Version bumps and releases are handled by release-please, not by hand.

## Done means

1. The tests you touched pass (`npx tsx --test <files>`).
2. `npm run typecheck` is exit 0, and `npm run check:portable` if you touched `services/`.
3. The final report lists the commands you ran and their results. Do not claim a check you did not run.
