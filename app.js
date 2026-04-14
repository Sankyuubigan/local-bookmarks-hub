let db = []; 
let currentFolderId = 'root';

// 1. ИНИЦИАЛИЗАЦИЯ
document.addEventListener('DOMContentLoaded', () => {
    loadData();
});

function loadData() {
    chrome.storage.local.get({ bookmarks: [] }, (data) => {
        db = data.bookmarks;
        if (db.length === 0) {
            db = [{ id: 'root', type: 'folder', title: 'Главная', children: [] }];
            saveData();
        }
        renderFolders();
        openFolder('root');
    });
}

function saveData() {
    chrome.storage.local.set({ bookmarks: db }, () => {
        console.log("Сохранено!");
    });
}

// 2. РЕНДЕР ПАПОК
function renderFolders() {
    const list = document.getElementById('folder-list');
    list.innerHTML = '';
    
    db.filter(item => item.type === 'folder').forEach(folder => {
        const div = document.createElement('div');
        div.className = `folder ${folder.id === currentFolderId ? 'active' : ''}`;
        div.innerHTML = `<span>📂</span> <span style="flex:1; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${folder.title}</span>`;
        div.onclick = () => openFolder(folder.id);
        
        // Drag & Drop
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

// 3. РЕНДЕР ЗАКЛАДОК
function openFolder(folderId) {
    currentFolderId = folderId;
    renderFolders(); // Обновляем выделение в меню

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
        card.className = `bookmark-card ${item.watched ? 'watched' : ''}`;
        card.draggable = true; 
        
        card.addEventListener('dragstart', (e) => {
            e.dataTransfer.setData('text/plain', item.id);
        });

        let thumbHtml = '';
        if (item.type === 'youtube') {
            let videoId = extractYouTubeId(item.url);
            thumbHtml = `<img src="https://img.youtube.com/vi/${videoId}/mqdefault.jpg">`;
        } else {
            thumbHtml = `📄`;
        }

        card.innerHTML = `
            ${item.watched ? '<div class="watched-badge">✓ Просмотрено</div>' : ''}
            <div class="thumb ${item.type !== 'youtube' ? 'page-icon' : ''}" onclick="handleOpenLink('${item.id}', '${item.url}')">
                ${thumbHtml}
            </div>
            <div class="card-body">
                <div class="title" title="${item.title}">${item.title}</div>
                <div class="card-actions">
                    <button class="icon-btn" onclick="toggleWatched('${item.id}')">${item.watched ? 'Не просмотрено' : 'Просмотрено'}</button>
                    <button class="icon-btn" onclick="renameItem('${item.id}')">✏️</button>
                    <button class="icon-btn" onclick="deleteItem('${item.id}')" style="flex: 0.3;">🗑️</button>
                </div>
            </div>
        `;
        grid.appendChild(card);
    });
}

// 4. ЛОГИКА ПРОСМОТРА И ОТКРЫТИЯ
function handleOpenLink(itemId, url) {
    // При клике на превью открываем ссылку и помечаем как просмотренное
    window.open(url, '_blank');
    
    const folder = db.find(f => f.id === currentFolderId);
    const item = folder.children.find(i => i.id === itemId);
    if (item && !item.watched) {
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

// 5. УПРАВЛЕНИЕ ЭЛЕМЕНТАМИ
function moveItemToFolder(itemId, targetFolderId) {
    if (currentFolderId === targetFolderId) return;

    const currentFolder = db.find(f => f.id === currentFolderId);
    const targetFolder = db.find(f => f.id === targetFolderId);
    
    const itemIndex = currentFolder.children.findIndex(i => i.id === itemId);
    if (itemIndex > -1) {
        const item = currentFolder.children.splice(itemIndex, 1)[0];
        targetFolder.children.unshift(item); // Добавляем в начало
        saveData();
        openFolder(currentFolderId);
    }
}

function renameItem(itemId) {
    const folder = db.find(f => f.id === currentFolderId);
    const item = folder.children.find(i => i.id === itemId);
    let newTitle = prompt("Введите новое название:", item.title);
    if (newTitle && newTitle.trim() !== "") {
        item.title = newTitle;
        saveData();
        openFolder(currentFolderId);
    }
}

function deleteItem(itemId) {
    if(confirm("Удалить закладку?")) {
        const folder = db.find(f => f.id === currentFolderId);
        folder.children = folder.children.filter(i => i.id !== itemId);
        saveData();
        openFolder(currentFolderId);
    }
}

function createNewFolder() {
    let title = prompt("Название новой папки:");
    if (title && title.trim() !== "") {
        db.push({
            id: 'folder_' + Date.now(),
            type: 'folder',
            title: title,
            children: []
        });
        saveData();
        renderFolders();
    }
}

function deleteCurrentFolder() {
    if(confirm("Удалить эту папку и все закладки в ней?")) {
        db = db.filter(f => f.id !== currentFolderId);
        saveData();
        openFolder('root');
    }
}

// 6. ИМПОРТ И УТИЛИТЫ
function extractYouTubeId(url) {
    try {
        let urlObj = new URL(url);
        if(urlObj.hostname.includes('youtu.be')) return urlObj.pathname.slice(1);
        if(urlObj.pathname.includes('/shorts/')) return urlObj.pathname.split('/shorts/')[1];
        return urlObj.searchParams.get('v');
    } catch(e) { return ''; }
}

async function importYouTube(e) {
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
}

async function importChrome(e) {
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
        children: []
    };

    links.forEach(a => {
        newFolder.children.push({
            id: 'bm_' + Math.random().toString(36).substr(2, 9),
            type: (a.href.includes('youtube.com') || a.href.includes('youtu.be')) ? 'youtube' : 'page',
            title: a.textContent,
            url: a.href,
            watched: false
        });
    });

    db.push(newFolder);
    saveData();
    renderFolders();
    openFolder(newFolder.id);
}

function backupToGithub() {
    console.log("Текущее состояние базы:", JSON.stringify(db, null, 2));
    alert("Функция бэкапа вызвана! (JSON выведен в консоль F12)");
}