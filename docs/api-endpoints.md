# API Endpoints

| Endpoint             | Method | Description                                                           |
| -------------------- | ------ | --------------------------------------------------------------------- |
| `/health`            | GET    | Health check                                                          |
| `/account-limits`    | GET    | Account status and quota limits (`?format=table` for ASCII table, `?refresh=true` for a fresh check) |
| `/v1/messages`       | POST   | Anthropic Messages API                                                |
| `/v1/images/generations` | POST | OpenAI-compatible text-to-image generation (Cloud Code backend; see below) |
| `/v1/images/edits`   | POST   | OpenAI-compatible multipart image editing (Cloud Code backend; see below) |
| `/v1/models`         | GET    | List available models, sorted, with each model's token limits         |
| `/v1/models/:id`     | GET    | One model, in the same format (404 if your accounts don't offer it)   |
| `/v1/account-quotas` | GET    | Each account's 5-hour and weekly quota per model group (see below)    |
| `/refresh-token`     | POST   | Force token refresh                                                   |

## agy backend

With the [agy backend](agy-backend.md) selected, `/v1/messages` and `/v1/models` are answered by agy, `/health` reports agy's version and sign-in, and the account pool endpoints (`/account-limits`, `/v1/account-quotas`, `/api/account-quotas`) return no accounts and do not contact Google. The dashboard's routes are:

| Endpoint | Method | Description |
| --- | --- | --- |
| `/api/backend` | GET, POST | Read or set the backend (`{"backend": "agy"}`) |
| `/api/agy/status` | GET | agy version and sign-in (`?refresh=true` checks again) |
| `/api/agy/models` | GET | The account's models, the default, any missing choice, and `stale` while the list is the last one that could be read |
| `/api/agy/quota` | GET | Remaining quota by model group |
| `/api/agy/settings` | POST | `model` and `effort` |
| `/api/agy/login`, `/api/agy/login/complete`, `/api/agy/login/cancel`, `/api/agy/logout` | POST | Sign in with a pasted code, or out |

## `POST /v1/images/generations` & `POST /v1/images/edits`

OpenAI-compatible image generation and editing backed by Google Cloud Code (`requestType: "image_gen"`). Only available on the `cloudcode` backend (returns HTTP `501` when the `agy` backend is selected). Under `/v1`, both routes are protected by `API_KEY` (`Authorization: Bearer <key>` or `x-api-key`) when configured. Matching WebUI aliases `POST /api/images/generations` and `POST /api/images/edits` share the same handlers under the WebUI request guard and `WEBUI_PASSWORD` (`x-webui-password`), so the dashboard's **Images** tab works whether or not `API_KEY` is set.

- **`POST /v1/images/generations`** (`application/json`): `prompt` (required), `model` (optional, defaults to `gemini-nano-banana-3`; e.g. `gemini-3.1-flash-image`), `size` (`WIDTHxHEIGHT` or `auto`), `aspect_ratio` (`1:1`, `2:3`, `3:2`, `3:4`, `4:3`, `4:5`, `5:4`, `9:16`, `16:9`, `21:9`, or `auto`), `image_size` (`1K`, `2K`, `4K`, or `auto`), `n` (`1`–`4`), and `response_format` (`b64_json` only). When `size`, `aspect_ratio`, and `image_size` are omitted or `auto`, `imageConfig` is omitted so the model chooses its default (or preserves the input aspect ratio on edits).
- **`POST /v1/images/edits`** (`multipart/form-data`): `prompt` (required), 1–4 uploaded image files in `image` / `image[]` (PNG, JPEG, WebP, or GIF; magic-byte/extension fallback when `Content-Type` is omitted or `application/octet-stream`), optional `mask` file, plus the same optional `model`, `size`, `aspect_ratio`, `image_size`, `n`, and `response_format` fields.
- **Response:** `{ created, model, output_format, data: [{ b64_json, mime_type, revised_prompt? }] }`. Rate-limit exhaustion returns HTTP `429` (`rate_limit_error`), bare upstream `403`/`404` preserve their status codes, and a `STOP` response containing no image returns HTTP `502` (`no_image_returned`).

## `GET /v1/account-quotas`

Reports each account's quota pools: the 5-hour and the weekly window of each model group, as Google's `retrieveUserQuotaSummary` gives them. Unlike `/account-limits`, it is under `/v1`, so the API key (`Authorization: Bearer <key>` or `x-api-key`) protects it, and it does not need the web UI password.

It lists account emails, so when no API key is set it is not left open like the rest of `/v1`: it then gets the same protection as `/account-limits`: no cross-origin browser requests, and requests from this machine only unless a WebUI password is set, in which case the password must be sent (`x-webui-password` header). Set an API key to read it from another machine with the key instead.

Google is asked about an account at most once every 15 minutes, however often this endpoint, `/health`, `/account-limits` or the dashboard is polled; they share one cached answer keyed per account. After a 401 or 403 the account is not asked again for 24 hours (its `status` is `error` meanwhile, and the pause persists across restarts), and other errors back off from 15 minutes, doubling up to 6 hours. The dashboard refreshes every 5 minutes (paused while the tab is hidden). To look now, add `?refresh=true` (the dashboard's refresh button does): Google is then asked at once, but still at most once a minute per account, and an account that Google refused (401/403) stays paused for its 24 hours.

`GET /health` and `GET /account-limits` share one 5-minute per-account quota cache, skip disabled accounts without calling Google, pause non-ban 401/403 refusals for 24 hours, and back off other errors progressively. Add `?refresh=true` (the WebUI's manual refresh button does) to force a fresh check, throttled to once per minute per account.

Each account also has `models`: the sorted ids of the models it serves (from its model catalog, read at reply time, not cached), or `null` when the list is unknown (missing, empty, never checked, or older than the routing freshness limit); use it to count remaining quota only over accounts that serve your model.

```bash
curl -H "x-api-key: $API_KEY" http://localhost:8080/v1/account-quotas
```

```json
{
  "fetchedAt": "2026-11-21T12:00:00.000Z",
  "accounts": [
    {
      "email": "a@gmail.com",
      "enabled": true,
      "status": "ok",
      "tier": "ultra",
      "groups": [
        {
          "id": "gemini",
          "name": "Gemini Models",
          "windows": {
            "fiveHour": {
              "remainingFraction": 0.84,
              "resetTime": "2026-11-21T14:22:04Z"
            },
            "weekly": {
              "remainingFraction": 0.96,
              "resetTime": "2026-11-28T09:22:04Z"
            }
          }
        },
        {
          "id": "3p",
          "name": "Claude and GPT models",
          "windows": { "...": "..." }
        }
      ]
    },
    {
      "email": "b@gmail.com",
      "enabled": false,
      "status": "disabled",
      "tier": null,
      "groups": []
    },
    {
      "email": "c@gmail.com",
      "enabled": true,
      "status": "error",
      "tier": "ultra",
      "error": "HTTP 503",
      "groups": []
    }
  ]
}
```

- `status`: `ok`; `disabled` (account turned off, not fetched); `invalid` (the proxy marked the account invalid, not fetched; `error` gives the reason); `error` (the fetch failed; `error` is a short message).
- `tier`: the subscription tier the proxy knows for the account, or `null`.
- `remainingFraction` is 0-1. `resetTime` is an ISO time or `null`. A window that Google does not report is left out.
- Each account's reply is cached for 60 seconds, while upstream Google quota-summary calls are cached for 15 minutes per account (and paused 24 hours on 401/403, persisted across restarts) without triggering OAuth token refreshes while cached or paused. Accounts are fetched in parallel, and one account's failure does not fail the reply.
