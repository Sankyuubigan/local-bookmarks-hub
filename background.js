let lastContextData = null;

// ============================================================================
// ФУНКЦИИ ДЛЯ ПОЛУЧЕНИЯ ДАТЫ - КОМБИНИРОВАННЫЙ ПОДХОД
// ============================================================================

/**
 * Извлекает video ID из URL YouTube
 */
function extractVideoId(url) {
    try {
        const urlObj = new URL(url);
        // Формат: youtube.com/watch?v=VIDEO_ID
        if (urlObj.hostname.includes('youtube.com')) {
            const videoId = urlObj.searchParams.get('v');
            systemLog('debug', `extractVideoId: youtube.com формат, videoId=${videoId}`);
            return videoId;
        }
        // Формат: youtu.be/VIDEO_ID
        if (urlObj.hostname.includes('youtu.be')) {
            const videoId = urlObj.pathname.replace('/', '') || urlObj.pathname.slice(1);
            systemLog('debug', `extractVideoId: youtu.be формат, videoId=${videoId}`);
            return videoId;
        }
        systemLog('debug', `extractVideoId: нераспознанный формат URL: ${url}`);
        return null;
    } catch (e) {
        systemLog('error', `extractVideoId: ошибка парсинга URL: ${e.message}`);
        return null;
    }
}

/**
 * ВАРИАНТ 1: Получает дату через Invidious API (публичный, без ключа)
 */
async function getUploadDateFromInvidious(videoId) {
    const instances = [
        'https://invidious.fdn.fr',
        'https://invidious.snopyta.org',
        'https://yewtu.be'
    ];
    
    for (const baseUrl of instances) {
        try {
            const url = `${baseUrl}/api/v1/videos/${videoId}`;
            const response = await fetch(url, {
                method: 'GET',
                headers: { 'Accept': 'application/json' }
            });
            
            if (!response.ok) continue;
            
            const data = await response.json();
            
            // Invidious возвращает: published (Unix timestamp) и publishedText
            const published = data.published;
            const publishedText = data.publishedText;
            
            if (published) {
                // Конвертируем Unix timestamp в дату
                const date = new Date(published * 1000);
                const dateStr = date.toISOString().split('T')[0]; // YYYY-MM-DD
                systemLog('success', `Invidious API УСПЕХ: ${dateStr} (источник: Invidious/${baseUrl})`);
                return dateStr;
            }
            
            if (publishedText) {
                systemLog('success', `Invidious API УСПЕХ: ${publishedText} (текст)`);
                return publishedText;
            }
            
        } catch (err) {
            systemLog('warn', `Invidious ${baseUrl} ошибка: ${err.message}`);
        }
    }
    
    systemLog('warn', 'Invidious API: все инстансы недоступны');
    return null;
}

/**
 * ВАРИАНТ 2: Получает дату через Piped API (публичный, без ключа)
 */
async function getUploadDateFromPiped(videoId) {
    const instances = [
        'https://pipedapi.kavin.rocks',
        'https://pipedapi.moom.top',
        'https://api.piped.yt'
    ];
    
    for (const baseUrl of instances) {
        try {
            const url = `${baseUrl}/streams/${videoId}`;
            const response = await fetch(url, {
                method: 'GET',
                headers: { 'Accept': 'application/json' }
            });
            
            if (!response.ok) continue;
            
            const data = await response.json();
            
            // Piped возвращает: uploaded (строка даты ISO)
            const uploaded = data.uploaded;
            
            if (uploaded) {
                systemLog('success', `Piped API УСПЕХ: ${uploaded} (источник: Piped/${baseUrl})`);
                return uploaded.split('T')[0]; // Берем только дату
            }
            
        } catch (err) {
            systemLog('warn', `Piped ${baseUrl} ошибка: ${err.message}`);
        }
    }
    
    systemLog('warn', 'Piped API: все инстансы недоступны');
    return null;
}

/**
 * ВАРИАНТ 3: Fallback - относительная дата из контекста (DOM)
 */
function getUploadDateFromContext() {
    if (lastContextData && lastContextData.dateText) {
        systemLog('debug', `Fallback: использую дату из контекста страницы: ${lastContextData.dateText}`);
        return lastContextData.dateText;
    }
    return null;
}

/**
 * ВАРИАНТ 0: YouTube Data API v3 (с API ключом)
 * Самый надёжный способ - требует бесплатного API ключа
 */
