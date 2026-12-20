let lastContextData = null;
let tauriSocket = null;

const STORAGE_KEY = 'bookmarkQueue';

// === ФУНКЦИИ РАБОТЫ С ХРАНИЛИЩЕМ ===

// Обновить бейдж на иконке
async function updateBadge() {
    try {
        const result = await chrome.storage.local.get(STORAGE_KEY);
        const queue = result[STORAGE_KEY] || [];
        const count = queue.length;

        if (count > 0) {
            await chrome.action.setBadgeText({ text: String(count) });
            await chrome.action.setBadgeBackgroundColor({ color: '#FF8C00' }); // Оранжевый
        } else {
            await chrome.action.setBadgeText({ text: '' });
        }
    } catch (e) {
        console.error('Ошибка обновления бейджа:', e);
    }
}

// Получить очередь из хранилища
async function getQueue() {
    try {
        const result = await chrome.storage.local.get(STORAGE_KEY);
        return result[STORAGE_KEY] || [];
    } catch (e) {
        console.error('Ошибка чтения очереди:', e);
        return [];
    }
}

// Сохранить очередь в хранилище
async function saveQueue(queue) {
    try {
        await chrome.storage.local.set({ [STORAGE_KEY]: queue });
        await updateBadge();
    } catch (e) {
        console.error('Ошибка сохранения очереди:', e);
    }
}

// === ФУНКЦИЯ ЕДИНОЙ ОТПРАВКИ ===

// Отправить закладку в Tauri или добавить в очередь
async function sendToTauriOrQueue(bookmarkData) {
    // Проверяем, открыт ли WebSocket
    const isConnected = tauriSocket && tauriSocket.readyState === WebSocket.OPEN;

    if (isConnected) {
        // Если плейлист - собираем куки прямо перед отправкой
        if (bookmarkData.type === 'youtube_playlist') {
            bookmarkData.cookies = await getYouTubeCookies();
        }

        // Отправляем напрямую
        tauriSocket.send(JSON.stringify(bookmarkData));

        let title = bookmarkData.type === 'youtube_playlist'
            ? 'Плейлист отправлен'
            : (bookmarkData.type === 'youtube' ? 'Видео отправлено!' : 'Страница отправлена');
        showNotification(title, bookmarkData.title, true);
    } else {
        // WebSocket закрыт - добавляем в очередь
        const queue = await getQueue();

        // Проверка на дубликат по URL
        const isDuplicate = queue.some(item => item.url === bookmarkData.url);
        if (isDuplicate) {
            showNotification('Уже в очереди', 'Эта ссылка уже ожидает отправки', false);
            return;
        }

        // Добавляем в очередь
        queue.push(bookmarkData);
        await saveQueue(queue);

        showNotification('Добавлено в очередь', bookmarkData.title, true);
    }
}

// === ФУНКЦИЯ АВТО-ОТПРАВКИ ОЧЕРЕДИ ===

// Отослать всю очередь в Tauri
async function flushQueue() {
    const queue = await getQueue();
    if (queue.length === 0) return;

    console.log(`Начинаем отправку очереди: ${queue.length} элементов`);

    while (queue.length > 0) {
        // Проверяем, что сокет все еще открыт
        if (!tauriSocket || tauriSocket.readyState !== WebSocket.OPEN) {
            console.log('Сокет закрыт, прекращаем отправку');
            break;
        }

        const item = queue[0]; // Берем первый элемент
        if (!item) break;

        try {
            // Если плейлист - обновляем куки перед отправкой
            if (item.type === 'youtube_playlist') {
                item.cookies = await getYouTubeCookies();
            }

            tauriSocket.send(JSON.stringify(item));

            // Удаляем ПЕРВЫЙ элемент из очереди после успешной отправки
            queue.shift();
            await saveQueue(queue);

            console.log(`Отправлено: ${item.title}, осталось: ${queue.length}`);

            // Пауза между отправками
            await new Promise(resolve => setTimeout(resolve, 200));
        } catch (e) {
            console.error('Ошибка отправки элемента:', e);
            // При ошибке не удаляем, пробуем следующий
            break;
        }
    }
}

// === ПОДКЛЮЧЕНИЕ К TAURI ===

