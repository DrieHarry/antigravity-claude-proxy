/**
 * Image Generation Handler for Cloud Code
 *
 * Handles image generation and image editing requests against Cloud Code's
 * v1internal:generateContent endpoint with requestType: 'image_gen' (no agent
 * systemInstruction cloak or thinkingConfig), reusing multi-account rotation,
 * rate-limit handling, and endpoint failover.
 */

import crypto from 'crypto';
import { config } from '../config.js';
import {
    ANTIGRAVITY_ENDPOINT_FALLBACKS,
    DEFAULT_IMAGE_MODEL,
    MAX_RETRIES,
    MAX_WAIT_BEFORE_ERROR_MS,
    DEFAULT_COOLDOWN_MS,
    SWITCH_ACCOUNT_DELAY_MS,
    MAX_CONSECUTIVE_FAILURES,
    EXTENDED_COOLDOWN_MS,
    CAPACITY_BACKOFF_TIERS_MS,
    MAX_CAPACITY_RETRIES,
    MAX_SHORT_RATE_LIMIT_RETRIES,
    IMAGE_REQUEST_TIMEOUT_MS,
    BACKOFF_BY_ERROR_TYPE,
    isImageModel
} from '../constants.js';
import {
    isRateLimitError,
    isAuthError,
    isAccountForbiddenError,
    AccountForbiddenError,
    ClientDisconnectedError
} from '../errors.js';
import { formatDuration, sleep, isNetworkError, describeNetworkError, throttledFetch } from '../utils/helpers.js';
import { logger } from '../utils/logger.js';
import { parseResetTime } from './rate-limit-parser.js';
import { buildHeaders } from './request-builder.js';
import { getFallbackModel } from '../fallback-config.js';
import { BANNED_REASON, VALIDATION_REQUIRED_REASON } from '../account-manager/rate-limits.js';
import {
    getRateLimitBackoff,
    clearRateLimitState,
    isPermanentAuthFailure,
    isModelCapacityExhausted,
    isValidationRequired,
    extractVerificationUrl,
    isAccountBanned,
    isBanError,
    isValidationError,
    calculateSmartBackoff
} from './rate-limit-state.js';

export const SUPPORTED_ASPECT_RATIOS = [
    '1:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '21:9'
];

export const SUPPORTED_IMAGE_SIZES = ['1K', '2K', '4K'];

export const SUPPORTED_IMAGE_MIME_TYPES = new Set([
    'image/png',
    'image/jpeg',
    'image/webp',
    'image/gif'
]);

export const MAX_IMAGE_COUNT = 4;
export const MAX_EDIT_INPUT_IMAGES = 4;
export { MAX_SHORT_RATE_LIMIT_RETRIES, IMAGE_REQUEST_TIMEOUT_MS };

function resolveImageTimeoutMs(override) {
    const raw = override ?? config?.imageRequestTimeoutMs ?? IMAGE_REQUEST_TIMEOUT_MS;
    return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : 120000;
}

function resolveMaxShortRateLimitRetries(override) {
    const raw = override ?? config?.maxShortRateLimitRetries ?? MAX_SHORT_RATE_LIMIT_RETRIES;
    return typeof raw === 'number' && Number.isInteger(raw) && raw >= 0 ? raw : 3;
}

const ASPECT_RATIO_VALUES = SUPPORTED_ASPECT_RATIOS.map((label) => {
    const [w, h] = label.split(':').map(Number);
    return { label, ratio: w / h };
});

const MIME_TO_OUTPUT_FORMAT = {
    'image/jpeg': 'jpeg',
    'image/jpg': 'jpeg',
    'image/png': 'png',
    'image/webp': 'webp',
    'image/gif': 'gif'
};

const EXT_TO_MIME = {
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.gif': 'image/gif'
};

/**
 * Create a structured error for image routes (preserves statusCode/type/code
 * through parseImageError so text contents like "429" cannot misclassify it).
 * @param {string} message
 * @param {string|null} [param]
 * @param {number} [statusCode]
 * @param {string|null} [code]
 * @param {string} [errorType]
 * @param {boolean} [nonRetryable]
 * @returns {Error}
 */
export function createImageRequestError(
    message,
    param = null,
    statusCode = 400,
    code = null,
    errorType = 'invalid_request_error',
    nonRetryable = statusCode === 400
) {
    const err = new Error(message);
    err.statusCode = statusCode;
    err.errorType = errorType;
    err.param = param;
    err.code = code;
    err.nonRetryable = nonRetryable;
    return err;
}

