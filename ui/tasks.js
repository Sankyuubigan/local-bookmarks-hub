'use strict';

let tasksList = [];
let tasksSubTab = localStorage.getItem('tasks_sub_tab') || 'focus';
if (!['focus', 'frozen', 'archive'].includes(tasksSubTab)) tasksSubTab = 'focus';

let tasksFilters = {
    query: '',
    sphere: '',
    friction: ''
};

let activeTaskDrawerId = null;
let attachModalState = null;

function updateAppZoneBadges() {
    const active = tasksList.filter((t) => t.status === 'active');
    const coreOrWork = active.filter((t) => t.layer === 'core' || t.layer === 'normal').length;
    const frozen = active.filter((t) => t.layer === 'frozen').length;

    const tasksBadge = document.getElementById('nav-tasks-badge');
    if (tasksBadge) {
        tasksBadge.textContent = coreOrWork > 0 ? String(coreOrWork) : '';
    }

    const focusBadge = document.getElementById('tasks-tab-focus-badge');
    if (focusBadge) focusBadge.textContent = String(coreOrWork);
    const frozenBadge = document.getElementById('tasks-tab-frozen-badge');
    if (frozenBadge) frozenBadge.textContent = String(frozen);
    const archBadge = document.getElementById('tasks-tab-archive-badge');
    if (archBadge) archBadge.textContent = String(tasksList.length - active.length);
}

function getFilteredTasks() {
    const q = tasksFilters.query.toLowerCase().trim();
    return tasksList.filter((t) => {
        if (tasksFilters.sphere && (t.sphere || '').trim() !== tasksFilters.sphere) return false;
        if (tasksFilters.friction && (t.friction || 'ready') !== tasksFilters.friction) return false;
        if (q) {
            const hay = [
                t.title,
                t.sphere,
                t.goal,
                t.blocker,
                t.dead_ends,
                t.wake_condition,
                ...(t.sources || []).map((s) => `${s.title} ${s.url} ${s.note}`)
            ].join(' ').toLowerCase();
            if (!hay.includes(q)) return false;
        }
        return true;
    });
}

function findTaskById(id) {
    return tasksList.find((t) => t.id === id) || null;
}

function renderTasksAll() {
    updateAppZoneBadges();
    const filtered = getFilteredTasks();
    renderTasksSidebar(tasksList);
    renderTasksListContent(filtered);

    document.querySelectorAll('.tasks-subtab-btn').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.subtab === tasksSubTab);
    });

    if (activeTaskDrawerId) {
        const cur = findTaskById(activeTaskDrawerId);
        if (!cur) {
            activeTaskDrawerId = null;
            renderTaskDetailDrawer(null);
        } else {
            renderTaskDetailDrawer(cur);
        }
    }
}

async function persistTasksBrowserFallback() {
    if (!window.isTauri) {
        try { localStorage.setItem('tasks_local_db', JSON.stringify(tasksList)); } catch (_) {}
    }
}

async function refreshTasksData() {
    if (window.isTauri) {
        try {
            const path = await tauriInvoke('get_tasks_path');
            const pathEl = document.getElementById('tasks-file-path-display');
            if (pathEl) {
                pathEl.textContent = path;
                pathEl.title = path;
            }
            tasksList = await tauriInvoke('load_tasks');
        } catch (e) {
            systemLog('error', `Ошибка загрузки задач: ${e.message || e}`);
        }
    } else {
        try {
            tasksList = JSON.parse(localStorage.getItem('tasks_local_db') || '[]');
        } catch (_) {
            tasksList = [];
        }
    }
    renderTasksAll();
}

