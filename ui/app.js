'use strict';

const isTauri = !!window.__TAURI__;
const listen = isTauri ? window.__TAURI__.event.listen : null;
const { open, save, ask } = isTauri ? window.__TAURI__.dialog : {};
const { readTextFile, writeTextFile } = isTauri ? window.__TAURI__.fs : {};
const shellOpen = isTauri ? window.__TAURI__.shell.open : null;

let db =[];
let currentFolderId = 'root';
let currentFilePath = localStorage.getItem('bookmarks_file_path') || null;

// Переменные для контекстного меню и буфера обмена
let contextMenuTargetId = null;
let contextMenuTargetType = null; // 'folder', 'bookmark', 'space'
let clipboard = null; // { action: 'cut'|'copy', items: [...] }

// Переменные для выделения
let selectedIds = new Set();
let currentVisibleIds =[];

document.addEventListener('DOMContentLoaded', async () => {
    setupEventListeners();
    initLazyLoading();
    await loadData();
    
    if (isTauri) {
        listen('new-bookmark', (event) => {
            const bookmark = JSON.parse(event.payload);
            handleAddBookmark(bookmark);
        });
    }
});

// --- КАСТОМНЫЙ PROMPT ---
function customPrompt(title, defaultValue = '') {
    return new Promise(resolve => {
        const modal = document.getElementById('prompt-modal');
        const input = document.getElementById('prompt-input');
        const titleEl = document.getElementById('prompt-title');
        
        titleEl.textContent = title;
        input.value = defaultValue;
        modal.classList.remove('hidden');
        input.focus();
        
        const cleanup = () => {
            modal.classList.add('hidden');
            document.getElementById('prompt-ok').onclick = null;
            document.getElementById('prompt-cancel').onclick = null;
            input.onkeydown = null;
        };
        
        document.getElementById('prompt-ok').onclick = () => {
            cleanup();
            resolve(input.value);
        };
        
        document.getElementById('prompt-cancel').onclick = () => {
            cleanup();
            resolve(null);
        };
        
        input.onkeydown = (e) => {
            if (e.key === 'Enter') { cleanup(); resolve(input.value); }
            if (e.key === 'Escape') { cleanup(); resolve(null); }
        };
    });
}

// --- СИСТЕМА ЛОГИРОВАНИЯ ---
function systemLog(level, msg) {
    try {
        let logs = JSON.parse(localStorage.getItem('app_logs') || '[]');
        logs.push({ time: new Date().toLocaleTimeString(), level, msg });
        if (logs.length > 200) logs = logs.slice(-200);
        localStorage.setItem('app_logs', JSON.stringify(logs));
        
        if (!document.getElementById('log-content').classList.contains('hidden')) {
            renderLogs();
        }
    } catch (e) {}
}

function renderLogs() {
    const terminal = document.getElementById('log-terminal');
    const logs = JSON.parse(localStorage.getItem('app_logs') || '[]');
    terminal.innerHTML = logs.map(log => {
        let colorClass = '';
        if (log.level === 'error') colorClass = 'log-error';
        if (log.level === 'warn') colorClass = 'log-warn';
        if (log.level === 'success') colorClass = 'log-success';
        return `<div class="log-entry ${colorClass}">
            <span class="log-time">[${log.time}]</span>
            <span class="log-level">[${log.level.toUpperCase()}]</span>
            <span>${log.msg}</span>
        </div>`;
    }).join('');
    terminal.scrollTop = terminal.scrollHeight;
}

// --- ИНИЦИАЛИЗАЦИЯ И ЗАГРУЗКА ---
async function loadData() {
    systemLog('info', 'Запуск приложения. Проверка базы данных...');
    
    if (isTauri) {
        if (currentFilePath) {
            try {
                const text = await readTextFile(currentFilePath);
                db = JSON.parse(text);
                systemLog('success', `БД успешно загружена: ${currentFilePath}`);
                showMainUI();
                return;
            } catch (e) {
                systemLog('error', `Не удалось прочитать файл БД: ${e.message || e}`);
                currentFilePath = null;
                localStorage.removeItem('bookmarks_file_path');
            }
        }
    } else {
        const local = localStorage.getItem('bookmarks_db');
        if (local) {
            db = JSON.parse(local);
            showMainUI();
            return;
        }
    }
    
    showWelcomeScreen();
}

