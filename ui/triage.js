'use strict';

let triageEntries = [];
let triageSelectedIds = new Set();
let triageCollapsedClusters = new Set();
let triageViewMode = 'table';
let triageAiRunning = false;
let triageRefreshTimer = null;

let triageFilters = {
    query: '',
    status: '',
    kind: '',
    value_tier: '',
    browser_window: '',
    domain: '',
    tag: ''
};

let triageAiConfig = JSON.parse(localStorage.getItem('triage_ai_config')) || {
    mode: 'local_gguf',
    gatewayModel: '',
    modelChoice: '',
    apiBaseUrl: 'https://api.openai.com/v1',
    apiKey: '',
    apiModel: 'gpt-4o-mini'
};
triageAiConfig.gatewayModel = triageAiConfig.gatewayModel || '';
triageAiConfig.modelChoice = triageAiConfig.modelChoice || '';

/// Единое значение селекта модалки: сохранённый выбор, иначе настройка
/// Настроек (aiSettings), иначе ''.
function triageModelChoiceValue() {
    if (triageAiConfig.modelChoice) return triageAiConfig.modelChoice;
    return modelChoiceValue(aiSettings);
}

function saveTriageAiConfig() {
    localStorage.setItem('triage_ai_config', JSON.stringify(triageAiConfig));
}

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

function updateTriageBadges() {
    const pendingCount = triageEntries.filter((e) => (e.user?.status || 'pending') === 'pending').length;
    const sidebarBadge = document.getElementById('triage-sidebar-badge');
    if (sidebarBadge) {
        sidebarBadge.textContent = triageEntries.length > 0 ? `(${pendingCount}/${triageEntries.length})` : '';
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
    updateTriageBadges();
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
    window.isTriageViewActive = true;
    document.getElementById('welcome-screen')?.classList.add('hidden');
    document.getElementById('sidebar')?.classList.add('hidden');
    document.getElementById('main-content')?.classList.add('hidden');
    document.getElementById('settings-panel')?.classList.add('hidden');
    document.getElementById('tab-triage-page')?.classList.remove('hidden');
    refreshTriageData();
}

function closeTriagePage() {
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

function openAiModal() {
    const modal = document.getElementById('triage-ai-modal');
    if (!modal) return;
    const modeSel = document.getElementById('triage-ai-mode');
    const apiBox = document.getElementById('triage-ai-api-fields');
    const modelBox = document.getElementById('triage-ai-model-fields');
    const modelSel = document.getElementById('triage-ai-model-select');

    if (modeSel) modeSel.value = triageAiConfig.mode === 'openai_api' ? 'openai_api' : 'local_gguf';
    document.getElementById('triage-api-url').value = triageAiConfig.apiBaseUrl || 'https://api.openai.com/v1';
    document.getElementById('triage-api-key').value = triageAiConfig.apiKey || '';
    document.getElementById('triage-api-model').value = triageAiConfig.apiModel || 'gpt-4o-mini';

    const syncModeUi = () => {
        const isApi = modeSel.value === 'openai_api';
        apiBox?.classList.toggle('hidden', !isApi);
        modelBox?.classList.toggle('hidden', isApi);
        if (!isApi && modelSel) {
            // Каталоги общие с Настройками (actions.js); если облачные ещё
            // не подгружались — дёрнуть обновление, список достроится сам.
            if (!gatewayModelsCatalog) {
                refreshUnifiedModelSelect().catch((e) => {
                    systemLog('error', 'Не удалось загрузить список моделей: ' + e);
                });
            }
            fillUnifiedModelSelect(modelSel, triageModelChoiceValue());
        }
    };
    modeSel.onchange = syncModeUi;
    syncModeUi();
    modal.classList.remove('hidden');
}

async function runTabsAiAnalysis() {
    if (!window.isTauri || triageAiRunning) return;
    const modeSel = document.getElementById('triage-ai-mode');
    let mode = modeSel.value;
    const reanalyzeAll = document.getElementById('triage-ai-reanalyze').checked;

    // Единый список: тип модели определяет префикс значения (gateway:<combo>
    // → облачная, иначе локальный путь). Режим API — свободные поля ниже.
    let modelPath = '';
    let gatewayModel = '';
    if (mode !== 'openai_api') {
        const choice = document.getElementById('triage-ai-model-select')?.value || triageModelChoiceValue();
        const parsed = parseModelChoice(choice);
        mode = parsed.engine === 'gateway' ? 'cloud_gateway' : 'local_gguf';
        modelPath = parsed.modelPath;
        gatewayModel = parsed.gatewayModel;
        if (!modelPath && !gatewayModel) {
            alert('Не выбрана модель: выберите локальную .gguf или облачную (группа «Облачные роутеры») в едином списке выше, затем нажмите «Запустить».');
            return;
        }
        triageAiConfig.modelChoice = choice;
        triageAiConfig.gatewayModel = gatewayModel;
    }

    triageAiConfig.mode = mode;
    triageAiConfig.apiBaseUrl = document.getElementById('triage-api-url').value.trim();
    triageAiConfig.apiKey = document.getElementById('triage-api-key').value.trim();
    triageAiConfig.apiModel = document.getElementById('triage-api-model').value.trim();
    saveTriageAiConfig();

    document.getElementById('triage-ai-modal')?.classList.add('hidden');
    triageAiRunning = true;
    document.getElementById('triage-ai-banner')?.classList.remove('hidden');
    document.getElementById('triage-ai-status-text').textContent = 'Запуск AI-анализа…';
    document.getElementById('triage-ai-progress-fill').style.width = '5%';

    try {
        const res = await tauriInvoke('analyze_tabs_ai', {
            req: {
                mode,
                model_path: mode === 'openai_api' ? (aiSettings?.modelPath || '') : modelPath,
                gateway_model: mode === 'cloud_gateway' ? gatewayModel : '',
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
        if (res && res.errors > 0) {
            alert(`AI-анализ завершён. Обработано: ${res.processed}, ошибок: ${res.errors}.\nПоследняя ошибка: ${res.lastError}`);
        } else {
            showExportStatus(`✓ AI разметил: ${res?.processed || 0}`);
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

    document.getElementById('btn-triage-view-table')?.addEventListener('click', () => {
        triageViewMode = 'table';
        document.getElementById('btn-triage-view-table')?.classList.add('active');
        document.getElementById('btn-triage-view-map')?.classList.remove('active');
        renderTriageAll();
    });
    document.getElementById('btn-triage-view-map')?.addEventListener('click', () => {
        triageViewMode = 'map';
        document.getElementById('btn-triage-view-map')?.classList.add('active');
        document.getElementById('btn-triage-view-table')?.classList.remove('active');
        renderTriageAll();
    });

    document.getElementById('btn-triage-change-jsonl')?.addEventListener('click', async () => {
        if (!window.isTauri) return;
        const selected = await open({ filters: [{ name: 'JSONL', extensions: ['jsonl'] }] });
        if (selected) {
            await tauriInvoke('set_tabs_jsonl_path', { path: selected });
            await refreshTriageData();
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

    document.getElementById('btn-triage-run-ai')?.addEventListener('click', openAiModal);
    document.getElementById('btn-triage-ai-cancel')?.addEventListener('click', () => {
        document.getElementById('triage-ai-modal')?.classList.add('hidden');
    });
    document.getElementById('btn-triage-ai-start')?.addEventListener('click', runTabsAiAnalysis);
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