/**
 * Convert an image MIME type into an OpenAI-style output_format string.
 * @param {string} [mimeType]
 * @returns {string}
 */
export function mimeTypeToOutputFormat(mimeType) {
    const normalized = String(mimeType || '').split(';')[0].trim().toLowerCase();
    return MIME_TO_OUTPUT_FORMAT[normalized] || 'jpeg';
}

/**
 * Detect image MIME type from magic bytes or filename when a multipart part
 * omits Content-Type or sends application/octet-stream.
 * @param {Buffer} buffer
 * @param {string} [declaredType]
 * @param {string} [filename]
 * @returns {string|null}
 */
export function detectImageMimeType(buffer, declaredType = '', filename = '') {
    const normalized = String(declaredType || '').split(';')[0].trim().toLowerCase();
    if (normalized === 'image/jpg') return 'image/jpeg';
    if (SUPPORTED_IMAGE_MIME_TYPES.has(normalized)) return normalized;
    if (normalized && normalized !== 'application/octet-stream') return null;

    if (buffer && buffer.length >= 3) {
        if (buffer.length >= 4 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4E && buffer[3] === 0x47) {
            return 'image/png';
        }
        if (buffer[0] === 0xFF && buffer[1] === 0xD8 && buffer[2] === 0xFF) {
            return 'image/jpeg';
        }
        if (buffer.length >= 12 && buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP') {
            return 'image/webp';
        }
        if (buffer.length >= 6) {
            const gifHeader = buffer.subarray(0, 6).toString('ascii');
            if (gifHeader === 'GIF87a' || gifHeader === 'GIF89a') {
                return 'image/gif';
            }
        }
    }

    const lowerName = String(filename || '').toLowerCase();
    const dotIndex = lowerName.lastIndexOf('.');
    if (dotIndex !== -1) {
        return EXT_TO_MIME[lowerName.slice(dotIndex)] || null;
    }
    return null;
}

/**
 * Map a numeric W/H ratio to the nearest supported Gemini aspect ratio.
 * @param {number} width
 * @param {number} height
 * @returns {string}
 */
function closestAspectRatio(width, height) {
    const target = width / height;
    let best = ASPECT_RATIO_VALUES[0];
    let bestDiff = Math.abs(Math.log(target / best.ratio));
    for (let i = 1; i < ASPECT_RATIO_VALUES.length; i++) {
        const diff = Math.abs(Math.log(target / ASPECT_RATIO_VALUES[i].ratio));
        if (diff < bestDiff) {
            best = ASPECT_RATIO_VALUES[i];
            bestDiff = diff;
        }
    }
    return best.label;
}

/**
 * Resolve OpenAI-style `size` and optional explicit `aspectRatio`/`imageSize`
 * into Cloud Code's `generationConfig.imageConfig`.
 *
 * @param {Object} options
 * @param {string} [options.size] - e.g. '1024x1024', '1536x1024', '1792x1024', 'auto'
 * @param {string} [options.aspectRatio] - e.g. '16:9'
 * @param {string} [options.imageSize] - '1K', '2K', or '4K'
 * @returns {{aspectRatio: string, imageSize: string}}
 */