function showMainUI() {
    document.getElementById('welcome-screen').classList.add('hidden');
    document.getElementById('log-content').classList.add('hidden');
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
    document.getElementById('welcome-screen').classList.remove('hidden');
    document.getElementById('sidebar').classList.add('hidden');
    document.getElementById('main-content').classList.add('hidden');
    document.getElementById('log-content').classList.add('hidden');
    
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

function showExportStatus(msg) {
    const el = document.getElementById('export-status');
    el.textContent = msg;
    el.classList.remove('hidden');
    setTimeout(() => el.classList.add('hidden'), 2000);
}

// --- ОБРАБОТЧИКИ СОБЫТИЙ ---
function setupEventListeners() {
    document.getElementById('btn-welcome-open').addEventListener('click', async () => {
        if (!isTauri) return alert('Доступно только в Tauri');
        try {
            const selected = await open({ filters:[{ name: 'JSON', extensions: ['json'] }] });
            if (selected) {
                currentFilePath = selected;
                localStorage.setItem('bookmarks_file_path', currentFilePath);
                await loadData();
            }
        } catch (e) {
            systemLog('error', `Ошибка выбора файла: ${e.message || e}`);
        }
    });

    document.getElementById('btn-welcome-create').addEventListener('click', async () => {
        if (!isTauri) return alert('Доступно только в Tauri');
        try {
            const selected = await save({ filters:[{ name: 'JSON', extensions: ['json'] }] });
            if (selected) {
                currentFilePath = selected;
                localStorage.setItem('bookmarks_file_path', currentFilePath);
                db =[
                    { id: 'root', type: 'folder', title: 'Главная', children: [] },
                    { id: 'inbox', type: 'folder', title: '📥 Входящие', children:[] }
                ];
                await saveData();
                showMainUI();
            }
        } catch (e) {
            systemLog('error', `Ошибка создания файла: ${e.message || e}`);
        }
    });
    
    document.getElementById('btn-welcome-cancel').addEventListener('click', showMainUI);
    
    document.getElementById('gear-btn').addEventListener('click', () => {
        document.getElementById('main-content').classList.add('hidden');
        document.getElementById('welcome-screen').classList.add('hidden');
        document.getElementById('sidebar').classList.add('hidden');
        document.getElementById('log-content').classList.remove('hidden');
        renderLogs();
    });
    
    document.getElementById('btn-close-logs').addEventListener('click', () => {
        document.getElementById('log-content').classList.add('hidden');
        if (currentFilePath) {
            showMainUI();
        } else {
            showWelcomeScreen();
        }
    });
    
    document.getElementById('btn-clear-logs').addEventListener('click', () => {
        localStorage.removeItem('app_logs');
        renderLogs();
    });
    
    document.getElementById('btn-copy-logs').addEventListener('click', () => {
        const text = document.getElementById('log-terminal').innerText;
        navigator.clipboard.writeText(text);
        alert('Логи скопированы!');
    });

    document.getElementById('btn-change-db').addEventListener('click', showWelcomeScreen);
    document.getElementById('btn-import-json').addEventListener('click', importJson);
    document.getElementById('btn-new-folder').addEventListener('click', () => createNewFolder(currentFolderId));
    
    document.getElementById('search-input').addEventListener('input', () => {
        const folder = findItemById(db, currentFolderId);
        if (folder) renderChildren(folder.children ||[]);
    });
    
    // Кнопка "Выделить все"
    document.getElementById('btn-select-all').addEventListener('click', () => {
        if (currentVisibleIds.length === 0) return;
        const allSelected = currentVisibleIds.every(id => selectedIds.has(id));
        
        if (allSelected) {
            currentVisibleIds.forEach(id => selectedIds.delete(id));
        } else {
            currentVisibleIds.forEach(id => selectedIds.add(id));
        }
        
        updateSelectAllButton();
        renderChildren(findItemById(db, currentFolderId).children ||[]);
    });
    
    document.getElementById('bookmarks-grid').addEventListener('click', handleGridClick);

    // --- КОНТЕКСТНОЕ МЕНЮ ---
    document.addEventListener('click', () => {
        document.getElementById('custom-context-menu').classList.add('hidden');
    });

    document.getElementById('main-content').addEventListener('contextmenu', (e) => {
        if (e.target.closest('.video-card') || e.target.closest('.compact-card')) return;
        e.preventDefault();
        selectedIds.clear();
        updateSelectAllButton();
        renderChildren(findItemById(db, currentFolderId).children ||[]);
        showContextMenu(e, currentFolderId, 'space');
    });

    document.getElementById('ctx-new-folder').addEventListener('click', () => {
        let target = (contextMenuTargetType === 'folder') ? contextMenuTargetId : currentFolderId;
        createNewFolder(target);
    });
    document.getElementById('ctx-new-bookmark').addEventListener('click', () => {
        let target = (contextMenuTargetType === 'folder') ? contextMenuTargetId : currentFolderId;
        createNewBookmark(target);
    });
    document.getElementById('ctx-rename').addEventListener('click', () => {
        if (contextMenuTargetId) renameItem(contextMenuTargetId);
    });
    document.getElementById('ctx-delete').addEventListener('click', () => {
        if (contextMenuTargetId) deleteAnyItem(contextMenuTargetId);
    });
    document.getElementById('ctx-cut').addEventListener('click', () => {
        if (contextMenuTargetId) {
            let ids = selectedIds.has(contextMenuTargetId) ? Array.from(selectedIds) : [contextMenuTargetId];
            let items = ids.map(id => findItemById(db, id)).filter(Boolean);
            if (items.length > 0) clipboard = { action: 'cut', items: items };
        }
    });
    document.getElementById('ctx-copy').addEventListener('click', () => {
        if (contextMenuTargetId) {
            let ids = selectedIds.has(contextMenuTargetId) ? Array.from(selectedIds) :[contextMenuTargetId];
            let items = ids.map(id => JSON.parse(JSON.stringify(findItemById(db, id)))).filter(Boolean);
            if (items.length > 0) clipboard = { action: 'copy', items: items };
        }
    });
    document.getElementById('ctx-paste').addEventListener('click', () => {
        if (!clipboard || !clipboard.items) return;
        let targetFolderId = (contextMenuTargetType === 'folder') ? contextMenuTargetId : currentFolderId;
        
        if (clipboard.action === 'cut') {
            clipboard.items.forEach(item => moveItemToFolderSilent(item.id, targetFolderId));
            clipboard = null;
        } else if (clipboard.action === 'copy') {
            let targetFolder = findItemById(db, targetFolderId);
            if (!targetFolder.children) targetFolder.children =[];
            clipboard.items.forEach(item => {
                let newItem = regenerateIds(JSON.parse(JSON.stringify(item)));
                targetFolder.children.unshift(newItem);
            });
        }
        
        saveData();
        renderFolders();
        openFolder(currentFolderId);
    });

    // --- ЗОНА УДАЛЕНИЯ (TRASH ZONE) ---
    const trashZone = document.getElementById('trash-zone');
    trashZone.addEventListener('dragenter', e => {
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
        trashZone.classList.add('drag-over');
    });
    trashZone.addEventListener('dragover', e => {
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
    });
    trashZone.addEventListener('dragleave', () => {
        trashZone.classList.remove('drag-over');
    });
    trashZone.addEventListener('drop', async e => {
        e.preventDefault();
        trashZone.classList.remove('drag-over');
        document.body.classList.remove('is-dragging');
        
        try {
            let data = e.dataTransfer.getData('text/plain');
            if (data.startsWith('[')) {
                let ids = JSON.parse(data);
                if (ids.length > 0) await deleteAnyItem(ids[0]); // deleteAnyItem обработает все выделенные
            } else if (data) {
                await deleteAnyItem(data);
            }
        } catch(err) {
            const id = e.dataTransfer.getData('text');
            if (id) await deleteAnyItem(id);
        }
    });
}

function updateSelectAllButton() {
    const btn = document.getElementById('btn-select-all');
    if (currentVisibleIds.length === 0) {
        btn.classList.add('hidden');
        return;
    }
    btn.classList.remove('hidden');
    const allSelected = currentVisibleIds.length > 0 && currentVisibleIds.every(id => selectedIds.has(id));
    btn.innerText = allSelected ? '☐ Снять выделение' : '☑ Выделить все';
}

function showContextMenu(e, targetId, targetType) {
    contextMenuTargetId = targetId;
    contextMenuTargetType = targetType;

    const menu = document.getElementById('custom-context-menu');
    menu.style.left = e.pageX + 'px';
    menu.style.top = e.pageY + 'px';
    menu.classList.remove('hidden');

    const isSystem = (targetId === 'root' || targetId === 'inbox');
    const isSpace = (targetType === 'space');
    const isFolder = (targetType === 'folder');

    // Видимость пунктов
    document.getElementById('ctx-new-folder').style.display = (isFolder || isSpace) ? 'block' : 'none';
    document.getElementById('ctx-new-bookmark').style.display = (isFolder || isSpace) ? 'block' : 'none';
    
    document.getElementById('ctx-rename').style.display = (!isSpace && !isSystem) ? 'block' : 'none';
    document.getElementById('ctx-delete').style.display = (!isSpace && !isSystem) ? 'block' : 'none';
    
    document.getElementById('ctx-cut').style.display = (!isSpace && !isSystem) ? 'block' : 'none';
    document.getElementById('ctx-copy').style.display = (!isSpace && !isSystem) ? 'block' : 'none';
    
    document.getElementById('ctx-paste').style.display = ((isFolder || isSpace) && clipboard) ? 'block' : 'none';

    // Разделители
    document.getElementById('ctx-sep-1').style.display = (isFolder || isSpace) ? 'block' : 'none';
    document.getElementById('ctx-sep-2').style.display = (!isSpace && !isSystem) ? 'block' : 'none';
}

function regenerateIds(node) {
    node.id = (node.type === 'folder' ? 'folder_' : 'bm_') + Date.now() + '_' + Math.random().toString(36).substr(2, 5);
    if (node.children) {
        node.children.forEach(regenerateIds);
    }
    return node;
}

// --- ИМПОРТ И WS ---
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
    inbox.children.unshift(bookmark);
    saveData();
    
    systemLog('success', `Получена новая закладка: ${bookmark.title}`);
    
    if (currentFolderId === 'inbox') openFolder('inbox');
    renderFolders();
}