function connectToTauri() {
    if (tauriSocket && tauriSocket.readyState !== WebSocket.CLOSED) return;

    try {
        tauriSocket = new WebSocket('ws://127.0.0.1:14253');

        tauriSocket.onopen = () => {
            console.log('Подключено к Tauri');
            // Прошлый сбор мог не дойти, пока приложение было закрыто: снимаем
            // предупреждение «Tauri не запущен», иначе popup показывает его и после
            // восстановления канала.
            chrome.storage.local.get(TRIAGE_STATE_KEY, (res) => {
                const st = res[TRIAGE_STATE_KEY];
                if (st && !st.running && /Tauri не запущен/.test(st.message || '')) {
                    setTriageState({
                        running: false,
                        level: 'ok',
                        message: 'Tauri подключён. Можно собирать вкладки.'
                    });
                }
            });
            // Автоматически отправляем очередь при подключении
            flushQueue();
            // Если в браузере есть вход в YouTube — сразу обновляем кукисы в
            // приложении, чтобы подписки работали без ручной кнопки.
            pushYouTubeCookiesIfAuthed();
        };

        tauriSocket.onmessage = (event) => {
            try {
                const msg = JSON.parse(event.data);
                if (msg.type === "UPDATE_EXTENSION") {
                    console.log("Получена команда на обновление расширения. Перезагрузка...");
                    chrome.runtime.reload();
                }
                if (msg.type === "REQUEST_YOUTUBE_COOKIES") {
                    console.log("Приложение запросило свежие кукисы YouTube");
                    pushYouTubeCookiesIfAuthed();
                }
            } catch (e) {}
        };

        tauriSocket.onclose = () => {
            console.log('Соединение с Tauri закрыто');
            setTimeout(connectToTauri, 5000);
        };

        tauriSocket.onerror = (e) => {
            console.error('Ошибка WebSocket:', e);
        };
    } catch (e) {
        console.error('Не удалось создать WebSocket:', e);
    }
}

// Запускаем подключение при старте
connectToTauri();

// === ВСПОМОГАТЕЛЬНЫЕ ФУНКЦИИ ===

function extractVideoId(url) {
    try {
        const urlObj = new URL(url);
        if (urlObj.hostname.includes('youtube.com')) return urlObj.searchParams.get('v');
        if (urlObj.hostname.includes('youtu.be')) return urlObj.pathname.replace('/', '') || urlObj.pathname.slice(1);
        return null;
    } catch (e) {
        return null;
    }
}

async function getYouTubeCookies() {
    return new Promise((resolve) => {
        if (!chrome.cookies) { resolve(""); return; }
        chrome.cookies.getAll({ domain: "youtube.com" }, (cookies) => {
            let netscape = "# Netscape HTTP Cookie File\n";
            for (let c of cookies) {
                let domain = c.domain;
                let includeSubDomains = domain.startsWith('.') ? "TRUE" : "FALSE";
                let path = c.path;
                let secure = c.secure ? "TRUE" : "FALSE";
                let expiry = c.expirationDate ? Math.floor(c.expirationDate) : 0;
                netscape += `${domain}\t${includeSubDomains}\t${path}\t${secure}\t${expiry}\t${c.name}\t${c.value}\n`;
            }
            resolve(netscape);
        });
    });
}

// Собрать кукисы YouTube и отправить в приложение. Работает при открытом
// браузере: chrome.cookies читает сессию через API, база на диске не нужна.
// Дождаться WebSocket до Tauri: service worker может только что проснуться,
// и сокет ещё в состоянии CONNECTING.
function waitForTauri(timeoutMs = 4000) {
    return new Promise((resolve) => {
        if (tauriSocket && tauriSocket.readyState === WebSocket.OPEN) {
            resolve(true);
            return;
        }
        connectToTauri();
        const started = Date.now();
        const timer = setInterval(() => {
            if (tauriSocket && tauriSocket.readyState === WebSocket.OPEN) {
                clearInterval(timer);
                resolve(true);
            } else if (Date.now() - started > timeoutMs) {
                clearInterval(timer);
                resolve(false);
            }
        }, 100);
    });
}

// Кукисы, которые означают реальный вход в аккаунт (аноним их не имеет).
function hasYouTubeAuth(lines) {
    return lines.some((l) => {
        const name = l.split('\t')[5];
        return name === 'SID' || name === 'LOGIN_INFO' || name === '__Secure-3PSID';
    });
}

