/**
 * Image Generation & Editing Tests (Offline / Mocked)
 *
 * Self-contained tests (no external server on port 8080, no live Google API calls):
 * 1. Model classification (isImageModel, isThinkingModel) and /v1/models visibility.
 * 2. Image config resolution and Cloud Code payload shape (requestType: 'image_gen',
 *    no agent systemInstruction cloak, no thinkingConfig).
 * 3. POST /v1/images/generations (default model, explicit options, n > 1, validation,
 *    error mapping, 429/403 account rotation, endpoint fallback, non-retry on 400).
 * 4. POST /v1/images/edits (multipart/form-data via Node built-in FormData, magic-byte
 *    MIME inference, optional mask, media-type & field validation).
 * 5. Auth & request guard isolation (/v1 apiKey vs /api webuiPassword + Origin check)
 *    and 501 on agy backend.
 * 6. WebUI view/component/translation wiring & Alpine controller behavior (vm sandbox).
 */
const { execFileSync } = require('child_process');
const { pathToFileURL } = require('url');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const vm = require('vm');

// Isolate config, accounts, usage history, and caches from the user's real home directory
const TEMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'image-gen-test-'));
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

const ACCOUNTS_FIXTURE = {
    accounts: [
        {
            email: 'acct1@example.com',
            source: 'manual',
            apiKey: 'tok-acct1',
            enabled: true,
            isInvalid: false,
            subscription: { tier: 'pro', projectId: 'proj-1', detectedAt: null },
            quota: { models: {}, lastChecked: null }
        },
        {
            email: 'acct2@example.com',
            source: 'manual',
            apiKey: 'tok-acct2',
            enabled: true,
            isInvalid: false,
            subscription: { tier: 'pro', projectId: 'proj-2', detectedAt: null },
            quota: { models: {}, lastChecked: null }
        }
    ],
    settings: {},
    activeIndex: 0
};

fs.writeFileSync(path.join(CONFIG_DIR, 'accounts.json'), JSON.stringify(ACCOUNTS_FIXTURE, null, 2));
fs.writeFileSync(path.join(CONFIG_DIR, 'config.json'), JSON.stringify({
    backend: 'cloudcode',
    modelCatalogRefreshMs: 0,
    requestThrottlingEnabled: false,
    switchAccountDelayMs: 1,
    accountSelection: {
        strategy: 'round-robin'
    }
}, null, 2));

const ROOT_DIR = path.resolve(__dirname, '..');
const FAKE_JPEG_B64 = Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 0x4A, 0x46]).toString('base64');
const FAKE_PNG_BUF = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D]);
const FAKE_WEBP_BUF = Buffer.from('RIFF\x10\x00\x00\x00WEBPxxxx', 'binary');
const FAKE_GIF_BUF = Buffer.from('GIF89a\x01\x00\x01\x00', 'binary');
const VERIFY_URL = 'https://accounts.google.com/signin/continue?sarp=1&verify=img';

let passed = 0;
let failed = 0;

async function test(name, fn) {
    try {
        await fn();
        console.log(`✓ ${name}`);
        passed++;
    } catch (e) {
        console.log(`✗ ${name}`);
        console.log(`  Error: ${e.stack || e.message}`);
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

function httpRequest(port, reqPath, { method = 'GET', headers = {}, body = null } = {}) {
    return new Promise((resolve, reject) => {
        const payload = body === null
            ? null
            : (Buffer.isBuffer(body) ? body : Buffer.from(body));
        const finalHeaders = { ...headers };
        if (payload !== null && finalHeaders['content-length'] === undefined && finalHeaders['Content-Length'] === undefined) {
            finalHeaders['Content-Length'] = payload.length;
        }
        const req = http.request({
            hostname: '127.0.0.1',
            port,
            path: reqPath,
            method,
            headers: finalHeaders
        }, (res) => {
            const chunks = [];
            res.on('data', chunk => chunks.push(chunk));
            res.on('end', () => {
                const text = Buffer.concat(chunks).toString('utf8');
                let json = null;
                try { json = JSON.parse(text); } catch { /* non-json */ }
                resolve({ status: res.statusCode, headers: res.headers, text, json });
            });
        });
        req.on('error', reject);
        if (payload !== null) req.write(payload);
        req.end();
    });
}

function buildMultipartBody(parts, boundary = '----TestBoundary12345') {
    const buffers = [];
    for (const part of parts) {
        buffers.push(Buffer.from(`--${boundary}\r\n`));
        if (part.filename !== undefined) {
            buffers.push(Buffer.from(`Content-Disposition: form-data; name="${part.name}"; filename="${part.filename}"\r\n`));
            if (part.contentType) {
                buffers.push(Buffer.from(`Content-Type: ${part.contentType}\r\n`));
            }
            buffers.push(Buffer.from('\r\n'));
            buffers.push(Buffer.isBuffer(part.data) ? part.data : Buffer.from(part.data));
            buffers.push(Buffer.from('\r\n'));
        } else {
            buffers.push(Buffer.from(`Content-Disposition: form-data; name="${part.name}"\r\n\r\n`));
            buffers.push(Buffer.from(String(part.value)));
            buffers.push(Buffer.from('\r\n'));
        }
    }
    buffers.push(Buffer.from(`--${boundary}--\r\n`));
    return {
        body: Buffer.concat(buffers),
        contentType: `multipart/form-data; boundary=${boundary}`
    };
}

function makeImageSuccessResponse({ b64 = FAKE_JPEG_B64, mimeType = 'image/jpeg', text = null, wrapped = true } = {}) {
    const parts = [{ inlineData: { mimeType, data: b64 }, thoughtSignature: 'sig-abc' }];
    if (text) parts.push({ text });
    const inner = {
        candidates: [{
            content: { role: 'model', parts },
            finishReason: 'STOP'
        }]
    };
    const body = wrapped ? { response: inner } : inner;
    return new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
    });
}

