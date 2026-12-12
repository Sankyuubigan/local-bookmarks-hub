'use strict';

function ensureBookmarksFoldersReady() {
    if (!Array.isArray(db)) db = [];
    let needsSave = false;
    if (!db.find(f => f.id === 'root')) {
        db.unshift({ id: 'root', type: 'folder', title: 'Главная', children: [] });
        needsSave = true;
    }
    if (!db.find(f => f.id === 'inbox')) {
        db.push({ id: 'inbox', type: 'folder', title: '📥 Входящие', children: [] });
        needsSave = true;
    }
    if (needsSave && currentFilePath) {
        saveData();
    }
}

async function loadData(silent = false) {
    systemLog('info', 'Запуск приложения. Проверка базы данных...');

    if (isTauri) {
        if (!currentFilePath) {
            try {
                const saved = await getLastDbPath();
                if (saved) {
                    currentFilePath = saved;
                    localStorage.setItem('bookmarks_file_path', saved);
                    systemLog('info', `Путь к БД восстановлен из файла: ${saved}`);
                }
            } catch (e) {
                systemLog('warn', `Не удалось прочитать сохранённый путь к БД: ${e.message || e}`);
            }
        }
        if (currentFilePath) {
            try {
                const text = await readTextFile(currentFilePath);
                db = JSON.parse(text);
                systemLog('success', `БД успешно загружена: ${currentFilePath}`);
                if (silent) {
                    ensureBookmarksFoldersReady();
                    renderFolders();
                    openFolder('root');
                } else {
                    showMainUI();
                }
                return;
            } catch (e) {
                systemLog('error', `Не удалось прочитать файл БД: ${e.message || e}`);
                currentFilePath = null;
                localStorage.removeItem('bookmarks_file_path');
            }
        } else {
            systemLog('warn', 'Путь к БД не сохранён (bookmarks_file_path пуст) — нужен выбор файла.');
        }
    } else {
        const local = localStorage.getItem('bookmarks_db');
        if (local) {
            db = JSON.parse(local);
            if (silent) {
                ensureBookmarksFoldersReady();
                renderFolders();
                openFolder('root');
            } else {
                showMainUI();
            }
            return;
        }
    }

    if (!silent) showWelcomeScreen();
}

function showMainUI() {
    window.activeAppZone = 'bookmarks';
    window.isTriageViewActive = false;
    if (typeof window.syncAppZoneButtons === 'function') window.syncAppZoneButtons('bookmarks');
    document.getElementById('tasks-page')?.classList.add('hidden');
    document.getElementById('welcome-screen').classList.add('hidden');
    document.getElementById('settings-panel').classList.add('hidden');
    document.getElementById('tab-triage-page')?.classList.add('hidden');
    document.getElementById('sidebar').classList.remove('hidden');
    document.getElementById('main-content').classList.remove('hidden');
    document.getElementById('folder-path').textContent = currentFilePath || 'Локальное хранилище';
    
    if (!Array.isArray(db)) db =[];
    
    let needsSave = false;
    if (!db.find(f => f.id === 'root')) {
        db.unshift({ id: 'root', type: 'folder', title: 'Главная', children:[] });
        needsSave = true;
    }
    if (!db.find(f => f.id === 'inbox')) {
        db.push({ id: 'inbox', type: 'folder', title: '📥 Входящие', children:[] });
        needsSave = true;
    }
    
    if (needsSave && currentFilePath) {
        saveData();
    }
    
    renderFolders();
    openFolder('root');
}

function showWelcomeScreen() {
    window.activeAppZone = 'bookmarks';
    window.isTriageViewActive = false;
    if (typeof window.syncAppZoneButtons === 'function') window.syncAppZoneButtons('bookmarks');
    document.getElementById('tasks-page')?.classList.add('hidden');
    document.getElementById('welcome-screen').classList.remove('hidden');
    document.getElementById('sidebar').classList.add('hidden');
    document.getElementById('main-content').classList.add('hidden');
    document.getElementById('settings-panel').classList.add('hidden');
    document.getElementById('tab-triage-page')?.classList.add('hidden');
    
    if (currentFilePath) {
        document.getElementById('btn-welcome-cancel').classList.remove('hidden');
    } else {
        document.getElementById('btn-welcome-cancel').classList.add('hidden');
    }
}

async function saveData() {
    if (isTauri && currentFilePath) {
        try {
            await writeTextFile(currentFilePath, JSON.stringify(db, null, 2));
            showExportStatus('✓ Файл сохранен');
            systemLog('info', 'Изменения успешно сохранены в файл.');
        } catch (e) {
            showExportStatus('❌ Ошибка сохранения');
            systemLog('error', `Ошибка при сохранении: ${e.message || e}`);
        }
    } else if (!isTauri) {
        localStorage.setItem('bookmarks_db', JSON.stringify(db));
    }
}

