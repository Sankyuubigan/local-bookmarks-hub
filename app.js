let db =[];
let currentFolderId = 'root';

// --- СИСТЕМА ЛОГИРОВАНИЯ ---
function systemLog(level, msg) {
    chrome.storage.local.get({ app_logs:[] }, (data) => {
        let logs = data.app_logs;
        logs.push({ time: new Date().toLocaleTimeString(), source: 'UI', level: level, msg: msg });
        if (logs.length > 300) logs.shift();
        chrome.storage.local.set({ app_logs: logs });
        if (!document.getElementById('log-content').classList.contains('hidden')) renderLogs();
    });
}

window.addEventListener('error', (e) => systemLog('error', `${e.message} в ${e.filename}:${e.lineno}`));
window.addEventListener('unhandledrejection', (e) => systemLog('error', `Необработанный Promise: ${e.reason}`));

// --- ИНИЦИАЛИЗАЦИЯ ---
document.addEventListener('DOMContentLoaded', () => {
    systemLog('info', 'UI загружен');
    loadData();
    setupEventListeners();
});

function setupEventListeners() {
    document.getElementById('btn-import-yt').addEventListener('click', () => document.getElementById('input-import-yt').click());
    document.getElementById('input-import-yt').addEventListener('change', importYouTube);

    document.getElementById('btn-import-chrome').addEventListener('click', () => document.getElementById('input-import-chrome').click());
    document.getElementById('input-import-chrome').addEventListener('change', importChrome);

    document.getElementById('btn-backup').addEventListener('click', backupToGithub);
    document.getElementById('btn-new-folder').addEventListener('click', createNewFolder);
    document.getElementById('btn-delete-folder').addEventListener('click', deleteCurrentFolder);

    // Логи
    document.getElementById('btn-show-logs').addEventListener('click', toggleLogsView);
    document.getElementById('btn-clear-logs').addEventListener('click', clearLogs);
    document.getElementById('btn-copy-logs').addEventListener('click', copyLogs);

    document.getElementById('bookmarks-grid').addEventListener('click', handleGridClick);

    // Глобальный безопасный обработчик ошибок загрузки превью Ютуба (замена запрещенного onerror)
    document.getElementById('bookmarks-grid').addEventListener('error', (e) => {
        if (e.target.tagName && e.target.tagName.toLowerCase() === 'img') {
            const currentSrc = e.target.src;
            if (currentSrc.includes('mqdefault.jpg')) {
                e.target.src = currentSrc.replace('mqdefault.jpg', 'hqdefault.jpg');
            }
        }
    }, true); // true обязательно для перехвата error на фазе погружения

    // Кастомное меню
    document.addEventListener('contextmenu', (e) => {
        e.preventDefault(); 
        const menu = document.getElementById('custom-context-menu');
        menu.style.left = e.pageX + 'px';
        menu.style.top = e.pageY + 'px';
        menu.classList.remove('hidden');
    });

    document.addEventListener('click', () => {
        document.getElementById('custom-context-menu').classList.add('hidden');
    });

    document.getElementById('ctx-new-folder').addEventListener('click', createNewFolder);
    document.getElementById('ctx-new-bookmark').addEventListener('click', createNewBookmark);
}

function loadData() {
    chrome.storage.local.get({ bookmarks:[] }, (data) => {
        db = data.bookmarks;
        if (db.length === 0) {
            db =[{ id: 'root', type: 'folder', title: 'Главная', children: [] }];
            saveData();
        }
        renderFolders();
        openFolder('root');
    });
}

function saveData() {
    chrome.storage.local.set({ bookmarks: db }, () => {
        systemLog('info', 'База данных сохранена');
    });
}

// --- ОТРИСОВКА ЛОГОВ ---
function toggleLogsView() {
    const mainContent = document.getElementById('main-content');
    const logContent = document.getElementById('log-content');
    const btnLogs = document.getElementById('btn-show-logs');

    if (logContent.classList.contains('hidden')) {
        mainContent.classList.add('hidden');
        logContent.classList.remove('hidden');
        btnLogs.innerText = "⬅️ Вернуться к закладкам";
        renderLogs();
        systemLog('info', 'Открыта панель логов');
    } else {
        logContent.classList.add('hidden');
        mainContent.classList.remove('hidden');
        btnLogs.innerText = "🛠️ Логи системы";
    }
}

