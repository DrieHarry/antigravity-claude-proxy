/**
 * A small cache for results that cost a call to Google. A result is reused for
 * `ttlMs`; callers that arrive while one is loading share it; and a caller that
 * asks for a fresh result still waits `minRefreshMs` since the last load, so
 * asking cannot become polling (#435).
 *
 * Failed results back off progressively from `errorTtlMs` up to `maxErrorTtlMs`,
 * and refusal failures (e.g. HTTP 401/403, matched by `isRefused`) pause for
 * `refusedTtlMs` and are not lifted early by `refresh: true`.
 */

/**
 * @param {Object} options
 * @param {number} options.ttlMs - How long a successful result is reused
 * @param {number} options.minRefreshMs - Shortest time between two loads of a key, even when asked to refresh
 * @param {number} [options.errorTtlMs] - Base duration a failed result is reused (default minRefreshMs)
 * @param {number} [options.maxErrorTtlMs] - Cap for progressive failure backoff (default max(errorTtlMs, ttlMs))
 * @param {number} [options.refusedTtlMs] - Long pause for refused (401/403) failures (default maxErrorTtlMs)
 * @param {(value: *) => boolean} [options.isFailure] - Whether a loaded value is a failure
 * @param {(value: *, error?: *) => boolean} [options.isRefused] - Whether a failed value or thrown error is a refusal
 * @param {() => number} [options.now]
 */
export function createFreshCache({
    ttlMs,
    minRefreshMs,
    errorTtlMs = minRefreshMs,
    maxErrorTtlMs = Math.max(errorTtlMs, ttlMs),
    refusedTtlMs = maxErrorTtlMs,
    isFailure = () => false,
    isRefused = () => false,
    now = Date.now
}) {
    /** @type {Map<string, {at: number, until: number, failed: boolean, refused: boolean, failures: number, value?: *, rejection?: {error: *}, pending?: Promise<*>}>} */
    const entries = new Map();

    function computeBackoff(failures, refused) {
        if (refused) return refusedTtlMs;
        return Math.min(errorTtlMs * (2 ** (failures - 1)), maxErrorTtlMs);
    }

    return {
        /**
         * @param {string} key
         * @param {() => Promise<*>} load
         * @param {{ refresh?: boolean }} [options]
         */
        get(key, load, { refresh = false } = {}) {
            const entry = entries.get(key);
            if (entry?.pending) return entry.pending;
            if (entry) {
                const current = now();
                const age = current - entry.at;
                const reusable = entry.refused
                    ? current < entry.until
                    : (refresh ? age < minRefreshMs : current < entry.until);
                if (reusable) return entry.rejection ? Promise.reject(entry.rejection.error) : Promise.resolve(entry.value);
            }
            const prevFailures = entry?.failed ? entry.failures : 0;
            const startedAt = now();
            const fresh = { at: startedAt, until: startedAt + ttlMs, failed: false, refused: false, failures: 0 };
            const pending = Promise.resolve().then(load).then((value) => {
                fresh.value = value;
                const failed = Boolean(isFailure(value));
                fresh.failed = failed;
                const finishedAt = now();
                if (failed) {
                    fresh.failures = prevFailures + 1;
                    fresh.refused = Boolean(isRefused(value, undefined));
                    fresh.until = finishedAt + computeBackoff(fresh.failures, fresh.refused);
                } else {
                    fresh.failures = 0;
                    fresh.refused = false;
                    fresh.until = finishedAt + ttlMs;
                }
                return value;
            }, (error) => {
                // A load that throws is kept like a failed result: it is not repeated at once
                fresh.failed = true;
                fresh.rejection = { error };
                fresh.failures = prevFailures + 1;
                fresh.refused = Boolean(isRefused(undefined, error));
                fresh.until = now() + computeBackoff(fresh.failures, fresh.refused);
                throw error;
            }).finally(() => { fresh.pending = undefined; });
            fresh.pending = pending;
            entries.set(key, fresh);
            return pending;
        },
        /**
         * Seed a fresh successful entry (e.g. populated by background catalog refresh)
         * without overwriting an in-flight or newer entry.
         * @param {string} key
         * @param {*} value
         * @param {number} [at]
         * @returns {boolean}
         */
        seed(key, value, at = now()) {
            const existing = entries.get(key);
            if (existing?.pending) return false;
            if (existing && existing.at >= at) return false;
            entries.set(key, {
                at,
                until: at + ttlMs,
                failed: false,
                refused: false,
                failures: 0,
                value
            });
            return true;
        },
        delete(key) {
            return entries.delete(key);
        },
        has(key) {
            return entries.has(key);
        },
        clear() {
            entries.clear();
        }
    };
}
