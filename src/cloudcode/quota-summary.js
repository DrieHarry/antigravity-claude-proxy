/**
 * Quota Summary for Cloud Code
 *
 * Fetches each account's quota pools (the 5-hour and the weekly window of
 * each model group) from retrieveUserQuotaSummary and maps them to the
 * GET /v1/account-quotas reply.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ACCOUNT_CONFIG_PATH, ANTIGRAVITY_ENDPOINT_FALLBACKS, ANTIGRAVITY_HEADERS } from '../constants.js';
import { hasModelList } from '../account-manager/rate-limits.js';
import { throttledFetch } from '../utils/helpers.js';
import { logger } from '../utils/logger.js';

/**
 * Resolve the path where 401/403 quota-summary refusal pauses are persisted
 * across restarts (kept separate from accounts.json so existing account storage
 * and CLI tools stay untouched).
 * @returns {string}
 */
export function resolveQuotaPauseStorePath() {
    const fromEnv = process.env.ANTIGRAVITY_QUOTA_PAUSE_STORE;
    if (fromEnv && fromEnv.trim()) return fromEnv;
    return join(dirname(ACCOUNT_CONFIG_PATH), 'quota-summary-pauses.json');
}

/** How long one account's reply is reused before the reporter looks again (Google is asked far less often, see below) */
export const QUOTA_SUMMARY_CACHE_TTL_MS = 60_000;

/** A good summary is kept this long before Google is asked again, whoever asks (#435) */
export const QUOTA_SUMMARY_FRESH_MS = 15 * 60_000;
/** After a 401 or 403 an account is not asked again for this long */
export const QUOTA_SUMMARY_REFUSED_MS = 24 * 60 * 60_000;
/** Other errors: first pause, doubled with each failure in a row up to the maximum */
export const QUOTA_SUMMARY_RETRY_MS = 15 * 60_000;
export const QUOTA_SUMMARY_RETRY_MAX_MS = 6 * 60 * 60_000;
/** Asking for a fresh summary still waits this long since the last request to Google for the account */
export const QUOTA_SUMMARY_REFRESH_MIN_MS = 60_000;
/** One request to Google, and everything one account's load may take */
const REQUEST_TIMEOUT_MS = 30_000;
const LOAD_TIMEOUT_MS = 90_000;

/** Longest error message the reply carries */
const MAX_ERROR_LENGTH = 120;

/** Google's bucket window -> reply window key. Other windows are skipped. */
const WINDOW_KEYS = {
    '5h': 'fiveHour',
    'weekly': 'weekly'
};

/**
 * Ask Google for one account's raw quota summary, once per endpoint. A refusal
 * that is the account's own (any 4xx except 429) does not try the next endpoint.
 * @param {string} token - OAuth access token
 * @param {string} projectId - The account's Cloud Code project id
 * @returns {Promise<Object>} Raw retrieveUserQuotaSummary reply
 * @throws {Error} With a short message (e.g. "HTTP 503") and `status` when every endpoint fails
 */
export async function requestQuotaSummary(token, projectId) {
    const headers = {
        'Authorization': `Bearer ${token}`,
        'Content-Type': 'application/json',
        ...ANTIGRAVITY_HEADERS
    };

    let failure = Object.assign(new Error('Request failed'), { status: null });
    for (const endpoint of ANTIGRAVITY_ENDPOINT_FALLBACKS) {
        try {
            const response = await throttledFetch(`${endpoint}/v1internal:retrieveUserQuotaSummary`, {
                method: 'POST',
                headers,
                body: JSON.stringify({ project: projectId }),
                signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
            });
            if (!response.ok) {
                // Drain the body but never pass it on: it can be long
                await response.text().catch(() => '');
                failure = Object.assign(new Error(`HTTP ${response.status}`), { status: response.status });
                logger.warn(`[CloudCode] retrieveUserQuotaSummary error at ${endpoint}: ${response.status}`);
                if (response.status >= 400 && response.status < 500 && response.status !== 429) break;
                continue;
            }
            return await response.json();
        } catch (error) {
            failure = Object.assign(new Error(error.message || 'Request failed'), { status: null });
            logger.warn(`[CloudCode] retrieveUserQuotaSummary failed at ${endpoint}:`, error.message);
        }
    }
    throw failure;
}