// --- ЛОГИКА ПАПОК И РЕНДЕРИНГА ---
function findItemById(nodes, id) {
    for (let node of nodes) {
        if (node.id === id) return node;
        if (node.children) {
            let found = findItemById(node.children, id);
            if (found) return found;
        }
    }
    return null;
}

function findParentFolder(nodes, itemId) {
    for (let node of nodes) {
        if (node.children && node.children.some(c => c.id === itemId)) return node;
        if (node.children) {
            let found = findParentFolder(node.children, itemId);
            if (found) return found;
        }
    }
    return null;
}

function renderFolders() {
    const container = document.getElementById('folder-list');
    container.innerHTML = '';
    
    function renderNode(node, parentEl, level) {
        if (node.type === 'folder') {
            const div = document.createElement('div');
            div.className = 'folder ' + (node.id === currentFolderId ? 'active' : '');
            div.style.paddingLeft = `${level * 15 + 10}px`;
            
            div.draggable = true;
            div.addEventListener('dragstart', e => {
                e.dataTransfer.effectAllowed = 'move';
                e.dataTransfer.setData('text/plain', node.id);
                e.dataTransfer.setData('text', node.id); // Для совместимости
                document.body.classList.add('is-dragging');
            });
            div.addEventListener('dragend', () => {
                document.body.classList.remove('is-dragging');
            });

            div.addEventListener('dragenter', e => {
                e.preventDefault();
                e.dataTransfer.dropEffect = 'move';
                div.classList.add('drag-over');
            });
            div.addEventListener('dragover', e => {
                e.preventDefault();
                e.dataTransfer.dropEffect = 'move';
            });
            div.addEventListener('dragleave', () => div.classList.remove('drag-over'));
            div.addEventListener('drop', e => {
                e.preventDefault();
                e.stopPropagation();
                div.classList.remove('drag-over');
                document.body.classList.remove('is-dragging');
                
                try {
                    let data = e.dataTransfer.getData('text/plain');
                    if (data.startsWith('[')) {
                        let ids = JSON.parse(data);
                        ids.forEach(id => moveItemToFolderSilent(id, node.id));
                        saveData();
                        renderFolders();
                        openFolder(currentFolderId);
                    } else {
                        moveItemToFolder(data, node.id);
                    }
                } catch(err) {
                    let data = e.dataTransfer.getData('text');
                    if (data) moveItemToFolder(data, node.id);
                }
            });
            
            div.addEventListener('contextmenu', e => {
                e.preventDefault();
                e.stopPropagation();
                showContextMenu(e, node.id, 'folder');
            });

            div.innerHTML = `<span>📁</span> <span style="flex:1; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${node.title}</span>`;
            div.addEventListener('click', (e) => {
                e.stopPropagation();
                openFolder(node.id);
            });
            parentEl.appendChild(div);
            
            if (node.children) {
                node.children.forEach(child => renderNode(child, parentEl, level + 1));
            }
        }
    }
    
    db.forEach(node => renderNode(node, container, 0));
}

