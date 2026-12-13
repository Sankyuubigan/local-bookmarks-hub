'use strict';

let triageEntries = [];
let triageSelectedIds = new Set();
let triageCollapsedClusters = new Set();
let triageViewMode = localStorage.getItem('triage_view_mode') === 'table' ? 'table' : 'map';
let triageAiRunning = false;
let triageRefreshTimer = null;

// Пользовательские кластеры (реестр): пустые острова карты должны существовать
// без единой записи, а кластер в Storage — только ai.cluster у записей, пустой
// кластер там не живёт. Реестр — localStorage (имена в порядке создания).
// Корзина — зарезервированное имя, живёт как обычный кластер в ai.cluster.
const TRIAGE_TRASH_NAME = '🗑 Корзина';
const TRIAGE_DEFAULT_CLUSTER = 'Общее / Неразобрано';
let triageUserClusters = [];
try {
    const parsed = JSON.parse(localStorage.getItem('triage_user_clusters') || '[]');
    if (Array.isArray(parsed)) {
        triageUserClusters = parsed.filter((n) => typeof n === 'string' && n.trim() && n !== TRIAGE_TRASH_NAME);
    }
} catch (e) { /* битый реестр не должен ронять страницу */ }

// Фиксированный порядок кластеров: перетаскивание вкладок между островами
// и изменение их количества не меняют расположение кластеров на экране.
let triageClusterOrder = [];
try {
    const parsedOrder = JSON.parse(localStorage.getItem('triage_cluster_order') || '[]');
    if (Array.isArray(parsedOrder)) {
        const seenOrder = new Set();
        for (const n of parsedOrder) {
            if (typeof n === 'string') {
                const clean = n.trim();
                if (clean && clean !== TRIAGE_TRASH_NAME && !seenOrder.has(clean)) {
                    seenOrder.add(clean);
                    triageClusterOrder.push(clean);
                }
            }
        }
    }
} catch (e) { /* битый порядок не должен ронять страницу */ }

function saveTriageUserClusters() {
    try {
        localStorage.setItem('triage_user_clusters', JSON.stringify(triageUserClusters));
    } catch (e) { /* localStorage недоступен — реестр живёт только в памяти */ }
}

function saveTriageClusterOrder() {
    try {
        localStorage.setItem('triage_cluster_order', JSON.stringify(triageClusterOrder));
    } catch (e) { /* localStorage недоступен — порядок живёт только в памяти */ }
}

function syncTriageClusterOrder(entries) {
    const seen = new Set(triageClusterOrder);
    let changed = false;
    const add = (name) => {
        const clean = typeof name === 'string' ? name.trim() : '';
        if (!clean || clean === TRIAGE_TRASH_NAME || seen.has(clean)) return;
        seen.add(clean);
        triageClusterOrder.push(clean);
        changed = true;
    };
    for (const n of triageUserClusters) add(n);
    for (const e of entries || []) add((e.ai?.cluster || '').trim() || TRIAGE_DEFAULT_CLUSTER);
    if (changed) saveTriageClusterOrder();
}

function getEmptyTriageClusterNames() {
    const nonEmpty = new Set(
        triageEntries.map((e) => (e.ai?.cluster || '').trim() || TRIAGE_DEFAULT_CLUSTER)
    );
    return triageClusterOrder.filter((name) => name !== TRIAGE_TRASH_NAME && !nonEmpty.has(name));
}

function pruneEmptyTriageClusters({ keepUserClusters = true } = {}) {
    const nonEmpty = new Set(
        triageEntries.map((e) => (e.ai?.cluster || '').trim() || TRIAGE_DEFAULT_CLUSTER)
    );
    const userSet = new Set(triageUserClusters);
    const nextOrder = triageClusterOrder.filter((name) => {
        if (nonEmpty.has(name)) return true;
        return keepUserClusters && userSet.has(name);
    });
    if (nextOrder.length !== triageClusterOrder.length) {
        triageClusterOrder = nextOrder;
        saveTriageClusterOrder();
    }
    if (!keepUserClusters) {
        const nextUser = triageUserClusters.filter((name) => nonEmpty.has(name));
        if (nextUser.length !== triageUserClusters.length) {
            triageUserClusters = nextUser;
            saveTriageUserClusters();
        }
    }
}

function updateEmptyClustersButton() {
    const btn = document.getElementById('btn-triage-clear-empty');
    if (!btn) return;
    const empty = getEmptyTriageClusterNames();
    if (empty.length > 0 && triageEntries.length > 0) {
        btn.textContent = `🧹 Убрать пустые (${empty.length})`;
        btn.classList.remove('hidden');
    } else {
        btn.classList.add('hidden');
    }
}

function reorderTriageCluster(sourceName, targetName, insertAfter) {
    if (!sourceName || !targetName || sourceName === targetName) return;
    if (sourceName === TRIAGE_TRASH_NAME || targetName === TRIAGE_TRASH_NAME) return;
    const next = triageClusterOrder.filter((n) => n !== sourceName);
    const targetIdx = next.indexOf(targetName);
    if (targetIdx === -1) return;
    next.splice(insertAfter ? targetIdx + 1 : targetIdx, 0, sourceName);
    triageClusterOrder = next;
    saveTriageClusterOrder();
    renderTriageAll();
}

function setTriageViewMode(mode) {
    triageViewMode = mode;
    try { localStorage.setItem('triage_view_mode', mode); } catch (e) { /* как выше */ }
    document.getElementById('btn-triage-view-table')?.classList.toggle('active', mode === 'table');
    document.getElementById('btn-triage-view-map')?.classList.toggle('active', mode === 'map');
    renderTriageAll();
}

let triageFilters = {
    query: '',
    status: '',
    kind: '',
    value_tier: '',
    browser_window: '',
    domain: '',
    tag: ''
};

