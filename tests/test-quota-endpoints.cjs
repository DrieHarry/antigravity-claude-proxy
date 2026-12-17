/**
 * Endpoint & Caching Hardening Tests (#435 follow-up)
 *
 * Self-contained tests (no external server on port 8080 needed) verifying:
 * 1. /account-limits caches results, throttles ?refresh=true, shares cache with /health,
 *    skips disabled accounts (keeping cached quota.models), and formats table statuses
 *    as disabled / banned (not collapsing banned to invalid).
 * 2. /health skips disabled accounts, marks 403 VALIDATION_REQUIRED accounts invalid
 *    with verifyUrl, and backs off on non-ban 401/403 refusals.
 * 3. POST /api/accounts/:email/refresh invalidates only that account's cached state.
 * 4. WebUI refresh wiring, default refreshInterval (300 s), and visibilitychange pausing.
 */
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const vm = require('vm');

// Isolate config, accounts, and caches from the user's real home directory
const TEMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-endpoints-test-'));
const CONFIG_DIR = path.join(TEMP_HOME, '.config', 'antigravity-proxy');
fs.mkdirSync(CONFIG_DIR, { recursive: true });

process.env.HOME = TEMP_HOME;
process.env.USERPROFILE = TEMP_HOME;
process.env.ANTIGRAVITY_SIGNATURE_STORE = path.join(TEMP_HOME, 'sig-store.json');
process.env.ANTIGRAVITY_QUOTA_PAUSE_STORE = path.join(TEMP_HOME, 'quota-pauses.json');
process.env.WEBUI_PASSWORD = '';
process.env.API_KEY = '';
for (const k of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy']) {
    delete process.env[k];
}

const BANNED_REASON = 'Account banned — Gemini disabled for Terms of Service violation';
const VERIFY_URL = 'https://accounts.google.com/signin/continue?sarp=1&verify=1';

const ACCOUNTS_FIXTURE = {
    accounts: [
        {
            email: 'active@example.com',
            source: 'manual',
            apiKey: 'tok-active',
            enabled: true,
            isInvalid: false,
            subscription: { tier: 'pro', projectId: 'proj-active', detectedAt: null },
            quota: { models: {}, lastChecked: null }
        },
        {
            email: 'disabled@example.com',
            source: 'manual',
            apiKey: 'tok-disabled',
            enabled: false,
            isInvalid: false,
            subscription: { tier: 'pro', projectId: 'proj-disabled', detectedAt: null },
            quota: {
                models: {
                    'gemini-3.8-flash-tiered': { remainingFraction: 0.75, resetTime: null }
                },
                lastChecked: Date.now() - 60 * 60 * 1000
            }
        },
        {
            email: 'banned@example.com',
            source: 'manual',
            apiKey: 'tok-banned',
            enabled: true,
            isInvalid: true,
            invalidReason: BANNED_REASON,
            verifyUrl: null,
            subscription: { tier: 'free', projectId: null, detectedAt: null },
            quota: { models: {}, lastChecked: null }
        },
        {
            email: 'refused403@example.com',
            source: 'manual',
            apiKey: 'tok-refused403',
            enabled: true,
            isInvalid: false,
            subscription: { tier: 'free', projectId: null, detectedAt: null },
            quota: { models: {}, lastChecked: null }
        },
        {
            email: 'verify@example.com',
            source: 'manual',
            apiKey: 'tok-verify',
            enabled: true,
            isInvalid: false,
            subscription: { tier: 'free', projectId: null, detectedAt: null },
            quota: { models: {}, lastChecked: null }
        }
    ],
    settings: {},
    activeIndex: 0
};

fs.writeFileSync(path.join(CONFIG_DIR, 'accounts.json'), JSON.stringify(ACCOUNTS_FIXTURE, null, 2));
fs.writeFileSync(path.join(CONFIG_DIR, 'config.json'), JSON.stringify({
    backend: 'cloudcode',
    modelCatalogRefreshMs: 0
}, null, 2));

