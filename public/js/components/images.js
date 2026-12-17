/**
 * Image Studio Component
 * Generates and edits images via /api/images/generations and /api/images/edits
 * (which share the /v1/images/* handler under the WebUI request guard and password).
 */
window.Components = window.Components || {};

window.Components.imagesStudio = function imagesStudio() {
    const DEFAULT_MODELS = ['gemini-nano-banana-3', 'gemini-3.1-flash-image'];
    const ALLOWED_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
    const MIME_TO_EXT = {
        'image/jpeg': 'jpg',
        'image/png': 'png',
        'image/webp': 'webp',
        'image/gif': 'gif'
    };
    const ALLOWED_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);
    const MAX_SOURCE_IMAGES = 4;

    function isAllowedImageFile(file) {
        const mime = String(file?.type || '').split(';')[0].trim().toLowerCase();
        if (mime === 'image/jpg' || ALLOWED_MIME_TYPES.has(mime)) return true;
        if (mime && mime !== 'application/octet-stream') return false;
        const name = String(file?.name || '').toLowerCase();
        const dot = name.lastIndexOf('.');
        return dot !== -1 && ALLOWED_EXTENSIONS.has(name.slice(dot));
    }

    let nextId = 1;

    function isImageModelId(modelId) {
        const lower = String(modelId || '').toLowerCase();
        if (!lower || lower.endsWith('-disabled')) return false;
        return /^gemini-nano-banana(?:-|$)/.test(lower) || lower.endsWith('-image');
    }

    function normalizeMimeType(mimeType) {
        const clean = String(mimeType || '').split(';')[0].trim().toLowerCase();
        if (clean === 'image/jpg') return 'image/jpeg';
        return ALLOWED_MIME_TYPES.has(clean) ? clean : 'image/jpeg';
    }

    function base64ToBlob(base64, mimeType) {
        const safeMime = normalizeMimeType(mimeType);
        const binary = atob(base64);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) {
            bytes[i] = binary.charCodeAt(i);
        }
        return new Blob([bytes], { type: safeMime });
    }

    function formatBytes(bytes) {
        if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
        if (bytes < 1024) return `${bytes} B`;
        if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
        return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
    }

    function formatDuration(ms) {
        if (!Number.isFinite(ms) || ms < 0) return '';
        if (ms < 1000) return `${Math.round(ms)}ms`;
        return `${(ms / 1000).toFixed(1)}s`;
    }

    function revokeUrl(url) {
        if (url && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
            URL.revokeObjectURL(url);
        }
    }

    return {
        mode: 'generate',
        model: DEFAULT_MODELS[0],
        prompt: '',
        aspectRatio: '1:1',
        imageSize: '1K',
        count: '1',
        aspectRatios: ['auto', '1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3', '4:5', '5:4', '21:9'],
        imageSizes: ['auto', '1K', '2K', '4K'],
        counts: ['1', '2', '3', '4'],
        maxSourceImages: MAX_SOURCE_IMAGES,

        sourceImages: [],
        maskImage: null,
        isDragging: false,

        generating: false,
        errorMessage: '',
        statusMessage: '',
        fieldErrors: {
            prompt: '',
            images: ''
        },

        results: [],
        lightboxItem: null,
        _abortController: null,
        _dialogFallbackBound: false,

        get availableModels() {
            const storeModels = Alpine.store('data')?.models || [];
            const discovered = storeModels.filter(isImageModelId);
            const seen = new Set(DEFAULT_MODELS);
            const merged = [...DEFAULT_MODELS];
            for (const id of discovered) {
                if (!seen.has(id)) {
                    seen.add(id);
                    merged.push(id);
                }
            }
            return merged;
        },

        get isAgyBackend() {
            return Alpine.store('backend')?.name === 'agy';
        },

        t(key, params = {}) {
            return Alpine.store('global')?.t(key, params) || key;
        },

        formatDuration,

        setMode(nextMode) {
            if (nextMode !== 'generate' && nextMode !== 'edit') return;
            const prevMode = this.mode;
            this.mode = nextMode;
            this.errorMessage = '';
            if (nextMode === 'generate') {
                this.fieldErrors.images = '';
                if (prevMode === 'edit') {
                    if (this.aspectRatio === 'auto') this.aspectRatio = '1:1';
                    if (this.imageSize === 'auto') this.imageSize = '1K';
                }
            } else if (prevMode === 'generate') {
                this.aspectRatio = 'auto';
                this.imageSize = 'auto';
            }
        },

        clearPromptError() {
            if (this.fieldErrors.prompt) {
                this.fieldErrors.prompt = '';
            }
        },

        addSourceFiles(fileList) {
            if (!fileList || fileList.length === 0) return;
            const store = Alpine.store('global');
            let skippedUnsupported = false;
            let skippedLimit = false;

            for (const file of Array.from(fileList)) {
                if (this.sourceImages.length >= MAX_SOURCE_IMAGES) {
                    skippedLimit = true;
                    break;
                }
                if (!isAllowedImageFile(file)) {
                    skippedUnsupported = true;
                    continue;
                }
                this.sourceImages.push({
                    id: nextId++,
                    file,
                    name: file.name || `image-${nextId}`,
                    sizeLabel: formatBytes(file.size),
                    previewUrl: URL.createObjectURL(file)
                });
            }

            if (this.sourceImages.length > 0) {
                this.fieldErrors.images = '';
            }
            if (skippedUnsupported && store) {
                store.showToast(this.t('imagesUnsupportedFile'), 'error');
            }
            if (skippedLimit && store) {
                store.showToast(this.t('imagesMaxFiles', { max: MAX_SOURCE_IMAGES }), 'info');
            }
        },

        onSourceFileChange(event) {
            this.addSourceFiles(event.target?.files);
            if (event.target) {
                event.target.value = '';
            }
        },

        onDragOver() {
            this.isDragging = true;
        },

        onDragLeave(event) {
            if (event?.currentTarget?.contains?.(event.relatedTarget)) return;
            this.isDragging = false;
        },

        onDropFiles(event) {
            this.isDragging = false;
            const files = event.dataTransfer?.files;
            if (!files || files.length === 0) return;
            if (this.mode !== 'edit') {
                this.setMode('edit');
            }
            this.addSourceFiles(files);
        },

        onPaste(event) {
            if (this.mode !== 'edit') return;
            const items = event.clipboardData?.items;
            if (!items) return;
            const files = [];
            for (const item of Array.from(items)) {
                if (item.kind === 'file' && item.type.startsWith('image/')) {
                    const file = item.getAsFile();
                    if (file) files.push(file);
                }
            }
            if (files.length > 0) {
                event.preventDefault();
                this.addSourceFiles(files);
            }
        },

        removeSourceImage(id) {
            const index = this.sourceImages.findIndex((item) => item.id === id);
            if (index === -1) return;
            revokeUrl(this.sourceImages[index].previewUrl);
            this.sourceImages.splice(index, 1);
        },

        clearSourceImages() {
            for (const item of this.sourceImages) {
                revokeUrl(item.previewUrl);
            }
            this.sourceImages = [];
        },

        onMaskFileChange(event) {
            const file = event.target?.files?.[0];
            if (event.target) {
                event.target.value = '';
            }
            if (!file) return;
            if (!isAllowedImageFile(file)) {
                Alpine.store('global')?.showToast(this.t('imagesUnsupportedFile'), 'error');
                return;
            }
            this.clearMaskImage();
            this.maskImage = {
                file,
                name: file.name || 'mask.png',
                sizeLabel: formatBytes(file.size),
                previewUrl: URL.createObjectURL(file)
            };
        },

        clearMaskImage() {
            if (this.maskImage) {
                revokeUrl(this.maskImage.previewUrl);
                this.maskImage = null;
            }
        },

        onPromptKeydown(event) {
            if (event.isComposing) return;
            if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
                event.preventDefault();
                this.submit();
            }
        },

        validate() {
            this.fieldErrors = { prompt: '', images: '' };
            let firstInvalidId = null;

            if (this.mode === 'edit' && this.sourceImages.length === 0) {
                this.fieldErrors.images = this.t('imagesSourceRequired');
                firstInvalidId = firstInvalidId || 'image-source-files';
            }

            if (!this.prompt.trim()) {
                this.fieldErrors.prompt = this.t('imagesPromptRequired');
                firstInvalidId = firstInvalidId || 'image-prompt';
            }

            if (firstInvalidId) {
                const el = document.getElementById(firstInvalidId);
                if (el && typeof el.focus === 'function') {
                    el.focus();
                }
                return false;
            }
            return true;
        },

        async submit() {
            if (this.generating) return;
            this.errorMessage = '';
            this.statusMessage = '';

            if (this.isAgyBackend) {
                this.errorMessage = this.t('imagesAgyUnsupported');
                return;
            }

            if (!this.validate()) return;

            const globalStore = Alpine.store('global');
            const password = globalStore?.webuiPassword || '';
            const trimmedPrompt = this.prompt.trim();
            const requestedCount = Math.min(4, Math.max(1, parseInt(this.count, 10) || 1));
            const isEdit = this.mode === 'edit';
            const submittedMode = isEdit ? 'edit' : 'generate';
            const submittedModel = this.model;
            const submittedAspectRatio = this.aspectRatio;
            const submittedImageSize = this.imageSize;
            const url = isEdit ? '/api/images/edits' : '/api/images/generations';

            const controller = new AbortController();
            this._abortController = controller;
            this.generating = true;
            this.statusMessage = this.t('imagesGenerating');
            const startedAt = Date.now();

            try {
                let options;
                if (isEdit) {
                    const formData = new FormData();
                    formData.append('model', submittedModel);
                    formData.append('prompt', trimmedPrompt);
                    if (submittedAspectRatio && submittedAspectRatio !== 'auto') {
                        formData.append('aspect_ratio', submittedAspectRatio);
                    }
                    if (submittedImageSize && submittedImageSize !== 'auto') {
                        formData.append('image_size', submittedImageSize);
                    }
                    formData.append('n', String(requestedCount));
                    for (const item of this.sourceImages) {
                        formData.append('image[]', item.file, item.name);
                    }
                    if (this.maskImage) {
                        formData.append('mask', this.maskImage.file, this.maskImage.name);
                    }
                    options = { method: 'POST', body: formData, signal: controller.signal };
                } else {
                    const body = {
                        model: submittedModel,
                        prompt: trimmedPrompt,
                        n: requestedCount
                    };
                    if (submittedAspectRatio && submittedAspectRatio !== 'auto') {
                        body.aspect_ratio = submittedAspectRatio;
                    }
                    if (submittedImageSize && submittedImageSize !== 'auto') {
                        body.image_size = submittedImageSize;
                    }
                    options = {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify(body),
                        signal: controller.signal
                    };
                }

                const { response, newPassword } = await window.utils.request(url, options, password);
                if (newPassword && globalStore) {
                    globalStore.webuiPassword = newPassword;
                }

                let payload = null;
                try {
                    payload = await response.json();
                } catch {
                    payload = null;
                }

                if (!response.ok) {
                    const message = payload?.error?.message
                        || (typeof payload?.error === 'string' ? payload.error : null)
                        || `HTTP ${response.status}`;
                    this.errorMessage = message;
                    this.statusMessage = '';
                    globalStore?.showToast(message, 'error');
                    return;
                }

                const elapsedMs = Date.now() - startedAt;
                const items = Array.isArray(payload?.data) ? payload.data : [];
                const createdAt = payload?.created
                    ? new Date(payload.created * 1000).toLocaleTimeString()
                    : new Date().toLocaleTimeString();

                const created = [];
                for (const entry of items) {
                    if (!entry?.b64_json) continue;
                    const mimeType = normalizeMimeType(entry.mime_type);
                    const blob = base64ToBlob(entry.b64_json, mimeType);
                    const objectUrl = URL.createObjectURL(blob);
                    created.push({
                        id: nextId++,
                        objectUrl,
                        blob,
                        mimeType,
                        ext: MIME_TO_EXT[mimeType] || 'jpg',
                        model: payload?.model || submittedModel,
                        mode: submittedMode,
                        prompt: trimmedPrompt,
                        revisedPrompt: typeof entry.revised_prompt === 'string' ? entry.revised_prompt : '',
                        aspectRatio: submittedAspectRatio,
                        imageSize: submittedImageSize,
                        durationMs: elapsedMs,
                        createdAt
                    });
                }

                if (created.length === 0) {
                    const msg = 'No image data returned by server.';
                    this.errorMessage = msg;
                    this.statusMessage = '';
                    globalStore?.showToast(msg, 'error');
                    return;
                }

                this.results = [...created, ...this.results];
                const doneMsg = this.t('imagesGeneratedCount', { count: created.length });
                this.statusMessage = doneMsg;
                globalStore?.showToast(doneMsg, 'success');
            } catch (error) {
                if (error?.name === 'AbortError') {
                    this.statusMessage = this.t('imagesCancelled');
                    return;
                }
                const message = error?.message || 'Request failed';
                this.errorMessage = message;
                this.statusMessage = '';
                globalStore?.showToast(message, 'error');
            } finally {
                if (this._abortController === controller) {
                    this._abortController = null;
                }
                this.generating = false;
            }
        },

        cancel() {
            if (this._abortController) {
                this._abortController.abort();
            }
        },

        downloadImage(item) {
            if (!item?.objectUrl) return;
            const slug = String(item.model || 'image').replace(/[^a-z0-9-_]+/gi, '-').toLowerCase();
            const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
            const link = document.createElement('a');
            link.href = item.objectUrl;
            link.download = `${slug}-${stamp}-${item.id}.${item.ext}`;
            document.body.appendChild(link);
            link.click();
            link.remove();
        },

        useForEdit(item) {
            if (!item?.blob) return;
            const filename = `generated-${item.id}.${item.ext}`;
            const file = new File([item.blob], filename, { type: item.mimeType });
            this.clearSourceImages();
            this.clearMaskImage();
            this.sourceImages = [{
                id: nextId++,
                file,
                name: filename,
                sizeLabel: formatBytes(file.size),
                previewUrl: URL.createObjectURL(file)
            }];
            this.setMode('edit');
            this.aspectRatio = 'auto';
            this.imageSize = 'auto';
            this.fieldErrors.images = '';
            this.errorMessage = '';
            this.closeLightbox();
            Alpine.store('global')?.showToast(this.t('imagesLoadedForEdit'), 'info');
            document.getElementById('image-prompt')?.focus();
        },

        reusePrompt(item) {
            if (!item) return;
            this.prompt = item.prompt || '';
            if (item.model && this.availableModels.includes(item.model)) {
                this.model = item.model;
            }
            if (item.aspectRatio && this.aspectRatios.includes(item.aspectRatio)) {
                this.aspectRatio = item.aspectRatio;
            }
            if (item.imageSize && this.imageSizes.includes(item.imageSize)) {
                this.imageSize = item.imageSize;
            }
            this.clearPromptError();
            this.closeLightbox();
            document.getElementById('image-prompt')?.focus();
        },

        removeResult(id) {
            const index = this.results.findIndex((item) => item.id === id);
            if (index === -1) return;
            const removed = this.results[index];
            if (this.lightboxItem?.id === id) {
                this.closeLightbox();
            }
            revokeUrl(removed.objectUrl);
            this.results.splice(index, 1);
        },

        clearResults() {
            this.closeLightbox();
            for (const item of this.results) {
                revokeUrl(item.objectUrl);
            }
            this.results = [];
        },

        _bindDialogLightDismissFallback(dialog) {
            if (this._dialogFallbackBound || !dialog) return;
            this._dialogFallbackBound = true;
            if (typeof HTMLDialogElement !== 'undefined' && 'closedBy' in HTMLDialogElement.prototype) {
                return;
            }
            const outside = (event) => {
                const rect = dialog.getBoundingClientRect();
                return event.clientX < rect.left || event.clientX > rect.right
                    || event.clientY < rect.top || event.clientY > rect.bottom;
            };
            let pressedOutside = false;
            dialog.addEventListener('pointerdown', (event) => {
                pressedOutside = outside(event);
            });
            dialog.addEventListener('pointerup', (event) => {
                if (pressedOutside && outside(event)) {
                    dialog.close();
                }
            });
        },

        openLightbox(item) {
            this.lightboxItem = item;
            const open = () => {
                const dialog = document.getElementById('image_lightbox_modal');
                if (!dialog || typeof dialog.showModal !== 'function') return;
                this._bindDialogLightDismissFallback(dialog);
                if (!dialog.open) {
                    dialog.showModal();
                }
            };
            if (typeof this.$nextTick === 'function') {
                this.$nextTick(open);
            } else {
                open();
            }
        },

        closeLightbox() {
            const dialog = document.getElementById('image_lightbox_modal');
            if (dialog?.open && typeof dialog.close === 'function') {
                dialog.close();
            }
            this.lightboxItem = null;
        },

        onLightboxClose(event) {
            if (event?.target) {
                event.target.returnValue = '';
            }
            this.lightboxItem = null;
        },

        destroy() {
            this.cancel();
            this.clearSourceImages();
            this.clearMaskImage();
            this.clearResults();
        }
    };
};