function moveItemToFolderSilent(itemId, targetFolderId) {
    if (itemId === targetFolderId) return;
    if (itemId === 'root' || itemId === 'inbox') return;
    
    let parent = findParentFolder(db, itemId);
    if (!parent) return;
    
    let itemIndex = parent.children.findIndex(c => c.id === itemId);
    let item = parent.children[itemIndex];
    
    if (item.type === 'folder') {
        let isDescendant = false;
        function checkDescendant(node) {
            if (node.id === targetFolderId) isDescendant = true;
            if (node.children) node.children.forEach(checkDescendant);
        }
        checkDescendant(item);
        if (isDescendant) return;
    }
    
    parent.children.splice(itemIndex, 1);
    let targetFolder = findItemById(db, targetFolderId);
    if (targetFolder) {
        if (!targetFolder.children) targetFolder.children =[];
        targetFolder.children.unshift(item);
    }
}

function moveItemToFolder(itemId, targetFolderId) {
    if (itemId === targetFolderId) return;
    if (itemId === 'root' || itemId === 'inbox') {
        alert('Нельзя перемещать системные папки.');
        return;
    }
    
    moveItemToFolderSilent(itemId, targetFolderId);
    saveData();
    renderFolders();
    openFolder(currentFolderId);
}

function openFolder(folderId) {
    currentFolderId = folderId;
    selectedIds.clear(); // Сброс выделения при смене папки
    renderFolders();
    
    const folder = findItemById(db, folderId);
    if (!folder) return;
    
    document.getElementById('current-folder-name').innerText = folder.title;
    renderChildren(folder.children ||[]);
}