// API-поля из старой модалки удалены вместе с ней (модель теперь — только
// из Настроек); ключи сохранены в конфиге для совместимости запроса.
let triageAiConfig = JSON.parse(localStorage.getItem('triage_ai_config')) || {
    apiBaseUrl: 'https://api.openai.com/v1',
    apiKey: '',
    apiModel: 'gpt-4o-mini'
};

function getFilteredTriageEntries() {
    const q = triageFilters.query.toLowerCase().trim();
    return triageEntries.filter((e) => {
        if (triageFilters.status && (e.user?.status || 'pending') !== triageFilters.status) return false;
        if (triageFilters.kind && (e.ai?.kind || '') !== triageFilters.kind) return false;
        if (triageFilters.value_tier && (e.ai?.value_tier || '') !== triageFilters.value_tier) return false;
        if (triageFilters.browser_window && (e.browser_window || '') !== triageFilters.browser_window) return false;
        if (triageFilters.domain && (e.domain || '') !== triageFilters.domain) return false;
        if (triageFilters.tag && !(e.ai?.tags || []).includes(triageFilters.tag)) return false;

        if (q) {
            const hay = [
                e.title,
                e.url,
                e.domain,
                e.description,
                e.ai?.cluster,
                e.ai?.summary,
                e.ai?.use_case,
                ...(e.ai?.tags || []),
                ...(e.ai?.key_terms || []),
                e.user?.intent,
                e.raw_text
            ].join(' ').toLowerCase();
            if (!hay.includes(q)) return false;
        }
        return true;
    });
}

function triageEntryToTaskSource(entry) {
    const noteParts = [];
    if (entry.user?.intent) noteParts.push(entry.user.intent);
    const aiSum = entry.ai?.summary || entry.description || '';
    if (aiSum && aiSum !== entry.user?.intent) noteParts.push(aiSum);

    return {
        id: entry.id || '',
        url: entry.url,
        title: entry.title || entry.url,
        domain: entry.domain || '',
        note: noteParts.join(' — '),
        origin: 'triage',
        added_at: new Date().toISOString(),
        favicon: entry.favicon || '',
        preview_img: entry.preview_img || entry.screenshot_img || '',
        kind: entry.ai?.kind || '',
        use_case: entry.ai?.use_case || '',
        tags: Array.isArray(entry.ai?.tags) ? entry.ai.tags : [],
        summary_text: ''
    };
}

function updateTriageBadges() {
    const pendingCount = triageEntries.filter((e) => (e.user?.status || 'pending') === 'pending').length;
    const sidebarBadge = document.getElementById('triage-sidebar-badge');
    if (sidebarBadge) {
        sidebarBadge.textContent = triageEntries.length > 0 ? `(${pendingCount}/${triageEntries.length})` : '';
    }
    const navBadge = document.getElementById('nav-triage-badge');
    if (navBadge) {
        navBadge.textContent = triageEntries.length > 0 ? `${pendingCount}/${triageEntries.length}` : '';
    }
    const headerStats = document.getElementById('triage-header-stats');
    if (headerStats) {
        const aiDone = triageEntries.filter((e) => !!(e.ai?.summary || '').trim()).length;
        const inDb = triageEntries.filter((e) => e.user?.status === 'archived_to_db').length;
        headerStats.textContent = `Всего: ${triageEntries.length} | AI: ${aiDone} | В БД: ${inDb}`;
    }
}

function updateBulkBar() {
    const bar = document.getElementById('triage-bulk-bar');
    const lbl = document.getElementById('triage-bulk-count');
    if (!bar || !lbl) return;
    if (triageSelectedIds.size > 0) {
        bar.classList.remove('hidden');
        lbl.textContent = `Выбрано: ${triageSelectedIds.size}`;
    } else {
        bar.classList.add('hidden');
    }
}

function renderTriageAll() {
    syncTriageClusterOrder(triageEntries);
    updateTriageBadges();
    updateEmptyClustersButton();
    const filtered = getFilteredTriageEntries();
    renderTriageFacets(triageEntries, filtered);
    if (triageViewMode === 'map') {
        renderTriageClusterMap(filtered);
    } else {
        renderTriageTable(filtered);
    }
    updateBulkBar();
}

async function refreshTriageData() {
    if (!window.isTauri) return;
    try {
        const path = await tauriInvoke('get_tabs_jsonl_path');
        const pathEl = document.getElementById('triage-jsonl-path-display');
        if (pathEl) {
            pathEl.textContent = path;
            pathEl.title = path;
        }
        triageEntries = await tauriInvoke('load_tabs_jsonl');
        renderTriageAll();
    } catch (e) {
        systemLog('error', `Ошибка загрузки tabs.jsonl: ${e.message || e}`);
    }
}

function scheduleTriageRefresh(immediate = false) {
    // Во время активного AI-анализа НЕ сносим DOM: renderTriageAll пересоздаёт
    // таблицу каждые 200 мс по tab-triage-updated и рвёт фокус/текст ввода
    // intent/target_folder (баг спеца №5). Во время runs — только прогресс-
    // баннер; полный рефреш при finished (и в finally runTabsAiAnalysis).
    if (triageAiRunning && !immediate) {
        return;
    }
    if (triageRefreshTimer) {
        clearTimeout(triageRefreshTimer);
        triageRefreshTimer = null;
    }
    if (immediate) {
        refreshTriageData();
    } else {
        triageRefreshTimer = setTimeout(() => {
            triageRefreshTimer = null;
            refreshTriageData();
        }, 200);
    }
}

function openTriagePage() {
    if (typeof window.switchAppZone === 'function') {
        window.switchAppZone('triage');
        return;
    }
    window.isTriageViewActive = true;
    document.getElementById('tasks-page')?.classList.add('hidden');
    document.getElementById('welcome-screen')?.classList.add('hidden');
    document.getElementById('sidebar')?.classList.add('hidden');
    document.getElementById('main-content')?.classList.add('hidden');
    document.getElementById('settings-panel')?.classList.add('hidden');
    document.getElementById('tab-triage-page')?.classList.remove('hidden');
    refreshTriageData();
}