/**
 * A fetcher that shields Google from repeated asks (#435). Per account:
 * a good summary is kept for `freshMs`; a 401/403 pauses the account for
 * `refusedMs`; other errors pause it from `retryMs`, doubling up to `retryMaxMs`.
 * Callers that arrive meanwhile share the answer or the pause, so every path
 * (dashboard, /v1/account-quotas, /health) costs the same Google calls.
 *
 * Keys state by `accountKey` (account email) when provided, falling back to
 * `projectId` only for callers that don't supply an account identity, so
 * accounts sharing a project (e.g. DEFAULT_PROJECT_ID) cannot collide.
 *
 * When `persistPath` is set, active 401/403 refusal pauses are saved atomically
 * and reloaded on startup so restarts don't immediately re-poll refused accounts.
 * @param {Object} [options]
 * @param {(token: string, projectId: string) => Promise<Object>} [options.request]
 * @param {() => number} [options.now]
 * @param {string|null} [options.persistPath]
 */
export function createQuotaSummaryFetcher({
    request = requestQuotaSummary,
    now = Date.now,
    freshMs = QUOTA_SUMMARY_FRESH_MS,
    refusedMs = QUOTA_SUMMARY_REFUSED_MS,
    retryMs = QUOTA_SUMMARY_RETRY_MS,
    retryMaxMs = QUOTA_SUMMARY_RETRY_MAX_MS,
    refreshMinMs = QUOTA_SUMMARY_REFRESH_MIN_MS,
    persistPath = null
} = {}) {
    /** @type {Map<string, {until: number, askedAt: number, refused: boolean, value?: Object, message?: string, failures: number, pending?: Promise<Object>}>} */
    const states = new Map();

    function loadPersisted() {
        if (!persistPath) return;
        try {
            if (!existsSync(persistPath)) return;
            const raw = readFileSync(persistPath, 'utf8');
            const parsed = JSON.parse(raw);
            if (!parsed || typeof parsed !== 'object') return;
            const current = now();
            for (const [key, entry] of Object.entries(parsed)) {
                if (!entry || typeof entry.until !== 'number' || entry.until <= current) continue;
                states.set(key, {
                    until: entry.until,
                    askedAt: 0,
                    refused: true,
                    message: typeof entry.message === 'string' && entry.message ? entry.message : 'HTTP 403',
                    failures: 1
                });
            }
        } catch (error) {
            logger.debug(`[CloudCode] Could not load persisted quota summary pauses: ${error.message}`);
        }
    }

    function savePersisted() {
        if (!persistPath) return;
        try {
            const current = now();
            const active = {};
            for (const [key, state] of states.entries()) {
                if (state.refused && state.until > current) {
                    active[key] = {
                        until: state.until,
                        message: state.message || 'HTTP 403'
                    };
                }
            }
            mkdirSync(dirname(persistPath), { recursive: true });
            const tmpPath = `${persistPath}.tmp.${process.pid}.${Date.now()}`;
            writeFileSync(tmpPath, JSON.stringify(active, null, 2), { mode: 0o600 });
            renameSync(tmpPath, persistPath);
        } catch (error) {
            logger.debug(`[CloudCode] Could not save quota summary pauses: ${error.message}`);
        }
    }

    loadPersisted();

    /**
     * Check cache/pause state first and invoke `getCredentials` only when a
     * request to Google will actually be sent, preventing background OAuth token
     * refreshes and loadCodeAssist calls for cached or paused accounts.
     * @param {string} key - State key (account email, or projectId fallback)
     * @param {() => Promise<{token: string, projectId: string}> | {token: string, projectId: string}} getCredentials
     * @param {{ refresh?: boolean }} [options]
     */
    async function fetchWith(key, getCredentials, { refresh = false } = {}) {
        const state = states.get(key) || { until: 0, askedAt: 0, refused: false, failures: 0 };
        states.set(key, state);
        if (state.pending) return state.pending;
        const paused = now() < state.until;
        const mayRefresh = refresh && !state.refused && now() - state.askedAt >= refreshMinMs;
        if (paused && !mayRefresh) {
            if (state.value) return state.value;
            const minutes = Math.ceil((state.until - now()) / 60_000);
            throw new Error(`${state.message} (not asked again for ${minutes} min)`);
        }

        const wasRefused = state.refused;
        state.askedAt = now();
        state.pending = Promise.resolve()
            .then(getCredentials)
            .then(({ token, projectId }) => request(token, projectId))
            .then((value) => {
                Object.assign(state, { value, message: undefined, failures: 0, refused: false, until: now() + freshMs });
                if (wasRefused) savePersisted();
                return value;
            }, (error) => {
                state.value = undefined;
                state.failures += 1;
                state.message = error.message;
                const refused = error.status === 401 || error.status === 403;
                state.refused = refused;
                const pause = refused ? refusedMs : Math.min(retryMs * 2 ** (state.failures - 1), retryMaxMs);
                state.until = now() + pause;
                if (refused || wasRefused) savePersisted();
                logger.warn(`[CloudCode] Quota summary: ${error.message}; not asking this account again for ${Math.round(pause / 60_000)} min`);
                throw error;
            })
            .finally(() => { state.pending = undefined; });
        return state.pending;
    }

    /**
     * @param {string} token
     * @param {string} projectId
     * @param {{ refresh?: boolean, accountKey?: string }} [options] - refresh: look now instead of
     *   waiting for the pause to end, unless Google refused the account or it
     *   was asked less than `refreshMinMs` ago
     */
    async function fetchSummary(token, projectId, { refresh = false, accountKey } = {}) {
        const key = accountKey || projectId;
        return fetchWith(key, () => ({ token, projectId }), { refresh });
    }

    fetchSummary.fetchWith = fetchWith;
    fetchSummary.delete = (key) => {
        const hadRefused = Boolean(states.get(key)?.refused);
        const removed = states.delete(key);
        if (hadRefused) savePersisted();
        return removed;
    };
    fetchSummary.clear = () => {
        const hadRefused = [...states.values()].some(s => s.refused);
        states.clear();
        if (hadRefused) savePersisted();
    };
    return fetchSummary;
}