export function resolveImageConfig({ size, aspectRatio, imageSize } = {}) {
    let resolvedAspect = null;
    let resolvedSize = null;

    if (size !== undefined && size !== null && String(size).trim() !== '') {
        const trimmed = String(size).trim().toLowerCase();
        if (trimmed !== 'auto') {
            const match = trimmed.match(/^(\d+)x(\d+)$/);
            if (!match) {
                throw createImageRequestError(
                    `Invalid size "${size}". Expected "WIDTHxHEIGHT" (e.g. "1024x1024") or "auto".`,
                    'size'
                );
            }
            const width = parseInt(match[1], 10);
            const height = parseInt(match[2], 10);
            if (width <= 0 || height <= 0) {
                throw createImageRequestError(`Invalid size "${size}". Width and height must be positive.`, 'size');
            }
            resolvedAspect = closestAspectRatio(width, height);
            const maxDim = Math.max(width, height);
            if (maxDim >= 3072) {
                resolvedSize = '4K';
            } else if (maxDim >= 2048) {
                resolvedSize = '2K';
            } else {
                resolvedSize = '1K';
            }
        }
    }

    if (aspectRatio !== undefined && aspectRatio !== null && String(aspectRatio).trim() !== '') {
        const normalized = String(aspectRatio).trim();
        if (normalized.toLowerCase() === 'auto') {
            resolvedAspect = null;
        } else if (!SUPPORTED_ASPECT_RATIOS.includes(normalized)) {
            throw createImageRequestError(
                `Unsupported aspect_ratio "${aspectRatio}". Supported values: ${SUPPORTED_ASPECT_RATIOS.join(', ')}.`,
                'aspect_ratio'
            );
        } else {
            resolvedAspect = normalized;
        }
    }

    if (imageSize !== undefined && imageSize !== null && String(imageSize).trim() !== '') {
        const normalized = String(imageSize).trim().toUpperCase();
        if (normalized === 'AUTO') {
            resolvedSize = null;
        } else if (!SUPPORTED_IMAGE_SIZES.includes(normalized)) {
            throw createImageRequestError(
                `Unsupported image_size "${imageSize}". Supported values: ${SUPPORTED_IMAGE_SIZES.join(', ')}.`,
                'image_size'
            );
        } else {
            resolvedSize = normalized;
        }
    }

    const imageConfig = {};
    if (resolvedAspect) imageConfig.aspectRatio = resolvedAspect;
    if (resolvedSize) imageConfig.imageSize = resolvedSize;
    return imageConfig;
}

/**
 * Parse and validate `n` (number of images to generate).
 * @param {unknown} rawN
 * @returns {number}
 */
export function parseImageCount(rawN) {
    if (rawN === undefined || rawN === null || String(rawN).trim() === '') {
        return 1;
    }
    const parsed = typeof rawN === 'number' ? rawN : Number(String(rawN).trim());
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_IMAGE_COUNT) {
        throw createImageRequestError(
            `Invalid n "${rawN}". Must be an integer between 1 and ${MAX_IMAGE_COUNT}.`,
            'n'
        );
    }
    return parsed;
}

/**
 * Parse and validate a `multipart/form-data` buffer for /v1/images/edits using
 * Node 22's built-in Request/FormData parser (no external multipart dependency).
 *
 * @param {Buffer} bodyBuffer
 * @param {string} contentType
 * @returns {Promise<Object>} Parsed edit request fields
 */
export async function parseMultipartImageEdit(bodyBuffer, contentType) {
    if (!Buffer.isBuffer(bodyBuffer) || bodyBuffer.length === 0) {
        throw createImageRequestError('Empty or invalid multipart/form-data request body.');
    }

    let formData;
    try {
        const req = new Request('http://localhost/v1/images/edits', {
            method: 'POST',
            headers: { 'content-type': contentType },
            body: bodyBuffer
        });
        formData = await req.formData();
    } catch (err) {
        throw createImageRequestError(`Failed to parse multipart/form-data body: ${err.message}`);
    }

    const readText = (key) => {
        const value = formData.get(key);
        return typeof value === 'string' ? value : undefined;
    };

    const rawImages = [...formData.getAll('image'), ...formData.getAll('image[]')];
    if (rawImages.length === 0) {
        throw createImageRequestError('At least one image file is required in field "image".', 'image');
    }
    if (rawImages.length > MAX_EDIT_INPUT_IMAGES) {
        throw createImageRequestError(
            `At most ${MAX_EDIT_INPUT_IMAGES} input images are supported per request.`,
            'image'
        );
    }

    const decodeImageFile = async (entry, fieldName) => {
        if (!entry || typeof entry !== 'object' || typeof entry.arrayBuffer !== 'function') {
            throw createImageRequestError(`Field "${fieldName}" must be a file upload.`, fieldName);
        }
        const buffer = Buffer.from(await entry.arrayBuffer());
        if (buffer.length === 0) {
            throw createImageRequestError(`Uploaded file in field "${fieldName}" is empty.`, fieldName);
        }
        const mimeType = detectImageMimeType(buffer, entry.type, entry.name);
        if (!mimeType) {
            throw createImageRequestError(
                `Unsupported image format in field "${fieldName}". Allowed types: PNG, JPEG, WebP, GIF.`,
                fieldName
            );
        }
        return { mimeType, data: buffer.toString('base64') };
    };

    const images = [];
    for (const entry of rawImages) {
        images.push(await decodeImageFile(entry, 'image'));
    }

    let mask = null;
    const rawMask = formData.get('mask');
    if (rawMask !== null && rawMask !== '') {
        mask = await decodeImageFile(rawMask, 'mask');
    }

    return {
        model: readText('model'),
        prompt: readText('prompt'),
        n: readText('n'),
        size: readText('size'),
        aspect_ratio: readText('aspect_ratio'),
        image_size: readText('image_size'),
        response_format: readText('response_format'),
        images,
        mask
    };
}