async function runTests() {
    console.log('╔══════════════════════════════════════════════════════════════╗');
    console.log('║          IMAGE GENERATION & EDITING OFFLINE TESTS            ║');
    console.log('╚══════════════════════════════════════════════════════════════╝\n');

    const realFetch = globalThis.fetch;
    let fetchHandler = async () => makeImageSuccessResponse();
    const calls = [];

    globalThis.fetch = async (url, options = {}) => {
        const urlStr = String(url);
        const headers = options.headers || {};
        const auth = headers.Authorization || headers.authorization || '';
        const token = auth.replace(/^Bearer\s+/i, '');
        let parsedBody = null;
        if (typeof options.body === 'string') {
            try { parsedBody = JSON.parse(options.body); } catch { /* ignore */ }
        }
        if (urlStr.includes(':loadCodeAssist')) {
            const projectId = token === 'tok-acct2' ? 'proj-2' : 'proj-1';
            return new Response(JSON.stringify({
                cloudaicompanionProject: projectId,
                paidTier: { id: 'g1-pro-tier' }
            }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (urlStr.includes(':retrieveUserQuotaSummary')) {
            return new Response(JSON.stringify({ groups: [] }), {
                status: 200,
                headers: { 'Content-Type': 'application/json' }
            });
        }
        calls.push({ url: urlStr, token, headers, body: parsedBody });
        if (urlStr.includes(':fetchAvailableModels') && !fetchHandler._handlesModels) {
            return new Response(JSON.stringify({
                models: {
                    'gemini-nano-banana-3': { quotaInfo: { remainingFraction: 1, resetTime: null } },
                    'gemini-3.1-flash-image': { quotaInfo: { remainingFraction: 1, resetTime: null } }
                }
            }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        return await fetchHandler({ url: urlStr, token, headers, body: parsedBody, options });
    };

    const constants = await import('../src/constants.js');
    const { isImageModel, isThinkingModel, DEFAULT_IMAGE_MODEL } = constants;
    const { listModels } = await import('../src/cloudcode/model-api.js');
    const {
        generateImages,
        resolveImageConfig,
        buildImageCloudCodeRequest,
        detectImageMimeType,
        MAX_SHORT_RATE_LIMIT_RETRIES
    } = await import('../src/cloudcode/image-handler.js');
    const { pickWebSearchModel } = await import('../src/format/web-search.js');
    const { ClientDisconnectedError } = await import('../src/errors.js');
    const { BANNED_REASON, VALIDATION_REQUIRED_REASON } = await import('../src/account-manager/rate-limits.js');
    const { clearRateLimitState } = await import('../src/cloudcode/rate-limit-state.js');
    const configMod = await import('../src/config.js');
    const { overrideBackend } = await import('../src/backend.js');
    const { default: app, accountManager } = await import('../src/server.js');

    const server = await new Promise((resolve) => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const { port } = server.address();

    const TESTED_IMAGE_MODELS = ['gemini-nano-banana-3', 'gemini-3.1-flash-image'];

    function resetAccountsAndCalls() {
        calls.length = 0;
        const accounts = accountManager.getAllAccounts();
        for (const acc of accounts) {
            for (const model of TESTED_IMAGE_MODELS) {
                clearRateLimitState(acc.email, model);
            }
            acc.enabled = true;
            acc.isInvalid = false;
            acc.invalidReason = null;
            acc.verifyUrl = null;
            acc.modelRateLimits = {};
            acc.consecutiveFailures = 0;
        }
        accountManager.resetAllRateLimits();
        configMod.config.apiKey = '';
        configMod.config.webuiPassword = '';
        configMod.config.modelMapping = {};
        configMod.config.imageRequestTimeoutMs = 120000;
        configMod.config.maxShortRateLimitRetries = 3;
        overrideBackend('cloudcode');
    }

    try {
        await test('POST /v1/images/generations validates request inputs before ensureInitialized()', async () => {
            const origInit = accountManager.initialize.bind(accountManager);
            let initCalls = 0;
            accountManager.initialize = async (...args) => {
                initCalls++;
                return await origInit(...args);
            };
            try {
                const res = await httpRequest(port, '/v1/images/generations', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ prompt: '   ' })
                });
                assertEqual(res.status, 400);
                assertEqual(res.json.error.param, 'prompt');
                assertEqual(initCalls, 0, 'invalid request must not trigger accountManager.initialize()');
            } finally {
                accountManager.initialize = origInit;
            }
        });

        await test('isImageModel, isThinkingModel, and pickWebSearchModel classify image models cleanly', () => {
            assertEqual(DEFAULT_IMAGE_MODEL, 'gemini-nano-banana-3');
            assertEqual(isImageModel('gemini-nano-banana-3'), true);
            assertEqual(isImageModel('gemini-3.1-flash-image'), true);
            assertEqual(isImageModel('GEMINI-3.1-FLASH-IMAGE'), true);
            assertEqual(isImageModel('gemini-nano-banana-3-disabled'), false);
            assertEqual(isImageModel('gemini-3.1-flash-image-disabled'), false);
            assertEqual(isImageModel('gemini-3.1-pro-high'), false);
            assertEqual(isImageModel('gemini-3.8-flash-tiered'), false);
            assertEqual(isImageModel('claude-opus-4-6-thinking'), false);

            assertEqual(isThinkingModel('gemini-3.1-flash-image'), false, 'image model must not be thinking');
            assertEqual(isThinkingModel('gemini-nano-banana-3'), false, 'nano banana must not be thinking');
            assertEqual(isThinkingModel('gemini-3.8-flash-tiered'), true, 'gemini 3.8 stays thinking');
            assertEqual(isThinkingModel('claude-opus-4-6-thinking'), true, 'claude thinking stays thinking');

            // pickWebSearchModel must never pick image models ahead of text/lite Gemini models
            assertEqual(
                pickWebSearchModel(['gemini-3.1-flash-image', 'gemini-nano-banana-3', 'gemini-3.8-pro', 'gemini-2.5-flash-lite']),
                'gemini-3.8-pro'
            );
            assertEqual(
                pickWebSearchModel(['gemini-3.1-flash-image', 'gemini-2.5-flash-lite']),
                'gemini-2.5-flash-lite'
            );
            assertEqual(pickWebSearchModel(['gemini-3.1-flash-image', 'gemini-nano-banana-3']), null);
        });

        await test('listModels keeps gemini-3.1-flash-image and gemini-nano-banana-3 while filtering old/disabled models', async () => {
            fetchHandler = async ({ url }) => {
                assert(url.includes(':fetchAvailableModels'), `unexpected url ${url}`);
                return new Response(JSON.stringify({
                    models: {
                        'gemini-nano-banana-3': { displayName: 'Nano Banana 3' },
                        'gemini-3.1-flash-image': { displayName: 'Gemini 3.1 Flash Image' },
                        'gemini-nano-banana-3-disabled': { displayName: 'Disabled' },
                        'gemini-3.1-pro-high': { displayName: 'Old Gemini 3.1 Pro' },
                        'gemini-2.5-flash': { displayName: 'Old Gemini 2.5' },
                        'gemini-pro-agent': { displayName: 'Old Alias' },
                        'gemini-3.8-flash-tiered': { displayName: 'Gemini 3.8 Flash' }
                    }
                }), { status: 200, headers: { 'Content-Type': 'application/json' } });
            };
            fetchHandler._handlesModels = true;

            const listed = await listModels('tok-acct1');
            const ids = listed.data.map(m => m.id);
            assert(ids.includes('gemini-nano-banana-3'), 'includes gemini-nano-banana-3');
            assert(ids.includes('gemini-3.1-flash-image'), 'includes gemini-3.1-flash-image');
            assert(ids.includes('gemini-3.8-flash-tiered'), 'includes gemini-3.8-flash-tiered');
            assert(!ids.includes('gemini-nano-banana-3-disabled'), 'excludes disabled placeholder');
            assert(!ids.includes('gemini-3.1-pro-high'), 'still excludes old gemini 3.1 pro');
            assert(!ids.includes('gemini-2.5-flash'), 'still excludes gemini 2.5');
            assert(!ids.includes('gemini-pro-agent'), 'still excludes gemini-pro-agent');
        });

        await test('resolveImageConfig omits unset/auto fields, maps sizes, applies overrides, and rejects invalid inputs', () => {
            assertEqual(resolveImageConfig({}), {});
            assertEqual(resolveImageConfig({ size: 'auto' }), {});
            assertEqual(resolveImageConfig({ aspectRatio: 'auto', imageSize: 'auto' }), {});
            assertEqual(resolveImageConfig({ aspectRatio: '16:9' }), { aspectRatio: '16:9' });
            assertEqual(resolveImageConfig({ imageSize: '2k' }), { imageSize: '2K' });
            assertEqual(resolveImageConfig({ size: '1792x1024' }), { aspectRatio: '16:9', imageSize: '1K' });
            assertEqual(resolveImageConfig({ size: '1024x1536' }), { aspectRatio: '2:3', imageSize: '1K' });
            assertEqual(resolveImageConfig({ size: '2048x2048' }), { aspectRatio: '1:1', imageSize: '2K' });
            assertEqual(resolveImageConfig({ size: '4096x2304' }), { aspectRatio: '16:9', imageSize: '4K' });
            assertEqual(
                resolveImageConfig({ size: '1024x1024', aspectRatio: '16:9', imageSize: '2k' }),
                { aspectRatio: '16:9', imageSize: '2K' }
            );
            assertEqual(
                resolveImageConfig({ size: '1792x1024', aspectRatio: 'auto' }),
                { imageSize: '1K' }
            );

            let threw = false;
            try { resolveImageConfig({ size: 'bogus' }); } catch (e) { threw = e.statusCode === 400 && e.param === 'size'; }
            assert(threw, 'rejects malformed size');

            threw = false;
            try { resolveImageConfig({ aspectRatio: '7:13' }); } catch (e) { threw = e.statusCode === 400 && e.param === 'aspect_ratio'; }
            assert(threw, 'rejects unsupported aspect_ratio');

            threw = false;
            try { resolveImageConfig({ imageSize: '8K' }); } catch (e) { threw = e.statusCode === 400 && e.param === 'image_size'; }
            assert(threw, 'rejects unsupported image_size');
        });

        await test('buildImageCloudCodeRequest omits cloak, thinkingConfig, and empty imageConfig', () => {
            const payload = buildImageCloudCodeRequest({
                model: 'gemini-nano-banana-3',
                prompt: 'A red fox in snow',
                imageConfig: { aspectRatio: '16:9', imageSize: '1K' }
            }, 'proj-1');
            assertEqual(payload.requestType, 'image_gen');
            assertEqual(payload.project, 'proj-1');
            assertEqual(payload.model, 'gemini-nano-banana-3');
            assertEqual(payload.request.systemInstruction, undefined, 'no agent systemInstruction cloak');
            assertEqual(payload.request.generationConfig.thinkingConfig, undefined, 'no thinkingConfig');
            assertEqual(payload.request.generationConfig.responseModalities, ['TEXT', 'IMAGE']);
            assertEqual(payload.request.generationConfig.imageConfig, { aspectRatio: '16:9', imageSize: '1K' });
            assertEqual(payload.request.contents, [{ role: 'user', parts: [{ text: 'A red fox in snow' }] }]);

            const autoPayload = buildImageCloudCodeRequest({
                model: 'gemini-nano-banana-3',
                prompt: 'Preserve aspect',
                imageConfig: {}
            }, 'proj-1');
            assertEqual(autoPayload.request.generationConfig.imageConfig, undefined, 'omits empty imageConfig');
            assertEqual(Object.prototype.hasOwnProperty.call(autoPayload.request.generationConfig, 'imageConfig'), false);
        });

        await test('detectImageMimeType infers PNG/JPEG/WebP/GIF from magic bytes and filename', () => {
            assertEqual(detectImageMimeType(FAKE_PNG_BUF, 'application/octet-stream'), 'image/png');
            assertEqual(detectImageMimeType(Buffer.from([0xFF, 0xD8, 0xFF]), ''), 'image/jpeg');
            assertEqual(detectImageMimeType(FAKE_WEBP_BUF, 'application/octet-stream'), 'image/webp');
            assertEqual(detectImageMimeType(FAKE_GIF_BUF, ''), 'image/gif');
            assertEqual(detectImageMimeType(Buffer.from('plain text'), 'text/plain', 'a.txt'), null);
            assertEqual(detectImageMimeType(Buffer.from('data'), '', 'photo.JPG'), 'image/jpeg');
        });

        await test('POST /v1/images/generations defaults to gemini-nano-banana-3 and sends image_gen payload', async () => {
            resetAccountsAndCalls();
            fetchHandler = async () => makeImageSuccessResponse({ text: 'Generated a fox.' });

            const res = await httpRequest(port, '/v1/images/generations', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ prompt: 'A red fox' })
            });

            assertEqual(res.status, 200, res.text);
            assertEqual(res.json.model, 'gemini-nano-banana-3');
            assertEqual(res.json.output_format, 'jpeg');
            assertEqual(res.json.data.length, 1);
            assertEqual(res.json.data[0].b64_json, FAKE_JPEG_B64);
            assertEqual(res.json.data[0].mime_type, 'image/jpeg');
            assertEqual(res.json.data[0].revised_prompt, 'Generated a fox.');

            const genCalls = calls.filter(c => c.url.includes(':generateContent'));
            assertEqual(genCalls.length, 1);
            assert(genCalls[0].url.startsWith('https://daily-cloudcode-pa.googleapis.com/v1internal:generateContent'));
            assertEqual(genCalls[0].body.requestType, 'image_gen');
            assertEqual(genCalls[0].body.model, 'gemini-nano-banana-3');
            assertEqual(genCalls[0].body.request.systemInstruction, undefined);
            assertEqual(genCalls[0].body.request.generationConfig.thinkingConfig, undefined);
            assertEqual(genCalls[0].body.request.generationConfig.imageConfig, undefined, 'omits imageConfig when unset');
            assertEqual(genCalls[0].headers['anthropic-beta'], undefined);
        });

        await test('POST /v1/images/generations skips thought parts (draft images and reasoning text)', async () => {
            resetAccountsAndCalls();
            const draftB64 = Buffer.from('draft-image').toString('base64');
            fetchHandler = async () => new Response(JSON.stringify({
                response: {
                    candidates: [{
                        finishReason: 'STOP',
                        content: {
                            role: 'model',
                            parts: [
                                { thought: true, text: 'Internal reasoning should not leak.' },
                                { thought: true, inlineData: { mimeType: 'image/png', data: draftB64 } },
                                { inlineData: { mimeType: 'image/jpeg', data: FAKE_JPEG_B64 } },
                                { text: 'Final caption.' }
                            ]
                        }
                    }]
                }
            }), { status: 200, headers: { 'Content-Type': 'application/json' } });

            const res = await httpRequest(port, '/v1/images/generations', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ prompt: 'A quiet harbor', size: 'auto' })
            });
            assertEqual(res.status, 200, res.text);
            assertEqual(res.json.data.length, 1);
            assertEqual(res.json.data[0].b64_json, FAKE_JPEG_B64);
            assertEqual(res.json.data[0].revised_prompt, 'Final caption.');
            const genCalls = calls.filter(c => c.url.includes(':generateContent'));
            assertEqual(genCalls[0].body.request.generationConfig.imageConfig, undefined, 'size=auto omits imageConfig');
        });

        await test('POST /v1/images/generations supports explicit model, aspect_ratio, image_size, and n=2', async () => {
            resetAccountsAndCalls();
            fetchHandler = async () => makeImageSuccessResponse({
                b64: FAKE_PNG_BUF.toString('base64'),
                mimeType: 'image/png',
                wrapped: false
            });

            const res = await httpRequest(port, '/v1/images/generations', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    model: 'gemini-3.1-flash-image',
                    prompt: 'Neon skyline',
                    aspect_ratio: '16:9',
                    image_size: '2K',
                    n: 2
                })
            });

            assertEqual(res.status, 200, res.text);
            assertEqual(res.json.model, 'gemini-3.1-flash-image');
            assertEqual(res.json.output_format, 'png');
            assertEqual(res.json.data.length, 2);
            const genCalls = calls.filter(c => c.url.includes(':generateContent'));
            assertEqual(genCalls.length, 2);
            assertEqual(genCalls[0].body.request.generationConfig.imageConfig, { aspectRatio: '16:9', imageSize: '2K' });
        });

        await test('POST /v1/images/generations validates prompt, model, response_format, n, and does not retry 400', async () => {
            resetAccountsAndCalls();

            const missingPrompt = await httpRequest(port, '/v1/images/generations', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ prompt: '   ' })
            });
            assertEqual(missingPrompt.status, 400);
            assertEqual(missingPrompt.json.error.param, 'prompt');

            const badModel = await httpRequest(port, '/v1/images/generations', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ model: 'claude-opus-4-6', prompt: 'cat' })
            });
            assertEqual(badModel.status, 400);
            assertEqual(badModel.json.error.param, 'model');

            const badFormat = await httpRequest(port, '/v1/images/generations', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ prompt: 'cat', response_format: 'url' })
            });
            assertEqual(badFormat.status, 400);
            assertEqual(badFormat.json.error.param, 'response_format');

            const badN = await httpRequest(port, '/v1/images/generations', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ prompt: 'cat', n: 5 })
            });
            assertEqual(badN.status, 400);
            assertEqual(badN.json.error.param, 'n');

            // Upstream 400 mentioning "429 rate limit" must stay 400 (not 429) and not rotate
            calls.length = 0;
            fetchHandler = async () => new Response(JSON.stringify({
                error: { status: 'INVALID_ARGUMENT', message: 'Prompt too long (mentioning 429 rate limit)' }
            }), { status: 400, headers: { 'Content-Type': 'application/json' } });

            const upstream400 = await httpRequest(port, '/v1/images/generations', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ prompt: 'cat' })
            });
            assertEqual(upstream400.status, 400);
            assertEqual(upstream400.json.error.type, 'invalid_request_error');
            assertEqual(calls.filter(c => c.url.includes(':generateContent')).length, 1, 'no retry/rotation on 400');

            // No image returned on STOP with "429" / "401" / "400" in refusal text -> 502, no retry
            calls.length = 0;
            fetchHandler = async () => new Response(JSON.stringify({
                response: {
                    candidates: [{
                        finishReason: 'STOP',
                        content: { parts: [{ text: 'Cannot draw error code 429 or 401 or 400 rate limit' }] }
                    }]
                }
            }), { status: 200, headers: { 'Content-Type': 'application/json' } });

            const noImage = await httpRequest(port, '/v1/images/generations', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ prompt: 'cat' })
            });
            assertEqual(noImage.status, 502, noImage.text);
            assertEqual(noImage.json.error.code, 'no_image_returned');
            assertEqual(calls.filter(c => c.url.includes(':generateContent')).length, 1, 'no retry on no_image_returned');

            // Safety block without inlineData -> 400 content_policy_violation
            calls.length = 0;
            fetchHandler = async () => new Response(JSON.stringify({
                response: {
                    candidates: [{ finishReason: 'SAFETY', content: { parts: [{ text: 'Blocked' }] } }]
                }
            }), { status: 200, headers: { 'Content-Type': 'application/json' } });

            const blocked = await httpRequest(port, '/v1/images/generations', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ prompt: 'cat' })
            });
            assertEqual(blocked.status, 400);
            assertEqual(blocked.json.error.code, 'content_policy_violation');
            assertEqual(calls.filter(c => c.url.includes(':generateContent')).length, 1);
        });

        await test('POST /v1/images/generations rotates on 403 VALIDATION_REQUIRED and returns 429 when all exhausted', async () => {
            resetAccountsAndCalls();
            let firstToken = null;
            fetchHandler = async ({ token }) => {
                if (!firstToken) {
                    firstToken = token;
                    return new Response(JSON.stringify({
                        error: {
                            code: 403,
                            status: 'PERMISSION_DENIED',
                            message: 'Verify account',
                            details: [{
                                '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
                                reason: 'VALIDATION_REQUIRED',
                                metadata: { validation_url: VERIFY_URL }
                            }]
                        }
                    }), { status: 403, headers: { 'Content-Type': 'application/json' } });
                }
                return makeImageSuccessResponse();
            };

            const rotated = await httpRequest(port, '/v1/images/generations', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ prompt: 'mountain lake' })
            });
            assertEqual(rotated.status, 200, rotated.text);
            const invalid = accountManager.getInvalidAccounts();
            assertEqual(invalid.length, 1);
            assertEqual(invalid[0].invalidReason, VALIDATION_REQUIRED_REASON);
            assertEqual(invalid[0].verifyUrl, VERIFY_URL);

            // 403 ToS ban uses BANNED_REASON and rotates
            resetAccountsAndCalls();
            let banToken = null;
            fetchHandler = async ({ token }) => {
                if (!banToken) {
                    banToken = token;
                    return new Response(JSON.stringify({
                        error: {
                            code: 403,
                            status: 'PERMISSION_DENIED',
                            message: 'Your Gemini Code Assist account has been disabled in this account for violation of Terms of Service.'
                        }
                    }), { status: 403, headers: { 'Content-Type': 'application/json' } });
                }
                return makeImageSuccessResponse();
            };
            const banRotated = await httpRequest(port, '/v1/images/generations', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ prompt: 'mountain lake' })
            });
            assertEqual(banRotated.status, 200, banRotated.text);
            assertEqual(accountManager.getInvalidAccounts()[0].invalidReason, BANNED_REASON);

            // All accounts long-rate-limited -> HTTP 429
            resetAccountsAndCalls();
            fetchHandler = async () => new Response(JSON.stringify({
                error: {
                    code: 429,
                    status: 'RESOURCE_EXHAUSTED',
                    message: 'Quota exceeded. Reset after 3600s.',
                    details: [{
                        '@type': 'type.googleapis.com/google.rpc.RetryInfo',
                        retryDelay: '3600s'
                    }]
                }
            }), { status: 429, headers: { 'Content-Type': 'application/json', 'retry-after': '3600' } });

            const exhausted = await httpRequest(port, '/v1/images/generations', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ prompt: 'mountain lake' })
            });
            assertEqual(exhausted.status, 429, exhausted.text);
            assertEqual(exhausted.json.error.type, 'rate_limit_error');
            assertEqual(exhausted.json.error.code, 'rate_limit_exceeded');
        });

        await test('429 short-delay retry is capped on resetMs < 1000 and rotates to next account', async () => {
            resetAccountsAndCalls();
            let firstToken = null;
            fetchHandler = async ({ token }) => {
                if (!firstToken) firstToken = token;
                if (token === firstToken) {
                    // Deliberately omit "429" and "rate limit" from the body text
                    return new Response(JSON.stringify({ error: { message: 'slow down' } }), {
                        status: 429,
                        headers: { 'Content-Type': 'application/json', 'retry-after': '0' }
                    });
                }
                return makeImageSuccessResponse();
            };

            const res = await httpRequest(port, '/v1/images/generations', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ prompt: 'bounded retry' })
            });
            assertEqual(res.status, 200, res.text);
            const genCalls = calls.filter(c => c.url.includes(':generateContent'));
            const firstTokenCalls = genCalls.filter(c => c.token === firstToken);
            const otherTokenCalls = genCalls.filter(c => c.token !== firstToken);
            assertEqual(firstTokenCalls.length, MAX_SHORT_RATE_LIMIT_RETRIES + 1, 'capped short retries on first account');
            assertEqual(otherTokenCalls.length, 1, 'rotated to second account after cap');
        });

        await test('AbortSignal cancels in-flight retry sleep; upstream timeout retries as network error', async () => {
            resetAccountsAndCalls();
            for (const acc of accountManager.getAllAccounts()) {
                accountManager.markRateLimited(acc.email, 30_000, 'gemini-nano-banana-3');
            }
            const controller = new AbortController();
            const started = Date.now();
            setTimeout(() => controller.abort(), 25);

            let caught = null;
            try {
                await generateImages({ prompt: 'cancel me' }, accountManager, { signal: controller.signal });
            } catch (err) {
                caught = err;
            }
            const elapsed = Date.now() - started;
            assert(caught instanceof ClientDisconnectedError, `expected ClientDisconnectedError, got ${caught?.constructor?.name}: ${caught?.message}`);
            assert(elapsed < 1000, `expected fast abort during sleep, took ${elapsed}ms`);

            // Upstream timeout falls back to second endpoint instead of throwing ClientDisconnectedError
            resetAccountsAndCalls();
            fetchHandler = async ({ url, options }) => {
                if (url.includes('daily-cloudcode-pa')) {
                    return await new Promise((_, reject) => {
                        options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
                    });
                }
                return makeImageSuccessResponse();
            };
            const timed = await generateImages({ prompt: 'timeout fallback' }, accountManager, { timeoutMs: 30 });
            assertEqual(timed.data.length, 1);
            const genCalls = calls.filter(c => c.url.includes(':generateContent'));
            assert(genCalls.some(c => c.url.includes('daily-cloudcode-pa')));
            assert(genCalls.some(c => c.url.includes('https://cloudcode-pa.googleapis.com/')));
        });

        await test('Transient 401 does not reuse stale token on second endpoint; bare 403 and all-404 preserve status', async () => {
            resetAccountsAndCalls();
            let staleToken = null;
            const origClear = accountManager.clearTokenCache.bind(accountManager);
            const clearedEmails = [];
            accountManager.clearTokenCache = (email) => {
                clearedEmails.push(email);
                return origClear(email);
            };
            try {
                fetchHandler = async ({ token }) => {
                    if (!staleToken) staleToken = token;
                    if (token === staleToken) {
                        return new Response(JSON.stringify({ error: { message: 'Request had invalid authentication credentials' } }), {
                            status: 401,
                            headers: { 'Content-Type': 'application/json' }
                        });
                    }
                    return makeImageSuccessResponse();
                };
                const res401 = await httpRequest(port, '/v1/images/generations', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ prompt: 'fresh token' })
                });
                assertEqual(res401.status, 200, res401.text);
                const genCalls = calls.filter(c => c.url.includes(':generateContent'));
                const staleProdCalls = genCalls.filter(c => c.token === staleToken && c.url.includes('https://cloudcode-pa.googleapis.com/'));
                assertEqual(staleProdCalls.length, 0, 'must not retry second endpoint with stale 401 token');
                assert(clearedEmails.length >= 1, 'clearTokenCache called on transient 401');
            } finally {
                accountManager.clearTokenCache = origClear;
            }

            // Bare 403 does not fall through to second endpoint and preserves HTTP 403
            resetAccountsAndCalls();
            fetchHandler = async () => new Response(JSON.stringify({ error: { message: 'Forbidden' } }), {
                status: 403,
                headers: { 'Content-Type': 'application/json' }
            });
            const res403 = await httpRequest(port, '/v1/images/generations', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ prompt: 'bare forbidden' })
            });
            assertEqual(res403.status, 403, res403.text);
            assertEqual(res403.json.error.type, 'permission_error');
            assertEqual(calls.filter(c => c.url.includes(':generateContent')).length, 1, 'no fallback to second endpoint on bare 403');
            assertEqual(accountManager.getInvalidAccounts().length, 0, 'bare 403 does not mark account invalid');

            // 404 on both endpoints returns HTTP 404 (not 500)
            resetAccountsAndCalls();
            fetchHandler = async () => new Response('not found', { status: 404 });
            const res404 = await httpRequest(port, '/v1/images/generations', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ prompt: 'missing model' })
            });
            assertEqual(res404.status, 404, res404.text);
            assertEqual(res404.json.error.type, 'not_found_error');
            assertEqual(calls.filter(c => c.url.includes(':generateContent')).length, 2, 'tried both endpoints on 404');
        });

        await test('POST /v1/images/generations falls back from daily to prod endpoint on 404', async () => {
            resetAccountsAndCalls();
            fetchHandler = async ({ url }) => {
                if (url.includes('daily-cloudcode-pa')) {
                    return new Response('not found', { status: 404 });
                }
                return makeImageSuccessResponse();
            };

            const res = await httpRequest(port, '/v1/images/generations', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ prompt: 'lighthouse' })
            });
            assertEqual(res.status, 200, res.text);
            const genCalls = calls.filter(c => c.url.includes(':generateContent'));
            assertEqual(genCalls.length, 2);
            assert(genCalls[0].url.includes('daily-cloudcode-pa'));
            assert(genCalls[1].url.includes('https://cloudcode-pa.googleapis.com/'));
        });

        await test('POST /v1/images/edits parses multipart images, magic-byte MIME, and optional mask', async () => {
            resetAccountsAndCalls();
            fetchHandler = async () => makeImageSuccessResponse();

            const { body, contentType } = buildMultipartBody([
                { name: 'prompt', value: 'Add a lighthouse' },
                { name: 'aspect_ratio', value: '4:3' },
                { name: 'image[]', filename: 'first.png', contentType: 'image/png', data: FAKE_PNG_BUF },
                { name: 'image[]', filename: 'second.bin', contentType: 'application/octet-stream', data: FAKE_WEBP_BUF },
                { name: 'mask', filename: 'mask.png', contentType: 'image/png', data: FAKE_PNG_BUF }
            ]);

            const res = await httpRequest(port, '/v1/images/edits', {
                method: 'POST',
                headers: { 'Content-Type': contentType },
                body
            });
            assertEqual(res.status, 200, res.text);
            const genCalls = calls.filter(c => c.url.includes(':generateContent'));
            assertEqual(genCalls.length, 1);

            const parts = genCalls[0].body.request.contents[0].parts;
            assertEqual(parts.length, 4, '2 images + 1 mask + 1 prompt');
            assertEqual(parts[0].inlineData.mimeType, 'image/png');
            assertEqual(parts[1].inlineData.mimeType, 'image/webp');
            assertEqual(parts[2].inlineData.mimeType, 'image/png');
            assert(parts[3].text.includes('Add a lighthouse'));
            assert(parts[3].text.toLowerCase().includes('mask'));
            assertEqual(genCalls[0].body.request.generationConfig.imageConfig, { aspectRatio: '4:3' });

            // Omitting size/aspect_ratio/image_size on edit omits imageConfig (preserves input aspect ratio)
            calls.length = 0;
            const autoEdit = buildMultipartBody([
                { name: 'prompt', value: 'Brighten sky' },
                { name: 'image', filename: 'wide.png', contentType: 'image/png', data: FAKE_PNG_BUF }
            ]);
            const autoRes = await httpRequest(port, '/v1/images/edits', {
                method: 'POST',
                headers: { 'Content-Type': autoEdit.contentType },
                body: autoEdit.body
            });
            assertEqual(autoRes.status, 200, autoRes.text);
            const autoCalls = calls.filter(c => c.url.includes(':generateContent'));
            assertEqual(autoCalls[0].body.request.generationConfig.imageConfig, undefined, 'edit omits imageConfig when unset');
        });

        await test('POST /v1/images/edits rejects non-multipart, missing image, unsupported type, and >4 images', async () => {
            resetAccountsAndCalls();

            const notMultipart = await httpRequest(port, '/v1/images/edits', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ prompt: 'edit' })
            });
            assertEqual(notMultipart.status, 415);

            const noImage = buildMultipartBody([{ name: 'prompt', value: 'edit' }]);
            const resNoImage = await httpRequest(port, '/v1/images/edits', {
                method: 'POST',
                headers: { 'Content-Type': noImage.contentType },
                body: noImage.body
            });
            assertEqual(resNoImage.status, 400);
            assertEqual(resNoImage.json.error.param, 'image');

            const badType = buildMultipartBody([
                { name: 'prompt', value: 'edit' },
                { name: 'image', filename: 'note.txt', contentType: 'text/plain', data: 'hello' }
            ]);
            const resBadType = await httpRequest(port, '/v1/images/edits', {
                method: 'POST',
                headers: { 'Content-Type': badType.contentType },
                body: badType.body
            });
            assertEqual(resBadType.status, 400);
            assertEqual(resBadType.json.error.param, 'image');

            const tooMany = buildMultipartBody([
                { name: 'prompt', value: 'edit' },
                ...Array.from({ length: 5 }, (_, i) => ({
                    name: 'image[]',
                    filename: `i${i}.png`,
                    contentType: 'image/png',
                    data: FAKE_PNG_BUF
                }))
            ]);
            const resTooMany = await httpRequest(port, '/v1/images/edits', {
                method: 'POST',
                headers: { 'Content-Type': tooMany.contentType },
                body: tooMany.body
            });
            assertEqual(resTooMany.status, 400);
            assertEqual(resTooMany.json.error.param, 'image');
        });

        await test('Auth isolation: /v1 enforces apiKey, /api enforces request guard + webuiPassword, agy returns 501', async () => {
            resetAccountsAndCalls();
            fetchHandler = async () => makeImageSuccessResponse();
            configMod.config.apiKey = 'secret-api-key';
            configMod.config.webuiPassword = 'secret-ui-password';

            const v1NoKey = await httpRequest(port, '/v1/images/generations', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ prompt: 'tree' })
            });
            assertEqual(v1NoKey.status, 401);

            const v1WithKey = await httpRequest(port, '/v1/images/generations', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Authorization: 'Bearer secret-api-key' },
                body: JSON.stringify({ prompt: 'tree' })
            });
            assertEqual(v1WithKey.status, 200, v1WithKey.text);

            const apiNoPass = await httpRequest(port, '/api/images/generations', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ prompt: 'tree' })
            });
            assertEqual(apiNoPass.status, 401);

            const apiBadOrigin = await httpRequest(port, '/api/images/generations', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    Origin: 'https://evil.example',
                    'x-webui-password': 'secret-ui-password'
                },
                body: JSON.stringify({ prompt: 'tree' })
            });
            assertEqual(apiBadOrigin.status, 403);

            const apiWithPass = await httpRequest(port, '/api/images/generations', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'x-webui-password': 'secret-ui-password' },
                body: JSON.stringify({ prompt: 'tree' })
            });
            assertEqual(apiWithPass.status, 200, apiWithPass.text);

            const mp = buildMultipartBody([
                { name: 'prompt', value: 'edit tree' },
                { name: 'image', filename: 't.png', contentType: 'image/png', data: FAKE_PNG_BUF }
            ]);
            const apiEditWithPass = await httpRequest(port, '/api/images/edits', {
                method: 'POST',
                headers: { 'Content-Type': mp.contentType, 'x-webui-password': 'secret-ui-password' },
                body: mp.body
            });
            assertEqual(apiEditWithPass.status, 200, apiEditWithPass.text);

            // agy backend returns 501
            overrideBackend('agy');
            const agyRes = await httpRequest(port, '/v1/images/generations', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Authorization: 'Bearer secret-api-key' },
                body: JSON.stringify({ prompt: 'tree' })
            });
            assertEqual(agyRes.status, 501);
            assertEqual(agyRes.json.error.code, 'image_generation_unsupported');

            resetAccountsAndCalls();
        });

        await test('WebUI wiring, accessibility markup, translations, and imagesStudio controller', async () => {
            const indexHtml = fs.readFileSync(path.join(ROOT_DIR, 'public/index.html'), 'utf8');
            const appJs = fs.readFileSync(path.join(ROOT_DIR, 'public/app.js'), 'utf8');
            const storeJs = fs.readFileSync(path.join(ROOT_DIR, 'public/js/store.js'), 'utf8');
            const viewHtml = fs.readFileSync(path.join(ROOT_DIR, 'public/views/images.html'), 'utf8');
            const compJs = fs.readFileSync(path.join(ROOT_DIR, 'public/js/components/images.js'), 'utf8');

            assert(indexHtml.includes("x-load-view=\"'images'\""), 'index.html loads images view');
            assert(indexHtml.includes('js/components/images.js'), 'index.html includes images.js');
            assert(indexHtml.includes("$store.global.activeTab = 'images'"), 'index.html has Images nav button');
            assert(appJs.includes("Alpine.data('imagesStudio', window.Components.imagesStudio)"), 'app.js registers imagesStudio');
            assert(storeJs.includes("'images'"), 'store.js validTabs includes images');

            assert(viewHtml.includes('<form '), 'view uses semantic form');
            assert(viewHtml.includes('closedby="any"'), 'dialog uses closedby="any"');
            assert(viewHtml.includes('@dragleave.prevent="onDragLeave($event)"'), 'passes $event to onDragLeave');
            assert(viewHtml.includes(':checked="imageSize === sz"'), 'imageSize radios bind :checked');
            assert(viewHtml.includes(':checked="count === n"'), 'count radios bind :checked');
            assert(!viewHtml.includes('role="dialog"'), 'native modal omits redundant role="dialog"');
            assert(!viewHtml.includes('aria-modal'), 'native modal omits redundant aria-modal');
            assert(!viewHtml.includes('x-html'), 'view avoids x-html');

            // Verify every referenced translation key exists in all 5 locales
            const keys = new Set();
            for (const match of viewHtml.matchAll(/\$store\.global\.t\('([^']+)'/g)) keys.add(match[1]);
            for (const match of compJs.matchAll(/this\.t\('([^']+)'/g)) keys.add(match[1]);
            assert(keys.size >= 30, `expected >= 30 translation keys, got ${keys.size}`);

            for (const locale of ['en', 'zh', 'tr', 'id', 'pt']) {
                const src = fs.readFileSync(path.join(ROOT_DIR, `public/js/translations/${locale}.js`), 'utf8');
                const ctx = { window: {} };
                vm.runInNewContext(src, ctx);
                const dict = ctx.window.translations[locale];
                for (const key of keys) {
                    assert(typeof dict[key] === 'string' && dict[key].length > 0, `missing ${locale}.${key}`);
                }
            }

            // Load and exercise window.Components.imagesStudio in a mock browser sandbox
            const revoked = [];
            let blobCounter = 0;
            const focused = [];
            const requests = [];
            const toasts = [];
            const stores = {
                global: {
                    webuiPassword: 'pw',
                    t: (k) => k,
                    showToast: (msg, type) => toasts.push({ msg, type })
                },
                data: {
                    models: ['gemini-nano-banana-3', 'gemini-4-image', 'gemini-4-image-disabled', 'claude-opus-4-6']
                },
                backend: { name: 'cloudcode' }
            };

            let resolvePendingRequest = null;
            const sandbox = {
                window: {
                    Components: {},
                    utils: {
                        request: async (url, options, password) => {
                            requests.push({ url, options, password });
                            if (resolvePendingRequest) {
                                await new Promise((resolve) => {
                                    resolvePendingRequest(resolve);
                                    resolvePendingRequest = null;
                                });
                            }
                            return {
                                newPassword: null,
                                response: {
                                    ok: true,
                                    status: 200,
                                    json: async () => ({
                                        created: 1734410000,
                                        model: 'gemini-nano-banana-3',
                                        output_format: 'jpeg',
                                        data: [{ b64_json: FAKE_JPEG_B64, mime_type: 'image/jpeg', revised_prompt: 'Nice' }]
                                    })
                                }
                            };
                        }
                    }
                },
                document: {
                    getElementById: (id) => ({ focus: () => focused.push(id) })
                },
                Alpine: { store: (name) => stores[name] },
                URL: {
                    createObjectURL: () => `blob:mock-${++blobCounter}`,
                    revokeObjectURL: (u) => revoked.push(u)
                },
                Blob,
                File,
                FormData,
                AbortController,
                Uint8Array,
                atob: (b64) => Buffer.from(b64, 'base64').toString('binary'),
                HTMLDialogElement: { prototype: { closedBy: 'any' } },
                Date
            };
            vm.runInNewContext(compJs, sandbox);

            const studio = sandbox.window.Components.imagesStudio();
            assertEqual(studio.availableModels, ['gemini-nano-banana-3', 'gemini-3.1-flash-image', 'gemini-4-image']);

            // Empty prompt fails validation and focuses #image-prompt
            assertEqual(studio.validate(), false);
            assertEqual(focused[focused.length - 1], 'image-prompt');

            // IME composing Enter is ignored
            let prevented = false;
            studio.prompt = 'sunset';
            studio.onPromptKeydown({ isComposing: true, ctrlKey: true, key: 'Enter', preventDefault: () => { prevented = true; } });
            assertEqual(prevented, false);

            // Generate submits JSON to /api/images/generations and keeps submitted metadata if controls change mid-flight
            let releaseFetch;
            resolvePendingRequest = (fn) => { releaseFetch = fn; };
            studio.aspectRatio = '16:9';
            studio.imageSize = '2K';
            const pendingSubmit = studio.submit();
            studio.model = 'gemini-3.1-flash-image';
            studio.aspectRatio = '9:16';
            studio.imageSize = '4K';
            studio.mode = 'edit';
            releaseFetch();
            await pendingSubmit;
            assertEqual(requests.length, 1);
            assertEqual(requests[0].url, '/api/images/generations');
            assertEqual(requests[0].password, 'pw');
            assertEqual(studio.results.length, 1);
            assertEqual(studio.results[0].mode, 'generate', 'card keeps submitted mode');
            assertEqual(studio.results[0].aspectRatio, '16:9', 'card keeps submitted aspectRatio');
            assertEqual(studio.results[0].imageSize, '2K', 'card keeps submitted imageSize');
            assertEqual(studio.results[0].revisedPrompt, 'Nice');

            // Edit workflow converts generated result to File, defaults to auto, and omits aspect_ratio/image_size
            studio.setMode('generate');
            studio.useForEdit(studio.results[0]);
            assertEqual(studio.mode, 'edit');
            assertEqual(studio.aspectRatio, 'auto');
            assertEqual(studio.imageSize, 'auto');
            assertEqual(studio.sourceImages.length, 1);
            studio.prompt = 'add clouds';
            await studio.submit();
            assertEqual(requests.length, 2);
            assertEqual(requests[1].url, '/api/images/edits');
            assert(requests[1].options.body instanceof FormData, 'edit sends FormData');
            assertEqual(requests[1].options.body.getAll('image[]').length, 1);
            assertEqual(requests[1].options.body.get('aspect_ratio'), null, 'auto omits aspect_ratio');
            assertEqual(requests[1].options.body.get('image_size'), null, 'auto omits image_size');

            // Extension fallback when file.type is empty, and onDragLeave child guard
            studio.clearSourceImages();
            studio.addSourceFiles([
                { name: 'photo.PNG', type: '', size: 12 },
                { name: 'notes.txt', type: '', size: 5 }
            ]);
            assertEqual(studio.sourceImages.length, 1, 'accepts .PNG with empty MIME and rejects .txt');
            studio.onMaskFileChange({ target: { files: [{ name: 'mask.webp', type: '', size: 8 }], value: '' } });
            assert(studio.maskImage !== null, 'mask accepts .webp with empty MIME');
            studio.isDragging = true;
            studio.onDragLeave({ currentTarget: { contains: () => true }, relatedTarget: {} });
            assertEqual(studio.isDragging, true, 'dragleave to child keeps highlight');
            studio.onDragLeave({ currentTarget: { contains: () => false }, relatedTarget: {} });
            assertEqual(studio.isDragging, false, 'dragleave outside clears highlight');

            // Destroy revokes every created object URL
            studio.destroy();
            assertEqual(revoked.length, blobCounter, 'all object URLs revoked on destroy');
        });

        await test('imageRequestTimeoutMs and maxShortRateLimitRetries config, API bounds, and 0-retry behavior', async () => {
            resetAccountsAndCalls();

            // Defaults on constants and GET /api/config
            assertEqual(constants.IMAGE_REQUEST_TIMEOUT_MS, 120000);
            assertEqual(constants.MAX_SHORT_RATE_LIMIT_RETRIES, 3);
            const initialCfg = await httpRequest(port, '/api/config');
            assertEqual(initialCfg.status, 200, initialCfg.text);
            assertEqual(initialCfg.json.config.imageRequestTimeoutMs, 120000);
            assertEqual(initialCfg.json.config.maxShortRateLimitRetries, 3);

            // Reject out-of-range and non-integer values
            for (const bad of [
                { imageRequestTimeoutMs: 9999 },
                { imageRequestTimeoutMs: 600001 },
                { imageRequestTimeoutMs: '120000' },
                { maxShortRateLimitRetries: -1 },
                { maxShortRateLimitRetries: 11 },
                { maxShortRateLimitRetries: 1.5 },
                { maxShortRateLimitRetries: '0' }
            ]) {
                const res = await httpRequest(port, '/api/config', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(bad)
                });
                assertEqual(res.status, 400, `expected 400 for ${JSON.stringify(bad)}, got ${res.status}: ${res.text}`);
            }

            try {
                // Accept min/max boundaries and persist 0 cleanly
                const saveMin = await httpRequest(port, '/api/config', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ imageRequestTimeoutMs: 10000, maxShortRateLimitRetries: 0 })
                });
                assertEqual(saveMin.status, 200, saveMin.text);
                assertEqual(saveMin.json.config.imageRequestTimeoutMs, 10000);
                assertEqual(saveMin.json.config.maxShortRateLimitRetries, 0);

                const onDisk = JSON.parse(fs.readFileSync(path.join(CONFIG_DIR, 'config.json'), 'utf8'));
                assertEqual(onDisk.imageRequestTimeoutMs, 10000);
                assertEqual(onDisk.maxShortRateLimitRetries, 0);

                // maxShortRateLimitRetries: 0 disables short-delay 429 retries live (rotates immediately)
                calls.length = 0;
                let firstToken = null;
                fetchHandler = async ({ token }) => {
                    if (!firstToken) firstToken = token;
                    if (token === firstToken) {
                        return new Response(JSON.stringify({ error: { message: 'slow down' } }), {
                            status: 429,
                            headers: { 'Content-Type': 'application/json', 'retry-after': '0' }
                        });
                    }
                    return makeImageSuccessResponse();
                };
                const noRetryRes = await httpRequest(port, '/v1/images/generations', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ prompt: 'no short retries' })
                });
                assertEqual(noRetryRes.status, 200, noRetryRes.text);
                const genCalls = calls.filter(c => c.url.includes(':generateContent'));
                assertEqual(genCalls.filter(c => c.token === firstToken).length, 1, '0 short retries before rotating');
                assertEqual(genCalls.filter(c => c.token !== firstToken).length, 1, 'rotated immediately to second account');

                // With maxShortRateLimitRetries: 0 and all accounts briefly rate-limited, returns 429 without waiting
                for (const acc of accountManager.getAllAccounts()) {
                    accountManager.markRateLimited(acc.email, 5000, 'gemini-nano-banana-3');
                }
                const waitStart = Date.now();
                const allLimited = await httpRequest(port, '/v1/images/generations', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ prompt: 'fail fast when all limited' })
                });
                assertEqual(allLimited.status, 429, allLimited.text);
                assert(Date.now() - waitStart < 1000, 'did not sleep when maxShortRateLimitRetries=0');

                // Upper bounds accepted
                const saveMax = await httpRequest(port, '/api/config', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ imageRequestTimeoutMs: 600000, maxShortRateLimitRetries: 10 })
                });
                assertEqual(saveMax.status, 200, saveMax.text);
                assertEqual(saveMax.json.config.imageRequestTimeoutMs, 600000);
                assertEqual(saveMax.json.config.maxShortRateLimitRetries, 10);

                // Live config.imageRequestTimeoutMs applies when timeoutMs option is omitted
                resetAccountsAndCalls();
                configMod.config.imageRequestTimeoutMs = 30;
                fetchHandler = async ({ url, options }) => {
                    if (url.includes('daily-cloudcode-pa')) {
                        return await new Promise((_, reject) => {
                            options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
                        });
                    }
                    return makeImageSuccessResponse();
                };
                const cfgTimed = await generateImages({ prompt: 'live config timeout' }, accountManager);
                assertEqual(cfgTimed.data.length, 1);
                assert(calls.some(c => c.url.includes('https://cloudcode-pa.googleapis.com/')));
            } finally {
                configMod.saveConfig({ imageRequestTimeoutMs: 120000, maxShortRateLimitRetries: 3 });
                resetAccountsAndCalls();
            }

            // Fresh process load preserves maxShortRateLimitRetries: 0 (no || 3 bug) and custom timeout
            const freshHome = fs.mkdtempSync(path.join(os.tmpdir(), 'image-cfg-fresh-'));
            try {
                const freshCfgDir = path.join(freshHome, '.config', 'antigravity-proxy');
                fs.mkdirSync(freshCfgDir, { recursive: true });
                fs.writeFileSync(path.join(freshCfgDir, 'config.json'), JSON.stringify({
                    imageRequestTimeoutMs: 45000,
                    maxShortRateLimitRetries: 0
                }));
                const constantsUrl = pathToFileURL(path.join(ROOT_DIR, 'src/constants.js')).href;
                const out = execFileSync(process.execPath, [
                    '--input-type=module',
                    '-e',
                    `import { IMAGE_REQUEST_TIMEOUT_MS, MAX_SHORT_RATE_LIMIT_RETRIES } from '${constantsUrl}'; console.log('CFG_RESULT:' + JSON.stringify({ IMAGE_REQUEST_TIMEOUT_MS, MAX_SHORT_RATE_LIMIT_RETRIES }));`
                ], {
                    env: { ...process.env, HOME: freshHome, USERPROFILE: freshHome },
                    encoding: 'utf8'
                }).trim();
                const resultLine = out.split(/\r?\n/).find(l => l.includes('CFG_RESULT:'));
                assert(resultLine, `missing CFG_RESULT in stdout: ${out}`);
                assertEqual(JSON.parse(resultLine.slice(resultLine.indexOf('CFG_RESULT:') + 'CFG_RESULT:'.length)), { IMAGE_REQUEST_TIMEOUT_MS: 45000, MAX_SHORT_RATE_LIMIT_RETRIES: 0 });
            } finally {
                fs.rmSync(freshHome, { recursive: true, force: true });
            }

            // WebUI settings markup, locale parity, and server-config validation (preserving 0)
            const settingsHtml = fs.readFileSync(path.join(ROOT_DIR, 'public/views/settings.html'), 'utf8');
            assert(settingsHtml.includes('serverConfig.imageRequestTimeoutMs ?? 120000'), 'settings.html uses ?? for imageRequestTimeoutMs');
            assert(settingsHtml.includes('serverConfig.maxShortRateLimitRetries ?? 3'), 'settings.html uses ?? for maxShortRateLimitRetries');
            assert(!settingsHtml.includes('serverConfig.maxShortRateLimitRetries ||'), 'settings.html never uses || for maxShortRateLimitRetries');
            assert(settingsHtml.includes('toggleImageRequestTimeoutMs('), 'settings.html wires toggleImageRequestTimeoutMs');
            assert(settingsHtml.includes('toggleMaxShortRateLimitRetries('), 'settings.html wires toggleMaxShortRateLimitRetries');

            const newKeys = ['imageRequestTimeout', 'imageRequestTimeoutDesc', 'maxShortRateLimitRetries', 'maxShortRateLimitRetriesDesc'];
            for (const locale of ['en', 'zh', 'tr', 'id', 'pt']) {
                const src = fs.readFileSync(path.join(ROOT_DIR, `public/js/translations/${locale}.js`), 'utf8');
                const ctx = { window: {} };
                vm.runInNewContext(src, ctx);
                for (const key of newKeys) {
                    assert(typeof ctx.window.translations[locale][key] === 'string' && ctx.window.translations[locale][key].length > 0, `missing ${locale}.${key}`);
                }
            }

            const savedFields = [];
            const uiCtx = {
                window: {
                    Components: {},
                    ErrorHandler: { showError: () => {} }
                },
                Alpine: {
                    store: () => ({ t: (k) => k, showToast: () => {}, webuiPassword: '' })
                },
                setTimeout: (fn) => { fn(); return 1; },
                clearTimeout: () => {},
                console,
                Number,
                String,
                Array,
                Object,
                JSON,
                Math,
                isNaN
            };
            vm.runInNewContext(fs.readFileSync(path.join(ROOT_DIR, 'public/js/config/constants.js'), 'utf8'), uiCtx);
            vm.runInNewContext(fs.readFileSync(path.join(ROOT_DIR, 'public/js/utils/validators.js'), 'utf8'), uiCtx);
            vm.runInNewContext(fs.readFileSync(path.join(ROOT_DIR, 'public/js/components/server-config.js'), 'utf8'), uiCtx);
            uiCtx.window.utils = {
                request: async (url, options) => {
                    savedFields.push({ url, body: JSON.parse(options.body) });
                    return {
                        newPassword: null,
                        response: { ok: true, json: async () => ({ status: 'ok', config: uiCtx.cfg.serverConfig }) }
                    };
                }
            };
            const cfgComp = uiCtx.window.Components.serverConfig();
            uiCtx.cfg = cfgComp;
            cfgComp.fetchServerConfig = async () => {};
            cfgComp.serverConfig = { imageRequestTimeoutMs: 120000, maxShortRateLimitRetries: 3 };

            cfgComp.toggleMaxShortRateLimitRetries('0');
            assertEqual(cfgComp.serverConfig.maxShortRateLimitRetries, 0);
            assertEqual(savedFields.pop().body, { maxShortRateLimitRetries: 0 });

            // Invalid inputs (blank, decimal, out of range) do not trigger save
            cfgComp.toggleMaxShortRateLimitRetries('');
            cfgComp.toggleMaxShortRateLimitRetries('1.5');
            cfgComp.toggleMaxShortRateLimitRetries('11');
            cfgComp.toggleImageRequestTimeoutMs('5000');
            assertEqual(savedFields.length, 0, 'invalid values must not POST /api/config');

            cfgComp.toggleImageRequestTimeoutMs('10000');
            assertEqual(savedFields.pop().body, { imageRequestTimeoutMs: 10000 });

            // Preset validator & preview preserve 0 and reject decimals/blanks
            cfgComp.validatePresetConfigField('maxShortRateLimitRetries', 0);
            assertEqual(cfgComp.editingConfigErrors.maxShortRateLimitRetries, undefined);
            cfgComp.validatePresetConfigField('maxShortRateLimitRetries', 1.5);
            assert(Boolean(cfgComp.editingConfigErrors.maxShortRateLimitRetries));
            cfgComp.validatePresetConfigField('maxShortRateLimitRetries', '');
            assert(Boolean(cfgComp.editingConfigErrors.maxShortRateLimitRetries));
            cfgComp.serverPresets = [{ name: 'Balanced', config: { imageRequestTimeoutMs: 120000, maxShortRateLimitRetries: 0 } }];
            cfgComp.selectedServerPreset = 'Balanced';
            const sections = cfgComp.getPresetPreviewSections().sections;
            const imgSection = sections.find(s => s.rows.some(r => r.key === 'maxShortRateLimitRetries'));
            assertEqual(imgSection.rows.find(r => r.key === 'maxShortRateLimitRetries').value, 0, 'preset preview displays 0, not —');
        });
    } finally {
        globalThis.fetch = realFetch;
        await new Promise(resolve => server.close(resolve));
        fs.rmSync(TEMP_HOME, { recursive: true, force: true });
    }

    console.log('\n' + '═'.repeat(60));
    console.log(`Tests completed: ${passed} passed, ${failed} failed`);
    process.exit(failed > 0 ? 1 : 0);
}

runTests().catch((err) => {
    console.error('Test suite failed:', err);
    process.exit(1);
});
