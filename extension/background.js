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

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg.type === "SET_CONTEXT_DATA") { lastContextData = msg.data; return; }
    if (msg.type === "CLEAR_CONTEXT_DATA") { lastContextData = null; return; }
    if (msg.type === "GRAB_YOUTUBE_COOKIES") {
        sendYouTubeCookies()
            .then(sendResponse)
            .catch((e) => sendResponse({ ok: false, error: String(e) }));
        return true; // асинхронный ответ popup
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