/**
 * Build the Cloud Code v1internal:generateContent request payload for image_gen.
 * Deliberately omits the agent systemInstruction cloak and thinkingConfig.
 *
 * @param {Object} params
 * @param {string} params.model
 * @param {string} params.prompt
 * @param {Array<{mimeType: string, data: string}>} [params.images]
 * @param {{mimeType: string, data: string}|null} [params.mask]
 * @param {{aspectRatio: string, imageSize: string}} params.imageConfig
 * @param {string} projectId
 * @returns {Object}
 */
export function buildImageCloudCodeRequest({ model, prompt, images = [], mask = null, imageConfig }, projectId) {
    const parts = [];
    for (const img of images) {
        parts.push({
            inlineData: {
                mimeType: img.mimeType,
                data: img.data
            }
        });
    }

    let finalPrompt = prompt;
    if (mask) {
        parts.push({
            inlineData: {
                mimeType: mask.mimeType,
                data: mask.data
            }
        });
        finalPrompt = `${prompt}\n\nUse the last attached image as an edit mask.`;
    }

    parts.push({ text: finalPrompt });

    const generationConfig = {
        responseModalities: ['TEXT', 'IMAGE']
    };
    if (imageConfig && Object.keys(imageConfig).length > 0) {
        generationConfig.imageConfig = imageConfig;
    }

    return {
        project: projectId,
        model,
        request: {
            contents: [{ role: 'user', parts }],
            generationConfig
        },
        userAgent: 'antigravity',
        requestType: 'image_gen',
        requestId: 'image-' + crypto.randomUUID()
    };
}

/**
 * Extract generated image parts and optional accompanying text from a Cloud Code
 * generateContent JSON response. Skips model thought parts (draft images and
 * internal reasoning text).
 *
 * @param {Object} data
 * @returns {{images: Array<{b64_json: string, mime_type: string}>, text: string|null}}
 */
function extractGeneratedImages(data) {
    const body = data?.response || data || {};
    const candidate = body.candidates?.[0];
    const parts = candidate?.content?.parts || [];

    const images = [];
    const textChunks = [];

    for (const part of parts) {
        if (part?.thought === true) continue;
        const inline = part?.inlineData;
        if (inline?.data) {
            const mimeType = String(inline.mimeType || 'image/jpeg').split(';')[0].trim().toLowerCase() || 'image/jpeg';
            images.push({
                b64_json: inline.data,
                mime_type: mimeType === 'image/jpg' ? 'image/jpeg' : mimeType
            });
        } else if (typeof part?.text === 'string' && part.text.trim()) {
            textChunks.push(part.text.trim());
        }
    }

    const text = textChunks.length > 0 ? textChunks.join('\n') : null;

    if (images.length === 0) {
        const blockReason = body.promptFeedback?.blockReason;
        const finishReason = candidate?.finishReason;
        if (blockReason || (finishReason && finishReason !== 'STOP')) {
            const detail = text ? `: ${text}` : '';
            throw createImageRequestError(
                `Image generation did not produce an image (${blockReason || finishReason})${detail}`,
                'prompt',
                400,
                'content_policy_violation',
                'invalid_request_error',
                true
            );
        }
        const detail = text ? `: ${text}` : '';
        throw createImageRequestError(
            `No image returned by model${detail}`,
            null,
            502,
            'no_image_returned',
            'api_error',
            true
        );
    }

    return { images, text };
}

/**
 * Sleep with AbortSignal support, normalizing client aborts to ClientDisconnectedError.
 */
async function sleepOrAbort(ms, signal) {
    try {
        await sleep(Math.max(0, ms), signal);
    } catch (err) {
        if (signal?.aborted) throw new ClientDisconnectedError();
        throw err;
    }
}

/**
 * Extract a concise error message from a JSON or plain-text upstream error body.
 */
function extractUpstreamErrorMessage(errorText) {
    try {
        const parsed = JSON.parse(errorText);
        if (typeof parsed?.error?.message === 'string' && parsed.error.message.trim()) {
            return parsed.error.message;
        }
    } catch { /* keep raw error text */ }
    return errorText;
}

