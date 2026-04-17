let lastContextData = null;
let tauriSocket = null;

// Постоянное подключение к Tauri для получения команд (например, на обновление)
function connectToTauri() {
    if (tauriSocket && tauriSocket.readyState !== WebSocket.CLOSED) return;

    try {
        tauriSocket = new WebSocket('ws://127.0.0.1:14253');
        
        tauriSocket.onmessage = (event) => {
            try {
                const msg = JSON.parse(event.data);
                // ГЕНИАЛЬНАЯ ФИЧА: Перезагрузка расширения по команде
                if (msg.type === "UPDATE_EXTENSION") {
                    console.log("Получена команда на обновление расширения. Перезагрузка...");
                    chrome.runtime.reload();
                }
            } catch (e) {}
        };

        tauriSocket.onclose = () => {
            // Если Tauri закрыли, пытаемся переподключиться каждые 5 секунд
            setTimeout(connectToTauri, 5000);
        };
        
        tauriSocket.onerror = () => {
            // Ошибки игнорируем, onclose сработает следом
        };
    } catch (e) {}
}

// Запускаем подключение при старте service worker'а
connectToTauri();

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

// Превращаем куки браузера в формат Netscape (понятный для yt-dlp)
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

chrome.runtime.onMessage.addListener((msg) => {
    if (msg.type === "SET_CONTEXT_DATA") lastContextData = msg.data;
    else if (msg.type === "CLEAR_CONTEXT_DATA") lastContextData = null;
});

chrome.runtime.onInstalled.addListener(() => {
    chrome.contextMenus.create({
        id: "save-to-my-bookmarks",
        title: "⭐ Отправить в Tauri",
        contexts:["link", "page"]
    });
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
                let cookies = await getYouTubeCookies();
                let title = (lastContextData && lastContextData.title) ? lastContextData.title : (tab ? tab.title : "Новый плейлист");
                
                const playlistData = {
                    type: 'youtube_playlist',
                    url: url,
                    title: title,
                    cookies: cookies
                };

                // Отправляем через активный сокет (или создаем временный, если основной упал)
                if (tauriSocket && tauriSocket.readyState === WebSocket.OPEN) {
                    tauriSocket.send(JSON.stringify(playlistData));
                } else {
                    const ws = new WebSocket('ws://127.0.0.1:14253');
                    ws.onopen = () => { ws.send(JSON.stringify(playlistData)); ws.close(); };
                    ws.onerror = () => showNotification('❌ Ошибка связи', 'Tauri приложение не запущено?', false);
                }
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
                        saveToDb(url, type, data.title, data.author_name || "", dateResult.date, dateResult.source);
                    } else throw new Error();
                } catch (err) {
                    let title = (lastContextData && lastContextData.title) ? lastContextData.title : (tab ? tab.title : "YouTube Video");
                    let channel = (lastContextData && lastContextData.channel) ? lastContextData.channel : "";
                    saveToDb(url, type, title, channel, dateResult.date, dateResult.source);
                }
            } else {
                saveToDb(url, type, tab ? tab.title : "Новая закладка", "", null, 'нет');
            }
        }
    } catch (err) {
        showNotification('Ошибка!', 'Не удалось сохранить закладку', false);
    }
});

function saveToDb(url, type, title, channel, uploadDate = null, dateSource = 'нет') {
    const bookmark = {
        id: 'bm_' + Date.now(),
        type: type,
        url: url,
        title: title,
        channel: channel,
        uploadDate: uploadDate,
        dateSource: dateSource,
        watched: false
    };
    
    let notificationTitle = type === 'youtube' ? '✅ Видео отправлено!' : '📄 Страница отправлена';
    
    if (tauriSocket && tauriSocket.readyState === WebSocket.OPEN) {
        tauriSocket.send(JSON.stringify(bookmark));
        showNotification(notificationTitle, title, true);
    } else {
        const ws = new WebSocket('ws://127.0.0.1:14253');
        ws.onopen = () => { ws.send(JSON.stringify(bookmark)); showNotification(notificationTitle, title, true); ws.close(); };
        ws.onerror = () => showNotification('❌ Ошибка связи', 'Tauri приложение не запущено?', false);
    }
    lastContextData = null;
}