// Тихая отправка при подключении: только если пользователь авторизован.
async function pushYouTubeCookiesIfAuthed() {
    try {
        if (!tauriSocket || tauriSocket.readyState !== WebSocket.OPEN) return;
        const cookies = await getYouTubeCookies();
        const lines = cookies.split('\n').filter((l) => l && !l.startsWith('#'));
        if (!hasYouTubeAuth(lines)) return;
        tauriSocket.send(JSON.stringify({
            type: 'youtube_cookies',
            version: chrome.runtime.getManifest().version,
            cookies: cookies,
            count: lines.length,
            hasLogin: lines.some((l) => l.split('\t')[5] === 'LOGIN_INFO')
        }));
        console.log('Кукисы YouTube отправлены автоматически:', lines.length);
    } catch (e) {
        console.error('Автоотправка кукисов YouTube:', e);
    }
}

async function sendYouTubeCookies() {
    const connected = await waitForTauri();
    if (!connected) {
        return { ok: false, error: 'Нет соединения с LocalBookmarksHub. Запусти приложение.' };
    }
    const cookies = await getYouTubeCookies();
    const lines = cookies.split('\n').filter((l) => l && !l.startsWith('#'));
    if (lines.length === 0) {
        return { ok: false, error: 'Кукисы youtube.com не найдены. Открой youtube.com и войди в аккаунт.' };
    }
    const hasLogin = lines.some((l) => l.split('\t')[5] === 'LOGIN_INFO');
    tauriSocket.send(JSON.stringify({
        type: 'youtube_cookies',
        version: chrome.runtime.getManifest().version,
        cookies: cookies,
        count: lines.length,
        hasLogin: hasLogin
    }));
    return { ok: true, count: lines.length, hasLogin: hasLogin };
}

async function getUploadDateFromYouTubeAPI(videoId) {
    const API_KEY = 'AIzaSyB0_DOI16taq4-cMEf5oJ9E81loxwDDZ40';
    if (!API_KEY || API_KEY === 'ВАШ_API_КЛЮЧ_ЗДЕСЬ') return null;
    try {
        const url = `https://www.googleapis.com/youtube/v3/videos?part=snippet&id=${videoId}&key=${API_KEY}`;
        const response = await fetch(url, { method: 'GET', headers: { 'Accept': 'application/json' } });
        if (!response.ok) return null;
        const data = await response.json();
        if (data.items && data.items.length > 0) return data.items[0].snippet.publishedAt.split('T')[0];
    } catch (err) {}
    return null;
}

async function getUploadDateFromInvidious(videoId) {
    const instances =['https://invidious.fdn.fr', 'https://invidious.snopyta.org', 'https://yewtu.be'];
    for (const baseUrl of instances) {
        try {
            const response = await fetch(`${baseUrl}/api/v1/videos/${videoId}`, { headers: { 'Accept': 'application/json' } });
            if (!response.ok) continue;
            const data = await response.json();
            if (data.published) return new Date(data.published * 1000).toISOString().split('T')[0];
            if (data.publishedText) return data.publishedText;
        } catch (err) {}
    }
    return null;
}

async function getUploadDateFromPiped(videoId) {
    const instances =['https://pipedapi.kavin.rocks', 'https://pipedapi.moom.top', 'https://api.piped.yt'];
    for (const baseUrl of instances) {
        try {
            const response = await fetch(`${baseUrl}/streams/${videoId}`, { headers: { 'Accept': 'application/json' } });
            if (!response.ok) continue;
            const data = await response.json();
            if (data.uploaded) return data.uploaded.split('T')[0];
        } catch (err) {}
    }
    return null;
}

function getUploadDateFromContext() {
    return (lastContextData && lastContextData.dateText) ? lastContextData.dateText : null;
}

async function getUploadDate(videoId) {
    let date = await getUploadDateFromYouTubeAPI(videoId);
    if (date) return { date, source: 'YouTube API' };

    date = await getUploadDateFromInvidious(videoId);
    if (date) return { date, source: 'Invidious API' };

    date = await getUploadDateFromPiped(videoId);
    if (date) return { date, source: 'Piped API' };

    date = getUploadDateFromContext();
    if (date) return { date, source: 'Контекст страницы' };

    return { date: null, source: 'нет' };
}