async function getUploadDateFromYouTubeAPI(videoId) {
    // === ВСТАВЬТЕ ВАШ API КЛЮЧ НИЖЕ ===
    const API_KEY = 'AIzaSyB0_DOI16taq4-cMEf5oJ9E81loxwDDZ40';
    // ======================================
    
    if (API_KEY === 'ВАШ_API_КЛЮЧ_ЗДЕСЬ' || !API_KEY) {
        systemLog('warn', 'YouTube Data API: ключ не настроен');
        return null;
    }
    
    try {
        const url = `https://www.googleapis.com/youtube/v3/videos?part=snippet&id=${videoId}&key=${API_KEY}`;
        const response = await fetch(url, {
            method: 'GET',
            headers: { 'Accept': 'application/json' }
        });
        
        if (!response.ok) {
            throw new Error(`YouTube API вернул: ${response.status}`);
        }
        
        const data = await response.json();
        
        if (data.items && data.items.length > 0) {
            const publishedAt = data.items[0].snippet.publishedAt;
            if (publishedAt) {
                const dateStr = publishedAt.split('T')[0]; // YYYY-MM-DD
                systemLog('success', `YouTube Data API УСПЕХ: ${dateStr}`);
                return dateStr;
            }
        }
        
        systemLog('warn', 'YouTube Data API: видео не найдено');
        return null;
        
    } catch (err) {
        systemLog('error', `YouTube Data API ошибка: ${err.message}`);
        return null;
    }
}

/**
 * КОМБИНИРОВАННАЯ функция - пробуем все методы по очереди
 */
async function getUploadDate(videoId) {
    systemLog('info', `=== НАЧАЛО ПОЛУЧЕНИЯ ДАТЫ для ${videoId} ===`);
    
    // Вариант 0: YouTube Data API v3 (с API ключом) - СНАЧАЛА
    let date = await getUploadDateFromYouTubeAPI(videoId);
    if (date) return { date, source: 'YouTube Data API' };
    
    // Вариант 1: Invidious API - как fallback
    date = await getUploadDateFromInvidious(videoId);
    if (date) return { date, source: 'Invidious API' };
    
    // Вариант 2: Piped API - как fallback
    date = await getUploadDateFromPiped(videoId);
    if (date) return { date, source: 'Piped API' };
    
    // Вариант 3: Fallback из контекста
    date = getUploadDateFromContext();
    if (date) return { date, source: 'Контекст страницы' };
    
    systemLog('error', 'Не удалось получить дату загрузки - все мето��ы недоступны');
    return { date: null, source: 'нет' };
}

// ============================================================================
// ФУНКЦИЯ УВЕДОМЛЕНИЙ ДЛЯ ПОЛЬЗОВАТЕЛЯ
// ============================================================================

/**
 * Показывает уведомление пользователю
 * Использует иконку расширения по умолчанию (не требует отдельного файла)
 */
function showNotification(title, message, isSuccess = true) {
    // Сначала пробуем использовать chrome.notifications (требует разрешения в manifest)
    if (chrome.notifications) {
        // В MV3 используем async/await паттерн вместо callback
        // Chrome автоматически использует иконку расширения по умолчанию
        chrome.notifications.create({
            type: 'basic',
            iconUrl: chrome.runtime.getManifest().icons?.['128'] 
                ? chrome.runtime.getURL(chrome.runtime.getManifest().icons['128'])
                : undefined, // Chrome использует иконку расширения по умолчанию
            title: title,
            message: message,
            priority: isSuccess ? 1 : 2
        }).then((notificationId) => {
            systemLog('info', `Уведомление показано: ${notificationId}`);
        }).catch((err) => {
            systemLog('error', `Ошибка уведомления: ${err.message}`);
            // Fallback: показываем в консоли
            console.log(`[Уведомление] ${title}: ${message}`);
        });
    } else {
        // Fallback - просто логируем, так как notifications не разрешены
        systemLog('success', `УВЕДОМЛЕНИЕ: ${title} - ${message}`);
    }
}

// Глобальная функция логирования для фонового скрипта
function systemLog(level, msg) {
    chrome.storage.local.get({ app_logs:[] }, (data) => {
        let logs = data.app_logs;
        logs.push({ time: new Date().toLocaleTimeString(), source: 'Background', level: level, msg: msg });
        if (logs.length > 300) logs.shift();
        chrome.storage.local.set({ app_logs: logs });
    });
}

// Перехват глобальных ошибок в background
self.addEventListener('error', (e) => systemLog('error', `Bg Error: ${e.message}`));
self.addEventListener('unhandledrejection', (e) => systemLog('error', `Bg Promise Error: ${e.reason}`));

chrome.runtime.onMessage.addListener((msg) => {
    if (msg.type === "SET_CONTEXT_DATA") {
        lastContextData = msg.data;
        systemLog('info', `Получены fallback-данные со страницы: ${msg.data.title}`);
    } else if (msg.type === "CLEAR_CONTEXT_DATA") {
        lastContextData = null;
    }
});