async function importJson() {
    if (!isTauri) return alert('Доступно только в Tauri');
    try {
        const selected = await open({ filters:[{ name: 'JSON', extensions: ['json'] }] });
        if (selected) {
            systemLog('info', `Начато чтение и обработка файла: ${selected} ...`);
            await new Promise(r => setTimeout(r, 50));
            
            const text = await readTextFile(selected);
            const data = JSON.parse(text);
            
            let importedChildren =[];
            
            if (Array.isArray(data) && data.length > 0 && data[0].type === 'folder') {
                importedChildren = data;
            } else {
                importedChildren = extractBookmarksIterative(data);
                if (importedChildren.length === 0) {
                    throw new Error("Не найдено поддерживаемых закладок в выбранном файле");
                }
            }

            const newFolder = {
                id: 'folder_' + Date.now(),
                type: 'folder',
                title: '📥 Импорт ' + new Date().toLocaleTimeString('ru-RU', {hour: '2-digit', minute:'2-digit'}),
                children: importedChildren
            };
            db.push(newFolder);
            await saveData();
            renderFolders();
            openFolder(newFolder.id);
            systemLog('success', `Успешный импорт из файла: ${selected}. Найдено элементов: ${importedChildren.length}`);
        }
    } catch (e) {
        systemLog('error', `Ошибка импорта: ${e.message || e}`);
        alert('Ошибка импорта: ' + (e.message || e));
    }
}

function extractBookmarksIterative(rootNode) {
    let items =[];
    let stack = [rootNode];

    while (stack.length > 0) {
        let node = stack.pop();

        if (Array.isArray(node)) {
            for (let i = node.length - 1; i >= 0; i--) {
                stack.push(node[i]);
            }
        } else if (typeof node === 'object' && node !== null) {
            
            let isPlaylist = node._type === 'playlist';
            let itemUrl = node.webpage_url || node.url;
            
            if (node.ie_key === 'Youtube' && node.id) {
                itemUrl = 'https://www.youtube.com/watch?v=' + node.id;
            }

            if (!isPlaylist && typeof itemUrl === 'string' && itemUrl.startsWith('http')) {
                if (!itemUrl.includes('ytimg.com/vi/') && !itemUrl.includes('ggpht.com/')) {
                    
                    let rawDate = node.upload_date || node.uploadDate || null;
                    if (rawDate && /^\d{8}$/.test(rawDate)) {
                        rawDate = rawDate.replace(/(\d{4})(\d{2})(\d{2})/, '$1-$2-$3');
                    } else if (node.timestamp) {
                        const d = new Date(node.timestamp * 1000);
                        rawDate = d.toISOString().split('T')[0];
                    }

                    items.push({
                        id: 'bm_' + Date.now() + '_' + Math.random().toString(36).substring(2, 9),
                        type: (itemUrl.includes('youtube.com') || itemUrl.includes('youtu.be')) ? 'youtube' : 'page',
                        url: itemUrl,
                        title: node.title || node.fulltitle || node.name || 'Без названия',
                        channel: node.uploader || node.channel || '',
                        uploadDate: rawDate,
                        watched: node.watched || false
                    });
                }
            }

            for (let key in node) {
                if (key !== 'thumbnails' && key !== 'formats' && key !== 'subtitles' && key !== 'automatic_captions' && key !== 'url' && typeof node[key] === 'object') {
                    stack.push(node[key]);
                }
            }
        }
    }
    return items;
}

function handleAddBookmark(bookmark) {
    if (!currentFilePath && isTauri) {
        systemLog('error', 'Получена закладка из расширения, но БД не выбрана! Закладка проигнорирована.');
        return;
    }
    
    let inbox = findItemById(db, 'inbox');
    if (!inbox) {
        inbox = { id: 'inbox', type: 'folder', title: '📥 Входящие', children:[] };
        db.push(inbox);
    }
    if (!inbox.children) inbox.children =[];
    
    // Проверка на дубликат по URL и перемещение наверх
    const existingIndex = inbox.children.findIndex(b => b.url === bookmark.url);
    if (existingIndex !== -1) {
        // Удаляем старую закладку
        inbox.children.splice(existingIndex, 1);
        systemLog('info', `Закладка уже существует. Перемещена наверх: ${bookmark.title}`);
    }
    
    inbox.children.unshift(bookmark);
    saveData();
    
    systemLog('success', `Получена новая закладка: ${bookmark.title}`);
    
    if (currentFolderId === 'inbox') openFolder('inbox');
    renderFolders();
}

function handleAddPlaylist(title, videos) {
    if (!currentFilePath && isTauri) {
        systemLog('error', 'Получен плейлист, но БД не выбрана!');
        return;
    }
    
    const newFolder = {
        id: 'folder_' + Date.now(),
        type: 'folder',
        title: '📺 ' + title,
        children: videos
    };
    
    db.push(newFolder);
    saveData();
    
    systemLog('success', `Плейлист "${title}" успешно загружен. Добавлено видео: ${videos.length}`);
    showExportStatus('✅ Плейлист загружен!');
    
    renderFolders();
    openFolder(newFolder.id);
}