function renderChildren(items) {
    const grid = document.getElementById('bookmarks-grid');
    grid.innerHTML = '';
    
    const query = document.getElementById('search-input').value.toLowerCase().trim();
    let filtered = items;
    
    if (query) {
        filtered = items.filter(item => {
            if (item.type === 'folder') return item.title.toLowerCase().includes(query);
            return item.title.toLowerCase().includes(query) || (item.channel && item.channel.toLowerCase().includes(query));
        });
    }
    
    currentVisibleIds = filtered.map(i => i.id);
    updateSelectAllButton();
    
    let videoCount = items.filter(i => i.type === 'youtube').length;
    let totalCount = items.length;
    
    const statsEl = document.getElementById('search-stats');
    if (query) {
        statsEl.innerText = `Всего: ${totalCount} | Видео: ${videoCount} | Найдено: ${filtered.length}`;
    } else {
        statsEl.innerText = `Всего: ${totalCount} | Видео: ${videoCount}`;
    }
    
    if (filtered.length === 0) {
        grid.innerHTML = '<p style="color: #888;">Ничего не найдено.</p>';
        return;
    }
    
    const fragment = document.createDocumentFragment();
    
    filtered.forEach(item => {
        let card;
        const isSelected = selectedIds.has(item.id);
        
        if (item.type === 'folder') {
            card = document.createElement('div');
            card.className = 'compact-card folder-card ' + (isSelected ? 'selected' : '');
            card.draggable = true;
            
            card.addEventListener('dragstart', e => {
                if (!selectedIds.has(item.id)) {
                    selectedIds.clear();
                    selectedIds.add(item.id);
                    renderChildren(findItemById(db, currentFolderId).children ||[]);
                }
                e.dataTransfer.effectAllowed = 'move';
                e.dataTransfer.setData('text/plain', JSON.stringify(Array.from(selectedIds)));
                document.body.classList.add('is-dragging');
            });
            card.addEventListener('dragend', () => {
                document.body.classList.remove('is-dragging');
            });
            
            card.addEventListener('dragenter', e => { e.preventDefault(); card.classList.add('drag-over'); });
            card.addEventListener('dragover', e => { e.preventDefault(); e.dataTransfer.dropEffect = 'move'; });
            card.addEventListener('dragleave', () => card.classList.remove('drag-over'));
            card.addEventListener('drop', e => {
                e.preventDefault();
                e.stopPropagation();
                card.classList.remove('drag-over');
                document.body.classList.remove('is-dragging');
                
                try {
                    let data = e.dataTransfer.getData('text/plain');
                    if (data.startsWith('[')) {
                        let ids = JSON.parse(data);
                        ids.forEach(id => moveItemToFolderSilent(id, item.id));
                        saveData();
                        renderFolders();
                        openFolder(currentFolderId);
                    } else {
                        moveItemToFolder(data, item.id);
                    }
                } catch(err) {
                    let data = e.dataTransfer.getData('text');
                    if (data) moveItemToFolder(data, item.id);
                }
            });

            card.addEventListener('contextmenu', e => {
                e.preventDefault();
                e.stopPropagation();
                if (!selectedIds.has(item.id)) {
                    selectedIds.clear();
                    selectedIds.add(item.id);
                    renderChildren(findItemById(db, currentFolderId).children || []);
                }
                showContextMenu(e, item.id, 'folder');
            });
            
            card.innerHTML = `
                <input type="checkbox" class="item-checkbox action-select" data-id="${item.id}" ${isSelected ? 'checked' : ''}>
                <div class="compact-icon action-open" data-id="${item.id}">📁</div>
                <div class="compact-title action-open" data-id="${item.id}">${item.title}</div>
                <div class="card-actions">
                    <button class="icon-btn action-edit" data-id="${item.id}">✏️</button>
                    <button class="icon-btn action-delete" data-id="${item.id}">🗑️</button>
                </div>
            `;
        } else {
            card = createBookmarkCard(item);
        }
        fragment.appendChild(card);
    });
    
    grid.appendChild(fragment);
    observeImages(grid);
}