function renderLogs() {
    chrome.storage.local.get({ app_logs:[] }, (data) => {
        const terminal = document.getElementById('log-terminal');
        terminal.innerHTML = '';
        data.app_logs.forEach(log => {
            let colorClass = '';
            if (log.level === 'error') colorClass = 'log-error';
            if (log.level === 'warn') colorClass = 'log-warn';

            terminal.innerHTML += `
                <div class="log-entry ${colorClass}">
                    <span class="log-time">[${log.time}]</span>
                    <span class="log-source">[${log.source}]</span>
                    <span>${log.msg}</span>
                </div>
            `;
        });
        terminal.scrollTop = terminal.scrollHeight;
    });
}

function clearLogs() {
    chrome.storage.local.set({ app_logs:[] }, () => {
        renderLogs();
        systemLog('info', 'Логи очищены');
    });
}

function copyLogs() {
    const terminal = document.getElementById('log-terminal');
    const text = terminal.innerText;
    if (!text) return;
    navigator.clipboard.writeText(text).then(() => {
        systemLog('info', 'Логи скопированы в буфер обмена');
        alert('Логи успешно скопированы!');
    }).catch(err => {
        systemLog('error', 'Ошибка копирования логов: ' + err);
    });
}

// --- РЕНДЕР ПАПОК И ЗАКЛАДОК ---
function renderFolders() {
    const list = document.getElementById('folder-list');
    list.innerHTML = '';

    db.filter(item => item.type === 'folder').forEach(folder => {
        const div = document.createElement('div');
        div.className = `folder ${folder.id === currentFolderId ? 'active' : ''}`;
        div.innerHTML = `<span>📁</span> <span style="flex:1; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${folder.title}</span>`;
        
        div.addEventListener('click', () => {
            if (!document.getElementById('log-content').classList.contains('hidden')) {
                toggleLogsView();
            }
            openFolder(folder.id);
        });
        
        div.addEventListener('dragover', (e) => { 
            e.preventDefault(); 
            if(folder.id !== currentFolderId) div.classList.add('drag-over'); 
        });
        div.addEventListener('dragleave', () => div.classList.remove('drag-over'));
        div.addEventListener('drop', (e) => {
            e.preventDefault();
            div.classList.remove('drag-over');
            const itemId = e.dataTransfer.getData('text/plain');
            moveItemToFolder(itemId, folder.id);
        });

        list.appendChild(div);
    });
}