async function saveSingleTask(task) {
    if (window.isTauri) {
        const saved = await tauriInvoke('upsert_task', { task });
        const idx = tasksList.findIndex((t) => t.id === saved.id);
        if (idx !== -1) tasksList[idx] = saved;
        else tasksList.unshift(saved);
        return saved;
    } else {
        const now = new Date().toISOString();
        if (!task.id) task.id = 'task_' + Date.now();
        if (!task.created_at) task.created_at = now;
        task.updated_at = now;
        const idx = tasksList.findIndex((t) => t.id === task.id);
        if (idx !== -1) tasksList[idx] = task;
        else tasksList.unshift(task);
        await persistTasksBrowserFallback();
        return task;
    }
}

async function quickAddTask() {
    const titleInput = document.getElementById('task-quick-title');
    const layerSel = document.getElementById('task-quick-layer');
    const frictionSel = document.getElementById('task-quick-friction');
    const sphereInput = document.getElementById('task-quick-sphere');
    if (!titleInput) return;

    const title = titleInput.value.trim();
    if (!title) {
        titleInput.focus();
        return;
    }

    const layer = layerSel?.value || (tasksSubTab === 'frozen' ? 'frozen' : 'normal');
    const friction = frictionSel?.value || (layer === 'frozen' ? 'sticky' : 'ready');
    const sphere = sphereInput?.value.trim() || '';

    try {
        await saveSingleTask({
            id: '',
            title,
            layer,
            status: 'active',
            friction,
            sphere,
            goal: '',
            blocker: '',
            dead_ends: '',
            wake_condition: '',
            sources: []
        });
        titleInput.value = '';
        if (layer === 'frozen' && tasksSubTab !== 'frozen') {
            showExportStatus('🧊 Задача добавлена в Морозилку');
        } else {
            showExportStatus('✓ Задача добавлена');
        }
        renderTasksAll();
    } catch (e) {
        alert(`Не удалось создать задачу: ${e.message || e}`);
    }
}

function setTasksSubTab(tab) {
    tasksSubTab = tab;
    try { localStorage.setItem('tasks_sub_tab', tab); } catch (_) {}
    const layerSel = document.getElementById('task-quick-layer');
    if (layerSel) {
        layerSel.value = tab === 'frozen' ? 'frozen' : 'normal';
    }
    renderTasksAll();
}

window.syncAppZoneButtons = function (zone) {
    document.getElementById('nav-zone-tasks')?.classList.toggle('active', zone === 'tasks');
    document.getElementById('nav-zone-triage')?.classList.toggle('active', zone === 'triage');
    document.getElementById('nav-zone-bookmarks')?.classList.toggle('active', zone === 'bookmarks');
    document.getElementById('gear-btn')?.classList.toggle('active', zone === 'settings');
};

window.switchAppZone = function (zone) {
    if (!['tasks', 'triage', 'bookmarks'].includes(zone)) zone = 'tasks';
    if (window.activeAppZone && window.activeAppZone !== zone) {
        window.previousAppZone = window.activeAppZone;
    }
    window.activeAppZone = zone;
    window.isTriageViewActive = (zone === 'triage');

    document.getElementById('settings-panel')?.classList.add('hidden');
    document.getElementById('tasks-page')?.classList.add('hidden');
    document.getElementById('tab-triage-page')?.classList.add('hidden');
    document.getElementById('welcome-screen')?.classList.add('hidden');
    document.getElementById('sidebar')?.classList.add('hidden');
    document.getElementById('main-content')?.classList.add('hidden');

    window.syncAppZoneButtons(zone);

    if (zone === 'tasks') {
        document.getElementById('tasks-page')?.classList.remove('hidden');
        refreshTasksData();
    } else if (zone === 'triage') {
        document.getElementById('tab-triage-page')?.classList.remove('hidden');
        if (typeof refreshTriageData === 'function') refreshTriageData();
    } else if (zone === 'bookmarks') {
        if (currentFilePath || !window.isTauri) {
            showMainUI();
        } else {
            showWelcomeScreen();
        }
    }
};

