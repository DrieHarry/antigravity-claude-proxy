# Project Decisions, Traps & Feature Specs

Durable fork log for `DrieHarry/antigravity-claude-proxy` (fork of `badrisnarayanan/antigravity-claude-proxy`). Contains no personal emails, tokens, passwords, or secrets. See `AGENTS.md` for standing gates and `docs/STATUS.md` for branch status.

## Quota-Polling Hardening (`fix/harden-quota-polling`)

- `Owner decision:` Keep `fix/harden-quota-polling` isolated for an upstream PR, never commit to `main`, and never push or open PRs without explicit owner approval.
- `Settled (impl):` Unified `/health` and `/account-limits` onto one shared `accountQuotaCache` in `src/server.js` (5 min TTL, 60 s `?refresh=true` floor, 24 h pause on non-ban `401`/`403`, progressive backoff 1 min -> 6 h on other errors via `src/utils/fresh-cache.js`). Seeded from fresh `ModelCatalogRefresher` / persisted `account.quota` data; per-account invalidation runs on explicit per-account refresh, deletion, import, OAuth re-auth, and `/refresh-token`.
- `Settled (impl):` Both `/health` and `/account-limits` skip `enabled === false` accounts without upstream calls (`/health` returns `status: 'disabled', models: {}`; `/account-limits` keeps the account with `status: 'disabled'` and cached `account.quota?.models || {}`). `/account-limits?format=table` displays `disabled` and `banned` instead of collapsing banned accounts to `invalid`.
- `Settled (impl):` `fetchAvailableModels`, `getSubscriptionTier`, and `discoverProject` (`src/cloudcode/model-api.js`, `src/account-manager/credentials.js`) enforce `AbortSignal.timeout(30_000)` and stop trying fallback endpoints on any `4xx` other than `429`. Both `ACCOUNT_BANNED` and `VALIDATION_REQUIRED` (with `verifyUrl` via `src/cloudcode/rate-limit-state.js`) propagate and mark accounts invalid in `refreshAccountQuota`, `getProjectForAccount`, and `/health`, and trigger account rotation in `message-handler.js` and `streaming-handler.js`.
- `Settled (impl):` `src/cloudcode/quota-summary.js` checks cache/pause state via lazy `fetchWith(key, getCredentials, { refresh })` before calling `getTokenForAccount` or `getProjectForAccount` (preventing background OAuth refreshes / `loadCodeAssist` calls for cached or paused accounts) and keys state by `accountKey` (`account.email`) when provided (falling back to `projectId` only for legacy callers) to avoid `DEFAULT_PROJECT_ID` collisions.
- `Settled (impl):` Active `401`/`403` quota-summary refusal pauses persist in a separate atomic JSON file (`~/.config/antigravity-proxy/quota-summary-pauses.json`, overridable via `ANTIGRAVITY_QUOTA_PAUSE_STORE` or `persistPath`), leaving `accounts.json` and CLI storage compatible and untouched.
- `Settled (impl):` Added `.unref?.()` to the 60 s cleanup `setInterval` in `src/cloudcode/rate-limit-state.js` so offline test processes exit cleanly.
- `Settled (impl):` WebUI manual navbar refresh (`public/index.html` -> `public/js/data-store.js`) passes `?refresh=true`, while background polls keep using cached `/account-limits?includeHistory=true`. Both `public/app.js` and `public/js/components/dashboard/quota-windows.js` pause polling on `visibilitychange` when `document.hidden === true` and resume cleanly when visible. Default `refreshInterval` is raised from `60` s to `300` s (`public/js/settings-store.js` / `public/app.js`), and the stale `60 s` comment in `public/js/config/constants.js` is updated.

## Traps & Dead Ends

