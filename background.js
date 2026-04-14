let lastContextData = null;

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

chrome.contextMenus.onClicked.addListener((info, tab) => {
    try {
        if (info.menuItemId === "save-to-my-bookmarks") {
            let url = info.linkUrl || info.pageUrl;
            let isYouTube = (url.includes("youtube.com") || url.includes("youtu.be"));
            let type = isYouTube ? "youtube" : "page";

            systemLog('info', `Запрос на сохранение: ${url}`);

            if (isYouTube) {
                // ИСПОЛЬЗУЕМ ОФИЦИАЛЬНЫЙ API YOUTUBE (oEmbed) ДЛЯ ТОЧНОГО ПОЛУЧЕНИЯ НАЗВАНИЯ И АВТОРА
                let oembedUrl = `https://www.youtube.com/oembed?url=${encodeURIComponent(url)}&format=json`;
                
                fetch(oembedUrl)
                    .then(res => {
                        if (!res.ok) throw new Error("oEmbed API вернул ошибку (возможно это не видео)");
                        return res.json();
                    })
                    .then(data => {
                        systemLog('success', `oEmbed API успешно получил метаданные: ${data.title}`);
                        saveToDb(url, type, data.title, data.author_name || "");
                    })
                    .catch(err => {
                        systemLog('warn', `oEmbed API не сработал. Используем fallback. Ошибка: ${err.message}`);
                        // Fallback на данные из content.js или заголовок вкладки
                        let title = (lastContextData && lastContextData.title) ? lastContextData.title : (tab ? tab.title : "YouTube Video");
                        let channel = (lastContextData && lastContextData.channel) ? lastContextData.channel : "";
                        saveToDb(url, type, title, channel);
                    });
            } else {
                let title = tab ? tab.title : "Новая закладка";
                saveToDb(url, type, title, "");
            }
        }
    } catch (err) {
        systemLog('error', `Ошибка контекстного меню: ${err.message}`);
    }
});

function saveToDb(url, type, title, channel) {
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
            watched: false
        });

        chrome.storage.local.set({ bookmarks: db }, () => {
            systemLog('success', `Закладка успешно сохранена в базу: ${title}`);
            lastContextData = null; 
        });
    });
}

chrome.action.onClicked.addListener(() => {
    systemLog('info', 'Открытие интерфейса закладок');
    chrome.tabs.create({ url: chrome.runtime.getURL("index.html") });
});