function deduplicateSources(sources) {
    const out = [];
    const seen = new Set();
    for (const s of sources || []) {
        const norm = String(s.url || '').trim().replace(/#$/, '');
        if (!norm || seen.has(norm)) continue;
        seen.add(norm);
        out.push({
            id: s.id || '',
            url: String(s.url).trim(),
            title: String(s.title || s.url).trim(),
            domain: s.domain || '',
            note: s.note || '',
            origin: s.origin || 'manual',
            added_at: s.added_at || new Date().toISOString(),
            favicon: s.favicon || '',
            preview_img: s.preview_img || '',
            kind: s.kind || '',
            use_case: s.use_case || '',
            tags: Array.isArray(s.tags) ? s.tags : [],
            summary_text: s.summary_text || ''
        });
    }
    return out;
}

function renderAttachExistingTasksList() {
    const listEl = document.getElementById('attach-existing-tasks-list');
    const searchEl = document.getElementById('attach-task-search');
    if (!listEl) return;

    const q = (searchEl?.value || '').toLowerCase().trim();
    const order = { core: 0, normal: 1, frozen: 2 };
    const active = tasksList
        .filter((t) => t.status === 'active')
        .filter((t) => !q || `${t.title} ${t.sphere}`.toLowerCase().includes(q))
        .sort((a, b) => (order[a.layer] ?? 1) - (order[b.layer] ?? 1));

    if (active.length === 0) {
        listEl.innerHTML = `<div style="padding:12px; font-size:12px; color:#777;">Нет подходящих активных или замороженных задач — создайте новую ниже.</div>`;
        return;
    }

    const layerLabels = {
        core: '★ Core',
        normal: '⚡ В работе',
        frozen: '🧊 Морозилка'
    };

    listEl.innerHTML = active.map((t) => `
        <div class="attach-task-option js-attach-pick-task" data-id="${escTaskHtml(t.id)}">
            <div style="min-width:0; flex:1;">
                <div style="font-weight:600; color:#f1f1f1; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${escTaskHtml(t.title)}</div>
                <div style="font-size:11px; color:#888;">${escTaskHtml(layerLabels[t.layer] || t.layer)}${t.sphere ? ` · ${escTaskHtml(t.sphere)}` : ''}</div>
            </div>
            <span class="task-pill sources">🔗 ${t.sources?.length || 0}</span>
        </div>
    `).join('');
}

async function finalizeMovedSourcesAfterAttach() {
    const triageIds = attachModalState?.triageTabIds || [];
    if (triageIds.length > 0) {
        try {
            if (window.isTauri) {
                await tauriInvoke('delete_tab_entries', { ids: triageIds });
            }
            if (typeof triageEntries !== 'undefined' && Array.isArray(triageEntries)) {
                const idSet = new Set(triageIds);
                triageEntries = triageEntries.filter((e) => !idSet.has(e.id));
                if (typeof triageSelectedIds !== 'undefined') {
                    triageIds.forEach((id) => triageSelectedIds.delete(id));
                }
            }
            if (typeof renderTriageAll === 'function') renderTriageAll();
        } catch (e) {
            systemLog('error', `Не удалось удалить перенесённые вкладки из tabs.jsonl: ${e.message || e}`);
            alert(`Источники добавлены в задачу, но не удалось удалить вкладки из tabs.jsonl: ${e.message || e}`);
        }
    }

    const bmIds = attachModalState?.bookmarkIds || [];
    if (bmIds.length > 0 && typeof window.removeMovedBookmarksByIds === 'function') {
        try {
            await window.removeMovedBookmarksByIds(bmIds);
        } catch (e) {
            systemLog('error', `Не удалось удалить перенесённые закладки из БД: ${e.message || e}`);
            alert(`Источники добавлены в задачу, но не удалось удалить закладки из БД: ${e.message || e}`);
        }
    }
}

window.openAttachToTaskModal = async function (rawSources, options = {}) {
    const sources = deduplicateSources(rawSources);
    if (sources.length === 0) {
        alert('Не найдено ссылок для перемещения в задачу.');
        return;
    }

    if (tasksList.length === 0) {
        await refreshTasksData();
    }

    attachModalState = {
        sources,
        triageTabIds: Array.isArray(options.triageTabIds) ? options.triageTabIds : [],
        bookmarkIds: Array.isArray(options.bookmarkIds) ? options.bookmarkIds : [],
        selectedLayer: options.defaultLayer || 'frozen',
        selectedFriction: options.defaultFriction || 'sticky'
    };

    const preview = document.getElementById('attach-sources-preview');
    if (preview) {
        const itemsHtml = sources.slice(0, 6).map((s) => `<div>• ${escTaskHtml(s.title)}</div>`).join('');
        const more = sources.length > 6 ? `<div style="color:#888;">… и ещё ${sources.length - 6}</div>` : '';
        const moveHint = attachModalState.triageTabIds.length > 0
            ? 'Будут перемещены из разбора вкладок в задачу'
            : (attachModalState.bookmarkIds.length > 0
                ? 'Будут перемещены из закладок в задачу'
                : 'Источников к перемещению');
        preview.innerHTML = `<div style="font-weight:700; color:#7eb8f7; margin-bottom:4px;">${moveHint}: ${sources.length}</div>${itemsHtml}${more}`;
    }

    const searchInput = document.getElementById('attach-task-search');
    if (searchInput) searchInput.value = '';
    const titleInput = document.getElementById('attach-new-title');
    if (titleInput) titleInput.value = options.defaultTitle || sources[0].title || '';
    const sphereInput = document.getElementById('attach-new-sphere');
    if (sphereInput) sphereInput.value = options.defaultSphere || '';
    const noteInput = document.getElementById('attach-new-note');
    if (noteInput) noteInput.value = options.defaultNote || '';

    document.querySelectorAll('.js-attach-layer-btn').forEach((b) => {
        b.classList.toggle('active', b.dataset.layer === attachModalState.selectedLayer);
    });
    document.querySelectorAll('.js-attach-friction-btn').forEach((b) => {
        b.classList.toggle('active', b.dataset.friction === attachModalState.selectedFriction);
    });

    renderAttachExistingTasksList();
    document.getElementById('attach-task-modal')?.classList.remove('hidden');
};

function closeAttachToTaskModal() {
    document.getElementById('attach-task-modal')?.classList.add('hidden');
    attachModalState = null;
}

function setupTasksListeners() {
    document.getElementById('nav-zone-tasks')?.addEventListener('click', () => window.switchAppZone('tasks'));
    document.getElementById('nav-zone-triage')?.addEventListener('click', () => window.switchAppZone('triage'));
    document.getElementById('nav-zone-bookmarks')?.addEventListener('click', () => window.switchAppZone('bookmarks'));

    document.querySelectorAll('.tasks-subtab-btn').forEach((btn) => {
        btn.addEventListener('click', () => setTasksSubTab(btn.dataset.subtab));
    });

    document.getElementById('btn-task-quick-add')?.addEventListener('click', quickAddTask);
    document.getElementById('task-quick-title')?.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') quickAddTask();
    });
    document.getElementById('task-quick-sphere')?.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') quickAddTask();
    });

    document.getElementById('tasks-search-input')?.addEventListener('input', (e) => {
        tasksFilters.query = e.target.value || '';
        renderTasksAll();
    });

    document.getElementById('tasks-sidebar-facets')?.addEventListener('click', (e) => {
        if (e.target.id === 'btn-tasks-reset-filters') {
            tasksFilters = { query: '', sphere: '', friction: '' };
            const s = document.getElementById('tasks-search-input');
            if (s) s.value = '';
            renderTasksAll();
            return;
        }
        const btn = e.target.closest('[data-task-facet]');
        if (!btn) return;
        const key = btn.dataset.taskFacet;
        const val = btn.dataset.val;
        tasksFilters[key] = tasksFilters[key] === val ? '' : val;
        renderTasksAll();
    });

    document.getElementById('btn-tasks-drawer-close')?.addEventListener('click', () => {
        activeTaskDrawerId = null;
        renderTasksAll();
        renderTaskDetailDrawer(null);
    });

    document.getElementById('btn-tasks-change-file')?.addEventListener('click', async () => {
        if (!window.isTauri) return;
        const selected = await open({ filters: [{ name: 'JSON', extensions: ['json'] }] });
        if (selected) {
            await tauriInvoke('set_tasks_path', { path: selected });
            await refreshTasksData();
        }
    });

    document.getElementById('btn-tasks-export')?.addEventListener('click', async () => {
        if (!window.isTauri) return;
        const dest = await save({ filters: [{ name: 'JSON', extensions: ['json'] }], defaultPath: 'tasks_backup.json' });
        if (dest) {
            const cnt = await tauriInvoke('export_tasks_copy', { destPath: dest });
            showExportStatus(`✓ Экспортировано задач: ${cnt}`);
        }
    });

    document.getElementById('btn-tasks-import')?.addEventListener('click', async () => {
        if (!window.isTauri) return;
        const selected = await open({ filters: [{ name: 'JSON', extensions: ['json'] }] });
        if (selected) {
            const cnt = await tauriInvoke('import_tasks_file', { filePath: selected });
            await refreshTasksData();
            showExportStatus(`✓ Импортировано задач: ${cnt}`);
        }
    });

    const listHost = document.getElementById('tasks-list-host');
    if (listHost) {
        listHost.addEventListener('click', async (e) => {
            const doneBtn = e.target.closest('.js-task-done');
            if (doneBtn) {
                const t = findTaskById(doneBtn.dataset.id);
                if (!t) return;
                t.status = 'done';
                t.completed_at = new Date().toISOString();
                if (activeTaskDrawerId === t.id) activeTaskDrawerId = null;
                await saveSingleTask(t);
                renderTasksAll();
                showExportStatus('✔ Задача выполнена');
                return;
            }

            const starBtn = e.target.closest('.js-task-toggle-core');
            if (starBtn) {
                const t = findTaskById(starBtn.dataset.id);
                if (!t) return;
                t.layer = t.layer === 'core' ? 'normal' : 'core';
                await saveSingleTask(t);
                renderTasksAll();
                return;
            }

            const freezeBtn = e.target.closest('.js-task-freeze');
            if (freezeBtn) {
                const t = findTaskById(freezeBtn.dataset.id);
                if (!t) return;
                t.layer = 'frozen';
                await saveSingleTask(t);
                renderTasksAll();
                showExportStatus('🧊 Перенесено в Морозилку');
                return;
            }

            const unfreezeBtn = e.target.closest('.js-task-unfreeze');
            if (unfreezeBtn) {
                const t = findTaskById(unfreezeBtn.dataset.id);
                if (!t) return;
                t.layer = 'normal';
                await saveSingleTask(t);
                renderTasksAll();
                showExportStatus('⬆ Возвращено в Фокус');
                return;
            }

            const dropBtn = e.target.closest('.js-task-drop');
            if (dropBtn) {
                const t = findTaskById(dropBtn.dataset.id);
                if (!t) return;
                t.status = 'dropped';
                t.completed_at = new Date().toISOString();
                if (activeTaskDrawerId === t.id) activeTaskDrawerId = null;
                await saveSingleTask(t);
                renderTasksAll();
                return;
            }

            const restoreBtn = e.target.closest('.js-task-restore');
            if (restoreBtn) {
                const t = findTaskById(restoreBtn.dataset.id);
                if (!t) return;
                t.status = 'active';
                t.completed_at = null;
                await saveSingleTask(t);
                renderTasksAll();
                return;
            }

            const purgeBtn = e.target.closest('.js-task-purge');
            if (purgeBtn) {
                const id = purgeBtn.dataset.id;
                const ok = window.isTauri
                    ? await ask('Удалить эту задачу безвозвратно?', { title: 'Подтверждение', kind: 'warning' })
                    : confirm('Удалить задачу безвозвратно?');
                if (!ok) return;
                if (window.isTauri) await tauriInvoke('delete_tasks', { ids: [id] });
                tasksList = tasksList.filter((t) => t.id !== id);
                if (!window.isTauri) await persistTasksBrowserFallback();
                if (activeTaskDrawerId === id) activeTaskDrawerId = null;
                renderTasksAll();
                return;
            }

            const openDrawer = e.target.closest('.js-task-open-drawer');
            if (openDrawer) {
                activeTaskDrawerId = openDrawer.dataset.id;
                renderTasksAll();
            }
        });
    }

    const drawerBody = document.getElementById('tasks-drawer-body');
    if (drawerBody) {
        drawerBody.addEventListener('change', async (e) => {
            const fieldEl = e.target.closest('.js-drawer-field');
            if (!fieldEl || !activeTaskDrawerId) return;
            const task = findTaskById(activeTaskDrawerId);
            if (!task) return;
            const field = fieldEl.dataset.field;
            const val = fieldEl.value;
            if (field === 'title' && !val.trim()) {
                fieldEl.value = task.title;
                return;
            }
            task[field] = val;
            await saveSingleTask(task);
            updateAppZoneBadges();
            renderTasksSidebar(tasksList);
            renderTasksListContent(getFilteredTasks());
        });

        drawerBody.addEventListener('click', async (e) => {
            const openSrc = e.target.closest('.js-open-task-source');
            if (openSrc) {
                const url = openSrc.dataset.url;
                if (url) {
                    if (shellOpen) shellOpen(url);
                    else window.open(url, '_blank');
                }
                return;
            }

            const viewSum = e.target.closest('.js-view-task-source-summary');
            if (viewSum && activeTaskDrawerId) {
                const task = findTaskById(activeTaskDrawerId);
                const idx = parseInt(viewSum.dataset.idx, 10);
                const src = task?.sources?.[idx];
                if (src?.summary_text && typeof window.openSummaryModalReadOnly === 'function') {
                    window.openSummaryModalReadOnly(src.summary_text);
                }
                return;
            }

            const rmSrc = e.target.closest('.js-remove-task-source');
            if (rmSrc && activeTaskDrawerId) {
                const task = findTaskById(activeTaskDrawerId);
                if (!task) return;
                const idx = parseInt(rmSrc.dataset.idx, 10);
                if (!Number.isNaN(idx) && task.sources?.[idx]) {
                    const src = task.sources[idx];
                    const msg = `Удалить «${src.title || src.url}» из задачи?`;
                    const ok = window.isTauri
                        ? await ask(msg, { title: 'Подтверждение', kind: 'warning' })
                        : confirm(msg);
                    if (!ok) return;
                    task.sources.splice(idx, 1);
                    await saveSingleTask(task);
                    renderTasksAll();
                }
                return;
            }

            if (e.target.id === 'btn-drawer-add-source' && activeTaskDrawerId) {
                const task = findTaskById(activeTaskDrawerId);
                if (!task) return;
                const urlEl = document.getElementById('drawer-new-source-url');
                const titleEl = document.getElementById('drawer-new-source-title');
                const url = (urlEl?.value || '').trim();
                if (!url) return;
                const src = {
                    id: '',
                    url,
                    title: (titleEl?.value || '').trim() || url,
                    domain: '',
                    note: '',
                    origin: 'manual',
                    added_at: new Date().toISOString()
                };
                if (window.isTauri) {
                    const updated = await tauriInvoke('attach_sources_to_task', { taskId: task.id, sources: [src] });
                    const idx = tasksList.findIndex((t) => t.id === updated.id);
                    if (idx !== -1) tasksList[idx] = updated;
                } else {
                    task.sources = deduplicateSources([...(task.sources || []), src]);
                    await persistTasksBrowserFallback();
                }
                renderTasksAll();
            }
        });
    }

    // Модалка закрепления источников за задачей
    document.getElementById('attach-task-cancel')?.addEventListener('click', closeAttachToTaskModal);
    document.getElementById('attach-task-search')?.addEventListener('input', renderAttachExistingTasksList);

    document.querySelectorAll('.js-attach-layer-btn').forEach((btn) => {
        btn.addEventListener('click', () => {
            if (!attachModalState) return;
            attachModalState.selectedLayer = btn.dataset.layer;
            document.querySelectorAll('.js-attach-layer-btn').forEach((b) => b.classList.toggle('active', b === btn));
        });
    });

    document.querySelectorAll('.js-attach-friction-btn').forEach((btn) => {
        btn.addEventListener('click', () => {
            if (!attachModalState) return;
            attachModalState.selectedFriction = btn.dataset.friction;
            document.querySelectorAll('.js-attach-friction-btn').forEach((b) => b.classList.toggle('active', b === btn));
        });
    });

    document.getElementById('attach-existing-tasks-list')?.addEventListener('click', async (e) => {
        const opt = e.target.closest('.js-attach-pick-task');
        if (!opt || !attachModalState) return;
        const taskId = opt.dataset.id;
        try {
            if (window.isTauri) {
                const updated = await tauriInvoke('attach_sources_to_task', {
                    taskId,
                    sources: attachModalState.sources
                });
                const idx = tasksList.findIndex((t) => t.id === updated.id);
                if (idx !== -1) tasksList[idx] = updated;
            } else {
                const t = findTaskById(taskId);
                if (t) t.sources = deduplicateSources([...(t.sources || []), ...attachModalState.sources]);
                await persistTasksBrowserFallback();
            }
            await finalizeMovedSourcesAfterAttach();
            renderTasksAll();
            closeAttachToTaskModal();
            showExportStatus('📌 Закладки перемещены в задачу');
        } catch (err) {
            alert(`Ошибка перемещения: ${err.message || err}`);
        }
    });

    document.getElementById('attach-create-confirm')?.addEventListener('click', async () => {
        if (!attachModalState) return;
        const titleEl = document.getElementById('attach-new-title');
        const title = (titleEl?.value || '').trim();
        if (!title) {
            titleEl?.focus();
            return;
        }
        const sphere = (document.getElementById('attach-new-sphere')?.value || '').trim();
        const blocker = (document.getElementById('attach-new-note')?.value || '').trim();

        const newTask = {
            id: '',
            title,
            layer: attachModalState.selectedLayer || 'frozen',
            status: 'active',
            friction: attachModalState.selectedFriction || 'sticky',
            sphere,
            goal: '',
            blocker,
            dead_ends: '',
            wake_condition: '',
            sources: []
        };

        try {
            if (window.isTauri) {
                const created = await tauriInvoke('create_task_with_sources', {
                    task: newTask,
                    sources: attachModalState.sources
                });
                tasksList.unshift(created);
            } else {
                newTask.id = 'task_' + Date.now();
                newTask.sources = attachModalState.sources;
                tasksList.unshift(newTask);
                await persistTasksBrowserFallback();
            }
            await finalizeMovedSourcesAfterAttach();
            renderTasksAll();
            closeAttachToTaskModal();
            showExportStatus('📌 Дело создано, закладки перемещены');
        } catch (err) {
            alert(`Ошибка создания задачи: ${err.message || err}`);
        }
    });
}

async function initTasksModule() {
    setupTasksListeners();
    await refreshTasksData();
    if (window.isTauri && listen) {
        listen('tasks-updated', () => {
            refreshTasksData();
        });
    }
}