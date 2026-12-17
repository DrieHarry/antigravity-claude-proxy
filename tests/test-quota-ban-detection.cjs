/**
 * The quota check notices a Terms of Service ban and 403 VALIDATION_REQUIRED,
 * and stops trying fallback endpoints on non-429 4xx errors.
 *
 * loadCodeAssist, fetchAvailableModels, and discoverProject surface ToS bans
 * (ACCOUNT_BANNED) and account verification errors (VALIDATION_REQUIRED with
 * verifyUrl) without falling through to secondary endpoints, and stop on any
 * other non-429 4xx refusal.
 *
 * retrieveUserQuotaSummary is left as it was: it returns plain HTTP 403 and
 * never marks an account invalid.
 *
 * Tests:
 * 1. Calls report ACCOUNT_BANNED and VALIDATION_REQUIRED and stop on non-429 4xx
 * 2. Bare 403s are not a ban or verification mark
 * 3. refreshAccountQuota and getProjectForAccount mark banned / validation-required accounts
 * 4. The shared quota summary never marks an account
 * 5. A normal answer never clears a saved ban
 */

// The tests stub global fetch; an outbound proxy setting would route calls
// through undici instead, so turn it off for this process.
for (const k of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy']) delete process.env[k];

const BANNED = 'Account banned — Gemini disabled for Terms of Service violation';
const VERIFY_REASON = 'Account requires verification';
const VERIFY_URL = 'https://accounts.google.com/signin/continue?sarp=1&scc=1';

// The 403 body Google sends for a ToS ban (#283)
const TOS_BAN_BODY = JSON.stringify({
    error: {
        code: 403,
        message: 'Gemini has been disabled in this account for violation of Terms of Service. If you believe this is an error, contact gemini-code-assist-user-feedback@google.com.',
        status: 'PERMISSION_DENIED'
    }
});
// 403 VALIDATION_REQUIRED with verification URL
const VALIDATION_BODY = JSON.stringify({
    error: {
        code: 403,
        message: 'Verify your account to continue.',
        status: 'PERMISSION_DENIED',
        details: [{
            '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
            reason: 'VALIDATION_REQUIRED',
            domain: 'cloudcode-pa.googleapis.com',
            metadata: { validation_url: VERIFY_URL }
        }]
    }
});
// Bare 403 PERMISSION_DENIED (neither ToS ban nor VALIDATION_REQUIRED)
const BARE_403_BODY = JSON.stringify({
    error: {
        code: 403,
        message: 'Permission denied.',
        status: 'PERMISSION_DENIED'
    }
});

let passed = 0;
let failed = 0;
async function test(name, fn) {
    try {
        await fn();
        console.log(`  ✓ ${name}`);
        passed++;
    } catch (e) {
        console.log(`  ✗ ${name}`);
        console.log(`    ${e.message}`);
        failed++;
    }
}
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }

/** Stub global fetch: route(url) -> { status, body }. Returns the list of called URLs. */
function stubFetch(route) {
    const calls = [];
    globalThis.fetch = async (url) => {
        calls.push(String(url));
        const { status, body } = route(String(url));
        return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
            status,
            headers: { 'Content-Type': 'application/json' }
        });
    };
    return calls;
}
const method = url => url.split(':').pop();
const isBanError = e => typeof e?.message === 'string' && e.message.startsWith('ACCOUNT_BANNED:');
const isValidationError = e => typeof e?.message === 'string' && e.message.startsWith('VALIDATION_REQUIRED:');

function fakeManager(accounts) {
    const marked = [];
    return {
        marked,
        getAllAccounts: () => accounts,
        getTokenForAccount: async () => 'token',
        getProjectForAccount: async () => 'project-1',
        saveToDisk: async () => {},
        markInvalid(email, reason, verifyUrl = null) {
            marked.push({ email, reason, verifyUrl });
            const a = accounts.find(x => x.email === email);
            if (a) { a.isInvalid = true; a.invalidReason = reason; a.verifyUrl = verifyUrl; }
        }
    };
}

