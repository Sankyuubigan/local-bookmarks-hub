'use strict';

// SSOT фронтенда для картинок (превью и фавиконы).
//
// Единственный путь загрузки удалённых картинок: Tauri-команда `ensure_thumb`
// (Rust thumb_cache + net_proxy) -> локальный файл -> asset URL. WebView2
// напрямую в интернет за картинками не ходит, поэтому настройка прокси
// в приложении действует на все превью одинаково.

const THUMB_PLACEHOLDER_GIF = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
const THUMB_CONCURRENCY = 5;

const thumbAssetPromises = new Map(); // удалённый URL -> Promise<asset URL | ''>
let thumbQueueActive = 0;
const thumbQueue = [];

// Локальный путь файла (thumb_cache/ на Rust) -> asset URL.
// window.__TAURI__.core.convertFileSrc доступен при withGlobalTauri.
function toAssetUrl(filePath) {
    if (!filePath) return '';
    try {
        const cfs = window.__TAURI__ && window.__TAURI__.core && window.__TAURI__.core.convertFileSrc;
        if (typeof cfs === 'function') return cfs(filePath);
    } catch (e) {
        systemLog('warn', `Не удалось преобразовать путь кэша в asset URL: ${e.message || e}`);
    }
    return '';
}

// Единая точка формирования URL превью закладки (SSOT).
function getBookmarkThumbUrl(item) {
    if (!item || item.type !== 'youtube') return '';
    const videoId = extractYouTubeId(item.url);
    return videoId ? `https://img.youtube.com/vi/${videoId}/mqdefault.jpg` : '';
}

// Ограничение одновременных запросов к кэшу (очередь).
function scheduleThumbTask(task) {
    return new Promise((resolve, reject) => {
        const start = () => {
            thumbQueueActive++;
            Promise.resolve()
                .then(task)
                .then(resolve, reject)
                .finally(() => {
                    thumbQueueActive--;
                    const next = thumbQueue.shift();
                    if (next) next();
                });
        };
        if (thumbQueueActive < THUMB_CONCURRENCY) start();
        else thumbQueue.push(start);
    });
}

// Удалённый URL -> локальный asset URL (через Rust-кэш и прокси).
// Вне Tauri (dev-браузер) возвращает исходный URL.
function resolveThumbAsset(remoteUrl) {
    if (!remoteUrl) return Promise.resolve('');
    if (!window.isTauri) return Promise.resolve(remoteUrl);
    const cached = thumbAssetPromises.get(remoteUrl);
    if (cached) return cached;

    const pending = scheduleThumbTask(async () => {
        try {
            const localPath = await tauriInvoke('ensure_thumb', { url: remoteUrl });
            const asset = toAssetUrl(localPath);
            if (!asset) {
                throw new Error('не удалось преобразовать путь кэша в asset URL');
            }
            return asset;
        } catch (e) {
            const reason = (e && e.message) ? e.message : String(e);
            systemLog('warn', `Не удалось загрузить картинку через кэш: ${remoteUrl} — ${reason}`);
            return '';
        }
    });

    thumbAssetPromises.set(remoteUrl, pending);
    // Неудачу не запоминаем навсегда: после смены прокси можно повторить.
    pending.then((asset) => {
        if (!asset) thumbAssetPromises.delete(remoteUrl);
    });
    return pending;
}

// Asset-протокол Tauri локально отдаёт файлы по http://asset.localhost/...
// (и asset: на других платформах) — это НЕ сеть, в кэш такие URL не отправляем.
function isLocalAssetUrl(url) {
    return /^asset:/i.test(url || '') || /^https?:\/\/asset\.localhost\//i.test(url || '');
}

function isRemoteImageUrl(url) {
    return /^https?:\/\//i.test(url || '') && !isLocalAssetUrl(url);
}

// Источник картинки -> конкретный src (удалённые идут через кэш).
async function resolveThumbSource(source) {
    if (!source) return '';
    if (isRemoteImageUrl(source)) return resolveThumbAsset(source);
    return source;
}

function setImgSrcAndWait(img, src) {
    return new Promise((resolve) => {
        const done = (ok) => {
            img.onload = null;
            img.onerror = null;
            resolve(ok);
        };
        img.onload = () => done(true);
        img.onerror = () => done(false);
        img.src = src;
    });
}

// Цепочка фолбэка картинки при ошибке загрузки (data-fb: следующий src).
// Один ретрай с cache-bust — на случай временного сетевого глюка.
function thumbImgTag(src, fallback, extraAttrs, style) {
    const styleAttr = style ? ` style="${style}"` : '';
    if (isRemoteImageUrl(src)) {
        const fb = fallback ? ` data-thumb-fb="${escapeHtml(fallback)}"` : '';
        const attrs = `data-thumb-url="${escapeHtml(src)}"${fb}${styleAttr} ${extraAttrs || ''}`;
        return `<img ${attrs} src="${THUMB_PLACEHOLDER_GIF}" alt="">`;
    }
    const fb = fallback ? ` data-fb="${escapeHtml(fallback)}"` : '';
    return `<img src="${escapeHtml(src)}"${fb}${styleAttr} onerror="thumbImgFallback(this)" ${extraAttrs || ''} alt="">`;
}

function showThumbPlaceholder(img) {
    img.onerror = null;
    img.style.display = 'none';
    const fbEl = img.closest('.thumb-box, .map-card-thumb, .task-source-thumb, .task-source-favbox, .video-thumb');
    if (fbEl && !fbEl.querySelector('.thumb-fallback-emoji')) {
        const span = document.createElement('span');
        span.className = 'thumb-fallback-emoji';
        span.textContent = '🔗';
        fbEl.appendChild(span);
    }
}

function thumbImgFallback(img) {
    const fb = img.getAttribute('data-fb');
    if (fb) {
        img.removeAttribute('data-fb');
        if (isRemoteImageUrl(fb)) {
            resolveThumbAsset(fb).then((asset) => {
                if (asset) img.src = asset;
                else showThumbPlaceholder(img);
            });
        } else {
            img.src = fb;
        }
        return;
    }
    if (!img.dataset.retried) {
        img.dataset.retried = '1';
        const sep = img.src.includes('?') ? '&' : '?';
        img.src = img.src + sep + 'cb=' + Date.now();
        return;
    }
    showThumbPlaceholder(img);
}

// Загрузить картинку с удалённого URL через кэш: подставляет asset URL,
// при неудаче пробует запасной источник, затем показывает плейсхолдер.
async function hydrateThumbImg(img) {
    if (!img || img.dataset.thumbHydrated === '1') return;
    img.dataset.thumbHydrated = '1';
    const primarySource = img.dataset.thumbUrl || '';
    const fallbackSource = img.dataset.thumbFb || '';

    const primary = await resolveThumbSource(primarySource);
    if (primary && await setImgSrcAndWait(img, primary)) {
        img.classList.add('loaded');
        return;
    }
    const fallback = await resolveThumbSource(fallbackSource);
    if (fallback && await setImgSrcAndWait(img, fallback)) {
        img.classList.add('loaded');
        return;
    }
    showThumbPlaceholder(img);
}

// Гидратировать все отложенные картинки внутри контейнера (после innerHTML).
function hydrateThumbs(root) {
    const scope = root || document;
    scope.querySelectorAll('img[data-thumb-url]:not([data-thumb-hydrated])').forEach((img) => {
        hydrateThumbImg(img);
    });
}