function showNotification(title, message, isSuccess = true) {
    if (chrome.notifications) {
        chrome.notifications.create({
            type: 'basic',
            iconUrl: chrome.runtime.getManifest().icons?.['128'] ? chrome.runtime.getURL(chrome.runtime.getManifest().icons['128']) : undefined,
            title: title,
            message: message,
            priority: isSuccess ? 1 : 2
        }).catch(() => {});
    }
}

// === ОБРАБОТЧИКИ СООБЩЕНИЙ И КОНТЕКСТНОГО МЕНЮ ===

const TRIAGE_STATE_KEY = 'lastTriageState';
const OFFLINE_JSONL_KEY = 'offlineTriageJsonl';

function detectBrowserName() {
    const ua = navigator.userAgent || '';
    if (ua.includes('Edg/')) return 'Edge';
    if (ua.includes('YaBrowser/')) return 'Yandex';
    if (ua.includes('OPR/')) return 'Opera';
    if (ua.includes('Vivaldi/')) return 'Vivaldi';
    if (ua.includes('Brave')) return 'Brave';
    return 'Chrome';
}

function extractPageSnapshot() {
    const getMeta = (selectors) => {
        for (const sel of selectors) {
            const el = document.querySelector(sel);
            const val = el?.getAttribute('content') || el?.getAttribute('href');
            if (val && val.trim()) return val.trim();
        }
        return '';
    };

    const canonicalUrl = getMeta(['link[rel="canonical"]']) || location.href;
    const ogImage = getMeta([
        'meta[property="og:image"]',
        'meta[property="og:image:secure_url"]',
        'meta[name="twitter:image"]',
        'meta[name="twitter:image:src"]'
    ]);
    const description = getMeta([
        'meta[property="og:description"]',
        'meta[name="description"]',
        'meta[name="twitter:description"]'
    ]);
    // let (не const): ниже сбрасываем при обнаружении устаревших SPA-метатегов
    let metaDescription = description;
    const h1 = document.querySelector('h1')?.innerText?.trim() || '';

    const root = document.querySelector('article, main, [role="main"], .markdown-body, #content') || document.body;
    let rawText = (root?.innerText || document.body?.innerText || '')
        .replace(/\n{3,}/g, '\n\n')
        .replace(/[ \t]{2,}/g, ' ')
        .trim();

    if (rawText.length > 8000) {
        rawText = rawText.slice(0, 8000);
    }

    let fallbackImg = '';
    if (!ogImage) {
        const imgs = Array.from(document.querySelectorAll('img'));
        for (const img of imgs) {
            const rect = img.getBoundingClientRect();
            const src = img.currentSrc || img.src || '';
            if (src.startsWith('http') && rect.width >= 160 && rect.height >= 90) {
                fallbackImg = src;
                break;
            }
        }
    }

    let resolvedPreview = ogImage || fallbackImg || '';
    if (resolvedPreview && !resolvedPreview.startsWith('http') && !resolvedPreview.startsWith('data:')) {
        try {
            resolvedPreview = new URL(resolvedPreview, location.href).href;
        } catch (_) {}
    }

    // SPA-страж: на одностраничных сайтах (YouTube и т.п.) мета-теги в DOM могут
    // отставать от текущего URL — навигация без перезагрузки, а в фоновой вкладке
    // рендер заморожен. Чужие og:image/og:description выбрасываем: лучше пусто
    // (Rust/gui покажут favicon), чем картинка и текст от другого видео/страницы.
    try {
        const host = location.hostname.replace(/^www\./, '');
        const ytId = host === 'youtube.com' || host === 'm.youtube.com'
            ? new URLSearchParams(location.search).get('v')
                || /^\/shorts\/([\w-]{6,20})/.exec(location.pathname)?.[1]
                || /^\/live\/([\w-]{6,20})/.exec(location.pathname)?.[1]
                || ''
            : host === 'youtu.be'
                ? (location.pathname.split('/')[1] || '')
                : '';
        if (ytId) {
            if (resolvedPreview && !resolvedPreview.includes(`/vi/${ytId}/`)) {
                resolvedPreview = '';
                metaDescription = '';
            }
        } else {
            const ogUrl = getMeta(['meta[property="og:url"]']);
            if (ogUrl) {
                const og = new URL(ogUrl, location.href);
                const sameHost = og.hostname.replace(/^www\./, '') === host;
                const ogPath = og.pathname.replace(/\/$/, '');
                const curPath = location.pathname.replace(/\/$/, '');
                if (sameHost && ogPath && curPath && ogPath !== curPath) {
                    resolvedPreview = resolvedPreview === ogImage ? '' : resolvedPreview;
                    metaDescription = '';
                }
            }
        }
    } catch (_) {}

    return {
        canonical_url: canonicalUrl,
        description: metaDescription.slice(0, 500),
        h1: h1.slice(0, 200),
        og_image: resolvedPreview,
        raw_text: rawText
    };
}