async function run() {
    console.log('\n=== Quota check notices a ToS ban & VALIDATION_REQUIRED ===\n');
    const realFetch = globalThis.fetch;
    const { getSubscriptionTier, fetchAvailableModels, getModelQuotas } = await import('../src/cloudcode/model-api.js');
    const { discoverProject, getProjectForAccount } = await import('../src/account-manager/credentials.js');
    const { requestQuotaSummary, createAccountQuotaReporter } = await import('../src/cloudcode/quota-summary.js');
    const { refreshAccountQuota, ModelCatalogRefresher } = await import('../src/account-manager/model-catalog.js');
    const { ANTIGRAVITY_ENDPOINT_FALLBACKS, LOAD_CODE_ASSIST_ENDPOINTS } = await import('../src/constants.js');

    try {
        console.log('1. Calls report ban / VALIDATION_REQUIRED and stop on non-429 4xx');
        await test('loadCodeAssist ToS 403 -> ACCOUNT_BANNED, second endpoint not asked', async () => {
            const calls = stubFetch(() => ({ status: 403, body: TOS_BAN_BODY }));
            let err = null;
            try { await getSubscriptionTier('token'); } catch (e) { err = e; }
            assert(err && isBanError(err), `expected ACCOUNT_BANNED, got ${err ? err.message : 'no error (default tier)'}`);
            assert(calls.length === 1, `expected 1 call, got ${calls.length}`);
        });
        await test('fetchAvailableModels ToS 403 -> ACCOUNT_BANNED, second endpoint not asked', async () => {
            const calls = stubFetch(() => ({ status: 403, body: TOS_BAN_BODY }));
            let err = null;
            try { await fetchAvailableModels('token', 'project-1'); } catch (e) { err = e; }
            assert(err && isBanError(err), `expected ACCOUNT_BANNED, got ${err ? err.message : 'no error'}`);
            assert(calls.length === 1, `expected 1 call, got ${calls.length}`);
        });
        await test('discoverProject ToS 403 -> ACCOUNT_BANNED, second endpoint not asked', async () => {
            const calls = stubFetch(() => ({ status: 403, body: TOS_BAN_BODY }));
            let err = null;
            try { await discoverProject('token'); } catch (e) { err = e; }
            assert(err && isBanError(err), `expected ACCOUNT_BANNED, got ${err ? err.message : 'no error'}`);
            assert(calls.length === 1, `expected 1 call, got ${calls.length}`);
        });
        await test('loadCodeAssist VALIDATION_REQUIRED -> VALIDATION_REQUIRED with verifyUrl, second endpoint not asked', async () => {
            const calls = stubFetch(() => ({ status: 403, body: VALIDATION_BODY }));
            let err = null;
            try { await getSubscriptionTier('token'); } catch (e) { err = e; }
            assert(err && isValidationError(err) && !isBanError(err), `expected VALIDATION_REQUIRED, got ${err ? err.message : 'no error'}`);
            assert(err.verifyUrl === VERIFY_URL, `expected verifyUrl ${VERIFY_URL}, got ${err.verifyUrl}`);
            assert(calls.length === 1, `expected 1 call, got ${calls.length}`);
        });
        await test('fetchAvailableModels VALIDATION_REQUIRED -> VALIDATION_REQUIRED with verifyUrl, second endpoint not asked', async () => {
            const calls = stubFetch(() => ({ status: 403, body: VALIDATION_BODY }));
            let err = null;
            try { await fetchAvailableModels('token'); } catch (e) { err = e; }
            assert(err && isValidationError(err) && !isBanError(err), `expected VALIDATION_REQUIRED, got ${err ? err.message : 'no error'}`);
            assert(err.verifyUrl === VERIFY_URL, `expected verifyUrl ${VERIFY_URL}, got ${err.verifyUrl}`);
            assert(calls.length === 1, `expected 1 call, got ${calls.length}`);
        });
        await test('discoverProject VALIDATION_REQUIRED -> VALIDATION_REQUIRED with verifyUrl, second endpoint not asked', async () => {
            const calls = stubFetch(() => ({ status: 403, body: VALIDATION_BODY }));
            let err = null;
            try { await discoverProject('token'); } catch (e) { err = e; }
            assert(err && isValidationError(err) && !isBanError(err), `expected VALIDATION_REQUIRED, got ${err ? err.message : 'no error'}`);
            assert(err.verifyUrl === VERIFY_URL, `expected verifyUrl ${VERIFY_URL}, got ${err.verifyUrl}`);
            assert(calls.length === 1, `expected 1 call, got ${calls.length}`);
        });
        await test('non-429 4xx (401, bare 403, 404) stops at 1st endpoint; 429 and 503 still fall through', async () => {
            assert(ANTIGRAVITY_ENDPOINT_FALLBACKS.length > 1 && LOAD_CODE_ASSIST_ENDPOINTS.length > 1, 'needs multiple endpoints');
            for (const status of [401, 403, 404, 429, 503]) {
                const body = status === 403 ? BARE_403_BODY : JSON.stringify({ error: { code: status, message: `HTTP ${status}` } });
                const expectedModelsCalls = (status >= 400 && status < 500 && status !== 429) ? 1 : ANTIGRAVITY_ENDPOINT_FALLBACKS.length;
                const expectedLcaCalls = (status >= 400 && status < 500 && status !== 429) ? 1 : LOAD_CODE_ASSIST_ENDPOINTS.length;

                const modelCalls = stubFetch(() => ({ status, body }));
                let modelErr = null;
                try { await fetchAvailableModels('token'); } catch (e) { modelErr = e; }
                assert(modelErr && modelCalls.length === expectedModelsCalls, `fetchAvailableModels ${status}: calls=${modelCalls.length}, expected=${expectedModelsCalls}`);
                if (status >= 400 && status < 500 && status !== 429) {
                    assert(modelErr.status === status, `fetchAvailableModels ${status}: err.status=${modelErr.status}`);
                }

                const tierCalls = stubFetch(() => ({ status, body }));
                const tier = await getSubscriptionTier('token');
                assert(tier.tier === 'free' && tierCalls.length === expectedLcaCalls, `getSubscriptionTier ${status}: calls=${tierCalls.length}, expected=${expectedLcaCalls}`);

                const projCalls = stubFetch(() => ({ status, body }));
                const proj = await discoverProject('token');
                assert(proj.project && projCalls.length === expectedLcaCalls, `discoverProject ${status}: calls=${projCalls.length}, expected=${expectedLcaCalls}`);
            }
        });

        console.log('\n2. Bare 403s are not a ban or verification mark');
        await test('loadCodeAssist bare 403 -> default tier, no ban, 1 call', async () => {
            const calls = stubFetch(() => ({ status: 403, body: BARE_403_BODY }));
            const r = await getSubscriptionTier('token');
            assert(r.tier === 'free' && r.projectId === null, JSON.stringify(r));
            assert(calls.length === 1, `expected 1 call, got ${calls.length}`);
        });
        await test('fetchAvailableModels bare 403 -> ordinary failure with status 403, 1 call', async () => {
            const calls = stubFetch(() => ({ status: 403, body: BARE_403_BODY }));
            let err = null;
            try { await fetchAvailableModels('token'); } catch (e) { err = e; }
            assert(err && !isBanError(err) && !isValidationError(err) && err.status === 403, `got ${err ? err.message : 'no error'}`);
            assert(calls.length === 1, `expected 1 call, got ${calls.length}`);
        });
        await test('retrieveUserQuotaSummary VALIDATION_REQUIRED -> HTTP 403, no ban', async () => {
            stubFetch(() => ({ status: 403, body: VALIDATION_BODY }));
            let err = null;
            try { await requestQuotaSummary('token', 'project-1'); } catch (e) { err = e; }
            assert(err && err.message === 'HTTP 403' && err.status === 403, err && err.message);
        });

        console.log('\n3. refreshAccountQuota and getProjectForAccount mark banned / validation-required accounts');
        await test('ban on loadCodeAssist -> banned, model list not asked', async () => {
            const calls = stubFetch(url => method(url) === 'loadCodeAssist'
                ? { status: 403, body: TOS_BAN_BODY }
                : { status: 200, body: { models: {} } });
            const account = { email: 'a@example.com' };
            const am = fakeManager([account]);
            const r = await refreshAccountQuota(am, account);
            assert(r.status === 'banned', JSON.stringify(r));
            assert(am.marked.length === 1 && am.marked[0].reason === BANNED, JSON.stringify(am.marked));
            assert(!calls.some(u => method(u) === 'fetchAvailableModels'), 'no model-list call after a ban');
        });
        await test('ban on fetchAvailableModels -> banned', async () => {
            stubFetch(url => method(url) === 'loadCodeAssist'
                ? { status: 200, body: { cloudaicompanionProject: 'project-1', currentTier: { id: 'free-tier' } } }
                : { status: 403, body: TOS_BAN_BODY });
            const account = { email: 'b@example.com' };
            const am = fakeManager([account]);
            const r = await refreshAccountQuota(am, account);
            assert(r.status === 'banned', JSON.stringify(r));
            assert(am.marked.length === 1, JSON.stringify(am.marked));
        });
        await test('VALIDATION_REQUIRED on loadCodeAssist -> invalid with verifyUrl, model list not asked', async () => {
            const calls = stubFetch(url => method(url) === 'loadCodeAssist'
                ? { status: 403, body: VALIDATION_BODY }
                : { status: 200, body: { models: {} } });
            const account = { email: 'v1@example.com' };
            const am = fakeManager([account]);
            const r = await refreshAccountQuota(am, account);
            assert(r.status === 'invalid' && r.verifyUrl === VERIFY_URL, JSON.stringify(r));
            assert(am.marked.length === 1 && am.marked[0].reason === VERIFY_REASON && am.marked[0].verifyUrl === VERIFY_URL, JSON.stringify(am.marked));
            assert(!calls.some(u => method(u) === 'fetchAvailableModels'), 'no model-list call after VALIDATION_REQUIRED');
        });
        await test('VALIDATION_REQUIRED on fetchAvailableModels -> invalid with verifyUrl', async () => {
            stubFetch(url => method(url) === 'loadCodeAssist'
                ? { status: 200, body: { cloudaicompanionProject: 'project-1', currentTier: { id: 'free-tier' } } }
                : { status: 403, body: VALIDATION_BODY });
            const account = { email: 'v2@example.com' };
            const am = fakeManager([account]);
            const r = await refreshAccountQuota(am, account);
            assert(r.status === 'invalid' && r.verifyUrl === VERIFY_URL, JSON.stringify(r));
            assert(am.marked.length === 1 && am.marked[0].reason === VERIFY_REASON && am.marked[0].verifyUrl === VERIFY_URL, JSON.stringify(am.marked));
        });
        await test('bare 403 on both -> error with statusCode 403, not marked invalid', async () => {
            stubFetch(() => ({ status: 403, body: BARE_403_BODY }));
            const account = { email: 'c@example.com' };
            const am = fakeManager([account]);
            const r = await refreshAccountQuota(am, account);
            assert(r.status === 'error' && r.statusCode === 403, JSON.stringify(r));
            assert(am.marked.length === 0 && !account.isInvalid, 'not marked');
        });
        await test('getProjectForAccount marks account invalid on VALIDATION_REQUIRED and ACCOUNT_BANNED', async () => {
            stubFetch(() => ({ status: 403, body: VALIDATION_BODY }));
            const acc1 = { email: 'p1@example.com', source: 'oauth' };
            const am1 = fakeManager([acc1]);
            let err1 = null;
            try { await getProjectForAccount(acc1, 'tok', new Map(), null, (e, r, u) => am1.markInvalid(e, r, u)); } catch (e) { err1 = e; }
            assert(err1 && isValidationError(err1), `expected VALIDATION_REQUIRED, got ${err1?.message}`);
            assert(acc1.isInvalid && acc1.verifyUrl === VERIFY_URL && acc1.invalidReason === VERIFY_REASON, JSON.stringify(acc1));

            stubFetch(() => ({ status: 403, body: TOS_BAN_BODY }));
            const acc2 = { email: 'p2@example.com', source: 'oauth' };
            const am2 = fakeManager([acc2]);
            let err2 = null;
            try { await getProjectForAccount(acc2, 'tok', new Map(), null, (e, r, u) => am2.markInvalid(e, r, u)); } catch (e) { err2 = e; }
            assert(err2 && isBanError(err2), `expected ACCOUNT_BANNED, got ${err2?.message}`);
            assert(acc2.isInvalid && acc2.invalidReason === BANNED, JSON.stringify(acc2));
        });
        await test('background refresher marks a banned account', async () => {
            stubFetch(() => ({ status: 403, body: TOS_BAN_BODY }));
            const account = { email: 'd@example.com' };
            const am = fakeManager([account]);
            const refresher = new ModelCatalogRefresher(am, { intervalMs: 0, staggerMs: 0 });
            const r = await refresher.refreshAll();
            assert(r.failed === 1, JSON.stringify(r));
            assert(account.isInvalid && account.invalidReason === BANNED, 'marked banned');
        });

        console.log('\n4. The shared quota summary never marks an account');
        await test('retrieveUserQuotaSummary ToS 403 -> plain HTTP 403, one call', async () => {
            const calls = stubFetch(() => ({ status: 403, body: TOS_BAN_BODY }));
            let err = null;
            try { await requestQuotaSummary('token', 'project-1'); } catch (e) { err = e; }
            assert(err && err.message === 'HTTP 403' && !isBanError(err), err && err.message);
            assert(calls.length === 1, `expected 1 call, got ${calls.length}`);
        });
        await test('/v1/account-quotas reporter: a refused summary is an error, not a mark', async () => {
            const account = { email: 'e@example.com' };
            const am = fakeManager([account]);
            const reporter = createAccountQuotaReporter({
                accountManager: am,
                fetchSummary: async () => { throw Object.assign(new Error('HTTP 403'), { status: 403 }); }
            });
            const reply = await reporter.getAccountQuotas();
            assert(am.marked.length === 0 && !account.isInvalid, 'not marked');
            assert(reply.accounts[0].status === 'error', JSON.stringify(reply.accounts[0]));
        });
        await test('a failed summary overlay still falls back to the model list', async () => {
            const q = await getModelQuotas('token', 'project-1', {
                fetchAvailableModels: async () => ({ models: { 'claude-sonnet-4-6': { quotaInfo: { remainingFraction: 1 } } } }),
                fetchQuotaSummary: async () => { throw Object.assign(new Error('HTTP 403'), { status: 403 }); }
            });
            assert(q['claude-sonnet-4-6']?.remainingFraction === 1, JSON.stringify(q));
        });

        console.log('\n5. A normal answer never clears a saved ban');
        await test('refreshAccountQuota with good answers leaves the mark alone', async () => {
            const account = { email: 'g@example.com', isInvalid: true, invalidReason: BANNED };
            const am = fakeManager([account]);
            const r = await refreshAccountQuota(am, account, {
                getSubscriptionTier: async () => ({ tier: 'free', projectId: 'project-1' }),
                getModelQuotas: async () => ({ 'gemini-3-flash': { remainingFraction: 1, resetTime: null } })
            });
            assert(r.status === 'ok', JSON.stringify(r));
            assert(account.isInvalid === true && account.invalidReason === BANNED, 'mark kept');
        });
        await test('background refresher skips a banned account (no Google call)', async () => {
            const calls = stubFetch(() => ({ status: 200, body: {} }));
            const account = { email: 'h@example.com', isInvalid: true, invalidReason: BANNED };
            const am = fakeManager([account]);
            const refresher = new ModelCatalogRefresher(am, { intervalMs: 0, staggerMs: 0 });
            const r = await refresher.refreshAll();
            assert(r.skipped === 1 && calls.length === 0, `${JSON.stringify(r)} calls=${calls.length}`);
            assert(account.isInvalid === true, 'mark kept');
        });
    } finally {
        globalThis.fetch = realFetch;
    }

    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed > 0 ? 1 : 0);
}

run().catch((e) => {
    console.error(e);
    process.exit(1);
});