- `Dead end [REJECTED — do not retry]:` Leaving the 60 s cleanup `setInterval` un-unref'd in `src/cloudcode/rate-limit-state.js` -> hung `node tests/test-account-quotas.cjs` after all tests passed. Keep `.unref?.()`.
- `Dead end [REJECTED — do not retry]:` Adding a previously unused Tailwind utility (`bg-gray-600`) in `public/views/accounts.html` -> dirtied compiled `public/css/style.css` (and `npm install` dirtied `package-lock.json`). Reuse existing utility classes (`bg-gray-700`) when avoiding CSS rebuilds, and revert incidental `style.css` / `package-lock.json` changes unless intentionally rebuilding CSS or updating dependencies.
- `Dead end [REJECTED — do not retry]:` Running unfiltered `npm test` without a live server on port `8080` -> fails server-dependent suites and violates the offline-only gate when pointed at real accounts. Use `node tests/run-all.cjs <filter>` instead.
- **Pre-existing Windows-only test caveats (Node v24.18.0, unrelated to fork changes):**
  - `tests/test-signature-cache.cjs`: POSIX mode check fails (`expected 0600, got 666`).
  - `tests/test-trailing-thought-signature.cjs`: `execFileSync` failure on Windows.
  - `tests/test-proxy-support.cjs`: Node 24 libuv exit assertion (`!(handle->flags & UV_HANDLE_CLOSING)`) after `8 passed, 0 failed`.
  - `tests/test-agy-backend.cjs` & `tests/test-agy-server.cjs`: POSIX shebang in `tests/helpers/fake-agy.mjs` and Windows temp-dir `EPERM` cleanup failure.

## Image Generation

> **Verified — do not re-probe live account.** The Cloud Code image-generation findings below are already verified. All future development and testing must use stubbed `globalThis.fetch` and isolated temp `HOME`/`USERPROFILE` directories unless the owner explicitly approves a live test (see `AGENTS.md`).

### Verified Cloud Code API Findings (2026-12-17)

- `fetchAvailableModels` exposes:
  - `gemini-nano-banana-3` (`Nano Banana 3`, `MODEL_PLACEHOLDER_M470`, `API_PROVIDER_GOOGLE_GEMINI`)
  - `gemini-3.1-flash-image` (`Gemini 3.1 Flash Image`, `MODEL_PLACEHOLDER_M21`)
- `POST https://daily-cloudcode-pa.googleapis.com/v1internal:generateContent` with `gemini-nano-banana-3` returned `HTTP 200` (`finishReason: STOP`) using:
  - `requestType: 'image_gen'` (without agent `systemInstruction` cloak or `thinkingConfig`)
  - `generationConfig: { responseModalities: ['TEXT', 'IMAGE'], imageConfig: { aspectRatio: '16:9', imageSize: '1K' } }`
  - Response returned `candidates[0].content.parts[0].inlineData` (`image/jpeg`, `1344x756` for `16:9` / `1K`) with `thoughtSignature` present.

### Proposed Proxy Design — `Proposal (unapproved)`

Do **not** implement without owner sign-off on scope and surfaces:

- **Model classification:** Add `isImageModel(modelId)` (`gemini-nano-banana-*` / `*-image`) so `gemini-3.1-flash-image` is not hidden by `isOldGemini()` (`src/cloudcode/model-api.js`) or misclassified as thinking by `isThinkingModel()` (`src/constants.js`).
- **OpenAI-compatible endpoints:** Add `POST /v1/images/generations` and `POST /v1/images/edits` in `src/server.js`, reusing `AccountManager` failover/rotation and Cloud Code `requestType: 'image_gen'`, returning `{ data: [{ b64_json }] }` mapped from `inlineData`.
- **Optional `/v1/messages` support:** Allow image models on `POST /v1/messages` (skipping agent `systemInstruction` cloak and `thinkingConfig`, sending `requestType: 'image_gen'` + `responseModalities`, preserving `thoughtSignature` for multi-turn edits). Both `src/format/response-converter.js` and `src/cloudcode/sse-streamer.js` already emit `{ type: 'image', source: { type: 'base64', ... } }` from `part.inlineData`.
- **Client caveat & open UX choice:** Claude Code CLI does not render or save assistant `type: 'image'` blocks. Confirm with the owner which surfaces they want:
  - `/v1/images/generations`
  - `/v1/images/edits`
  - `/v1/messages` image-model support
  - WebUI page
  - Claude Code MCP server or CLI helper script
