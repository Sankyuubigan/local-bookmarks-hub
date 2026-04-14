// Создаем пункт контекстного меню при установке расширения
chrome.runtime.onInstalled.addListener(() => {
    chrome.contextMenus.create({
        id: "save-to-my-bookmarks",
        title: "⭐ Отправить в Мои Закладки",
        contexts: ["link"] // Показываем только при клике на ссылки
    });
});

// Обрабатываем клик по контекстному меню
chrome.contextMenus.onClicked.addListener((info, tab) => {
    if (info.menuItemId === "save-to-my-bookmarks") {
        let videoUrl = info.linkUrl;
        
        // Определяем тип (ютуб или обычная страница)
        let type = (videoUrl.includes("youtube.com") || videoUrl.includes("youtu.be")) ? "youtube" : "page";

        // Получаем текущую базу из хранилища
        chrome.storage.local.get({ bookmarks: [] }, (data) => {
            let db = data.bookmarks;
            
            // Если база пустая, создаем корневую папку
            if (db.length === 0) {
                db.push({ id: 'root', type: 'folder', title: 'Главная', children: [] });
            }

            // Находим папку "Входящие" или корневую
            let targetFolder = db.find(f => f.id === 'inbox');
            if (!targetFolder) {
                targetFolder = { id: 'inbox', type: 'folder', title: '📥 Входящие', children: [] };
                db.push(targetFolder);
            }

            // Добавляем видео
            targetFolder.children.push({
                id: 'bm_' + Date.now(),
                type: type,
                url: videoUrl,
                title: "Новое сохраненное видео", // Заглушка, так как контекстное меню не отдает текст ссылки
                watched: false
            });

            // Сохраняем обратно
            chrome.storage.local.set({ bookmarks: db }, () => {
                console.log("Успешно сохранено в расширение!");
            });
        });
    }
});

// При клике на иконку расширения открываем наш интерфейс в новой вкладке
chrome.action.onClicked.addListener(() => {
    chrome.tabs.create({ url: chrome.runtime.getURL("index.html") });
});