function createBookmarkCard(item) {
    const card = document.createElement('div');
    const isSelected = selectedIds.has(item.id);
    
    card.draggable = true; 
    card.addEventListener('dragstart', e => {
        if (!selectedIds.has(item.id)) {
            selectedIds.clear();
            selectedIds.add(item.id);
            renderChildren(findItemById(db, currentFolderId).children ||[]);
        }
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', JSON.stringify(Array.from(selectedIds)));
        document.body.classList.add('is-dragging');
    });
    card.addEventListener('dragend', () => {
        document.body.classList.remove('is-dragging');
    });
    
    card.addEventListener('contextmenu', e => {
        e.preventDefault();
        e.stopPropagation();
        if (!selectedIds.has(item.id)) {
            selectedIds.clear();
            selectedIds.add(item.id);
            renderChildren(findItemById(db, currentFolderId).children ||[]);
        }
        showContextMenu(e, item.id, 'bookmark');
    });

    if (item.type === 'youtube') {
        card.className = 'video-card ' + (item.watched ? 'watched ' : '') + (isSelected ? 'selected' : '');
        let videoId = extractYouTubeId(item.url);
        let channelName = item.channel || "YouTube Channel";
        
        let dateDisplay = item.uploadDate 
            ? `<div class="video-date">📅 ${item.uploadDate}</div>`
            : `<div class="video-date no-date">📅 нет даты</div>`;
            
        card.innerHTML = `
            <input type="checkbox" class="item-checkbox action-select" data-id="${item.id}" ${isSelected ? 'checked' : ''}>
            <div class="video-thumb action-open" data-id="${item.id}" data-url="${item.url}">
                <img data-src="https://img.youtube.com/vi/${videoId}/mqdefault.jpg" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7" alt="thumb">
                ${item.watched ? '<div class="watched-badge">ПРОСМОТРЕНО</div>' : ''}
            </div>
            <div class="video-info">
                <div class="video-title action-open" data-id="${item.id}" data-url="${item.url}">${item.title}</div>
                <div class="video-channel">${channelName}</div>
                ${dateDisplay}
                <div class="card-actions">
                    <button class="icon-btn action-toggle" data-id="${item.id}">✔️</button>
                    <button class="icon-btn action-edit" data-id="${item.id}">✏️</button>
                    <button class="icon-btn action-delete" data-id="${item.id}">🗑️</button>
                </div>
            </div>`;
    } else {
        card.className = 'compact-card ' + (isSelected ? 'selected' : '');
        card.innerHTML = `
            <input type="checkbox" class="item-checkbox action-select" data-id="${item.id}" ${isSelected ? 'checked' : ''}>
            <div class="compact-icon action-open" data-id="${item.id}" data-url="${item.url}">🔗</div>
            <div class="compact-title action-open" data-id="${item.id}" data-url="${item.url}">${item.title}</div>
            <div class="card-actions">
                <button class="icon-btn action-edit" data-id="${item.id}">✏️</button>
                <button class="icon-btn action-delete" data-id="${item.id}">🗑️</button>
            </div>`;
    }
    return card;
}