function openFolder(folderId) {
    currentFolderId = folderId;
    renderFolders();

    const folder = db.find(f => f.id === folderId);
    document.getElementById('current-folder-name').innerText = folder.title;

    const delBtn = document.getElementById('btn-delete-folder');
    if(folderId === 'root' || folderId === 'inbox') delBtn.classList.add('hidden');
    else delBtn.classList.remove('hidden');

    const grid = document.getElementById('bookmarks-grid');
    grid.innerHTML = '';

    if (!folder.children || folder.children.length === 0) {
        grid.innerHTML = '<p style="color: #888;">В этой папке пока ничего нет.</p>';
        return;
    }

    folder.children.forEach(item => {
        const card = document.createElement('div');
        card.draggable = true; 
        card.addEventListener('dragstart', (e) => e.dataTransfer.setData('text/plain', item.id));

        if (item.type === 'youtube') {
            card.className = `video-card ${item.watched ? 'watched' : ''}`;
            let videoId = extractYouTubeId(item.url);
            let channelName = item.channel || "YouTube Channel";
            
            // Отображение даты загрузки
            let dateDisplay = '';
            let dateClass = 'video-date';
            if (item.uploadDate) {
                // Форматируем дату для отображения
                let displayDate = item.uploadDate;
                // Если дата в формате ISO (2025-01-15T12:00:00Z), преобразуем в читаемый вид
                if (item.uploadDate.includes('T')) {
                    try {
                        const dateObj = new Date(item.uploadDate);
                        if (!isNaN(dateObj)) {
                            displayDate = dateObj.toLocaleDateString('ru-RU', { 
                                day: 'numeric', 
                                month: 'numeric', 
                                year: 'numeric' 
                            });
                        }
                    } catch (e) {
        systemLog('error', `Ошибка парсинга даты для [${item.title}]: ${e.message}`);
        // Оставляем как есть
    }
                }
                systemLog('info', `Видео [${item.title.substring(0,30)}...] - дата загрузки: ${displayDate}`);
                dateDisplay = `<div class="video-date" title="Дата загрузки: ${item.uploadDate}">📅 ${displayDate}</div>`;
            } else {
                systemLog('info', `Видео [${item.title.substring(0,30)}...] - дата недоступна`);
                dateDisplay = `<div class="video-date no-date" title="Дата загрузки недоступна">📅 нет даты</div>`;
                dateClass = 'video-date no-date';
            }
            
            // Заметьте: onerror удален для соблюдения CSP
            card.innerHTML = `
                <div class="video-thumb action-open" data-id="${item.id}" data-url="${item.url}">
                    <img src="https://img.youtube.com/vi/${videoId}/mqdefault.jpg">
                    ${item.watched ? '<div class="watched-badge">ПРОСМОТР��НО</div>' : ''}
                </div>
                <div class="video-info">
                    <div class="video-title action-open" data-id="${item.id}" data-url="${item.url}" style="cursor:pointer;" title="${item.title}">${item.title}</div>
                    <div class="video-channel">${channelName}</div>
                    ${dateDisplay}
                    <div class="card-actions">
                        <button class="icon-btn action-toggle" data-id="${item.id}" title="Отметить просмотренным">✔️</button>
                        <button class="icon-btn action-edit" data-id="${item.id}" title="Редактировать">✏️</button>
                        <button class="icon-btn action-delete" data-id="${item.id}" title="Удалить">🗑️</button>
                    </div>
                </div>
            `;
        } else {
            card.className = `compact-card`;
            let faviconUrl = `chrome-extension://${chrome.runtime.id}/_favicon/?pageUrl=${encodeURIComponent(item.url)}&size=16`;
            
            card.innerHTML = `
                <div class="compact-icon action-open" data-id="${item.id}" data-url="${item.url}">
                    <img src="${faviconUrl}">
                </div>
                <div class="compact-title action-open" data-id="${item.id}" data-url="${item.url}" title="${item.title}">${item.title}</div>
                <div class="card-actions">
                    <button class="icon-btn action-edit" data-id="${item.id}" title="Редактировать">✏️</button>
                    <button class="icon-btn action-delete" data-id="${item.id}" title="Удалить">🗑️</button>
                </div>
            `;
        }
        grid.appendChild(card);
    });
}

// --- ЛОГИКА ДЕЙСТВИЙ С ЗАКЛАДКАМИ ---
function handleGridClick(e) {
    const target = e.target.closest('[data-id]');
    if (!target) return;

    const id = target.dataset.id;
    const url = target.dataset.url;

    if (target.classList.contains('action-open')) handleOpenLink(id, url);
    else if (target.classList.contains('action-toggle')) toggleWatched(id);
    else if (target.classList.contains('action-edit')) renameItem(id);
    else if (target.classList.contains('action-delete')) deleteItem(id);
}

function handleOpenLink(itemId, url) {
    window.open(url, '_blank');
    const folder = db.find(f => f.id === currentFolderId);
    const item = folder.children.find(i => i.id === itemId);
    if (item && item.type === 'youtube' && !item.watched) {
        item.watched = true;
        saveData();
        openFolder(currentFolderId);
    }
}

function toggleWatched(itemId) {
    const folder = db.find(f => f.id === currentFolderId);
    const item = folder.children.find(i => i.id === itemId);
    if (item) {
        item.watched = !item.watched;
        saveData();
        openFolder(currentFolderId);
    }
}

function renameItem(itemId) {
    const folder = db.find(f => f.id === currentFolderId);
    const item = folder.children.find(i => i.id === itemId);
    let newTitle = prompt("Изменить название:", item.title);
    if (newTitle && newTitle.trim() !== "") {
        item.title = newTitle;
        saveData();
        openFolder(currentFolderId);
        systemLog('info', `Закладка переименована: ${newTitle}`);
    }
}

