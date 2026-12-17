# Status

Canonical branch and milestone ledger (updated at step/milestone closeout per `AGENTS.md`).

*Last updated: 2026-12-17*

## Branches

| Branch | Base / Ref | Remote | Status | Notes |
| --- | --- | --- | --- | --- |
| `main` | `7aacdde` | Synced with `origin/main` & `upstream/main` | `Accepted` (base) | Untouched upstream base including `#435` (`01118ae`, `a744eb0`, `ea252a4`, `76a3036`). Never commit directly. |
| `fix/harden-quota-polling` | `e6af0c6` (4 commits ahead of `main`) | Pushed (`origin/fix/harden-quota-polling`) | `Ready for review` | `#435` quota/health polling hardening (`1fd74a6` -> `fef2798` -> `003b401` -> `e6af0c6`). Isolated for upstream PR; offline tests + ESLint passed (no live `:8080` test run). |
| `feat/image-generation` | Stacked off `fix/harden-quota-polling` (`e6af0c6`) | Pushed (`origin/feat/image-generation`) | `Ready for review` | Implemented `isImageModel()`, `src/cloudcode/image-handler.js`, `POST /v1/images/{generations,edits}` + WebUI `/api/images/{generations,edits}`, web-search exclusion, WebUI **Images** tab (default model `gemini-nano-banana-3`; `auto` default in Edit mode; zero new deps), review-finding fixes, and configurable `imageRequestTimeoutMs` / `maxShortRateLimitRetries` (with `0` disabling short retries) in `config.json` and WebUI Server settings. Offline tests + CSS build + strict ESLint passed; live `:8080` and live browser checks unverified. |

## Verification Snapshot (`fix/harden-quota-polling` @ `e6af0c6`)

- `node tests/run-all.cjs quota` / `ban` / `403` / `per-account` (Windows, Node v24.18.0): **PASS** (`test-account-quotas` 30/30, `test-quota-ban-detection` 22/22, `test-quota-endpoints` 5/5, `test-ban-persistence` 8/8, `test-per-account-models` 28/28, plus 403 suites).
- ESLint (`npx.cmd -y eslint@9 --config eslint.config.js` with strict rules) on modified `src/` and `public/` JS: **PASS** (0 errors, 0 warnings).
- Live `npm test` (`:8080`) and live browser check: **UNVERIFIED** (held offline per `AGENTS.md`). See `docs/PROJECT.md#traps--dead-ends` for pre-existing Windows-only suite caveats.

## Verification Snapshot (`feat/image-generation`, latest)

- `npm run build:css`: **PASS** (from prior commit `ebecaeb`; no subsequent CSS/Tailwind class additions).
- `node tests/run-all.cjs image-generation` (offline mocked `fetch`, `round-robin` strategy, temp `HOME`/`USERPROFILE` & store paths): **PASS** (`20/20`).
- `node tests/run-all.cjs request-guard` / `quota-endpoints` / `model-registry`: **PASS** (`35/35`, `5/5`, `21/21`).
- ESLint (`npx.cmd -y eslint@9 --config eslint.config.js` plus strict `no-unused-vars`/`eqeqeq`/`no-undef` on all modified `src/` and `public/` JS): **PASS** (0 errors, 0 warnings).
- Live `npm test` (`:8080`), live Google API calls, and live browser smoke test: **UNVERIFIED** (held offline per `AGENTS.md`).

## Next Gate (`feat/image-generation`)

1. Owner reviews `origin/feat/image-generation` (and optionally runs a live smoke test / browser check of the **Images** tab with explicit approval).
2. Decide whether to open a PR against `fix/harden-quota-polling` / `main` (and whether to add deferred `/v1/messages`, MCP, or CLI helper surfaces later).
