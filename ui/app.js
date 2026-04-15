'use strict';

const isTauri = !!window.__TAURI__;
const listen = isTauri ? window.__TAURI__.event.listen : null;
const { open, save } = isTauri ? window.__TAURI__.dialog : {};
const { readTextFile, writeTextFile } = isTauri ? window.__TAURI__.fs : {};
const shellOpen = isTauri ? window.__TAURI__.shell.open : null;

let db =[];
let currentFolderId = 'root';
let currentFilePath = localStorage.getItem('bookmarks_file_path') || null;

document.addEventListener('DOMContentLoaded', async () => {
    setupEventListeners();
    await loadData();
    initLazyLoading();
    
    if (isTauri) {
        listen('new-bookmark', (event) => {
            const bookmark = JSON.parse(event.payload);
            handleAddBookmark(bookmark);
        });
    }
});

function setupEventListeners() {
    document.getElementById('btn-select-file').addEventListener('click', selectExportFile);
    document.getElementById('btn-import-json').addEventListener('click', importJson);
    document.getElementById('btn-new-folder').addEventListener('click', () => createNewFolder(currentFolderId));
    document.getElementById('btn-delete-folder').addEventListener('click', deleteCurrentFolder);
    
    document.getElementById('search-input').addEventListener('input', () => {
        const folder = findItemById(db, currentFolderId);
        if (folder) renderChildren(folder.children ||[]);
    });
    
    document.getElementById('btn-delete-found').addEventListener('click', deleteFoundItems);
    document.getElementById('bookmarks-grid').addEventListener('click', handleGridClick);
    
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
    
    document.getElementById('ctx-new-folder').addEventListener('click', () => createNewFolder(currentFolderId));
    document.getElementById('ctx-new-bookmark').addEventListener('click', createNewBookmark);
}

async function loadData() {
    try {
        if (currentFilePath && isTauri) {
            const text = await readTextFile(currentFilePath);
            db = JSON.parse(text);
            document.getElementById('export-path').classList.remove('hidden');
            document.getElementById('folder-path').textContent = currentFilePath;
        } else {
            const local = localStorage.getItem('bookmarks_db');
            if (local) db = JSON.parse(local);
        }
    } catch (e) {
        console.error(e);
    }
    
    if (!db || db.length === 0 || !db.find(f => f.id === 'root')) {
        db =[
            { id: 'root', type: 'folder', title: 'Главная', children: [] },
            { id: 'inbox', type: 'folder', title: '📥 Входящие', children:[] }
        ];
    }
    
    renderFolders();
    openFolder('root');
}

async function saveData() {
    try {
        localStorage.setItem('bookmarks_db', JSON.stringify(db));
        if (currentFilePath && isTauri) {
            await writeTextFile(currentFilePath, JSON.stringify(db, null, 2));
            showExportStatus('✓ Файл обновлен');
        }
    } catch (e) {
        console.error(e);
        showExportStatus('❌ Ошибка сохранения');
    }
}

function showExportStatus(msg) {
    const el = document.getElementById('export-status');
    el.textContent = msg;
    el.classList.remove('hidden');
    setTimeout(() => el.classList.add('hidden'), 2000);
}

async function selectExportFile() {
    if (!isTauri) return alert('Доступно только в Tauri');
    try {
        const selected = await save({
            filters: [{ name: 'JSON', extensions: ['json'] }]
        });
        if (selected) {
            currentFilePath = selected;
            localStorage.setItem('bookmarks_file_path', currentFilePath);
            document.getElementById('export-path').classList.remove('hidden');
            document.getElementById('folder-path').textContent = currentFilePath;
            await saveData();
        }
    } catch (e) {
        console.error(e);
    }
}

async function importJson() {
    if (!isTauri) return alert('Доступно только в Tauri');
    try {
        const selected = await open({
            filters: [{ name: 'JSON', extensions: ['json'] }]
        });
        if (selected) {
            const text = await readTextFile(selected);
            const data = JSON.parse(text);
            
            const newFolder = {
                id: 'folder_' + Date.now(),
                type: 'folder',
                title: '📥 Импорт',
                children: Array.isArray(data) ? data : (data.tree ||[])
            };
            
            db.push(newFolder);
            await saveData();
            renderFolders();
            openFolder(newFolder.id);
        }
    } catch (e) {
        console.error(e);
        alert('Ошибка импорта: ' + e.message);
    }
}