/** The quota summary of an account, shared by every caller and shielded from repeated asks */
export const fetchQuotaSummary = createQuotaSummaryFetcher({
    persistPath: resolveQuotaPauseStorePath()
});

/**
 * Clamp a remaining fraction to 0-1
 * @param {*} value
 * @returns {number}
 */
function clampFraction(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return 0;
    return Math.min(1, Math.max(0, n));
}

/**
 * Map a retrieveUserQuotaSummary reply to the reply's groups (pure)
 * @param {Object} summary - Raw reply: { groups: [{ displayName, buckets: [{ bucketId, window, resetTime, remainingFraction }] }] }
 * @returns {Array<{id: string, name: string, windows: Object}>} Groups with fiveHour/weekly windows
 */
export function mapQuotaSummary(summary) {
    const groups = [];
    for (const group of Array.isArray(summary?.groups) ? summary.groups : []) {
        let id = null;
        const windows = {};
        for (const bucket of Array.isArray(group?.buckets) ? group.buckets : []) {
            const key = WINDOW_KEYS[bucket?.window];
            if (!key) continue;
            if (id === null && typeof bucket.bucketId === 'string') {
                const dash = bucket.bucketId.lastIndexOf('-');
                id = dash > 0 ? bucket.bucketId.slice(0, dash) : bucket.bucketId;
            }
            windows[key] = {
                remainingFraction: clampFraction(bucket.remainingFraction),
                resetTime: typeof bucket.resetTime === 'string' ? bucket.resetTime : null
            };
        }
        if (Object.keys(windows).length === 0) continue;
        groups.push({ id, name: group.displayName ?? null, windows });
    }
    return groups;
}

/**
 * Shorten an error to a message safe for the reply
 * @param {*} error
 * @returns {string}
 */
function shortError(error) {
    const message = String(error?.message || error || 'Unknown error');
    return message.length > MAX_ERROR_LENGTH ? `${message.slice(0, MAX_ERROR_LENGTH)}…` : message;
}

/**
 * Sorted model ids an account serves, or null when the list is unknown.
 * Read when the reply is built, never cached with the quota: the catalog refreshes on its own.
 * Same rule as routing (hasModelList): a missing, empty, stale or never-checked list means unknown.
 * @param {Object} account
 * @returns {string[]|null}
 */