/**
 * Execute a single Cloud Code image generation call with multi-account rotation,
 * rate-limit handling, and endpoint failover.
 */
async function callSingleImageGeneration(
    requestSpec,
    accountManager,
    { fallbackEnabled = false, signal, timeoutMs, maxShortRateLimitRetries } = {}
) {
    const effectiveTimeoutMs = resolveImageTimeoutMs(timeoutMs);
    const effectiveMaxShortRetries = resolveMaxShortRateLimitRetries(maxShortRateLimitRetries);
    const { model } = requestSpec;
    const maxAttempts = Math.max(MAX_RETRIES, accountManager.getAccountCount() + 1);
    let lastNetworkError = null;
    let lastAuthError = null;
    let rateLimitWaitCycles = 0;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
        if (signal?.aborted) throw new ClientDisconnectedError();
        lastNetworkError = null;

        accountManager.clearExpiredLimits();
        const availableAccounts = accountManager.getAvailableAccounts(model);

        if (availableAccounts.length === 0) {
            if (accountManager.isAllAccountsInvalid()) {
                const invalidAccounts = accountManager.getInvalidAccounts();
                const reasons = [...new Set(invalidAccounts.map(a => a.invalidReason).filter(Boolean))];
                throw new Error(
                    `All accounts are invalid: ${reasons.join('; ') || 'unknown reason'}. Visit the WebUI to fix them.`
                );
            }

            if (accountManager.isAllRateLimited(model)) {
                const minWaitMs = Math.max(accountManager.getMinWaitTimeMs(model), 1000);
                const resetTime = new Date(Date.now() + minWaitMs).toISOString();

                if (minWaitMs > MAX_WAIT_BEFORE_ERROR_MS || rateLimitWaitCycles >= effectiveMaxShortRetries) {
                    if (fallbackEnabled) {
                        const fallbackModel = getFallbackModel(model);
                        if (fallbackModel && isImageModel(fallbackModel)) {
                            logger.warn(`[CloudCode:Image] All accounts exhausted for ${model} (${formatDuration(minWaitMs)} wait). Falling back to ${fallbackModel}`);
                            return await callSingleImageGeneration(
                                { ...requestSpec, model: fallbackModel },
                                accountManager,
                                { fallbackEnabled: false, signal, timeoutMs: effectiveTimeoutMs, maxShortRateLimitRetries: effectiveMaxShortRetries }
                            );
                        }
                    }
                    throw new Error(
                        `RESOURCE_EXHAUSTED: Rate limited on ${model}. Quota will reset after ${formatDuration(minWaitMs)}. Next available: ${resetTime}`
                    );
                }

                rateLimitWaitCycles++;
                logger.warn(`[CloudCode:Image] All accounts rate-limited on ${model}. Waiting ${formatDuration(minWaitMs)}...`);
                await sleepOrAbort(minWaitMs + 500, signal);
                accountManager.clearExpiredLimits();
                attempt--;
                continue;
            }

            throw new Error('No accounts available');
        }

        const { account, waitMs } = accountManager.selectAccount(model);

        if (!account && waitMs > 0) {
            logger.info(`[CloudCode:Image] Waiting ${formatDuration(waitMs)} for account...`);
            await sleepOrAbort(waitMs + 500, signal);
            attempt--;
            continue;
        }

        if (account && waitMs > 0) {
            await sleepOrAbort(waitMs, signal);
        }

        if (!account) {
            continue;
        }

        try {
            const token = await accountManager.getTokenForAccount(account);
            const project = await accountManager.getProjectForAccount(account, token);
            const payload = buildImageCloudCodeRequest(requestSpec, project);

            logger.debug(`[CloudCode:Image] Sending image_gen request for model: ${model}`);

            let lastError = null;
            let capacityRetryCount = 0;
            let shortRateLimitRetryCount = 0;
            let endpointIndex = 0;

            while (endpointIndex < ANTIGRAVITY_ENDPOINT_FALLBACKS.length) {
                if (signal?.aborted) throw new ClientDisconnectedError();
                const endpoint = ANTIGRAVITY_ENDPOINT_FALLBACKS[endpointIndex];
                const timeoutSignal = AbortSignal.timeout(effectiveTimeoutMs);
                const fetchSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

                try {
                    const url = `${endpoint}/v1internal:generateContent`;
                    const response = await throttledFetch(url, {
                        method: 'POST',
                        headers: buildHeaders(token, model, 'application/json'),
                        body: JSON.stringify(payload),
                        signal: fetchSignal
                    });

                    if (!response.ok) {
                        const errorText = await response.text();
                        logger.warn(`[CloudCode:Image] Error at ${endpoint}: ${response.status} - ${errorText}`);

                        if (response.status === 401) {
                            if (isPermanentAuthFailure(errorText)) {
                                accountManager.markInvalid(account.email, 'Token revoked - re-authentication required');
                                throw new Error(`AUTH_INVALID_PERMANENT: ${errorText}`);
                            }
                            // Clear caches and break so the outer loop acquires a fresh token (or rotates)
                            // instead of retrying the next endpoint with the same stale token.
                            accountManager.clearTokenCache(account.email);
                            accountManager.clearProjectCache(account.email);
                            const authErr = new Error(`AUTH_INVALID: ${extractUpstreamErrorMessage(errorText)}`);
                            authErr.statusCode = 401;
                            authErr.errorType = 'authentication_error';
                            lastError = authErr;
                            break;
                        }

                        if (response.status === 429) {
                            const resetMs = parseResetTime(response, errorText);
                            const consecutiveFailures = accountManager.getConsecutiveFailures?.(account.email) || 0;

                            if (isModelCapacityExhausted(errorText)) {
                                if (capacityRetryCount < MAX_CAPACITY_RETRIES) {
                                    const tierIndex = Math.min(capacityRetryCount, CAPACITY_BACKOFF_TIERS_MS.length - 1);
                                    const wait = resetMs || CAPACITY_BACKOFF_TIERS_MS[tierIndex];
                                    capacityRetryCount++;
                                    accountManager.incrementConsecutiveFailures(account.email);
                                    await sleepOrAbort(wait, signal);
                                    continue;
                                }
                            }

                            if (resetMs !== null && resetMs < 1000) {
                                if (shortRateLimitRetryCount < effectiveMaxShortRetries) {
                                    shortRateLimitRetryCount++;
                                    await sleepOrAbort(resetMs, signal);
                                    continue;
                                }
                                const cooldownMs = Math.max(resetMs, DEFAULT_COOLDOWN_MS);
                                accountManager.markRateLimited(account.email, cooldownMs, model);
                                throw new Error(`RATE_LIMITED_RETRIES_EXCEEDED (429): ${errorText}`);
                            }

                            const backoff = getRateLimitBackoff(account.email, model, resetMs);

                            if (backoff.isDuplicate) {
                                const smartBackoffMs = calculateSmartBackoff(errorText, resetMs, consecutiveFailures);
                                accountManager.markRateLimited(account.email, smartBackoffMs, model);
                                throw new Error(`RATE_LIMITED_DEDUP (429): ${errorText}`);
                            }

                            const smartBackoffMs = calculateSmartBackoff(errorText, resetMs, consecutiveFailures);

                            if (smartBackoffMs > DEFAULT_COOLDOWN_MS) {
                                await sleepOrAbort(SWITCH_ACCOUNT_DELAY_MS, signal);
                                accountManager.markRateLimited(account.email, smartBackoffMs, model);
                                throw new Error(`QUOTA_EXHAUSTED: ${errorText}`);
                            }

                            if (shortRateLimitRetryCount < effectiveMaxShortRetries) {
                                shortRateLimitRetryCount++;
                                accountManager.markRateLimited(account.email, backoff.delayMs, model);
                                await sleepOrAbort(backoff.delayMs, signal);
                                continue;
                            }

                            accountManager.markRateLimited(account.email, Math.max(smartBackoffMs, DEFAULT_COOLDOWN_MS), model);
                            throw new Error(`RATE_LIMITED_RETRIES_EXCEEDED (429): ${errorText}`);
                        }

                        if (response.status >= 400) {
                            if ((response.status === 503 || response.status === 529) && isModelCapacityExhausted(errorText)) {
                                if (capacityRetryCount < MAX_CAPACITY_RETRIES) {
                                    const tierIndex = Math.min(capacityRetryCount, CAPACITY_BACKOFF_TIERS_MS.length - 1);
                                    capacityRetryCount++;
                                    accountManager.incrementConsecutiveFailures(account.email);
                                    await sleepOrAbort(CAPACITY_BACKOFF_TIERS_MS[tierIndex], signal);
                                    continue;
                                }
                                accountManager.markRateLimited(account.email, BACKOFF_BY_ERROR_TYPE.MODEL_CAPACITY_EXHAUSTED, model);
                                throw new Error(`CAPACITY_EXHAUSTED: ${errorText}`);
                            }

                            if (response.status === 400) {
                                throw createImageRequestError(
                                    extractUpstreamErrorMessage(errorText),
                                    null,
                                    400,
                                    'invalid_request',
                                    'invalid_request_error',
                                    true
                                );
                            }

                            if (response.status === 403 && isValidationRequired(errorText)) {
                                const verifyUrl = extractVerificationUrl(errorText);
                                accountManager.markInvalid(account.email, VALIDATION_REQUIRED_REASON, verifyUrl);
                                throw new AccountForbiddenError(errorText, account.email);
                            }

                            if (response.status === 403 && isAccountBanned(errorText)) {
                                accountManager.markInvalid(account.email, BANNED_REASON);
                                throw new AccountForbiddenError(errorText, account.email);
                            }

                            // Bare 403: do not fall through to the second endpoint (matches #435)
                            if (response.status === 403) {
                                const err403 = createImageRequestError(
                                    `API error 403: ${extractUpstreamErrorMessage(errorText)}`,
                                    null,
                                    403,
                                    'permission_denied',
                                    'permission_error',
                                    true
                                );
                                lastError = err403;
                                break;
                            }

                            if (response.status === 404) {
                                const err404 = new Error(`API error 404: ${extractUpstreamErrorMessage(errorText)}`);
                                err404.statusCode = 404;
                                err404.errorType = 'not_found_error';
                                err404.code = 'not_found';
                                lastError = err404;
                                endpointIndex++;
                                continue;
                            }

                            lastError = new Error(`API error ${response.status}: ${errorText}`);
                            if (response.status >= 500) {
                                await sleepOrAbort(1000, signal);
                            }
                            endpointIndex++;
                            continue;
                        }
                    }

                    const data = await response.json();
                    const extracted = extractGeneratedImages(data);
                    clearRateLimitState(account.email, model);
                    accountManager.notifySuccess(account, model);
                    return { ...extracted, model };
                } catch (endpointError) {
                    if (endpointError instanceof ClientDisconnectedError || signal?.aborted) {
                        throw new ClientDisconnectedError();
                    }
                    if (endpointError.nonRetryable) {
                        throw endpointError;
                    }
                    if (isRateLimitError(endpointError) || isAccountForbiddenError(endpointError)) {
                        throw endpointError;
                    }
                    if (endpointError.message?.startsWith('AUTH_INVALID_PERMANENT:')) {
                        throw endpointError;
                    }
                    let normalizedError = endpointError;
                    if (timeoutSignal.aborted || endpointError?.name === 'TimeoutError') {
                        normalizedError = Object.assign(
                            new Error(`Request timeout after ${effectiveTimeoutMs}ms`),
                            { code: 'ETIMEDOUT', cause: endpointError }
                        );
                    }
                    logger.warn(`[CloudCode:Image] Error at ${endpoint}:`, normalizedError.message);
                    lastError = normalizedError;
                    endpointIndex++;
                }
            }

            if (lastError) {
                throw lastError;
            }
        } catch (error) {
            if (error instanceof ClientDisconnectedError || signal?.aborted) {
                throw new ClientDisconnectedError();
            }
            if (error.nonRetryable) {
                throw error;
            }
            if (isRateLimitError(error)) {
                accountManager.notifyRateLimit(account, model);
                if (error.message?.includes('RATE_LIMITED_DEDUP')) {
                    attempt--;
                }
                continue;
            }
            if (isAuthError(error)) {
                lastAuthError = error;
                continue;
            }
            if (isAccountForbiddenError(error) || isBanError(error) || isValidationError(error)) {
                accountManager.notifyFailure(account, model);
                continue;
            }
            if (error.message?.includes('API error 5') || error.message?.includes('CAPACITY_EXHAUSTED')) {
                accountManager.notifyFailure(account, model);
                const currentFailures = accountManager.getConsecutiveFailures(account.email);
                if (currentFailures + 1 >= MAX_CONSECUTIVE_FAILURES) {
                    accountManager.markRateLimited(account.email, EXTENDED_COOLDOWN_MS, model);
                } else {
                    accountManager.incrementConsecutiveFailures(account.email);
                }
                continue;
            }
            if (isNetworkError(error)) {
                lastNetworkError = error;
                await sleepOrAbort(1000, signal);
                continue;
            }
            throw error;
        }
    }

    if (lastNetworkError) {
        throw new Error(`Network error: could not reach Google Cloud Code (${describeNetworkError(lastNetworkError)}). Check your internet connection or proxy settings.`);
    }

    if (lastAuthError) {
        throw lastAuthError;
    }

    if (fallbackEnabled) {
        const fallbackModel = getFallbackModel(model);
        if (fallbackModel && isImageModel(fallbackModel)) {
            return await callSingleImageGeneration(
                { ...requestSpec, model: fallbackModel },
                accountManager,
                { fallbackEnabled: false, signal, timeoutMs: effectiveTimeoutMs, maxShortRateLimitRetries: effectiveMaxShortRetries }
            );
        }
    }

    throw new Error('Max retries exceeded');
}