function extractYouTubeId(url) {
    try {
        let urlObj = new URL(url);
        if (urlObj.hostname.includes('youtu.be')) return urlObj.pathname.slice(1).split('?')[0];
        if (urlObj.pathname.includes('/shorts/')) return urlObj.pathname.split('/shorts/')[1].split('?')[0];
        if (urlObj.pathname.includes('/live/')) return urlObj.pathname.split('/live/')[1].split('?')[0];
        return urlObj.searchParams.get('v') || '';
    } catch(e) { return ''; }
}

function handleGridClick(e) {
    const target = e.target.closest('[data-id]');
    if (!target) return;

    const id = target.dataset.id;
    const url = target.dataset.url;

    if (target.classList.contains('action-select')) {
        if (target.checked) selectedIds.add(id);
        else selectedIds.delete(id);
        
        const card = target.closest('.video-card, .compact-card');
        if (card) card.classList.toggle('selected', target.checked);
        
        updateSelectAllButton();
        return;
    }

    if (target.classList.contains('action-open')) {
        const item = findItemById(db, id);
        if (item && item.type === 'folder') {
            openFolder(id);
        } else {
            handleOpenLink(id, url);
        }
    }
    else if (target.classList.contains('action-toggle')) toggleWatched(id);
    else if (target.classList.contains('action-edit')) renameItem(id);
    else if (target.classList.contains('action-delete')) deleteAnyItem(id);
}