function handleAddBookmark(bookmark) {
    let inbox = findItemById(db, 'inbox');
    if (!inbox) {
        inbox = { id: 'inbox', type: 'folder', title: '📥 Входящие', children:[] };
        db.push(inbox);
    }
    if (!inbox.children) inbox.children =[];
    inbox.children.unshift(bookmark);
    saveData();
    
    if (currentFolderId === 'inbox') openFolder('inbox');
    renderFolders();
}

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
            
            div.addEventListener('dragover', e => { e.preventDefault(); div.classList.add('drag-over'); });
            div.addEventListener('dragleave', () => div.classList.remove('drag-over'));
            div.addEventListener('drop', e => {
                e.preventDefault();
                div.classList.remove('drag-over');
                const itemId = e.dataTransfer.getData('text/plain');
                moveItemToFolder(itemId, node.id);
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

function moveItemToFolder(itemId, targetFolderId) {
    if (itemId === targetFolderId) return;
    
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
        if (isDescendant) return alert('Нельзя переместить папку саму в себя.');
    }
    
    parent.children.splice(itemIndex, 1);
    let targetFolder = findItemById(db, targetFolderId);
    if (targetFolder) {
        if (!targetFolder.children) targetFolder.children =[];
        targetFolder.children.unshift(item);
        saveData();
        renderFolders();
        openFolder(currentFolderId);
    }
}

function openFolder(folderId) {
    currentFolderId = folderId;
    renderFolders();
    
    const folder = findItemById(db, folderId);
    if (!folder) return;
    
    document.getElementById('current-folder-name').innerText = folder.title;
    
    const delBtn = document.getElementById('btn-delete-folder');
    if (folderId === 'root' || folderId === 'inbox') delBtn.classList.add('hidden');
    else delBtn.classList.remove('hidden');
    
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
    
    let videoCount = items.filter(i => i.type === 'youtube').length;
    let totalCount = items.length;
    
    const statsEl = document.getElementById('search-stats');
    const btnDel = document.getElementById('btn-delete-found');
    
    if (query) {
        statsEl.innerText = `Всего: ${totalCount} | Видео: ${videoCount} | Найдено: ${filtered.length}`;
        btnDel.classList.remove('hidden');
    } else {
        statsEl.innerText = `Всего: ${totalCount} | Видео: ${videoCount}`;
        btnDel.classList.add('hidden');
    }
    
    if (filtered.length === 0) {
        grid.innerHTML = '<p style="color: #888;">Ничего не найдено.</p>';
        return;
    }
    
    filtered.forEach(item => {
        let card;
        if (item.type === 'folder') {
            card = document.createElement('div');
            card.className = 'compact-card folder-card';
            card.draggable = true;
            card.addEventListener('dragstart', e => e.dataTransfer.setData('text/plain', item.id));
            card.innerHTML = `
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
        grid.appendChild(card);
    });
    
    observeImages(grid);
}

function deleteFoundItems() {
    if (confirm('Удалить все найденные элементы?')) {
        const query = document.getElementById('search-input').value.toLowerCase().trim();
        if (!query) return;
        
        const folder = findItemById(db, currentFolderId);
        if (!folder) return;
        
        const itemsToDelete = folder.children.filter(item => {
            if (item.type === 'folder') return item.title.toLowerCase().includes(query);
            return item.title.toLowerCase().includes(query) || (item.channel && item.channel.toLowerCase().includes(query));
        });
        
        const idsToDelete = new Set(itemsToDelete.map(i => i.id));
        folder.children = folder.children.filter(i => !idsToDelete.has(i.id));
        
        document.getElementById('search-input').value = '';
        saveData();
        openFolder(currentFolderId);
    }
}

function createBookmarkCard(item) {
    const card = document.createElement('div');
    card.draggable = true; 
    card.addEventListener('dragstart', (e) => e.dataTransfer.setData('text/plain', item.id));

    if (item.type === 'youtube') {
        card.className = 'video-card ' + (item.watched ? 'watched' : '');
        let videoId = extractYouTubeId(item.url);
        let channelName = item.channel || "YouTube Channel";
        
        let dateDisplay = item.uploadDate 
            ? `<div class="video-date">📅 ${item.uploadDate}</div>`
            : `<div class="video-date no-date">📅 нет даты</div>`;
            
        card.innerHTML = `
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
        card.className = 'compact-card';
        card.innerHTML = `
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
        if(urlObj.hostname.includes('youtu.be')) return urlObj.pathname.slice(1);
        if(urlObj.pathname.includes('/shorts/')) return urlObj.pathname.split('/shorts/')[1];
        return urlObj.searchParams.get('v');
    } catch(e) { return ''; }
}

function handleGridClick(e) {
    const target = e.target.closest('[data-id]');
    if (!target) return;

    const id = target.dataset.id;
    const url = target.dataset.url;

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
    else if (target.classList.contains('action-delete')) deleteItem(id);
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

function renameItem(itemId) {
    const item = findItemById(db, itemId);
    if (item) {
        const newTitle = prompt('Введите новое название:', item.title);
        if (newTitle) {
            item.title = newTitle;
            saveData();
            openFolder(currentFolderId);
        }
    }
}

function deleteItem(itemId) {
    const parent = findParentFolder(db, itemId);
    if (parent) {
        parent.children = parent.children.filter(i => i.id !== itemId);
        saveData();
        openFolder(currentFolderId);
    }
}

function createNewFolder(parentId) {
    const title = prompt('Введите название папки:');
    if (!title) return;
    
    const parent = findItemById(db, parentId);
    if (!parent) return;
    
    if (!parent.children) parent.children =[];
    parent.children.unshift({ id: 'folder_' + Date.now(), type: 'folder', title: title, children:[] });
    
    saveData();
    renderFolders();
    openFolder(parentId);
}

function createNewBookmark() {
    let url = prompt('Введите ссылку (URL):');
    if(!url) return;
    let title = prompt('Введите название:');
    if(!title) title = url;

    const folder = findItemById(db, currentFolderId);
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

function deleteCurrentFolder() {
    if (currentFolderId === 'root' || currentFolderId === 'inbox') return;
    
    if (confirm('Удалить эту папку?')) {
        const parent = findParentFolder(db, currentFolderId);
        if (parent) {
            parent.children = parent.children.filter(f => f.id !== currentFolderId);
            saveData();
            openFolder(parent.id);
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