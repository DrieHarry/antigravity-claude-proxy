# Agent Guidelines

For repository architecture, commands, and non-obvious implementation notes, read `CLAUDE.md` (not duplicated here).

## Standing Repo Gates

1. **Git, branches, and PRs**
   - **Never commit to `main`.**
   - **Never push, force-push, or open a PR** without explicit owner approval in the current session.
   - Keep `fix/harden-quota-polling` isolated for an upstream PR (do not rewrite or add unrelated commits to it; stack fork feature branches off it when they build on those fixes).
   - Leave unaccepted work uncommitted unless the owner asks to commit.

2. **No live Google API or real-account calls**
   - **Never contact live Google APIs**, run live probes, refresh real OAuth tokens, read or modify `~/.config/antigravity-proxy/accounts.json`, or run live-server `npm test` against port `8080` without explicit owner approval.
   - Always use **offline mocked and isolated tests**:
     - Stub `globalThis.fetch`.
     - Delete proxy env vars (`HTTPS_PROXY`, `HTTP_PROXY`, `ALL_PROXY`, and lowercase variants) so requests do not bypass the stub through `undici`.
     - Point `HOME`, `USERPROFILE`, `ANTIGRAVITY_QUOTA_PAUSE_STORE`, and `ANTIGRAVITY_SIGNATURE_STORE` to temporary directories/files (and delete them after tests complete).
   - Run targeted offline suites via `node tests/run-all.cjs <filter>` (or `node tests/<file>`) rather than unfiltered `npm test`.

3. **Scope and approval discipline**
   - Treat roadmaps, `Proposal (unapproved)` entries in `docs/PROJECT.md`, and ephemeral `<TEMP>` handoff files as **context only** — never as standing approval to expand scope, accept a step, edit code, push, or run destructive commands.

4. **Linting and build artifacts**
   - Check modified `src/` and `public/` JS files against `eslint.config.js` (`eslint` is not in `devDependencies`; run via `npx.cmd -y eslint@9 --config eslint.config.js` on Windows when verifying).
   - Do not edit compiled `public/css/style.css` directly (see `CLAUDE.md`), and avoid committing incidental `style.css` or `package-lock.json` churn.

## In-Repo Handoff Workflow

Designed to pair with the `/handoff` skill:

- **`docs/STATUS.md`** — Canonical branch and milestone ledger. Update at **step/milestone closeout** only (use statuses: `Planning only`, `In progress`, `Blocked`, `Ready for review`, `Accepted`, `Read-only review`).
- **`docs/PROJECT.md`** — Canonical durable decision log, verified traps/dead ends, and feature specs. Label entries strictly as `Owner decision:`, `Settled (impl):`, `Proposal (unapproved):`, or `Dead end [REJECTED — do not retry]:`. Never store personal emails, tokens, passwords, or secrets.
- **Ephemeral `<TEMP>` `/handoff` checkpoints** — For mid-step pauses, context-window splits, or fresh-chat resume blocks. Write only to `<TEMP>` so the git working tree stays clean, keep them `<= 500` words, reference `AGENTS.md`, `CLAUDE.md`, `docs/STATUS.md`, and `docs/PROJECT.md` by workspace-relative path + section instead of duplicating them, and note whether `docs/STATUS.md` is `synced` or `stale (update at step closeout)`.