function handleOpenLink(itemId, url) {
    if (shellOpen) shellOpen(url);
    else window.open(url, '_blank');
    
    const item = findItemById(db, itemId);
    if (item && item.type === 'youtube' && !item.watched) {
        item.watched = true;
        saveData();
        openFolder(currentFolderId);
    }
}

function toggleWatched(itemId) {
    const item = findItemById(db, itemId);
    if (item) {
        item.watched = !item.watched;
        saveData();
        openFolder(currentFolderId);
    }
}

async function renameItem(itemId) {
    const item = findItemById(db, itemId);
    if (item) {
        const newTitle = await customPrompt('Введите новое название:', item.title);
        if (newTitle) {
            item.title = newTitle;
            saveData();
            openFolder(currentFolderId);
        }
    }
}

async function createNewFolder(parentId) {
    const title = await customPrompt('Введите название папки:');
    if (!title) return;
    
    const parent = findItemById(db, parentId);
    if (!parent) return;
    
    if (!parent.children) parent.children =[];
    parent.children.unshift({ id: 'folder_' + Date.now(), type: 'folder', title: title, children:[] });
    
    saveData();
    renderFolders();
    openFolder(currentFolderId);
}

async function createNewBookmark(parentId) {
    let url = await customPrompt('Введите ссылку (URL):');
    if(!url) return;
    let title = await customPrompt('Введите название:');
    if(!title) title = url;

    const folder = findItemById(db, parentId);
    if (!folder) return;
    
    if (!folder.children) folder.children =[];
    folder.children.unshift({
        id: 'bm_' + Date.now(),
        type: (url.includes('youtube.com') || url.includes('youtu.be')) ? 'youtube' : 'page',
        url: url,
        title: title,
        watched: false
    });
    saveData();
    openFolder(currentFolderId);
}

async function deleteAnyItem(id) {
    let idsToDelete = selectedIds.has(id) ? Array.from(selectedIds) : [id];
    idsToDelete = idsToDelete.filter(i => i !== 'root' && i !== 'inbox');
    
    if (idsToDelete.length === 0) return;

    let confirmed = false;
    let msg = idsToDelete.length > 1 ? `Удалить ${idsToDelete.length} элементов?` : 'Удалить этот элемент?';
    
    if (isTauri && ask) {
        confirmed = await ask(msg, { title: 'Подтверждение', type: 'warning' });
    } else {
        confirmed = confirm(msg);
    }

    if (confirmed) {
        idsToDelete.forEach(targetId => {
            const parent = findParentFolder(db, targetId);
            if (parent) {
                parent.children = parent.children.filter(i => i.id !== targetId);
            } else {
                const rootIndex = db.findIndex(f => f.id === targetId);
                if (rootIndex !== -1) {
                    db.splice(rootIndex, 1);
                }
            }
        });
        
        saveData();
        selectedIds.clear();
        
        if (idsToDelete.includes(currentFolderId)) {
            openFolder('root');
        } else {
            openFolder(currentFolderId);
        }
    }
}

let imageObserver = null;
function initLazyLoading() {
    if ('IntersectionObserver' in window) {
        imageObserver = new IntersectionObserver((entries, observer) => {
            entries.forEach(entry => {
                if (entry.isIntersecting) {
                    const img = entry.target;
                    const src = img.dataset.src;
                    if (src) {
                        img.onerror = () => {
                            systemLog('warn', `Не удалось загрузить превью для видео: ${src}`);
                            img.src = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
                        };
                        img.src = src;
                        img.classList.add('loaded');
                        observer.unobserve(img);
                    }
                }
            });
        }, { rootMargin: '200px', threshold: 0.1 });
    }
}

function observeImages(container) {
    if (imageObserver) {
        const images = container.querySelectorAll('img[data-src]');
        images.forEach(img => imageObserver.observe(img));
    }
}