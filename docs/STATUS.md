# Status

Canonical branch and milestone ledger (updated at step/milestone closeout per `AGENTS.md`).

*Last updated: 2026-12-17*

## Branches

| Branch | Base / Ref | Remote | Status | Notes |
| --- | --- | --- | --- | --- |
| `main` | `7aacdde` | Synced with `origin/main` & `upstream/main` | `Accepted` (base) | Untouched upstream base including `#435` (`01118ae`, `a744eb0`, `ea252a4`, `76a3036`). Never commit directly. |
| `fix/harden-quota-polling` | `e6af0c6` (4 commits ahead of `main`) | Pushed (`origin/fix/harden-quota-polling`) | `Ready for review` | `#435` quota/health polling hardening (`1fd74a6` -> `fef2798` -> `003b401` -> `e6af0c6`). Isolated for upstream PR; offline tests + ESLint passed (no live `:8080` test run). |
| `feat/image-generation` | Stacked off `fix/harden-quota-polling` (`e6af0c6`) | Unpushed (local only) | `Planning only` | Canonical handoff docs initialized (`AGENTS.md`, `docs/PROJECT.md`, `docs/STATUS.md`). Live probe already completed — offline tests only. No `src/`/`public/`/`tests/` edits yet. |

## Verification Snapshot (`fix/harden-quota-polling` @ `e6af0c6`)

- `node tests/run-all.cjs quota` / `ban` / `403` / `per-account` (Windows, Node v24.18.0): **PASS** (`test-account-quotas` 30/30, `test-quota-ban-detection` 22/22, `test-quota-endpoints` 5/5, `test-ban-persistence` 8/8, `test-per-account-models` 28/28, plus 403 suites).
- ESLint (`npx.cmd -y eslint@9 --config eslint.config.js` with strict rules) on modified `src/` and `public/` JS: **PASS** (0 errors, 0 warnings).
- Live `npm test` (`:8080`) and live browser check: **UNVERIFIED** (held offline per `AGENTS.md`). See `docs/PROJECT.md#traps--dead-ends` for pre-existing Windows-only suite caveats.

## Next Gate (`feat/image-generation`)

1. Confirm target surfaces with the owner (`/v1/images/generations`, `/v1/images/edits`, `/v1/messages`, WebUI, and/or Claude Code MCP/CLI helper) — see `docs/PROJECT.md#image-generation`.
2. Propose a concise implementation plan before editing any code.