function modelList(account) {
    return hasModelList(account) ? Object.keys(account.quota.models).sort() : null;
}

/** Reject when `promise` takes longer than `ms`, so one hung account cannot block the reply */
function withDeadline(promise, ms) {
    let timer;
    const deadline = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Timed out')), ms);
        timer.unref?.();
    });
    return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

/**
 * Create a reporter that builds the GET /v1/account-quotas reply, caching
 * each account's result for the TTL so frequent polls cost one Google call
 * per account per TTL.
 * @param {Object} deps
 * @param {Object} deps.accountManager - Needs getAllAccounts, getTokenForAccount, getProjectForAccount
 * @param {(token: string, projectId: string) => Promise<Object>} [deps.fetchSummary] - Raw summary fetcher
 * @param {() => number} [deps.now] - Clock in ms
 * @param {number} [deps.ttlMs] - Cache TTL in ms
 * @returns {{getAccountQuotas: () => Promise<{fetchedAt: string, accounts: Array<Object>}>}}
 */
export function createAccountQuotaReporter({
    accountManager,
    fetchSummary = fetchQuotaSummary,
    now = Date.now,
    ttlMs = QUOTA_SUMMARY_CACHE_TTL_MS
}) {
    /** @type {Map<string, {at: number, promise: Promise<Object>, refreshed: boolean}>} email -> cached result */
    const cache = new Map();

    async function load(account, refresh) {
        try {
            const summary = typeof fetchSummary.fetchWith === 'function'
                ? await withDeadline(
                    fetchSummary.fetchWith(
                        account.email,
                        async () => {
                            const token = await accountManager.getTokenForAccount(account);
                            const projectId = await accountManager.getProjectForAccount(account, token);
                            return { token, projectId };
                        },
                        { refresh }
                    ),
                    LOAD_TIMEOUT_MS
                )
                : await (async () => {
                    const token = await accountManager.getTokenForAccount(account);
                    const projectId = await accountManager.getProjectForAccount(account, token);
                    return withDeadline(fetchSummary(token, projectId, { refresh }), LOAD_TIMEOUT_MS);
                })();
            return { status: 'ok', groups: mapQuotaSummary(summary) };
        } catch (error) {
            return { status: 'error', error: shortError(error), groups: [] };
        }
    }

    function accountQuotas(account, refresh) {
        const base = {
            email: account.email,
            enabled: account.enabled !== false
        };
        if (!base.enabled) {
            return { ...base, status: 'disabled', tier: null, groups: [], models: modelList(account) };
        }
        const tier = account.subscription?.tier ?? null;
        if (account.isInvalid) {
            return { ...base, status: 'invalid', tier, error: shortError(account.invalidReason || 'Invalid account'), groups: [], models: modelList(account) };
        }

        let entry = cache.get(account.email);
        // A refresh skips this reply cache; Google is still asked at most once a minute per account
        if (!entry || now() - entry.at >= ttlMs || (refresh && !entry.refreshed)) {
            entry = { at: now(), promise: load(account, refresh), refreshed: refresh };
            cache.set(account.email, entry);
        }
        // Re-read the tier and the list: resolving the project may have detected the tier,
        // and a cold-cache fetch can outlast a catalog refresh
        return entry.promise.then(({ status, error, groups }) => {
            if (account.isInvalid) {
                return {
                    ...base,
                    status: 'invalid',
                    tier: account.subscription?.tier ?? null,
                    error: shortError(account.invalidReason || error || 'Invalid account'),
                    groups: [],
                    models: modelList(account)
                };
            }
            return {
                ...base,
                status,
                tier: account.subscription?.tier ?? null,
                ...(error === undefined ? {} : { error }),
                groups,
                models: modelList(account)
            };
        });
    }

    return {
        /** @param {{ refresh?: boolean }} [options] */
        async getAccountQuotas({ refresh = false } = {}) {
            const accounts = await Promise.all(accountManager.getAllAccounts().map(account => accountQuotas(account, refresh)));
            return { fetchedAt: new Date(now()).toISOString(), accounts };
        },
        /** Clear cached replies for one account (or all when omitted) */
        invalidate(email = null) {
            if (email) cache.delete(email);
            else cache.clear();
        }
    };
}