function closeTriagePage() {
    if (typeof window.switchAppZone === 'function') {
        window.switchAppZone(window.previousAppZone || 'tasks');
        return;
    }
    window.isTriageViewActive = false;
    document.getElementById('tab-triage-page')?.classList.add('hidden');
    if (currentFilePath || !window.isTauri) {
        showMainUI();
    } else {
        showWelcomeScreen();
    }
}

function findOrCreateFolderInDb(folderTitle) {
    const title = (folderTitle || '').trim();
    if (!title) {
        return findItemById(db, 'inbox') || db[0];
    }
    function searchByTitle(nodes) {
        for (const n of nodes) {
            if (n.type === 'folder' && n.title === title) return n;
            if (n.children) {
                const sub = searchByTitle(n.children);
                if (sub) return sub;
            }
        }
        return null;
    }
    let folder = searchByTitle(db);
    if (!folder) {
        folder = {
            id: 'folder_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
            type: 'folder',
            title,
            children: []
        };
        db.push(folder);
    }
    if (!folder.children) folder.children = [];
    return folder;
}

function buildSummaryTextForBookmark(entry) {
    const parts = [];
    if (entry.user?.intent) parts.push(`**Зачем сохранено:** ${entry.user.intent}`);
    if (entry.ai?.summary) parts.push(`**Суть:** ${entry.ai.summary}`);
    if (entry.ai?.use_case) parts.push(`**Применение:** ${entry.ai.use_case}`);
    if (entry.ai?.tags?.length) parts.push(`**Теги:** ${entry.ai.tags.map((t) => `#${t}`).join(' ')}`);
    return parts.join('\n\n');
}

async function pushEntriesToMainDb(entriesToSave, overrideFolderName = null) {
    if (!entriesToSave || entriesToSave.length === 0) return;
    if (window.isTauri && !currentFilePath) {
        alert('Сначала откройте или создайте основную БД (.json) на экране приветствия, чтобы переносить туда вкладки.');
        return;
    }

    let added = 0;
    const nowIso = new Date().toISOString();

    for (const entry of entriesToSave) {
        const folderName = overrideFolderName || entry.user?.target_folder || entry.ai?.cluster || '📥 Входящие';
        const folder = findOrCreateFolderInDb(folderName);
        if (!folder) continue;

        const isYt = entry.url.includes('youtube.com') || entry.url.includes('youtu.be');
        const bm = {
            id: 'bm_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7),
            type: isYt ? 'youtube' : 'page',
            url: entry.url,
            title: entry.title || entry.url,
            channel: entry.domain || '',
            uploadDate: null,
            watched: false,
            tags: entry.ai?.tags || [],
            intent: entry.user?.intent || '',
            summaryText: buildSummaryTextForBookmark(entry)
        };

        const idx = folder.children.findIndex((b) => b.url === bm.url);
        if (idx !== -1) folder.children.splice(idx, 1);
        folder.children.unshift(bm);

        entry.user = entry.user || {};
        entry.user.status = 'archived_to_db';
        entry.user.target_folder = folder.title;
        entry.user.saved_to_db_at = nowIso;
        await tauriInvoke('update_tab_entry', { entry });
        added++;
    }

    await saveData();
    if (typeof renderFolders === 'function') renderFolders();
    renderTriageAll();
    showExportStatus(`✓ В БД сохранено: ${added}`);
}

async function persistEntryUpdate(entry) {
    if (!entry || !window.isTauri) return;
    try {
        await tauriInvoke('update_tab_entry', { entry });
    } catch (e) {
        systemLog('error', `Ошибка сохранения вкладки: ${e.message || e}`);
    }
}

function findEntryById(id) {
    return triageEntries.find((e) => e.id === id) || null;
}

// Перемещение одной записи в кластер с оптимистичным обновлением UI:
// локально двигаем сразу, при ошибке сохранения откатываем и честно пишем в лог.
async function moveEntryToCluster(entry, clusterName) {
    const prevRaw = entry.ai?.cluster || '';
    const prevEffective = prevRaw.trim() || TRIAGE_DEFAULT_CLUSTER;
    if (prevEffective === clusterName && prevRaw.trim() === clusterName) return;
    entry.ai = entry.ai || {};
    entry.ai.cluster = clusterName;
    renderTriageAll();
    if (window.isTauri) {
        try {
            await tauriInvoke('update_tab_entry', { entry });
        } catch (e) {
            entry.ai.cluster = prevRaw;
            systemLog('error', `Не удалось переместить вкладку в «${clusterName}»: ${e.message || e}`);
            renderTriageAll();
        }
    }
}

// Батч-перемещение записей кластера (удаление кластера → записи в корзину).
// Последовательно: объёмы вкладок малы, а один render в конце не рвёт фокус.
async function moveEntriesToCluster(entries, clusterName) {
    for (const entry of entries) {
        entry.ai = entry.ai || {};
        entry.ai.cluster = clusterName;
        await persistEntryUpdate(entry);
    }
    renderTriageAll();
}

async function runTabsAiAnalysis() {
    if (!window.isTauri || triageAiRunning) return;
    const reanalyzeAll = document.getElementById('triage-ai-reanalyze')?.checked || false;

    // Модель — выбранная в Настройках (единый список local+gateway):
    // gateway → cloud_gateway+gatewayModel, иначе local_gguf+modelPath.
    const parsed = parseModelChoice(modelChoiceValue(aiSettings));
    const mode = parsed.engine === 'gateway' ? 'cloud_gateway' : 'local_gguf';
    const modelPath = parsed.modelPath;
    const gatewayModel = parsed.gatewayModel;
    if (!modelPath && !gatewayModel) {
        alert('Не выбрана модель: открой Настройки (шестерёнка) и выбери модель в едином списке «Модель» — локальную .gguf или облачную из группы «Облачные роутеры».');
        return;
    }

    triageAiRunning = true;
    document.getElementById('triage-ai-banner')?.classList.remove('hidden');
    document.getElementById('triage-ai-status-text').textContent = 'Запуск AI-анализа…';
    document.getElementById('triage-ai-progress-fill').style.width = '5%';

    try {
        const res = await tauriInvoke('analyze_tabs_ai', {
            req: {
                mode,
                model_path: modelPath,
                gateway_model: gatewayModel,
                context_size: aiSettings?.contextSize || 8192,
                kv_quantization: !!aiSettings?.kvQuant,
                api_base_url: triageAiConfig.apiBaseUrl,
                api_key: triageAiConfig.apiKey,
                api_model: triageAiConfig.apiModel,
                target_ids: triageSelectedIds.size > 0 ? Array.from(triageSelectedIds) : null,
                reanalyze_all: reanalyzeAll
            }
        });
        await refreshTriageData();
        if (reanalyzeAll) {
            pruneEmptyTriageClusters({ keepUserClusters: true });
            renderTriageAll();
        } else {
            const hasDefaultItems = triageEntries.some(
                (e) => ((e.ai?.cluster || '').trim() || TRIAGE_DEFAULT_CLUSTER) === TRIAGE_DEFAULT_CLUSTER
            );
            if (!hasDefaultItems && triageClusterOrder.includes(TRIAGE_DEFAULT_CLUSTER)) {
                triageClusterOrder = triageClusterOrder.filter((n) => n !== TRIAGE_DEFAULT_CLUSTER);
                saveTriageClusterOrder();
                renderTriageAll();
            }
        }
        const bd = res?.errorBreakdown || {};
        const bdText = ` (транспорт: ${bd.transport || 0}, пустой length: ${bd.empty_length || 0}, парсинг JSON: ${bd.json_parse || 0})`;
        const batchesText = res?.batches ? ` Запросов к модели: ${res.batches}` : '';
        if (res && res.errors > 0) {
            systemLog('warn', `AI-разметка: обработано ${res.processed}, ошибок ${res.errors}${bdText}.${batchesText} Последняя ошибка: ${res.lastError}`);
            alert(`AI-анализ завершён. Обработано: ${res.processed}, ошибок: ${res.errors}.\nРазбивка по причинам:${bdText}\nПоследняя ошибка: ${res.lastError}`);
        } else {
            showExportStatus(`✓ AI разметил: ${res?.processed || 0}${batchesText}`);
        }
    } catch (e) {
        const msg = String(e);
        if (msg.includes('отменён')) {
            systemLog('warn', msg);
        } else {
            alert(`Ошибка AI-разметки: ${msg}`);
            systemLog('error', `Ошибка AI-разметки вкладок: ${msg}`);
        }
    } finally {
        triageAiRunning = false;
        document.getElementById('triage-ai-banner')?.classList.add('hidden');
    }
}

function setupTriageListeners() {
    document.getElementById('btn-open-triage')?.addEventListener('click', openTriagePage);
    document.getElementById('btn-welcome-triage')?.addEventListener('click', openTriagePage);
    document.getElementById('btn-triage-back')?.addEventListener('click', closeTriagePage);
    document.getElementById('btn-triage-refresh')?.addEventListener('click', refreshTriageData);

    document.getElementById('btn-triage-view-table')?.addEventListener('click', () => setTriageViewMode('table'));
    document.getElementById('btn-triage-view-map')?.addEventListener('click', () => setTriageViewMode('map'));
    // Стартовая подсветка кнопки вида — по сохранённому режиму (дефолт map).
    document.getElementById('btn-triage-view-table')?.classList.toggle('active', triageViewMode === 'table');
    document.getElementById('btn-triage-view-map')?.classList.toggle('active', triageViewMode === 'map');

    document.getElementById('btn-triage-new-cluster')?.addEventListener('click', async () => {
        const raw = await customPrompt('Имя нового кластера:', '');
        if (raw === null) return;
        const name = raw.trim();
        if (!name) return;
        if (name === TRIAGE_TRASH_NAME || name === TRIAGE_DEFAULT_CLUSTER) {
            systemLog('error', `Имя «${name}» зарезервировано`);
            return;
        }
        const taken = new Set([...triageClusterOrder, ...triageUserClusters]);
        for (const e of triageEntries) taken.add((e.ai?.cluster || '').trim() || TRIAGE_DEFAULT_CLUSTER);
        if (taken.has(name)) {
            systemLog('error', `Кластер «${name}» уже существует`);
            return;
        }
        triageUserClusters.push(name);
        saveTriageUserClusters();
        if (!triageClusterOrder.includes(name)) {
            triageClusterOrder.push(name);
            saveTriageClusterOrder();
        }
        setTriageViewMode('map');
    });

    document.getElementById('btn-triage-clear-empty')?.addEventListener('click', () => {
        pruneEmptyTriageClusters({ keepUserClusters: false });
        renderTriageAll();
    });

    document.getElementById('btn-triage-change-jsonl')?.addEventListener('click', async () => {
        if (!window.isTauri) return;
        const selected = await open({ filters: [{ name: 'JSONL', extensions: ['jsonl'] }] });
        if (selected) {
            await tauriInvoke('set_tabs_jsonl_path', { path: selected });
            await refreshTriageData();
            pruneEmptyTriageClusters({ keepUserClusters: true });
            renderTriageAll();
        }
    });

    document.getElementById('btn-triage-import-jsonl')?.addEventListener('click', async () => {
        if (!window.isTauri) return;
        const selected = await open({ filters: [{ name: 'JSONL / JSON', extensions: ['jsonl', 'json'] }] });
        if (selected) {
            try {
                const count = await tauriInvoke('import_tabs_jsonl_file', { filePath: selected });
                await refreshTriageData();
                showExportStatus(`✓ Импортировано вкладок: ${count}`);
            } catch (e) {
                alert(`Ошибка импорта JSONL: ${e.message || e}`);
            }
        }
    });

    document.getElementById('btn-triage-export-jsonl')?.addEventListener('click', async () => {
        if (!window.isTauri) return;
        const dest = await save({ filters: [{ name: 'JSONL', extensions: ['jsonl'] }], defaultPath: 'tabs_backup.jsonl' });
        if (dest) {
            try {
                const cnt = await tauriInvoke('export_tabs_jsonl_copy', { destPath: dest });
                showExportStatus(`✓ Экспортировано: ${cnt}`);
            } catch (e) {
                alert(`Ошибка экспорта JSONL: ${e.message || e}`);
            }
        }
    });

    document.getElementById('btn-triage-run-ai')?.addEventListener('click', runTabsAiAnalysis);
    document.getElementById('btn-triage-ai-stop')?.addEventListener('click', () => {
        if (window.isTauri) tauriInvoke('stop_tabs_ai').catch(() => {});
    });

    document.getElementById('btn-triage-push-keep')?.addEventListener('click', async () => {
        const list = triageSelectedIds.size > 0
            ? triageEntries.filter((e) => triageSelectedIds.has(e.id))
            : triageEntries.filter((e) => e.user?.status === 'keep');
        if (list.length === 0) {
            alert('Нет вкладок со статусом Keep или выделенных строк.');
            return;
        }
        await pushEntriesToMainDb(list);
    });

    document.getElementById('btn-triage-raw-close')?.addEventListener('click', () => {
        document.getElementById('triage-raw-modal')?.classList.add('hidden');
    });

    document.getElementById('triage-search-input')?.addEventListener('input', (e) => {
        triageFilters.query = e.target.value || '';
        renderTriageAll();
    });

    // Массовые действия для выделенных строк
    document.getElementById('btn-triage-bulk-keep')?.addEventListener('click', async () => {
        for (const id of triageSelectedIds) {
            const entry = findEntryById(id);
            if (entry) { entry.user.status = 'keep'; await persistEntryUpdate(entry); }
        }
        renderTriageAll();
    });
    document.getElementById('btn-triage-bulk-later')?.addEventListener('click', async () => {
        for (const id of triageSelectedIds) {
            const entry = findEntryById(id);
            if (entry) { entry.user.status = 'later'; await persistEntryUpdate(entry); }
        }
        renderTriageAll();
    });
    document.getElementById('btn-triage-bulk-drop')?.addEventListener('click', async () => {
        for (const id of triageSelectedIds) {
            const entry = findEntryById(id);
            if (entry) { entry.user.status = 'drop'; await persistEntryUpdate(entry); }
        }
        renderTriageAll();
    });
    document.getElementById('btn-triage-bulk-push')?.addEventListener('click', async () => {
        const items = triageEntries.filter((e) => triageSelectedIds.has(e.id));
        await pushEntriesToMainDb(items);
    });
    document.getElementById('btn-triage-bulk-to-task')?.addEventListener('click', () => {
        const items = triageEntries.filter((e) => triageSelectedIds.has(e.id));
        if (items.length === 0 || typeof window.openAttachToTaskModal !== 'function') return;
        window.openAttachToTaskModal(items.map(triageEntryToTaskSource), {
            defaultTitle: items.length === 1 ? (items[0].title || '') : '',
            defaultLayer: 'frozen',
            defaultFriction: 'sticky',
            triageTabIds: items.map((x) => x.id)
        });
    });
    document.getElementById('btn-triage-bulk-delete')?.addEventListener('click', async () => {
        if (triageSelectedIds.size === 0) return;
        const ok = window.isTauri
            ? await ask(`Удалить ${triageSelectedIds.size} вкладок из tabs.jsonl?`, { title: 'Подтверждение', kind: 'warning' })
            : confirm(`Удалить ${triageSelectedIds.size} вкладок?`);
        if (!ok) return;
        const ids = Array.from(triageSelectedIds);
        await tauriInvoke('delete_tab_entries', { ids });
        triageEntries = triageEntries.filter((e) => !triageSelectedIds.has(e.id));
        triageSelectedIds.clear();
        renderTriageAll();
    });
    document.getElementById('btn-triage-bulk-clear')?.addEventListener('click', () => {
        triageSelectedIds.clear();
        renderTriageAll();
    });

    // Фасеты
    document.getElementById('triage-facets-content')?.addEventListener('click', (e) => {
        if (e.target.id === 'btn-triage-reset-filters') {
            triageFilters = { query: '', status: '', kind: '', value_tier: '', browser_window: '', domain: '', tag: '' };
            const search = document.getElementById('triage-search-input');
            if (search) search.value = '';
            renderTriageAll();
            return;
        }
        const btn = e.target.closest('[data-facet]');
        if (!btn) return;
        const key = btn.dataset.facet;
        const val = btn.dataset.val;
        triageFilters[key] = (triageFilters[key] === val) ? '' : val;
        renderTriageAll();
    });

    // Делегирование событий контента
    const contentHost = document.getElementById('triage-content-host');
    if (contentHost) {
        contentHost.addEventListener('click', async (e) => {
            const entryToTask = e.target.closest('.js-entry-to-task');
            if (entryToTask) {
                e.stopPropagation();
                const entry = findEntryById(entryToTask.dataset.id);
                if (entry && typeof window.openAttachToTaskModal === 'function') {
                    window.openAttachToTaskModal([triageEntryToTaskSource(entry)], {
                        defaultTitle: entry.title || entry.domain || '',
                        defaultLayer: 'frozen',
                        defaultFriction: 'sticky',
                        defaultNote: entry.user?.intent || '',
                        triageTabIds: [entry.id]
                    });
                }
                return;
            }

            const clusterToTask = e.target.closest('.js-cluster-to-task');
            if (clusterToTask) {
                e.stopPropagation();
                const cname = clusterToTask.dataset.cluster;
                const items = getFilteredTriageEntries().filter((x) => ((x.ai?.cluster || '').trim() || TRIAGE_DEFAULT_CLUSTER) === cname);
                if (items.length > 0 && typeof window.openAttachToTaskModal === 'function') {
                    window.openAttachToTaskModal(items.map(triageEntryToTaskSource), {
                        defaultTitle: cname,
                        defaultLayer: 'frozen',
                        defaultFriction: 'sticky',
                        triageTabIds: items.map((x) => x.id)
                    });
                }
                return;
            }

            const openEl = e.target.closest('.js-open-tab');
            if (openEl) {
                const url = openEl.dataset.url;
                if (url) {
                    if (shellOpen) shellOpen(url);
                    else window.open(url, '_blank');
                }
                return;
            }

            const tagEl = e.target.closest('.js-filter-tag');
            if (tagEl) {
                const tag = tagEl.dataset.tag;
                triageFilters.tag = (triageFilters.tag === tag) ? '' : tag;
                renderTriageAll();
                return;
            }

            const statusBtn = e.target.closest('.js-set-status');
            if (statusBtn) {
                const entry = findEntryById(statusBtn.dataset.id);
                if (!entry) return;
                const next = statusBtn.dataset.status;
                entry.user = entry.user || {};
                entry.user.status = (entry.user.status === next) ? 'pending' : next;
                await persistEntryUpdate(entry);
                renderTriageAll();
                return;
            }

            const pushOne = e.target.closest('.js-push-one-db');
            if (pushOne) {
                const entry = findEntryById(pushOne.dataset.id);
                if (entry) await pushEntriesToMainDb([entry]);
                return;
            }

            const delOne = e.target.closest('.js-delete-one');
            if (delOne) {
                const id = delOne.dataset.id;
                await tauriInvoke('delete_tab_entries', { ids: [id] });
                triageEntries = triageEntries.filter((x) => x.id !== id);
                triageSelectedIds.delete(id);
                renderTriageAll();
                return;
            }

            const editTags = e.target.closest('.js-edit-tags');
            if (editTags) {
                const entry = findEntryById(editTags.dataset.id);
                if (!entry) return;
                const raw = await customPrompt('Теги через запятую:', (entry.ai?.tags || []).join(', '));
                if (raw !== null) {
                    entry.ai = entry.ai || {};
                    entry.ai.tags = raw.split(',').map((s) => s.trim().replace(/^#/, '').toLowerCase()).filter(Boolean);
                    await persistEntryUpdate(entry);
                    renderTriageAll();
                }
                return;
            }

            const editCluster = e.target.closest('.js-edit-cluster');
            if (editCluster) {
                const entry = findEntryById(editCluster.dataset.id);
                if (!entry) return;
                const nextCluster = await customPrompt('Кластер (группа):', entry.ai?.cluster || '');
                if (nextCluster !== null && nextCluster.trim()) {
                    entry.ai = entry.ai || {};
                    entry.ai.cluster = nextCluster.trim();
                    await persistEntryUpdate(entry);
                    renderTriageAll();
                }
                return;
            }

            const inspectBtn = e.target.closest('.js-inspect-raw');
            if (inspectBtn) {
                const entry = findEntryById(inspectBtn.dataset.id);
                if (!entry) return;
                document.getElementById('triage-raw-title').textContent = entry.title || entry.url;
                document.getElementById('triage-raw-url').textContent = entry.url;
                document.getElementById('triage-raw-body').textContent = entry.raw_text || '(Текст не извлечён)';
                document.getElementById('triage-raw-modal')?.classList.remove('hidden');
                return;
            }

            const clusterSel = e.target.closest('.js-cluster-select');
            if (clusterSel) {
                e.stopPropagation();
                const cname = clusterSel.dataset.cluster;
                const items = getFilteredTriageEntries().filter((x) => ((x.ai?.cluster || '').trim() || 'Общее / Неразобрано') === cname);
                const allSelected = items.length > 0 && items.every((x) => triageSelectedIds.has(x.id));
                items.forEach((x) => {
                    if (allSelected) triageSelectedIds.delete(x.id);
                    else triageSelectedIds.add(x.id);
                });
                renderTriageAll();
                return;
            }

            const clusterKeep = e.target.closest('.js-cluster-keep');
            if (clusterKeep) {
                e.stopPropagation();
                const cname = clusterKeep.dataset.cluster;
                const items = getFilteredTriageEntries().filter((x) => ((x.ai?.cluster || '').trim() || 'Общее / Неразобрано') === cname);
                for (const x of items) {
                    x.user = x.user || {};
                    x.user.status = 'keep';
                    await persistEntryUpdate(x);
                }
                renderTriageAll();
                return;
            }

            const clusterPush = e.target.closest('.js-cluster-push');
            if (clusterPush) {
                e.stopPropagation();
                const cname = clusterPush.dataset.cluster;
                const items = getFilteredTriageEntries().filter((x) => ((x.ai?.cluster || '').trim() || 'Общее / Неразобрано') === cname);
                await pushEntriesToMainDb(items, cname);
                return;
            }

            const toggleCluster = e.target.closest('.js-toggle-cluster');
            if (toggleCluster && !e.target.closest('.cluster-actions')) {
                const cname = toggleCluster.dataset.cluster;
                if (triageCollapsedClusters.has(cname)) triageCollapsedClusters.delete(cname);
                else triageCollapsedClusters.add(cname);
                renderTriageAll();
            }
        });

        contentHost.addEventListener('change', async (e) => {
            if (e.target.classList.contains('js-row-select')) {
                const id = e.target.dataset.id;
                if (e.target.checked) triageSelectedIds.add(id);
                else triageSelectedIds.delete(id);
                e.target.closest('.triage-row')?.classList.toggle('selected', e.target.checked);
                updateBulkBar();
                return;
            }
            if (e.target.classList.contains('js-edit-intent')) {
                const entry = findEntryById(e.target.dataset.id);
                if (entry) {
                    entry.user = entry.user || {};
                    entry.user.intent = e.target.value;
                    await persistEntryUpdate(entry);
                }
                return;
            }
            if (e.target.classList.contains('js-edit-folder')) {
                const entry = findEntryById(e.target.dataset.id);
                if (entry) {
                    entry.user = entry.user || {};
                    entry.user.target_folder = e.target.value.trim();
                    await persistEntryUpdate(entry);
                }
            }
        });

        // Переименование кластера (✏️ в шапке острова): новое имя — на месте старого в порядке и реестре.
        contentHost.addEventListener('click', async (e) => {
            const renameCluster = e.target.closest('.js-rename-cluster');
            if (renameCluster) {
                e.stopPropagation();
                const cname = renameCluster.dataset.cluster;
                if (!cname || cname === TRIAGE_TRASH_NAME || cname === TRIAGE_DEFAULT_CLUSTER) return;
                const raw = await customPrompt('Новое имя кластера:', cname);
                if (raw === null) return;
                const next = raw.trim();
                if (!next || next === cname) return;
                if (next === TRIAGE_TRASH_NAME || next === TRIAGE_DEFAULT_CLUSTER) {
                    systemLog('error', `Имя «${next}» зарезервировано`);
                    return;
                }
                const taken = new Set([...triageClusterOrder, ...triageUserClusters]);
                for (const x of triageEntries) taken.add((x.ai?.cluster || '').trim() || TRIAGE_DEFAULT_CLUSTER);
                taken.delete(cname);
                if (taken.has(next)) {
                    systemLog('error', `Кластер «${next}» уже существует`);
                    return;
                }
                if (triageUserClusters.includes(cname)) {
                    triageUserClusters = triageUserClusters.map((n) => (n === cname ? next : n));
                } else {
                    triageUserClusters.push(next);
                }
                saveTriageUserClusters();
                if (triageClusterOrder.includes(cname)) {
                    triageClusterOrder = triageClusterOrder.map((n) => (n === cname ? next : n));
                } else {
                    triageClusterOrder.push(next);
                }
                saveTriageClusterOrder();
                const items = triageEntries.filter((x) => ((x.ai?.cluster || '').trim() || TRIAGE_DEFAULT_CLUSTER) === cname);
                await moveEntriesToCluster(items, next);
                return;
            }

            const delCluster = e.target.closest('.js-delete-cluster');
            if (delCluster) {
                e.stopPropagation();
                const cname = delCluster.dataset.cluster;
                if (!cname || cname === TRIAGE_TRASH_NAME) return;
                const items = triageEntries.filter((x) => ((x.ai?.cluster || '').trim() || TRIAGE_DEFAULT_CLUSTER) === cname);
                if (cname === TRIAGE_DEFAULT_CLUSTER && items.length > 0) return;
                if (items.length > 0) {
                    const ok = window.isTauri
                        ? await ask(`Удалить кластер «${cname}»? ${items.length} записей переедут в «${TRIAGE_TRASH_NAME}».`, { title: 'Удаление кластера', kind: 'warning' })
                        : confirm(`Удалить кластер «${cname}»? Записей: ${items.length} — переедут в корзину.`);
                    if (!ok) return;
                }
                triageUserClusters = triageUserClusters.filter((n) => n !== cname);
                saveTriageUserClusters();
                triageClusterOrder = triageClusterOrder.filter((n) => n !== cname);
                saveTriageClusterOrder();
                if (items.length > 0) {
                    await moveEntriesToCluster(items, TRIAGE_TRASH_NAME);
                } else {
                    renderTriageAll();
                }
                return;
            }

            // Очистка корзины: записи удаляются полностью (решение юзера).
            const clearTrash = e.target.closest('.js-clear-trash');
            if (clearTrash) {
                e.stopPropagation();
                const items = triageEntries.filter((x) => (x.ai?.cluster || '').trim() === TRIAGE_TRASH_NAME);
                if (items.length === 0) return;
                const ok = window.isTauri
                    ? await ask(`Удалить ${items.length} записей из корзины безвозвратно?`, { title: 'Очистка корзины', kind: 'warning' })
                    : confirm(`Удалить ${items.length} записей из корзины безвозвратно?`);
                if (!ok) return;
                const ids = items.map((x) => x.id);
                await tauriInvoke('delete_tab_entries', { ids });
                triageEntries = triageEntries.filter((x) => !ids.includes(x.id));
                for (const id of ids) triageSelectedIds.delete(id);
                renderTriageAll();
            }
        });

        // HTML5 drag&drop:
        // 1) карточек между кластерами (и в корзину);
        // 2) самих островов за ручку ⠿ для ручной расстановки фиксированного порядка.
        let dragCardId = null;
        let dragClusterName = null;
        let dragClusterAfter = false;
        contentHost.addEventListener('dragstart', (e) => {
            const handle = e.target.closest('.js-cluster-drag-handle');
            if (handle) {
                dragClusterName = handle.dataset.cluster || null;
                dragCardId = null;
                handle.closest('.map-island')?.classList.add('map-island-dragging');
                e.dataTransfer.effectAllowed = 'move';
                e.dataTransfer.setData('text/plain', dragClusterName || '');
                const hdr = handle.closest('.map-island-header');
                if (hdr && e.dataTransfer.setDragImage) {
                    e.dataTransfer.setDragImage(hdr, 16, 16);
                }
                return;
            }
            const card = e.target.closest('.map-card');
            if (!card) return;
            dragCardId = card.dataset.id;
            dragClusterName = null;
            card.classList.add('map-card-dragging');
            e.dataTransfer.effectAllowed = 'move';
            e.dataTransfer.setData('text/plain', card.dataset.id || '');
        });
        contentHost.addEventListener('dragend', () => {
            contentHost.querySelectorAll('.map-card-dragging').forEach((el) => el.classList.remove('map-card-dragging'));
            contentHost.querySelectorAll('.map-island-dragging').forEach((el) => el.classList.remove('map-island-dragging'));
            contentHost.querySelectorAll('.drop-over, .cluster-drop-before, .cluster-drop-after').forEach((el) => {
                el.classList.remove('drop-over', 'cluster-drop-before', 'cluster-drop-after');
            });
            dragCardId = null;
            dragClusterName = null;
        });
        contentHost.addEventListener('dragover', (e) => {
            if (dragClusterName) {
                const island = e.target.closest('.map-island.js-drop-target');
                if (!island || island.dataset.cluster === dragClusterName) return;
                e.preventDefault();
                e.dataTransfer.dropEffect = 'move';
                const rect = island.getBoundingClientRect();
                dragClusterAfter = e.clientX >= rect.left + rect.width / 2;
                contentHost.querySelectorAll('.cluster-drop-before, .cluster-drop-after').forEach((el) => {
                    if (el !== island) el.classList.remove('cluster-drop-before', 'cluster-drop-after');
                });
                island.classList.toggle('cluster-drop-before', !dragClusterAfter);
                island.classList.toggle('cluster-drop-after', dragClusterAfter);
                return;
            }
            const target = e.target.closest('.js-drop-target');
            if (!target || !dragCardId) return;
            e.preventDefault();
            e.dataTransfer.dropEffect = 'move';
            contentHost.querySelectorAll('.drop-over').forEach((el) => {
                if (el !== target) el.classList.remove('drop-over');
            });
            target.classList.add('drop-over');
        });
        contentHost.addEventListener('dragleave', (e) => {
            const island = e.target.closest('.map-island.js-drop-target');
            if (dragClusterName && island && !island.contains(e.relatedTarget)) {
                island.classList.remove('cluster-drop-before', 'cluster-drop-after');
            }
            const target = e.target.closest('.js-drop-target');
            if (target && !target.contains(e.relatedTarget)) target.classList.remove('drop-over');
        });
        contentHost.addEventListener('drop', async (e) => {
            contentHost.querySelectorAll('.drop-over, .cluster-drop-before, .cluster-drop-after').forEach((el) => {
                el.classList.remove('drop-over', 'cluster-drop-before', 'cluster-drop-after');
            });
            if (dragClusterName) {
                const island = e.target.closest('.map-island.js-drop-target');
                const source = dragClusterName;
                const after = dragClusterAfter;
                dragClusterName = null;
                if (!island) return;
                e.preventDefault();
                e.stopPropagation();
                const targetCluster = island.dataset.cluster;
                if (targetCluster && targetCluster !== source) {
                    reorderTriageCluster(source, targetCluster, after);
                }
                return;
            }
            const target = e.target.closest('.js-drop-target');
            if (!target || !dragCardId) return;
            e.preventDefault();
            e.stopPropagation();
            const entry = findEntryById(dragCardId);
            dragCardId = null;
            if (entry && typeof entry.id === 'string') {
                await moveEntryToCluster(entry, target.dataset.cluster || TRIAGE_DEFAULT_CLUSTER);
            }
        });

        // Увеличенное ховер-превью при наведении на миниатюру
        const zoomEl = document.getElementById('triage-thumb-zoom');
        const zoomImg = document.getElementById('triage-zoom-img');
        const zoomCap = document.getElementById('triage-zoom-cap');
        contentHost.addEventListener('mouseover', (e) => {
            const img = e.target.closest('.js-triage-thumb');
            if (!img || !zoomEl || !zoomImg) return;
            zoomImg.src = img.dataset.zoomSrc || '';
            zoomCap.textContent = img.dataset.zoomTitle || '';
            zoomEl.classList.remove('hidden');
        });
        contentHost.addEventListener('mousemove', (e) => {
            if (!zoomEl || zoomEl.classList.contains('hidden')) return;
            const x = Math.min(window.innerWidth - 320, e.clientX + 18);
            const y = Math.min(window.innerHeight - 250, e.clientY + 18);
            zoomEl.style.left = `${Math.max(10, x)}px`;
            zoomEl.style.top = `${Math.max(10, y)}px`;
        });
        contentHost.addEventListener('mouseout', (e) => {
            if (e.target.closest('.js-triage-thumb') && zoomEl) {
                zoomEl.classList.add('hidden');
            }
        });
    }
}

document.addEventListener('DOMContentLoaded', () => {
    setupTriageListeners();
    if (window.isTauri) {
        refreshTriageData();
        if (listen) {
            listen('tab-triage-updated', (ev) => {
                const finished = !!(ev.payload && ev.payload.finished);
                scheduleTriageRefresh(finished);
            });
            listen('tab-triage-batch-done', (ev) => {
                scheduleTriageRefresh(true);
                const total = ev.payload?.total ?? 0;
                showExportStatus(`✓ Собрано вкладок: ${total}`);
            });
            listen('tabs-ai-progress', (ev) => {
                const p = ev.payload || {};
                const statusEl = document.getElementById('triage-ai-status-text');
                const barEl = document.getElementById('triage-ai-progress-fill');
                if (statusEl && p.message) statusEl.textContent = p.message;
                if (barEl && p.total > 0) {
                    const pct = Math.max(5, Math.min(100, Math.round((p.current / p.total) * 100)));
                    barEl.style.width = `${pct}%`;
                }
            });
        }
    }
});