function deleteItem(itemId) {
    if(confirm("Удалить закладку?")) {
        const folder = db.find(f => f.id === currentFolderId);
        folder.children = folder.children.filter(i => i.id !== itemId);
        saveData();
        openFolder(currentFolderId);
        systemLog('info', 'Закладка удалена');
    }
}

function moveItemToFolder(itemId, targetFolderId) {
    if (currentFolderId === targetFolderId) return;
    const currentFolder = db.find(f => f.id === currentFolderId);
    const targetFolder = db.find(f => f.id === targetFolderId);
    const itemIndex = currentFolder.children.findIndex(i => i.id === itemId);
    if (itemIndex > -1) {
        const item = currentFolder.children.splice(itemIndex, 1)[0];
        targetFolder.children.unshift(item);
        saveData();
        openFolder(currentFolderId);
        systemLog('info', `Закладка перемещена в папку: ${targetFolder.title}`);
    }
}

function createNewFolder() {
    let title = prompt("Название новой папки:");
    if (title && title.trim() !== "") {
        db.push({ id: 'folder_' + Date.now(), type: 'folder', title: title, children:[] });
        saveData();
        renderFolders();
        systemLog('info', `Создана папка: ${title}`);
    }
}

function createNewBookmark() {
    let url = prompt("Введите ссылку (URL):");
    if(!url) return;
    let title = prompt("Введите название:");
    if(!title) title = url;

    const folder = db.find(f => f.id === currentFolderId);
    folder.children.unshift({
        id: 'bm_' + Date.now(),
        type: (url.includes('youtube.com') || url.includes('youtu.be')) ? 'youtube' : 'page',
        url: url,
        title: title,
        watched: false
    });
    saveData();
    openFolder(currentFolderId);
    systemLog('info', `Создана ручная закладка: ${title}`);
}

function deleteCurrentFolder() {
    if(confirm("Удалить эту папку и все закладки в ней?")) {
        db = db.filter(f => f.id !== currentFolderId);
        saveData();
        openFolder('root');
        systemLog('info', 'Папка удалена');
    }
}

function extractYouTubeId(url) {
    try {
        let urlObj = new URL(url);
        if(urlObj.hostname.includes('youtu.be')) return urlObj.pathname.slice(1);
        if(urlObj.pathname.includes('/shorts/')) return urlObj.pathname.split('/shorts/')[1];
        return urlObj.searchParams.get('v');
    } catch(e) { return ''; }
}

async function importYouTube(e) {
    try {
        const file = e.target.files[0];
        if (!file) return;
        const text = await file.text();
        const ytData = JSON.parse(text);

        const newFolder = {
            id: 'folder_' + Date.now(),
            type: 'folder',
            title: '📺 Импорт YouTube (' + ytData.length + ')',
            children: ytData.map(v => ({ ...v, watched: false }))
        };
        db.push(newFolder);
        saveData();
        renderFolders();
        openFolder(newFolder.id);
        e.target.value = ''; 
        systemLog('info', `Успешный импорт ${ytData.length} видео из YouTube JSON`);
    } catch (err) {
        systemLog('error', `Ошибка импорта YouTube: ${err.message}`);
    }
}

async function importChrome(e) {
    try {
        const file = e.target.files[0];
        if (!file) return;
        const text = await file.text();
        const parser = new DOMParser();
        const doc = parser.parseFromString(text, 'text/html');
        const links = doc.querySelectorAll('a');

        const newFolder = {
            id: 'folder_' + Date.now(),
            type: 'folder',
            title: '🌐 Импорт Chrome (' + links.length + ')',
            children: Array.from(links).map(a => ({
                id: 'bm_' + Math.random().toString(36).substr(2, 9),
                type: (a.href.includes('youtube.com') || a.href.includes('youtu.be')) ? 'youtube' : 'page',
                title: a.textContent || a.href,
                url: a.href,
                watched: false
            }))
        };
        
        db.push(newFolder);
        saveData();
        renderFolders();
        openFolder(newFolder.id);
        e.target.value = '';
        systemLog('info', `Успешный импорт ${links.length} закладок из Chrome HTML`);
    } catch (err) {
        systemLog('error', `Ошибка импорта Chrome: ${err.message}`);
    }
}

function backupToGithub() {
    systemLog('info', 'Заглушка: Бэкап на GitHub вызван');
    alert("Функция бэкапа вызвана! (Смотри логи)");
}