/**
 * Validate and normalize an image generation/edit request before touching the
 * account pool or issuing upstream requests.
 *
 * @param {Object} input
 * @returns {{model: string, prompt: string, count: number, imageConfig: Object, images: Array, mask: Object|null}}
 */
export function validateImageRequest(input) {
    const prompt = typeof input?.prompt === 'string' ? input.prompt.trim() : '';
    if (!prompt) {
        throw createImageRequestError('prompt is required and must be a non-empty string.', 'prompt');
    }

    const responseFormat = input?.responseFormat !== undefined && input?.responseFormat !== null && String(input.responseFormat).trim() !== ''
        ? String(input.responseFormat).trim().toLowerCase()
        : 'b64_json';
    if (responseFormat !== 'b64_json') {
        throw createImageRequestError(
            `Unsupported response_format "${input.responseFormat}". Only "b64_json" is supported.`,
            'response_format'
        );
    }

    const rawModel = typeof input?.model === 'string' && input.model.trim()
        ? input.model.trim()
        : DEFAULT_IMAGE_MODEL;
    if (!isImageModel(rawModel)) {
        throw createImageRequestError(
            `Model "${rawModel}" is not a supported image-generation model. Use an image model such as "${DEFAULT_IMAGE_MODEL}" or "gemini-3.1-flash-image".`,
            'model'
        );
    }

    const count = parseImageCount(input?.n);
    const imageConfig = resolveImageConfig({
        size: input?.size,
        aspectRatio: input?.aspectRatio,
        imageSize: input?.imageSize
    });

    return {
        model: rawModel,
        prompt,
        count,
        imageConfig,
        images: input?.images || [],
        mask: input?.mask || null
    };
}