async function captureCompressedThumbnail(windowId) {
    try {
        const dataUrl = await chrome.tabs.captureVisibleTab(windowId, { format: 'jpeg', quality: 75 });
        const resp = await fetch(dataUrl);
        const blob = await resp.blob();
        const bitmap = await createImageBitmap(blob);
        const targetW = 240;
        const targetH = Math.max(90, Math.round((bitmap.height / bitmap.width) * targetW));
        const canvas = new OffscreenCanvas(targetW, targetH);
        const ctx = canvas.getContext('2d');
        ctx.drawImage(bitmap, 0, 0, targetW, targetH);
        bitmap.close();
        const outBlob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.68 });
        const buf = await outBlob.arrayBuffer();
        const bytes = new Uint8Array(buf);
        let binary = '';
        const chunk = 0x8000;
        for (let i = 0; i < bytes.length; i += chunk) {
            binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
        }
        return 'data:image/jpeg;base64,' + btoa(binary);
    } catch (e) {
        return '';
    }
}

async function waitForTabComplete(tabId, timeoutMs = 3500) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
        try {
            const t = await chrome.tabs.get(tabId);
            if (t.status === 'complete' && !t.discarded) return true;
        } catch (_) {
            return false;
        }
        await new Promise((r) => setTimeout(r, 150));
    }
    return false;
}

async function setTriageState(state) {
    try {
        await chrome.storage.local.set({ [TRIAGE_STATE_KEY]: state });
    } catch (_) {}
}

function isInternalBrowserUrl(url) {
    if (!url) return true;
    return (
        url.startsWith('chrome://') ||
        url.startsWith('edge://') ||
        url.startsWith('brave://') ||
        url.startsWith('vivaldi://') ||
        url.startsWith('opera://') ||
        url.startsWith('chrome-extension://') ||
        url.startsWith('devtools://') ||
        url.startsWith('about:')
    );
}

// В MV3 service worker у `currentWindow` нет надёжного смысла (своего окна у него
// нет), поэтому окно резолвим явно: последнее сфокусированное обычное окно.
async function resolveWindowId(windowId) {
    if (windowId != null) return windowId;
    try {
        const win = await chrome.windows.getLastFocused({ windowTypes: ['normal'] });
        if (win && win.id != null) return win.id;
    } catch (_) {}
    const active = await chrome.tabs.query({ active: true });
    return active.length > 0 ? active[0].windowId : null;
}

async function getTabsInfo({ windowId = null, allWindows = true } = {}) {
    const winId = await resolveWindowId(windowId);
    const selected = winId != null
        ? await chrome.tabs.query({ highlighted: true, windowId: winId })
        : await chrome.tabs.query({ highlighted: true });
    const selectedWeb = selected.filter((t) => !isInternalBrowserUrl(t.url));

    const all = allWindows
        ? await chrome.tabs.query({})
        : (winId != null ? await chrome.tabs.query({ windowId: winId }) : []);
    const allWeb = all.filter((t) => !isInternalBrowserUrl(t.url));

    return {
        selectedCount: selectedWeb.length,
        allCount: allWeb.length,
        windowId: winId
    };
}

