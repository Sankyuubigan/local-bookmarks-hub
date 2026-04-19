'use strict';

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
    
    document.getElementById('gear-btn').addEventListener('click', async () => {
        const logContent = document.getElementById('log-content');
        
        // Если логи скрыты - открываем их
        if (logContent.classList.contains('hidden')) {
            document.getElementById('main-content').classList.add('hidden');
            document.getElementById('welcome-screen').classList.add('hidden');
            document.getElementById('sidebar').classList.add('hidden');
            logContent.classList.remove('hidden');
            renderLogs();
            
            // Загружаем версию при открытии настроек
            if (isTauri && getVersion) {
                try {
                    const version = await getVersion();
                    document.getElementById('app-version-display').innerText = version;
                } catch (e) {
                    document.getElementById('app-version-display').innerText = 'Ошибка';
                }
            } else {
                document.getElementById('app-version-display').innerText = 'Web-версия';
            }
        } else {
            // Если открыты - закрываем и возвращаемся на нужный экран
            logContent.classList.add('hidden');
            if (currentFilePath) {
                showMainUI();
            } else {
                showWelcomeScreen();
            }
        }
    });
    
    document.getElementById('btn-close-logs').addEventListener('click', () => {
        document.getElementById('log-content').classList.add('hidden');
        if (currentFilePath) {
            showMainUI();
        } else {
            showWelcomeScreen();
        }
    });
    
    // Кнопка проверки обновлений
    const btnCheckUpdates = document.getElementById('btn-check-updates');
    if (btnCheckUpdates) {
        btnCheckUpdates.addEventListener('click', async () => {
            if (!isTauri || !checkUpdate) return;
            
            try {
                btnCheckUpdates.innerText = '⏳ Проверка...';
                btnCheckUpdates.disabled = true;
                
                const { shouldUpdate, manifest } = await checkUpdate();
                
                if (shouldUpdate) {
                    systemLog('info', `Найдено обновление: v${manifest.version}. Скачивание и установка...`);
                    btnCheckUpdates.innerText = '📥 Установка...';
                    
                    await installUpdate();
                    
                    systemLog('success', 'Обновление установлено! Перезапуск...');
                    if (relaunchApp) {
                        await relaunchApp();
                    } else {
                        alert('Обновление установлено! Пожалуйста, перезапустите приложение вручную.');
                    }
                } else {
                    systemLog('info', 'У вас установлена последняя версия.');
                    alert('У вас уже установлена самая последняя версия!');
                    btnCheckUpdates.innerText = '🔄 Проверить обновления';
                    btnCheckUpdates.disabled = false;
                }
            } catch (e) {
                systemLog('error', `Ошибка при проверке обновлений: ${e.message || e}`);
                alert('Ошибка при проверке обновлений. Проверьте логи.');
                btnCheckUpdates.innerText = '🔄 Проверить обновления';
                btnCheckUpdates.disabled = false;
            }
        });
    }
    
    // Кнопка показа инструкции для расширения
    document.getElementById('btn-show-ext-instructions').addEventListener('click', () => {
        const extDiv = document.getElementById('ext-instructions');
        extDiv.classList.toggle('hidden');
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
        if (e.target.closest('.video-card, .compact-card, .folder-card')) return;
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
                if (ids.length > 0) await deleteAnyItem(ids[0]); 
            } else if (data) {
                await deleteAnyItem(data);
            }
        } catch(err) {
            const id = e.dataTransfer.getData('text');
            if (id) await deleteAnyItem(id);
        }
    });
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

    document.getElementById('ctx-new-folder').style.display = (isFolder || isSpace) ? 'block' : 'none';
    document.getElementById('ctx-new-bookmark').style.display = (isFolder || isSpace) ? 'block' : 'none';
    document.getElementById('ctx-rename').style.display = (!isSpace && !isSystem) ? 'block' : 'none';
    document.getElementById('ctx-delete').style.display = (!isSpace && !isSystem) ? 'block' : 'none';
    document.getElementById('ctx-cut').style.display = (!isSpace && !isSystem) ? 'block' : 'none';
    document.getElementById('ctx-copy').style.display = (!isSpace && !isSystem) ? 'block' : 'none';
    document.getElementById('ctx-paste').style.display = ((isFolder || isSpace) && clipboard) ? 'block' : 'none';

    document.getElementById('ctx-sep-1').style.display = (isFolder || isSpace) ? 'block' : 'none';
    document.getElementById('ctx-sep-2').style.display = (!isSpace && !isSystem) ? 'block' : 'none';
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

function handleGridClick(e) {
    const target = e.target.closest('[data-id]');
    if (!target) return;

    const id = target.dataset.id;
    const url = target.dataset.url;

    if (target.classList.contains('action-select')) {
        if (target.checked) selectedIds.add(id);
        else selectedIds.delete(id);
        
        const card = target.closest('.video-card, .compact-card, .folder-card');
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
    
    // Проверка на дубликат по URL в текущей папке
    const existingIndex = folder.children.findIndex(b => b.url === url);
    if (existingIndex !== -1) {
        // Удаляем старую закладку и добавляем новую наверх
        folder.children.splice(existingIndex, 1);
        systemLog('info', `Закладка уже существует в этой папке. Перемещена наверх: ${title}`);
    }
    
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