let passed = 0;
let failed = 0;

async function test(name, fn) {
    try {
        await fn();
        console.log(`✓ ${name}`);
        passed++;
    } catch (e) {
        console.log(`✗ ${name}`);
        console.log(`  Error: ${e.message}`);
        failed++;
    }
}

function assert(cond, msg) {
    if (!cond) throw new Error(msg || 'assertion failed');
}

function assertEqual(actual, expected, msg = '') {
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
        throw new Error(`${msg}\nExpected: ${JSON.stringify(expected)}\nActual: ${JSON.stringify(actual)}`);
    }
}

function httpRequest(port, reqPath, method = 'GET') {
    return new Promise((resolve, reject) => {
        const req = http.request({
            hostname: '127.0.0.1',
            port,
            path: reqPath,
            method
        }, (res) => {
            let text = '';
            res.on('data', chunk => { text += chunk; });
            res.on('end', () => {
                let json = null;
                try { json = JSON.parse(text); } catch { /* text response */ }
                resolve({ status: res.statusCode, text, json });
            });
        });
        req.on('error', reject);
        req.end();
    });
}

async function runTests() {
    console.log('╔══════════════════════════════════════════════════════════════╗');
    console.log('║        QUOTA ENDPOINTS & CACHING HARDENING TEST SUITE        ║');
    console.log('╚══════════════════════════════════════════════════════════════╝\n');

    const realFetch = globalThis.fetch;
    const googleCalls = [];
    let refusedMode = '403';

    globalThis.fetch = async (url, options = {}) => {
        const urlStr = String(url);
        const auth = options?.headers?.Authorization || options?.headers?.authorization || '';
        const token = auth.replace(/^Bearer\s+/i, '');
        googleCalls.push({ url: urlStr, token });

        if (token === 'tok-disabled') {
            throw new Error('Disabled account must never call Google');
        }
        if (token === 'tok-banned') {
            throw new Error('Banned account must never call Google');
        }
        if (token === 'tok-verify') {
            return new Response(JSON.stringify({
                error: {
                    code: 403,
                    message: 'Verify your account to continue.',
                    status: 'PERMISSION_DENIED',
                    details: [{
                        '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
                        reason: 'VALIDATION_REQUIRED',
                        metadata: { validation_url: VERIFY_URL }
                    }]
                }
            }), { status: 403, headers: { 'Content-Type': 'application/json' } });
        }
        if (token === 'tok-refused403') {
            if (refusedMode === '403') {
                return new Response(JSON.stringify({
                    error: { code: 403, message: 'Permission denied.', status: 'PERMISSION_DENIED' }
                }), { status: 403, headers: { 'Content-Type': 'application/json' } });
            }
            if (urlStr.includes(':loadCodeAssist')) {
                return new Response(JSON.stringify({
                    cloudaicompanionProject: 'proj-recovered',
                    currentTier: { id: 'free-tier' }
                }), { status: 200, headers: { 'Content-Type': 'application/json' } });
            }
            return new Response(JSON.stringify({
                models: {
                    'gemini-3.8-flash-tiered': { quotaInfo: { remainingFraction: 0.9, resetTime: null } }
                }
            }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (urlStr.includes(':loadCodeAssist')) {
            return new Response(JSON.stringify({
                cloudaicompanionProject: 'proj-active',
                paidTier: { id: 'g1-pro-tier' }
            }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (urlStr.includes(':fetchAvailableModels')) {
            return new Response(JSON.stringify({
                models: {
                    'gemini-3.8-flash-tiered': { quotaInfo: { remainingFraction: 0.8, resetTime: null } }
                }
            }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        return new Response(JSON.stringify({ groups: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    };

    const { default: app, accountManager } = await import('../src/server.js');
    const server = await new Promise((resolve) => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const { port } = server.address();

    try {
        await test('GET /account-limits skips disabled & banned accounts, marks VALIDATION_REQUIRED with verifyUrl, and caches results', async () => {
            const first = await httpRequest(port, '/account-limits');
            assertEqual(first.status, 200, first.text);

            const byEmail = Object.fromEntries(first.json.accounts.map(a => [a.email, a]));
            assertEqual(byEmail['active@example.com'].status, 'ok');
            assertEqual(byEmail['active@example.com'].limits['gemini-3.8-flash-tiered'].remaining, '80%');
            assertEqual(byEmail['disabled@example.com'].status, 'disabled');
            assertEqual(byEmail['disabled@example.com'].enabled, false);
            assertEqual(byEmail['disabled@example.com'].limits['gemini-3.8-flash-tiered'].remaining, '75%', 'keeps cached quota for disabled account');
            assertEqual(byEmail['banned@example.com'].status, 'banned');
            assertEqual(byEmail['refused403@example.com'].status, 'error');
            assertEqual(byEmail['verify@example.com'].status, 'invalid');
            assertEqual(byEmail['verify@example.com'].isInvalid, true);
            assertEqual(byEmail['verify@example.com'].verifyUrl, VERIFY_URL);

            assert(!googleCalls.some(c => c.token === 'tok-disabled'), 'never called Google for disabled account');
            assert(!googleCalls.some(c => c.token === 'tok-banned'), 'never called Google for banned account');
            // verify@example.com hit loadCodeAssist once and did not call fetchAvailableModels or fallback endpoints
            const verifyCalls = googleCalls.filter(c => c.token === 'tok-verify');
            assertEqual(verifyCalls.length, 1, `expected 1 call for VALIDATION_REQUIRED, got ${verifyCalls.length}`);

            // Second /account-limits call must reuse cache (0 new Google calls)
            const countAfterFirst = googleCalls.length;
            const second = await httpRequest(port, '/account-limits');
            assertEqual(second.status, 200);
            assertEqual(googleCalls.length, countAfterFirst, 'second /account-limits made no upstream calls');

            // Immediate ?refresh=true must be throttled by minRefreshMs (0 new Google calls)
            const throttled = await httpRequest(port, '/account-limits?refresh=true');
            assertEqual(throttled.status, 200);
            assertEqual(googleCalls.length, countAfterFirst, '?refresh=true throttled within 60 s');
        });

        await test('GET /health shares cache with /account-limits, skips disabled accounts, and backs off on 403', async () => {
            const countBefore = googleCalls.length;
            const health = await httpRequest(port, '/health');
            assertEqual(health.status, 200, health.text);
            assertEqual(googleCalls.length, countBefore, '/health reused shared cache (0 new Google calls)');

            const byEmail = Object.fromEntries(health.json.accounts.map(a => [a.email, a]));
            assertEqual(byEmail['active@example.com'].status, 'ok');
            assertEqual(byEmail['active@example.com'].models['gemini-3.8-flash-tiered'].remaining, '80%');
            assertEqual(byEmail['disabled@example.com'].status, 'disabled');
            assertEqual(byEmail['disabled@example.com'].models, {});
            assertEqual(byEmail['banned@example.com'].status, 'banned');
            assertEqual(byEmail['verify@example.com'].status, 'invalid');
            assertEqual(byEmail['refused403@example.com'].status, 'error');

            // Even /health?refresh=true must NOT re-ask the 403-refused account
            const healthRefresh = await httpRequest(port, '/health?refresh=true');
            assertEqual(healthRefresh.status, 200);
            assertEqual(googleCalls.length, countBefore, '/health?refresh=true respected throttle & 403 pause');
        });

        await test('GET /account-limits?format=table shows banned and disabled statuses accurately', async () => {
            const table = await httpRequest(port, '/account-limits?format=table');
            assertEqual(table.status, 200);
            assert(/disabled\s+disabled/.test(table.text), `expected disabled row in table:\n${table.text}`);
            assert(/banned\s+banned/.test(table.text), `expected banned row in table:\n${table.text}`);
            assert(/verify\s+invalid/.test(table.text), `expected invalid row for verify account:\n${table.text}`);
            assert(/\[banned\]/.test(table.text) && /\[disabled\]/.test(table.text), `expected [banned] and [disabled] cells:\n${table.text}`);
        });

        await test('POST /api/accounts/:email/refresh clears only that account cache so recovery works on demand', async () => {
            refusedMode = 'ok';
            const before = googleCalls.length;
            const reset = await httpRequest(port, '/api/accounts/refused403%40example.com/refresh', 'POST');
            assertEqual(reset.status, 200);

            const after = await httpRequest(port, '/account-limits');
            assertEqual(after.status, 200);
            const byEmail = Object.fromEntries(after.json.accounts.map(a => [a.email, a]));
            assertEqual(byEmail['refused403@example.com'].status, 'ok', 'recovered after explicit per-account refresh');

            const newCalls = googleCalls.slice(before);
            assert(newCalls.length > 0 && newCalls.every(c => c.token === 'tok-refused403'),
                `only refused403 should have called Google, saw: ${JSON.stringify(newCalls)}`);
        });

        await test('WebUI: manual refresh passes refresh:true, default refreshInterval is 300s, and timers pause when document.hidden', () => {
            const root = path.join(__dirname, '..');
            const indexHtml = fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8');
            assert(indexHtml.includes('@click="fetchData({ refresh: true })"'), 'navbar refresh button must pass refresh: true');

            const dataStoreSrc = fs.readFileSync(path.join(root, 'public', 'js', 'data-store.js'), 'utf8');
            assert(dataStoreSrc.includes('/account-limits?includeHistory=true&refresh=true'), 'data-store must pass refresh=true on manual refresh');

            const constantsSrc = fs.readFileSync(path.join(root, 'public', 'js', 'config', 'constants.js'), 'utf8');
            assert(!constantsSrc.includes('caches each account for 60 s'), 'stale 60 s comment should be fixed');

            // Verify settings-store default refreshInterval is 300
            const settingsSrc = fs.readFileSync(path.join(root, 'public', 'js', 'settings-store.js'), 'utf8');
            let settingsStore = null;
            const settingsListeners = {};
            vm.runInNewContext(settingsSrc, {
                document: {
                    addEventListener: (ev, fn) => { settingsListeners[ev] = fn; },
                    dispatchEvent: () => {}
                },
                Alpine: { store: (name, obj) => { if (name === 'settings') settingsStore = obj; } },
                localStorage: { getItem: () => null, setItem: () => {} },
                CustomEvent: function CustomEvent(n) { this.type = n; }
            });
            settingsListeners['alpine:init']();
            assertEqual(settingsStore.refreshInterval, 300, 'default refreshInterval should be 300 s');

            // Verify app.js pauses auto-refresh when document.hidden === true and resumes when visible
            const appSrc = fs.readFileSync(path.join(root, 'public', 'app.js'), 'utf8');
            const appListeners = {};
            const appComponents = {};
            let hidden = false;
            const intervals = new Map();
            let nextTimerId = 1;
            const fetchCalls = [];

            vm.runInNewContext(appSrc, {
                document: {
                    get hidden() { return hidden; },
                    documentElement: { setAttribute: () => {}, classList: { add: () => {} } },
                    addEventListener: (ev, fn) => { (appListeners[ev] ||= []).push(fn); }
                },
                window: {
                    innerWidth: 1280,
                    Components: {},
                    addEventListener: () => {}
                },
                Alpine: {
                    data: (name, factory) => { appComponents[name] = factory; },
                    directive: () => {},
                    store: (name) => {
                        if (name === 'settings') return { refreshInterval: 300 };
                        if (name === 'data') return { fetchData: (opts) => fetchCalls.push(opts) };
                        return {};
                    }
                },
                setInterval: (fn, ms) => { const id = nextTimerId++; intervals.set(id, { fn, ms }); return id; },
                clearInterval: (id) => { intervals.delete(id); },
                setTimeout,
                clearTimeout
            });
            appListeners['alpine:init'].forEach(fn => fn());
            const appInstance = appComponents.app();
            appInstance.init();
            assertEqual(intervals.size, 1, 'auto-refresh interval started when visible');
            assertEqual(fetchCalls.length, 1, 'initial fetch ran');

            // Hide tab -> interval cleared
            hidden = true;
            appListeners['visibilitychange'].forEach(fn => fn());
            assertEqual(intervals.size, 0, 'auto-refresh timer paused when tab is hidden');

            // Show tab -> interval resumed
            hidden = false;
            appListeners['visibilitychange'].forEach(fn => fn());
            assertEqual(intervals.size, 1, 'auto-refresh timer resumed when tab becomes visible');

            // Verify quota-windows.js pauses when document.hidden === true and resumes when visible
            const qwSrc = fs.readFileSync(path.join(root, 'public', 'js', 'components', 'dashboard', 'quota-windows.js'), 'utf8');
            const qwListeners = {};
            const qwIntervals = new Map();
            let qwTimerId = 1;
            let qwHidden = false;
            const qwWindow = {
                Components: {},
                AppConstants: { INTERVALS: { QUOTA_WINDOWS_REFRESH: 300000 } },
                utils: { request: async () => ({ response: { ok: true, json: async () => ({ accounts: [], fetchedAt: new Date().toISOString() }) } }) }
            };
            vm.runInNewContext(qwSrc, {
                window: qwWindow,
                document: {
                    get hidden() { return qwHidden; },
                    addEventListener: (ev, fn) => { (qwListeners[ev] ||= []).push(fn); },
                    removeEventListener: (ev, fn) => {
                        if (qwListeners[ev]) qwListeners[ev] = qwListeners[ev].filter(f => f !== fn);
                    }
                },
                Alpine: { store: () => ({ webuiPassword: '' }) },
                setInterval: (fn, ms) => { const id = qwTimerId++; qwIntervals.set(id, { fn, ms }); return id; },
                clearInterval: (id) => { qwIntervals.delete(id); }
            });
            const qw = qwWindow.Components.quotaWindows();
            qw.$store = { global: { activeTab: 'dashboard' } };
            qw.$watch = () => {};
            qw.init();
            assertEqual(qwIntervals.size, 1, 'quotaWindows timer started when visible');

            qwHidden = true;
            qwListeners['visibilitychange'].forEach(fn => fn());
            assertEqual(qwIntervals.size, 0, 'quotaWindows timer paused when tab is hidden');

            qwHidden = false;
            qwListeners['visibilitychange'].forEach(fn => fn());
            assertEqual(qwIntervals.size, 1, 'quotaWindows timer resumed when visible');

            qw.destroy();
            assertEqual(qwIntervals.size, 0, 'quotaWindows timer cleared on destroy');
            assertEqual(qwListeners['visibilitychange'].length, 0, 'visibilitychange listener cleaned up on destroy');
        });
    } finally {
        globalThis.fetch = realFetch;
        await new Promise(resolve => server.close(resolve));
        fs.rmSync(TEMP_HOME, { recursive: true, force: true });
    }

    // Touch accountManager to keep lint happy about unused import if any
    assert(typeof accountManager.getStatus === 'function', 'accountManager exported');

    console.log('\n' + '═'.repeat(60));
    console.log(`Tests completed: ${passed} passed, ${failed} failed`);
    process.exit(failed > 0 ? 1 : 0);
}

runTests().catch((err) => {
    console.error('Test suite failed:', err);
    process.exit(1);
});