async function collectAllTabsFromBrowser({ allWindows = true, captureScreenshots = false, selectedOnly = false, windowId = null } = {}) {
    await setTriageState({
        running: true,
        level: '',
        message: selectedOnly ? 'Собираю выделенные вкладки…' : 'Подготовка списка вкладок…'
    });

    let query;
    if (selectedOnly) {
        const winId = await resolveWindowId(windowId);
        query = winId != null ? { highlighted: true, windowId: winId } : { highlighted: true };
    } else if (allWindows) {
        query = {};
    } else {
        const winId = await resolveWindowId(windowId);
        query = winId != null ? { windowId: winId } : {};
    }
    const allTabs = await chrome.tabs.query(query);
    const tabs = allTabs.filter((t) => !isInternalBrowserUrl(t.url));
    const skipped = allTabs.length - tabs.length;

    if (tabs.length === 0) {
        const res = {
            running: false,
            level: 'warn',
            message: selectedOnly
                ? `Среди выделенных вкладок нет веб-страниц (системных: ${skipped}). Выдели вкладки в полосе: Ctrl+клик или Shift+клик.`
                : `Не найдено веб-вкладок (пропущено системных: ${skipped}).`
        };
        await setTriageState(res);
        return res;
    }

    const browserName = detectBrowserName();
    const connected = await waitForTauri(2500);
    const batchId = 'batch_' + Date.now();

    // Запоминаем активные вкладки в каждом окне, чтобы вернуть фокус после скриншотов
    const origActiveByWin = {};
    for (const t of allTabs) {
        if (t.active) origActiveByWin[t.windowId] = t.id;
    }

    if (connected) {
        await chrome.storage.local.remove(OFFLINE_JSONL_KEY);
        tauriSocket.send(JSON.stringify({
            type: 'tab_triage_batch_start',
            batchId,
            browserName,
            version: chrome.runtime.getManifest().version,
            total: tabs.length
        }));
    }

    const collectedEntries = [];
    let domOk = 0;
    let shotsOk = 0;

    for (let i = 0; i < tabs.length; i++) {
        const tab = tabs[i];
        await setTriageState({
            running: true,
            level: '',
            message: `Сбор ${i + 1} / ${tabs.length}: ${(tab.title || tab.url).slice(0, 40)}`
        });

        let domain = '';
        try {
            domain = new URL(tab.url).hostname.replace(/^www\./, '');
        } catch (_) {}

        let snapshot = null;
        let screenshotImg = '';
        const isHttp = tab.url.startsWith('http://') || tab.url.startsWith('https://');

        if (captureScreenshots && isHttp) {
            try {
                await chrome.tabs.update(tab.id, { active: true });
                await waitForTabComplete(tab.id, 3000);
                // Перерисовка после активации: без неё captureVisibleTab может снять
                // кадр предыдущей активной вкладки (тот же класс бага, что и og).
                await new Promise((resolve) => {
                    requestAnimationFrame(() => requestAnimationFrame(resolve));
                }).catch(() => {});
                await new Promise((r) => setTimeout(r, 350));
                screenshotImg = await captureCompressedThumbnail(tab.windowId);
                if (screenshotImg) shotsOk++;
            } catch (_) {}
        } else if (tab.active && isHttp) {
            // Активная вкладка уже отрисована — берем миниатюру без переключений
            screenshotImg = await captureCompressedThumbnail(tab.windowId);
            if (screenshotImg) shotsOk++;
        }

        const updatedTab = captureScreenshots ? await chrome.tabs.get(tab.id).catch(() => tab) : tab;
        if (isHttp && !updatedTab.discarded) {
            try {
                const res = await chrome.scripting.executeScript({
                    target: { tabId: tab.id },
                    func: extractPageSnapshot
                });
                if (res && res[0] && res[0].result) {
                    snapshot = res[0].result;
                    if (snapshot.raw_text) domOk++;
                }
            } catch (_) {}
        }

        const item = {
            url: tab.url,
            canonical_url: snapshot?.canonical_url || tab.url,
            domain,
            title: tab.title || snapshot?.h1 || tab.url,
            description: snapshot?.description || '',
            h1: snapshot?.h1 || '',
            favicon: tab.favIconUrl || '',
            preview_img: snapshot?.og_image || '',
            screenshot_img: screenshotImg,
            last_accessed: tab.lastAccessed ? new Date(tab.lastAccessed).toISOString() : null,
            captured_at: new Date().toISOString(),
            browser_window: `${browserName} #${tab.windowId}`,
            tab_index: typeof tab.index === 'number' ? tab.index : null,
            discarded: Boolean(updatedTab.discarded),
            fetch_status: snapshot && snapshot.raw_text ? 'dom_ok' : (updatedTab.discarded ? 'sleeping_pending' : 'metadata_only'),
            raw_text: snapshot?.raw_text || ''
        };

        collectedEntries.push(item);

        if (connected && tauriSocket && tauriSocket.readyState === WebSocket.OPEN) {
            tauriSocket.send(JSON.stringify({
                type: 'tab_triage_item',
                batchId,
                item
            }));
        }
    }

    if (captureScreenshots) {
        for (const winId of Object.keys(origActiveByWin)) {
            try {
                await chrome.tabs.update(origActiveByWin[winId], { active: true });
            } catch (_) {}
        }
    }

    if (connected && tauriSocket && tauriSocket.readyState === WebSocket.OPEN) {
        tauriSocket.send(JSON.stringify({
            type: 'tab_triage_batch_end',
            batchId,
            browserName,
            total: collectedEntries.length,
            domOk,
            shotsOk,
            skipped
        }));
        const finalState = {
            running: false,
            level: 'ok',
            message: selectedOnly
                ? `Отправлено ${collectedEntries.length} выделенных вкладок (DOM: ${domOk}, превью: ${shotsOk}, системных пропущено: ${skipped}). Спящие вкладки Tauri догрузит сам.`
                : `Отправлено ${collectedEntries.length} вкладок (DOM: ${domOk}, превью: ${shotsOk}, системных пропущено: ${skipped}). Спящие вкладки Tauri догрузит сам.`
        };
        await setTriageState(finalState);
        // Успешная отправка делает офлайн-копию ненужной (кнопка «Скачать» гаснет).
        await chrome.storage.local.remove(OFFLINE_JSONL_KEY);
        showNotification(
            selectedOnly ? 'Выделенные вкладки отправлены' : 'Вкладки отправлены',
            `${browserName}: ${collectedEntries.length} шт.`,
            true
        );
        return finalState;
    } else {
        // Приложение закрыто — сохраняем в storage, чтобы пользователь мог скачать .jsonl
        const jsonlText = collectedEntries.map((e) => JSON.stringify(e)).join('\n') + '\n';
        await chrome.storage.local.set({ [OFFLINE_JSONL_KEY]: jsonlText });
        const offlineState = {
            running: false,
            level: 'warn',
            message: `Tauri не запущен. Собрано ${collectedEntries.length} ${selectedOnly ? 'выделенных ' : ''}вкладок (DOM: ${domOk}) — нажми «Скачать tabs.jsonl» ниже.`
        };
        await setTriageState(offlineState);
        return offlineState;
    }
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg.type === "SET_CONTEXT_DATA") { lastContextData = msg.data; return; }
    if (msg.type === "CLEAR_CONTEXT_DATA") { lastContextData = null; return; }
    if (msg.type === "GRAB_YOUTUBE_COOKIES") {
        sendYouTubeCookies()
            .then(sendResponse)
            .catch((e) => sendResponse({ ok: false, error: String(e) }));
        return true; // асинхронный ответ popup
    }
    if (msg.type === "GET_TABS_INFO") {
        getTabsInfo({ windowId: msg.windowId ?? null, allWindows: msg.allWindows !== false })
            .then(sendResponse)
            .catch((e) => sendResponse({
                selectedCount: 0,
                allCount: 0,
                windowId: msg.windowId ?? null,
                error: String(e)
            }));
        return true;
    }
    if (msg.type === "COLLECT_ALL_TABS") {
        collectAllTabsFromBrowser({
            allWindows: msg.allWindows !== false,
            captureScreenshots: !!msg.captureScreenshots,
            selectedOnly: !!msg.selectedOnly,
            windowId: msg.windowId ?? null
        })
            .then(sendResponse)
            .catch(async (e) => {
                const errState = { running: false, level: 'err', message: `Ошибка сбора: ${String(e)}` };
                await setTriageState(errState);
                sendResponse(errState);
            });
        return true;
    }
});

