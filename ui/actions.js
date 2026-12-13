'use strict';

function setupEventListeners() {
    document.getElementById('btn-welcome-open').addEventListener('click', async () => {
        if (!isTauri) return alert('Доступно только в Tauri');
        try {
            systemLog('info', 'Открываю диалог выбора файла БД...');
            const selected = await open({ filters:[{ name: 'JSON', extensions: ['json'] }] });
            if (selected) {
                currentFilePath = selected;
                localStorage.setItem('bookmarks_file_path', currentFilePath);
                setLastDbPath(currentFilePath).catch((e) => systemLog('warn', `Путь к БД не сохранён в файл: ${e.message || e}`));
                systemLog('info', `Файл БД выбран: ${currentFilePath}`);
                await loadData();
            } else {
                systemLog('warn', 'Диалог выбора БД закрыт без выбора файла.');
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
                setLastDbPath(currentFilePath).catch((e) => systemLog('warn', `Путь к БД не сохранён в файл: ${e.message || e}`));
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
    
    // Прокси: изменение чекбокса/адреса применяется сразу; кнопка — проверка связи.
    document.getElementById('chk-use-proxy')?.addEventListener('change', saveProxySettingsFromUi);
    document.getElementById('proxy-url-input')?.addEventListener('change', saveProxySettingsFromUi);
    document.getElementById('btn-test-proxy')?.addEventListener('click', testProxyFromUi);

    document.getElementById('gear-btn').addEventListener('click', async () => {
        const settingsPanel = document.getElementById('settings-panel');

        if (settingsPanel.classList.contains('hidden')) {
            document.getElementById('tasks-page')?.classList.add('hidden');
            document.getElementById('main-content').classList.add('hidden');
            document.getElementById('welcome-screen').classList.add('hidden');
            document.getElementById('sidebar').classList.add('hidden');
            document.getElementById('tab-triage-page')?.classList.add('hidden');
            settingsPanel.classList.remove('hidden');
            if (typeof window.syncAppZoneButtons === 'function') {
                window.syncAppZoneButtons('settings');
            }

            if (isTauri) {
                try {
                    const version = await getVersion();
                    document.getElementById('app-version-display').innerText = version;
                } catch (e) {
                    systemLog('error', `Не удалось получить версию: ${e.message || e}`);
                    document.getElementById('app-version-display').innerText = 'Ошибка';
                }
            } else {
                document.getElementById('app-version-display').innerText = 'Веб-версия';
            }
        } else {
            settingsPanel.classList.add('hidden');
            if (typeof window.switchAppZone === 'function') {
                window.switchAppZone(window.activeAppZone || 'tasks');
            } else if (window.isTriageViewActive && typeof openTriagePage === 'function') {
                openTriagePage();
            } else if (currentFilePath) {
                showMainUI();
            } else {
                showWelcomeScreen();
            }
        }
    });

    document.getElementById('btn-close-logs').addEventListener('click', () => {
        document.getElementById('settings-panel').classList.add('hidden');
        if (typeof window.switchAppZone === 'function') {
            window.switchAppZone(window.activeAppZone || 'tasks');
        } else if (window.isTriageViewActive && typeof openTriagePage === 'function') {
            openTriagePage();
        } else if (currentFilePath) {
            showMainUI();
        } else {
            showWelcomeScreen();
        }
    });

    const btnCheckUpdates = document.getElementById('btn-check-updates');
    if (btnCheckUpdates) {
        btnCheckUpdates.addEventListener('click', async () => {
            if (!isTauri) return;
            try {
                btnCheckUpdates.innerText = '⏳ Проверка...';
                btnCheckUpdates.disabled = true;
                const { shouldUpdate, version, _update } = await checkUpdate();
                if (shouldUpdate) {
                    systemLog('info', `Найдено обновление: v${version}. Скачивание и установка...`);
                    btnCheckUpdates.innerText = '📥 Установка...';
                    await installUpdate(_update);
                    systemLog('success', 'Обновление установлено! Перезапуск...');
                    await relaunchApp();
                } else {
                    systemLog('info', 'Установлена последняя версия.');
                    alert('У вас уже установлена самая последняя версия!');
                    btnCheckUpdates.innerText = '🔄 Проверить обновления';
                    btnCheckUpdates.disabled = false;
                }
            } catch (e) {
                systemLog('error', `Ошибка при проверке обновлений: ${e.message || e}`);
                alert('Ошибка при проверке обновлений. Подробности в логах.');
                btnCheckUpdates.innerText = '🔄 Проверить обновления';
                btnCheckUpdates.disabled = false;
            }
        });
    }

    document.getElementById('btn-show-ext-instructions').addEventListener('click', () => {
        const extDiv = document.getElementById('ext-instructions');
        extDiv.classList.toggle('hidden');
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
    document.getElementById('ctx-pin-to-task')?.addEventListener('click', () => {
        if (!contextMenuTargetId) return;
        const ids = selectedIds.has(contextMenuTargetId) ? Array.from(selectedIds) : [contextMenuTargetId];
        pinBookmarksToTaskByIds(ids);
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

    // --- ВЫБОР МОДЕЛИ AI (единый список, как в King Orch) ---
    // Список локальных ведёт плагин (getEngineConfig().models +
    // llama:models-changed), облачных — хост (list_gateway_models). Хост
    // держит выбор одной строкой: путь .gguf или gateway:<combo>.
    document.getElementById('ai-model-select')?.addEventListener('change', (e) => {
        applyModelChoice(aiSettings, e.target.value);
        saveAiSettings();
    });

    document.getElementById('btn-refresh-models')?.addEventListener('click', () => {
        refreshUnifiedModelSelect().catch((e) => {
            systemLog('error', 'Не удалось обновить список моделей: ' + e);
        });
    });

    document.addEventListener('llama:models-changed', () => {
        refreshLocalCatalog().catch((e) => {
            systemLog('error', 'Не удалось обновить список локальных моделей: ' + e);
        });
    });

    document.getElementById('context-slider').addEventListener('input', (e) => {
        document.getElementById('context-val').innerText = e.target.value;
        aiSettings.contextSize = parseInt(e.target.value, 10);
        saveAiSettings();
    });

    document.getElementById('chk-timestamps').addEventListener('change', (e) => {
        aiSettings.includeTimestamps = e.target.checked; saveAiSettings();
    });

    document.getElementById('chk-kv-quant').addEventListener('change', (e) => {
        aiSettings.kvQuant = e.target.checked; saveAiSettings();
    });

    document.getElementById('btn-close-summary').addEventListener('click', () => {
        document.getElementById('summary-modal').classList.add('hidden');
        currentSummaryItemId = null;
        window.currentModalSummaryText = null;
        document.getElementById('btn-delete-summary')?.classList.remove('hidden');
    });

    document.getElementById('btn-copy-summary').addEventListener('click', () => {
        const item = currentSummaryItemId ? findItemById(db, currentSummaryItemId) : null;
        const textToCopy = item?.summaryText || window.currentModalSummaryText || '';
        if (textToCopy) {
            navigator.clipboard.writeText(textToCopy);
            const btn = document.getElementById('btn-copy-summary');
            btn.innerText = '✅ Скопировано';
            setTimeout(() => btn.innerText = '📋 Скопировать', 2000);
        }
    });

    document.getElementById('btn-delete-summary').addEventListener('click', async () => {
        if (confirm('Точно удалить саммари для этого видео?')) {
            const item = findItemById(db, currentSummaryItemId);
            if (item) {
                delete item.summaryText;
                await saveData();
                document.getElementById('summary-modal').classList.add('hidden');
                currentSummaryItemId = null;
                openFolder(currentFolderId);
            }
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
    const pinCtx = document.getElementById('ctx-pin-to-task');
    if (pinCtx) pinCtx.style.display = !isSpace ? 'block' : 'none';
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
    
    const existingIndex = folder.children.findIndex(b => b.url === url);
    if (existingIndex !== -1) {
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
    
    if (isTauri) {
        confirmed = await ask(msg, { title: 'Подтверждение', kind: 'warning' });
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
                if (rootIndex !== -1) db.splice(rootIndex, 1);
            }
        });
        
        saveData();
        selectedIds.clear();
        
        if (idsToDelete.includes(currentFolderId)) openFolder('root');
        else openFolder(currentFolderId);
    }
}

// --- ФУНКЦИИ AI ---
// Выбор модели — собственность хоста (плагин llama-engine ключа выбранной
// модели не держит). ЕДИНЫЙ список как в King Orch (model-options.ts):
// локальные .gguf обычными option, облачные — optgroup «Облачные роутеры»
// со значением gateway:<combo>; тип выбора определяет префикс значения.
// Каталоги кэшируются модульно; llama:models-changed обновляет только
// локальные (облачные — кнопкой ↻ или открытием селекта).
const GATEWAY_PREFIX = 'gateway:';

let localModelsCatalog = null;   // null = ещё не загружен
let gatewayModelsCatalog = null;

function isCloudChoice(v) {
    return typeof v === 'string' && v.startsWith(GATEWAY_PREFIX);
}

/// Значение единого селекта → поля движка. Облачное: {engine:'gateway',
/// gatewayModel:<combo>}; локальное: {engine:'local', modelPath:<path>}.
function parseModelChoice(v) {
    if (isCloudChoice(v)) {
        return { engine: 'gateway', gatewayModel: v.slice(GATEWAY_PREFIX.length), modelPath: '' };
    }
    return { engine: 'local', modelPath: v || '', gatewayModel: '' };
}

function applyModelChoice(settings, v) {
    const p = parseModelChoice(v);
    settings.engine = p.engine;
    settings.modelPath = p.modelPath;
    settings.gatewayModel = p.gatewayModel;
}

/// Единое значение селекта из settings (миграция старых ключей:
/// engine=gateway + gatewayModel → gateway:<model>).
function modelChoiceValue(settings) {
    if (!settings) return '';
    if ((settings.engine || 'local') === 'gateway' && settings.gatewayModel) {
        return GATEWAY_PREFIX + settings.gatewayModel;
    }
    return settings.modelPath || '';
}

function modelFileName(p) {
    return String(p || '').split(/[\\/]/).pop() || String(p || '');
}

async function refreshLocalCatalog() {
    const api = window.__TAURI__?.['llama-engine'];
    if (!api?.getEngineConfig) {
        throw new Error('плагин llama-engine не загрузился (vendor/llama-engine.js)');
    }
    const cfg = await api.getEngineConfig();
    localModelsCatalog = Array.isArray(cfg?.models) ? cfg.models : [];
    // Перерисовать видимые единые селекты, не трогая выбор юзера.
    fillUnifiedModelSelect(document.getElementById('ai-model-select'), modelChoiceValue(aiSettings));
}

async function refreshUnifiedModelSelect() {
    const sel = document.getElementById('ai-model-select');
    try {
        await refreshLocalCatalog();
    } catch (e) {
        systemLog('error', 'Не удалось получить список локальных моделей: ' + e);
        if (sel) sel.innerHTML = '<option value="">Ошибка загрузки списка моделей</option>';
    }
    try {
        gatewayModelsCatalog = await tauriInvoke('list_gateway_models');
    } catch (e) {
        systemLog('error', 'Не удалось получить список моделей шлюза: ' + e);
        gatewayModelsCatalog = [];
    }
    fillUnifiedModelSelect(sel, modelChoiceValue(aiSettings));
}

/// Рисует единый список в селект: локальные .gguf + optgroup «Облачные
/// роутеры». Восстановление — как в эталоне King Orch: захваченный ДО
/// перерисовки выбор важнее всего остального; недоступный выбор →
/// disabled-пункт «⚠️ Модель недоступна — выберите из списка» + warn в лог,
/// а НЕ молчаливая подстановка первого пункта. Возвращает фактическое
/// значение селекта ('' если выбрать нечего).
function fillUnifiedModelSelect(sel, current) {
    if (!sel) return '';
    // Сохранённый выбор из настроек важнее DOM: после старта DOM показывает
    // первую локальную опцию (браузерный дефолт), и брать sel.value первым
    // означало бы потерю сохранённой облачной модели.
    const captured = current || sel.value || '';
    sel.innerHTML = '';

    const locals = Array.isArray(localModelsCatalog) ? localModelsCatalog : [];
    for (const m of locals) {
        const opt = document.createElement('option');
        opt.value = m;
        opt.text = modelFileName(m);
        opt.title = m;
        sel.appendChild(opt);
    }

    const clouds = Array.isArray(gatewayModelsCatalog) ? gatewayModelsCatalog : [];
    if (clouds.length) {
        const group = document.createElement('optgroup');
        group.label = 'Облачные роутеры';
        for (const m of clouds) {
            const opt = document.createElement('option');
            opt.value = GATEWAY_PREFIX + m;
            opt.text = '☁️ ' + m;
            opt.title = m;
            group.appendChild(opt);
        }
        sel.appendChild(group);
    }

    const has = (v) => Array.from(sel.options).some(o => o.value === v);
    if (captured && has(captured)) {
        sel.value = captured;
        return captured;
    }
    if (captured) {
        // Ожидание каталога: облачная модель задана, но список шлюза ещё не
        // загружен (при старте сначала идёт локальный каталог). Держим выбор
        // placeholder-опцией с настоящим значением — НЕ показываем первую
        // локальную модель вместо сохранённой облачной.
        if (isCloudChoice(captured) && !gatewayModelsCatalog) {
            const pending = document.createElement('option');
            pending.value = captured;
            pending.textContent = '☁️ ' + captured.slice(GATEWAY_PREFIX.length);
            pending.title = captured.slice(GATEWAY_PREFIX.length) + ' (загрузка списка шлюза…)';
            sel.insertBefore(pending, sel.firstChild);
            sel.value = captured;
            return captured;
        }
        systemLog('warn', `Выбранная модель «${captured}» недоступна в каталоге — выберите модель вручную`);
        const hint = document.createElement('option');
        hint.value = '';
        hint.textContent = '⚠️ Модель недоступна — выберите из списка';
        hint.disabled = true;
        sel.insertBefore(hint, sel.firstChild);
        sel.value = '';
        return '';
    }
    // Нового выбора нет: первый доступный пункт (локальная модель) — как
    // раньше; показанное сразу сохраняем, чтобы UI не врал о том, что
    // селект показывает одно, а aiSettings держат другое (и наоборот —
    // перезапуск не «находил» иную модель, чем видел юзер).
    if (locals.length) {
        sel.value = locals[0];
        applyModelChoice(aiSettings, locals[0]);
        saveAiSettings();
        return locals[0];
    }
    const hint = document.createElement('option');
    hint.value = '';
    hint.textContent = 'Модель не выбрана (добавь её в панели ниже)';
    hint.disabled = true;
    sel.insertBefore(hint, sel.firstChild);
    sel.value = '';
    return '';
}

function loadAiSettings() {
    // SSOT настроек — файл ai_settings.json (Rust get_ai_settings): профиль
    // WebView2 у dev-сборок изолирован и пересоздаётся, localStorage из него
    // терял выбор модели (db_file.rs:12-14 — та же болезнь, что у пути БД).
    // Файла нет — мигрируем legacy localStorage (state.js уже прочитал его в
    // aiSettings) и тут же пишем файл.
    return (async () => {
        try {
            const raw = window.isTauri ? await tauriInvoke('get_ai_settings') : null;
            if (raw) {
                const parsed = JSON.parse(raw);
                if (parsed && typeof parsed === 'object') {
                    aiSettings = Object.assign(aiSettings, parsed);
                }
            } else if (window.isTauri) {
                await saveAiSettings();
            }
        } catch (e) {
            systemLog('error', 'Не удалось загрузить настройки AI из файла: ' + e);
        }
        aiSettings.modelPath = aiSettings.modelPath || '';
        aiSettings.gatewayModel = aiSettings.gatewayModel || '';
        aiSettings.engine = aiSettings.engine || 'local';
        document.getElementById('context-slider').value = aiSettings.contextSize;
        document.getElementById('context-val').innerText = aiSettings.contextSize;
        document.getElementById('chk-timestamps').checked = aiSettings.includeTimestamps;
        document.getElementById('chk-kv-quant').checked = aiSettings.kvQuant;
        await refreshUnifiedModelSelect();
    })().catch((e) => {
        systemLog('error', 'Не удалось загрузить список моделей: ' + e);
    });
}

// --- Единый прокси приложения (SSOT — proxy_settings.json, Rust net_proxy) ---
// Включён — весь трафик хоста через прокси; выключен — напрямую. Применяется
// сразу при сохранении (без перезапуска): Rust держит политику в памяти.
async function loadProxySettings() {
    if (!window.isTauri) return;
    try {
        const s = await tauriInvoke('get_proxy_settings');
        const chk = document.getElementById('chk-use-proxy');
        const inp = document.getElementById('proxy-url-input');
        if (chk) chk.checked = !!s.enabled;
        if (inp) inp.value = s.url || '';
        updateProxyStatusText();
    } catch (e) {
        systemLog('error', 'Не удалось загрузить настройки прокси: ' + e);
    }
}

function updateProxyStatusText(msg) {
    const el = document.getElementById('proxy-test-status');
    if (!el) return;
    if (msg) { el.textContent = msg; return; }
    const chk = document.getElementById('chk-use-proxy');
    const inp = document.getElementById('proxy-url-input');
    const on = chk && chk.checked;
    const url = inp ? inp.value.trim() : '';
    el.textContent = on
        ? (url ? `Через прокси: ${url}` : 'Прокси включён, но адрес не указан')
        : 'Выключен — приложение ходит напрямую.';
}

async function saveProxySettingsFromUi() {
    if (!window.isTauri) return;
    const chk = document.getElementById('chk-use-proxy');
    const inp = document.getElementById('proxy-url-input');
    const settings = {
        enabled: !!(chk && chk.checked),
        url: inp ? inp.value.trim() : '',
    };
    try {
        await tauriInvoke('set_proxy_settings', { settings });
        updateProxyStatusText();
        systemLog('info', settings.enabled ? `Прокси включён: ${settings.url}` : 'Прокси выключен, трафик напрямую');
    } catch (e) {
        updateProxyStatusText('Ошибка: ' + e);
        systemLog('error', 'Не удалось сохранить настройки прокси: ' + e);
    }
}

async function testProxyFromUi() {
    const el = document.getElementById('proxy-test-status');
    if (el) el.textContent = 'Проверка связи…';
    // Сначала сохранить текущее состояние полей, потом тестировать реальный путь.
    await saveProxySettingsFromUi();
    if (!window.isTauri) return;
    try {
        const res = await tauriInvoke('test_proxy_connection');
        updateProxyStatusText('✓ ' + res);
    } catch (e) {
        updateProxyStatusText('✗ ' + e);
    }
}

async function saveAiSettings() {
    const json = JSON.stringify(aiSettings);
    // Зеркало в localStorage — совместимость/откат; SSOT — файл.
    try { localStorage.setItem('ai_settings', json); } catch (e) { /* квота/приватный режим — не фатально */ }
    if (!window.isTauri) return;
    try {
        await tauriInvoke('set_ai_settings', { json });
    } catch (e) {
        systemLog('error', 'Не удалось сохранить настройки AI в файл: ' + e);
    }
}

function renderMarkdown(text) {
    if (!text) return "";
    let html = text.replace(/<think>[\s\S]*?<\/think>/gi, '');
    html = html.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    html = html.replace(/^### (.*$)/gim, '<h3>$1</h3>');
    html = html.replace(/^## (.*$)/gim, '<h2>$1</h2>');
    html = html.replace(/^# (.*$)/gim, '<h1>$1</h1>');
    html = html.replace(/\*\*(.*?)\*\*/gim, '<strong>$1</strong>');
    html = html.replace(/\*(.*?)\*/gim, '<em>$1</em>');
    html = html.replace(/^\s*[-*]\s+(.*$)/gim, '<li>$1</li>');
    html = html.replace(/(<li>.*?<\/li>(\s*<li>.*?<\/li>)*)/gims, '<ul>$1</ul>');
    html = html.split('\n').map(line => {
        if (line.trim() === '' || line.startsWith('<h') || line.startsWith('<ul') || line.startsWith('<li') || line.startsWith('</ul')) {
            return line;
        }
        return `${line}<br>`;
    }).join('\n');
    return html;
}

function cleanupInlineProgress(itemId) {
    window.currentGeneratingId = null;
    const container = document.getElementById(`summary-container-${itemId}`);
    if (container) container.innerHTML = '';
    const btnSummary = document.querySelector(`.action-summary[data-id="${itemId}"]`);
    if (btnSummary) btnSummary.classList.remove('hidden');
}

async function handleSummaryAction(itemId) {
    const item = findItemById(db, itemId);
    if (!item) return;

    if (item.summaryText) {
        currentSummaryItemId = item.id;
        window.currentModalSummaryText = null;
        document.getElementById('btn-delete-summary')?.classList.remove('hidden');
        document.getElementById('summary-content').innerHTML = renderMarkdown(item.summaryText);
        document.getElementById('summary-modal').classList.remove('hidden');
    } else {
        const engine = aiSettings.engine || 'local';
        if (engine === 'gateway') {
            if (!aiSettings.gatewayModel) {
                alert('Выберите облачную модель в Настройках (группа «Облачные роутеры» в едином списке моделей, кнопка ↻ обновляет список)!');
                document.getElementById('gear-btn').click();
                return;
            }
        } else if (!aiSettings.modelPath) {
            alert('Сначала выберите модель в Настройках (единый список: локальные .gguf или группа «Облачные роутеры»)!');
            document.getElementById('gear-btn').click();
            return;
        }

        if (window.currentGeneratingId) {
            alert('Уже идет генерация для другого видео! Дождитесь окончания или отмените её.');
            return;
        }

        window.currentGeneratingId = item.id;
        
        const container = document.getElementById(`summary-container-${item.id}`);
        const btnSummary = document.querySelector(`.action-summary[data-id="${item.id}"]`);
        if (btnSummary) btnSummary.classList.add('hidden');

        if (container) {
            container.innerHTML = `
                <div class="summary-progress-container" style="margin-top: 10px; background: #1a1a1a; padding: 10px; border-radius: 6px; border: 1px solid #333;">
                    <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px;">
                        <span id="summary-status-${item.id}" style="font-size: 12px; color: #3ea6ff; font-weight: bold;">Подготовка...</span>
                        <button class="action-stop-summary" data-id="${item.id}" style="background: #cc0000; color: #fff; border: none; padding: 4px 8px; border-radius: 4px; cursor: pointer; font-size: 11px;">⏹ Отмена</button>
                    </div>
                    <div style="width: 100%; height: 6px; background: #000; border-radius: 3px; overflow: hidden;">
                        <div id="summary-bar-${item.id}" style="width: 0%; height: 100%; background: #3ea6ff; transition: width 0.2s;"></div>
                    </div>
                </div>
            `;
        }
        
        try {
            const resultText = await tauriInvoke('start_processing', {
                modelPath: aiSettings.modelPath,
                gatewayModel: aiSettings.gatewayModel || '',
                engine: aiSettings.engine || 'local',
                url: item.url,
                includeTimestamps: aiSettings.includeTimestamps,
                contextSize: aiSettings.contextSize,
                kvQuantization: aiSettings.kvQuant
            });
            
            item.summaryText = resultText;
            await saveData();
            
            cleanupInlineProgress(item.id);
            openFolder(currentFolderId); 
            
            handleSummaryAction(item.id);
            
        } catch (e) {
            cleanupInlineProgress(item.id);
            if (String(e).includes('Отменено') || String(e).includes('Прервано')) {
                systemLog('warn', 'Генерация саммари отменена пользователем.');
            } else {
                alert('Ошибка генерации: ' + e);
                systemLog('error', 'Ошибка саммари: ' + e);
            }
        }
    }
}

window.openSummaryModalReadOnly = function (markdownText) {
    if (!markdownText) return;
    currentSummaryItemId = null;
    window.currentModalSummaryText = markdownText;
    document.getElementById('btn-delete-summary')?.classList.add('hidden');
    document.getElementById('summary-content').innerHTML = renderMarkdown(markdownText);
    document.getElementById('summary-modal').classList.remove('hidden');
};

function bookmarkNodeToSource(item) {
    let domain = '';
    try {
        domain = new URL(item.url).hostname.replace(/^www\./, '');
    } catch (_) {
        domain = item.channel || '';
    }
    const isYt = item.type === 'youtube';
    const videoId = isYt ? extractYouTubeId(item.url) : '';
    const previewImg = videoId ? `https://img.youtube.com/vi/${videoId}/mqdefault.jpg` : '';
    return {
        id: item.id || '',
        url: item.url,
        title: item.title || item.url,
        domain,
        note: item.intent || '',
        origin: 'bookmark',
        added_at: new Date().toISOString(),
        favicon: '',
        preview_img: previewImg,
        kind: isYt ? 'media' : '',
        use_case: '',
        tags: Array.isArray(item.tags) ? item.tags : [],
        summary_text: item.summaryText || ''
    };
}

window.removeMovedBookmarksByIds = async function (ids) {
    if (!Array.isArray(ids) || ids.length === 0) return;
    const targetSet = new Set(ids);
    const removedFolderIds = new Set();

    function collectFolderIds(folderNode) {
        removedFolderIds.add(folderNode.id);
        if (Array.isArray(folderNode.children)) {
            for (const c of folderNode.children) {
                if (c.type === 'folder') collectFolderIds(c);
            }
        }
    }

    function pruneAllInside(nodes) {
        const kept = [];
        for (const node of nodes) {
            if (node.type === 'folder') {
                if (node.id === 'root' || node.id === 'inbox') {
                    if (Array.isArray(node.children)) node.children = pruneAllInside(node.children);
                    kept.push(node);
                } else {
                    collectFolderIds(node);
                }
            }
        }
        return kept;
    }

    function pruneChildren(nodes) {
        const kept = [];
        for (const node of nodes) {
            if (targetSet.has(node.id)) {
                if (node.type === 'folder' && (node.id === 'root' || node.id === 'inbox')) {
                    if (Array.isArray(node.children)) node.children = pruneAllInside(node.children);
                    kept.push(node);
                } else if (node.type === 'folder') {
                    collectFolderIds(node);
                }
                continue;
            }
            if (node.type === 'folder' && Array.isArray(node.children)) {
                node.children = pruneChildren(node.children);
            }
            kept.push(node);
        }
        return kept;
    }

    db = pruneChildren(db);
    ids.forEach((id) => selectedIds.delete(id));
    await saveData();

    if (removedFolderIds.has(currentFolderId) || !findItemById(db, currentFolderId)) {
        openFolder('root');
    } else {
        openFolder(currentFolderId);
    }
};

function pinBookmarksToTaskByIds(ids) {
    if (!Array.isArray(ids) || ids.length === 0) return;
    if (typeof window.openAttachToTaskModal !== 'function') return;

    const sources = [];
    const seen = new Set();
    let defaultTitle = '';

    function walkNode(node) {
        if (!node) return;
        if (node.type === 'folder') {
            if (Array.isArray(node.children)) node.children.forEach(walkNode);
            return;
        }
        if (node.url && !seen.has(node.url)) {
            seen.add(node.url);
            sources.push(bookmarkNodeToSource(node));
        }
    }

    if (ids.length === 1) {
        const single = findItemById(db, ids[0]);
        if (single) defaultTitle = single.title || '';
    }
    ids.forEach((itemId) => walkNode(findItemById(db, itemId)));

    if (sources.length === 0) {
        alert('В выбранном элементе нет ссылок для перемещения.');
        return;
    }

    window.openAttachToTaskModal(sources, {
        defaultTitle: defaultTitle || sources[0].title || '',
        defaultLayer: 'frozen',
        defaultFriction: 'sticky',
        bookmarkIds: ids
    });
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

    if (target.classList.contains('action-stop-summary')) {
        if (isTauri) tauriInvoke('stop_processing').catch(e => systemLog('error', `Отмена не удалась: ${e.message || e}`));
        cleanupInlineProgress(id);
        return;
    }

    if (target.classList.contains('action-summary')) {
        handleSummaryAction(id);
        return;
    }

    if (target.classList.contains('action-pin-to-task')) {
        const ids = (selectedIds.has(id) && selectedIds.size > 1) ? Array.from(selectedIds) : [id];
        pinBookmarksToTaskByIds(ids);
        return;
    }

    if (target.classList.contains('action-open')) {
        const item = findItemById(db, id);
        if (item && item.type === 'folder') openFolder(id);
        else handleOpenLink(id, url);
    }
    else if (target.classList.contains('action-toggle')) toggleWatched(id);
    else if (target.classList.contains('action-edit')) renameItem(id);
    else if (target.classList.contains('action-delete')) deleteAnyItem(id);
}