/**
 * Generate or edit one or more images via Cloud Code and return an
 * OpenAI-compatible payload ({ created, model, output_format, data }).
 *
 * @param {Object} input
 * @param {string} [input.model]
 * @param {string} input.prompt
 * @param {number|string} [input.n]
 * @param {string} [input.size]
 * @param {string} [input.aspectRatio]
 * @param {string} [input.imageSize]
 * @param {string} [input.responseFormat]
 * @param {Array<{mimeType: string, data: string}>} [input.images]
 * @param {{mimeType: string, data: string}|null} [input.mask]
 * @param {import('../account-manager/index.js').default} accountManager
 * @param {Object} [options]
 * @param {boolean} [options.fallbackEnabled]
 * @param {AbortSignal} [options.signal]
 * @param {number} [options.timeoutMs]
 * @returns {Promise<{created: number, model: string, output_format: string, data: Array<Object>}>}
 */
export async function generateImages(
    input,
    accountManager,
    { fallbackEnabled = false, signal, timeoutMs, maxShortRateLimitRetries } = {}
) {
    const validated = validateImageRequest(input);
    const data = [];
    let resolvedModel = validated.model;

    for (let i = 0; i < validated.count; i++) {
        const result = await callSingleImageGeneration(
            {
                model: validated.model,
                prompt: validated.prompt,
                images: validated.images,
                mask: validated.mask,
                imageConfig: validated.imageConfig
            },
            accountManager,
            { fallbackEnabled, signal, timeoutMs, maxShortRateLimitRetries }
        );
        resolvedModel = result.model;

        for (const img of result.images) {
            const entry = {
                b64_json: img.b64_json,
                mime_type: img.mime_type
            };
            if (result.text) {
                entry.revised_prompt = result.text;
            }
            data.push(entry);
        }
    }

    return {
        created: Math.floor(Date.now() / 1000),
        model: resolvedModel,
        output_format: mimeTypeToOutputFormat(data[0]?.mime_type),
        data
    };
}