chrome.runtime.onInstalled.addListener(() => {
    chrome.contextMenus.create({
        id: "save-to-my-bookmarks",
        title: "Отправить в LocalBookmarksHub",
        contexts:["link", "page"]
    });
    // Инициализируем бейдж при установке
    updateBadge();
});

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
    try {
        if (info.menuItemId === "save-to-my-bookmarks") {
            let url = info.linkUrl || info.pageUrl;
            let isYouTube = (url.includes("youtube.com") || url.includes("youtu.be"));
            let isPlaylist = isYouTube && url.includes("list=");

            // --- ЛОГИКА ДЛЯ ПЛЕЙЛИСТА ---
            if (isPlaylist) {
                showNotification('⏳ Начат экспорт плейлиста', 'Собираем данные...', true);
                let title = (lastContextData && lastContextData.title) ? lastContextData.title : (tab ? tab.title : "Новый плейлист");

                const playlistData = {
                    type: 'youtube_playlist',
                    url: url,
                    title: title,
                    cookies: '' // Куки соберём при отправке
                };

                // Используем единую функцию отправки
                await sendToTauriOrQueue(playlistData);
                lastContextData = null;
                return;
            }

            // --- ЛОГИКА ДЛЯ ОБЫЧНЫХ ВИДЕО И СТРАНИЦ ---
            let type = isYouTube ? "youtube" : "page";

            if (isYouTube) {
                let videoId = extractVideoId(url);
                let dateResult = videoId ? await getUploadDate(videoId) : { date: null, source: 'нет' };

                try {
                    const res = await fetch(`https://www.youtube.com/oembed?url=${encodeURIComponent(url)}&format=json`);
                    if (res.ok) {
                        const data = await res.json();
                        const bookmark = createBookmarkData(url, type, data.title, data.author_name || "", dateResult.date, dateResult.source);
                        await sendToTauriOrQueue(bookmark);
                    } else throw new Error();
                } catch (err) {
                    let title = (lastContextData && lastContextData.title) ? lastContextData.title : (tab ? tab.title : "YouTube Video");
                    let channel = (lastContextData && lastContextData.channel) ? lastContextData.channel : "";
                    const bookmark = createBookmarkData(url, type, title, channel, dateResult.date, dateResult.source);
                    await sendToTauriOrQueue(bookmark);
                }
            } else {
                const bookmark = createBookmarkData(url, type, tab ? tab.title : "Новая закладка", "", null, 'нет');
                await sendToTauriOrQueue(bookmark);
            }
        }
    } catch (err) {
        showNotification('Ошибка!', 'Не удалось сохранить закладку', false);
    }
});

