'use strict';

function showProgress(title) {
    document.getElementById('progress-title').innerText = title || 'Загрузка плейлиста...';
    document.getElementById('progress-text').innerText = 'Обработано: 0 видео';
    document.getElementById('progress-overlay').classList.remove('hidden');
}

function updateProgress(count) {
    document.getElementById('progress-text').innerText = `Обработано: ${count} видео`;
}

function hideProgress() {
    document.getElementById('progress-overlay').classList.add('hidden');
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
                e.dataTransfer.setData('text', node.id);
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

function openFolder(folderId) {
    currentFolderId = folderId;
    selectedIds.clear();
    renderFolders();
    
    const folder = findItemById(db, folderId);
    if (!folder) return;
    
    document.getElementById('current-folder-name').innerText = folder.title;
    renderChildren(folder.children || []);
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
                selectSingleItemVisually(item.id, card);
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
                selectSingleItemVisually(item.id, card);
                showContextMenu(e, item.id, 'folder');
            });
            
            card.innerHTML = `
                <input type="checkbox" class="item-checkbox action-select" data-id="${item.id}" ${isSelected ? 'checked' : ''}>
                <div class="compact-icon action-open" data-id="${item.id}">📁</div>
                <div class="compact-title action-open" data-id="${item.id}">${item.title}</div>
                <div class="card-actions">
                    <button class="icon-btn action-pin-to-task" data-id="${item.id}" title="Переместить в задачу / Создать дело">📌</button>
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
        selectSingleItemVisually(item.id, card);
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
        selectSingleItemVisually(item.id, card);
        showContextMenu(e, item.id, 'bookmark');
    });

    if (item.type === 'youtube') {
        card.className = 'video-card ' + (item.watched ? 'watched ' : '') + (isSelected ? 'selected ' : '');
        const thumbUrl = getBookmarkThumbUrl(item);
        let channelName = item.channel || "YouTube Channel";
        
        let dateDisplay = item.uploadDate 
            ? `<div class="video-date">📅 ${item.uploadDate}</div>`
            : `<div class="video-date no-date">📅 нет даты</div>`;
            
        let summaryBtnClass = item.summaryText ? 'btn-summary has-summary' : 'btn-summary';
        let summaryIcon = item.summaryText ? '🧠' : '✨';
        let summaryTitle = item.summaryText ? 'Читать саммари' : 'Сгенерировать саммари';
        
        // Если для этого видео сейчас идет генерация, сразу рисуем прогресс-бар
        let summaryContainerHtml = '';
        if (window.currentGeneratingId === item.id) {
            summaryBtnClass += ' hidden';
            summaryContainerHtml = `
                <div class="summary-progress-container" style="margin-top: 10px; background: #1a1a1a; padding: 10px; border-radius: 6px; border: 1px solid #333;">
                    <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px;">
                        <span id="summary-status-${item.id}" style="font-size: 12px; color: #3ea6ff; font-weight: bold;">Анализ в фоне...</span>
                        <button class="action-stop-summary" data-id="${item.id}" style="background: #cc0000; color: #fff; border: none; padding: 4px 8px; border-radius: 4px; cursor: pointer; font-size: 11px;">⏹ Отмена</button>
                    </div>
                    <div style="width: 100%; height: 6px; background: #000; border-radius: 3px; overflow: hidden;">
                        <div id="summary-bar-${item.id}" style="width: 50%; height: 100%; background: #3ea6ff; transition: width 0.2s;"></div>
                    </div>
                </div>
            `;
        }
            
        card.innerHTML = `
            <input type="checkbox" class="item-checkbox action-select" data-id="${item.id}" ${isSelected ? 'checked' : ''}>
            <div class="video-thumb action-open" data-id="${item.id}" data-url="${item.url}">
                ${thumbUrl
                    ? thumbImgTag(thumbUrl, '', '')
                    : `<img data-thumb-hydrated="1" style="display:none" alt="thumb">`}
                ${item.watched ? '<div class="watched-badge">ПРОСМОТРЕНО</div>' : ''}
            </div>
            <div class="video-info">
                <div class="video-title action-open" data-id="${item.id}" data-url="${item.url}">${item.title}</div>
                <div class="video-channel">${channelName}</div>
                ${dateDisplay}
                <div class="card-actions">
                    <button class="icon-btn ${summaryBtnClass} action-summary" data-id="${item.id}" title="${summaryTitle}">${summaryIcon}</button>
                    <button class="icon-btn action-pin-to-task" data-id="${item.id}" title="Переместить в задачу / Создать дело">📌</button>
                    <button class="icon-btn action-toggle" data-id="${item.id}" title="Отметить просмотренным">✔️</button>
                    <button class="icon-btn action-edit" data-id="${item.id}" title="Переименовать">✏️</button>
                    <button class="icon-btn action-delete" data-id="${item.id}" title="Удалить">🗑️</button>
                </div>
                <div id="summary-container-${item.id}">${summaryContainerHtml}</div>
            </div>`;
    } else {
        card.className = 'compact-card ' + (isSelected ? 'selected' : '');
        card.innerHTML = `
            <input type="checkbox" class="item-checkbox action-select" data-id="${item.id}" ${isSelected ? 'checked' : ''}>
            <div class="compact-icon action-open" data-id="${item.id}" data-url="${item.url}">🔗</div>
            <div class="compact-title action-open" data-id="${item.id}" data-url="${item.url}">${item.title}</div>
            <div class="card-actions">
                <button class="icon-btn action-pin-to-task" data-id="${item.id}" title="Переместить в задачу / Создать дело">📌</button>
                <button class="icon-btn action-edit" data-id="${item.id}">✏️</button>
                <button class="icon-btn action-delete" data-id="${item.id}">🗑️</button>
            </div>`;
    }
    return card;
}

function updateSelectAllButton() {
    const btn = document.getElementById('btn-select-all');
    const stats = document.getElementById('selection-stats');
    
    if (selectedIds.size > 0) {
        stats.innerText = `Выделено: ${selectedIds.size}`;
        stats.classList.remove('hidden');
    } else {
        stats.classList.add('hidden');
    }

    if (currentVisibleIds.length === 0) {
        btn.classList.add('hidden');
        return;
    }
    btn.classList.remove('hidden');
    const allSelected = currentVisibleIds.length > 0 && currentVisibleIds.every(id => selectedIds.has(id));
    btn.innerText = allSelected ? '☐ Снять выделение' : '☑ Выделить все';
}

let imageObserver = null;
function initLazyLoading() {
    if ('IntersectionObserver' in window) {
        imageObserver = new IntersectionObserver((entries, observer) => {
            entries.forEach(entry => {
                if (!entry.isIntersecting) return;
                const img = entry.target;
                observer.unobserve(img);
                if (img.dataset.thumbUrl) {
                    // Удалённые картинки — только через Rust-кэш и прокси приложения.
                    hydrateThumbImg(img);
                    return;
                }
                const src = img.dataset.src;
                if (src) {
                    img.onerror = () => {
                        systemLog('warn', `Не удалось загрузить превью: ${src}`);
                        img.src = THUMB_PLACEHOLDER_GIF;
                    };
                    img.src = src;
                    img.classList.add('loaded');
                }
            });
        }, { rootMargin: '200px', threshold: 0.1 });
    }
}

function observeImages(container) {
    if (imageObserver) {
        const images = container.querySelectorAll('img[data-src], img[data-thumb-url]');
        images.forEach(img => imageObserver.observe(img));
    }
}

function selectSingleItemVisually(itemId, cardEl) {
    if (!selectedIds.has(itemId)) {
        selectedIds.clear();
        selectedIds.add(itemId);
        document.querySelectorAll('.video-card.selected, .compact-card.selected, .folder-card.selected').forEach(el => {
            el.classList.remove('selected');
            const cb = el.querySelector('.item-checkbox');
            if (cb) cb.checked = false;
        });
        if (cardEl) {
            cardEl.classList.add('selected');
            const cb = cardEl.querySelector('.item-checkbox');
            if (cb) cb.checked = true;
        }
        updateSelectAllButton();
    }
}