chrome.runtime.onInstalled.addListener(() => {
    systemLog('info', 'Расширение установлено/обновлено');
    chrome.contextMenus.create({
        id: "save-to-my-bookmarks",
        title: "⭐ Отправить в Мои Закладки",
        contexts:["link", "page"]
    });
});

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
    try {
        if (info.menuItemId === "save-to-my-bookmarks") {
            let url = info.linkUrl || info.pageUrl;
            let isYouTube = (url.includes("youtube.com") || url.includes("youtu.be"));
            let type = isYouTube ? "youtube" : "page";

            systemLog('info', `Клик по контекстному меню: URL=${url}, isYouTube=${isYouTube}`);

            if (isYouTube) {
                // === ШАГ 1: Получаем дату через комбинированный метод ===
                let videoId = extractVideoId(url);
                let dateResult = { date: null, source: 'нет' };
                
                if (videoId) {
                    dateResult = await getUploadDate(videoId);
                } else {
                    systemLog('error', `Не удалось извлечь video ID из URL: ${url}`);
                }
                
                const { date: uploadDate, source: dateSource } = dateResult;
                
                // === ШАГ 2: oEmbed API для названия и канала ===
                let oembedUrl = `https://www.youtube.com/oembed?url=${encodeURIComponent(url)}&format=json`;
                
                try {
                    const res = await fetch(oembedUrl);
                    if (res.ok) {
                        const data = await res.json();
                        systemLog('success', `oEmbed API: ${data.title}`);
                        saveToDb(url, type, data.title, data.author_name || "", uploadDate, dateSource);
                    } else {
                        throw new Error("oEmbed вернул ошибку");
                    }
                } catch (err) {
                    systemLog('warn', `oEmbed не сработал: ${err.message}, используем fallback`);
                    let title = (lastContextData && lastContextData.title) ? lastContextData.title : (tab ? tab.title : "YouTube Video");
                    let channel = (lastContextData && lastContextData.channel) ? lastContextData.channel : "";
                    saveToDb(url, type, title, channel, uploadDate, dateSource);
                }
            } else {
                let title = tab ? tab.title : "Новая закладка";
                saveToDb(url, type, title, "", null, 'нет');
            }
        }
    } catch (err) {
        systemLog('error', `Ошибка контекстного меню: ${err.message}`);
        showNotification('Ошибка!', 'Не удалось сохранить закладку', false);
    }
});

/**
 * Сохраняет закладку в базу данных
 * @param {string} url - URL видео/страницы
 * @param {string} type - тип (youtube или page)
 * @param {string} title - название видео
 * @param {string} channel - название канала
 * @param {string|null} uploadDate - точная дата загрузки (ISO 8601 или текст)
 * @param {string} dateSource - источник даты (InnerTube API, oEmbed, нет)
 */
function saveToDb(url, type, title, channel, uploadDate = null, dateSource = 'нет') {
    chrome.storage.local.get({ bookmarks:[] }, (data) => {
        let db = data.bookmarks;
        if (db.length === 0) {
            db.push({ id: 'root', type: 'folder', title: 'Главная', children:[] });
        }

        let targetFolder = db.find(f => f.id === 'inbox');
        if (!targetFolder) {
            targetFolder = { id: 'inbox', type: 'folder', title: '📥 Входящие', children:[] };
            db.push(targetFolder);
        }

        targetFolder.children.push({
            id: 'bm_' + Date.now(),
            type: type,
            url: url,
            title: title,
            channel: channel,
            uploadDate: uploadDate,   // НОВОЕ ПОЛЕ - точная дата загрузки
            dateSource: dateSource,   // НОВОЕ ПОЛЕ - источник даты
            watched: false
        });

        // Формируем сообщение обратной связи для пользователя
        let notificationTitle = '';
        let notificationMsg = '';
        let isSuccess = true;
        
        if (type === 'youtube') {
            if (uploadDate) {
                notificationTitle = '✅ Видео сохранено!';
                notificationMsg = `${title}\n📅 Дата: ${uploadDate}`;
                isSuccess = true;
            } else {
                notificationTitle = '⚠️ Видео сохранено';
                notificationMsg = `${title}\n📅 Дата недоступна`;
                isSuccess = true; // Всё равно успех
            }
        } else {
            notificationTitle = '📄 Страница сохранена';
            notificationMsg = title;
            isSuccess = true;
        }
        
        chrome.storage.local.set({ bookmarks: db }, () => {
            systemLog('success', `Закладка сохранена: ${title} | дата: ${uploadDate || 'нет'} | источник: ${dateSource}`);
            
            // ПОКАЗЫВАЕМ УВЕДОМЛЕНИЕ ПОЛЬЗОВАТЕЛЮ
            showNotification(notificationTitle, notificationMsg, isSuccess);
            
            lastContextData = null; 
        });
    });
}

chrome.action.onClicked.addListener(() => {
    systemLog('info', 'Открытие интерфейса закладок');
    chrome.tabs.create({ url: chrome.runtime.getURL("index.html") });
});