function createBookmarkData(url, type, title, channel, uploadDate = null, dateSource = 'нет') {
    return {
        id: 'bm_' + Date.now(),
        type: type,
        url: url,
        title: title,
        channel: channel,
        uploadDate: uploadDate,
        dateSource: dateSource,
        watched: false
    };
}

// === АВТООБНОВЛЕНИЕ КУКИСОВ В ПРИЛОЖЕНИИ ===
// YouTube периодически ротирует значения cookie в браузере (сессия
// «переезжает» на новые SID/PSID). Если приложение держит старый jar, yt-dlp
// получает «cookies are no longer valid» и подписки не резолвятся. Поэтому
// шлём свежий jar при каждом изменении youtube-кукисов, а не только при
// подключении.
let cookiePushTimer = null;

function scheduleCookiePush() {
    if (cookiePushTimer) return;
    cookiePushTimer = setTimeout(() => {
        cookiePushTimer = null;
        pushYouTubeCookiesIfAuthed();
    }, 3000);
}

if (chrome.cookies && chrome.cookies.onChanged) {
    chrome.cookies.onChanged.addListener((info) => {
        const domain = (info && info.cookie && info.cookie.domain) || '';
        if (domain.includes('youtube.com')) scheduleCookiePush();
    });
}

// MV3 service worker засыпает и рвёт WebSocket: будильник раз в минуту
// поднимает его, переподключает к приложению и досылает кукисы.
if (chrome.alarms) {
    chrome.alarms.create('tauri-cookies-keepalive', { periodInMinutes: 1 });
    chrome.alarms.onAlarm.addListener((alarm) => {
        if (alarm.name !== 'tauri-cookies-keepalive') return;
        connectToTauri();
        pushYouTubeCookiesIfAuthed();
    });
}