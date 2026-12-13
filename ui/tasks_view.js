'use strict';

function escTaskHtml(str) {
    if (str === null || str === undefined) return '';
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function formatTaskShortDate(iso) {
    if (!iso) return '';
    const ts = Date.parse(iso);
    if (Number.isNaN(ts)) return '';
    try {
        return new Date(ts).toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit', year: '2-digit' });
    } catch (_) {
        return '';
    }
}

function renderTasksSidebar(allTasks) {
    const host = document.getElementById('tasks-sidebar-facets');
    if (!host) return;

    const active = allTasks.filter((t) => t.status === 'active');
    const coreCnt = active.filter((t) => t.layer === 'core').length;
    const normalCnt = active.filter((t) => t.layer === 'normal').length;
    const frozenCnt = active.filter((t) => t.layer === 'frozen').length;
    const totalSources = allTasks.reduce((acc, t) => acc + (t.sources?.length || 0), 0);

    const sphereCounts = {};
    for (const t of active) {
        const s = (t.sphere || '').trim();
        if (!s) continue;
        sphereCounts[s] = (sphereCounts[s] || 0) + 1;
    }
    const spheres = Object.entries(sphereCounts).sort((a, b) => b[1] - a[1]);

    const frictionCounts = {
        ready: active.filter((t) => t.friction !== 'sticky').length,
        sticky: active.filter((t) => t.friction === 'sticky').length
    };

    const spheresHtml = spheres.length > 0
        ? `<div>
            <div class="facet-group-title">Сферы / проекты</div>
            <div class="facet-list">
                ${spheres.map(([name, cnt]) => {
                    const activeCls = tasksFilters.sphere === name ? 'active' : '';
                    return `<button class="facet-item ${activeCls}" data-task-facet="sphere" data-val="${escTaskHtml(name)}">
                        <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escTaskHtml(name)}</span>
                        <span class="facet-count">${cnt}</span>
                    </button>`;
                }).join('')}
            </div>
        </div>`
        : '';

    const datalist = document.getElementById('tasks-spheres-datalist');
    if (datalist) {
        datalist.innerHTML = spheres.map(([name]) => `<option value="${escTaskHtml(name)}"></option>`).join('');
    }

    host.innerHTML = `
        <div style="font-size:12px; color:#999; display:flex; justify-content:space-between; align-items:center;">
            <span>Сводка</span>
            <button id="btn-tasks-reset-filters" class="row-mini-link" style="color:#3ea6ff;">Сбросить</button>
        </div>
        <div style="display:grid; grid-template-columns:1fr 1fr; gap:6px; font-size:11px;">
            <div style="background:#1c2330; padding:7px 8px; border-radius:6px; border:1px solid #2b3a4f;">
                <div style="color:#7eb8f7;">★ Core</div>
                <div style="font-size:16px; font-weight:700; color:#fff;">${coreCnt}</div>
            </div>
            <div style="background:#1b1b1b; padding:7px 8px; border-radius:6px; border:1px solid #2a2a2a;">
                <div style="color:#aaa;">⚡ В работе</div>
                <div style="font-size:16px; font-weight:700; color:#fff;">${normalCnt}</div>
            </div>
            <div style="background:#17202b; padding:7px 8px; border-radius:6px; border:1px solid #27394d;">
                <div style="color:#8fd3ff;">🧊 Морозилка</div>
                <div style="font-size:16px; font-weight:700; color:#fff;">${frozenCnt}</div>
            </div>
            <div style="background:#1b1b1b; padding:7px 8px; border-radius:6px; border:1px solid #2a2a2a;">
                <div style="color:#aaa;">📌 Источников</div>
                <div style="font-size:16px; font-weight:700; color:#fff;">${totalSources}</div>
            </div>
        </div>
        <div>
            <div class="facet-group-title">Порог входа</div>
            <div class="facet-list">
                <button class="facet-item ${tasksFilters.friction === 'ready' ? 'active' : ''}" data-task-facet="friction" data-val="ready">
                    <span>🟢 Чисто</span>
                    <span class="facet-count">${frictionCounts.ready}</span>
                </button>
                <button class="facet-item ${tasksFilters.friction === 'sticky' ? 'active' : ''}" data-task-facet="friction" data-val="sticky">
                    <span>🧱 Вязко (затыки)</span>
                    <span class="facet-count">${frictionCounts.sticky}</span>
                </button>
            </div>
        </div>
        ${spheresHtml}
    `;
}

function renderTaskRowHtml(task, mode) {
    const isDrawerOpen = activeTaskDrawerId === task.id;
    const isCore = task.layer === 'core';
    const isSticky = task.friction === 'sticky';
    const srcCount = task.sources?.length || 0;
    const snippet = (task.blocker || '').trim() || (task.goal || '').trim();

    let actionsHtml = '';
    if (mode === 'focus') {
        actionsHtml = `
            <button class="task-act-btn freeze js-task-freeze" data-id="${escTaskHtml(task.id)}" title="Убрать в морозилку (FROZEN_ENERGY) без чувства вины">🧊 В морозилку</button>
            <button class="task-act-btn drop js-task-drop" data-id="${escTaskHtml(task.id)}" title="Отпустить задачу">🗑</button>
        `;
    } else if (mode === 'frozen') {
        actionsHtml = `
            <button class="task-act-btn promote js-task-unfreeze" data-id="${escTaskHtml(task.id)}" title="Вернуть в Фокус">⬆ В Фокус</button>
            <button class="task-act-btn drop js-task-drop" data-id="${escTaskHtml(task.id)}" title="Отпустить задачу">🗑</button>
        `;
    } else {
        actionsHtml = `
            <button class="task-act-btn promote js-task-restore" data-id="${escTaskHtml(task.id)}" title="Вернуть в активные">↩ Вернуть</button>
            <button class="task-act-btn drop js-task-purge" data-id="${escTaskHtml(task.id)}" title="Удалить навсегда">✕</button>
        `;
    }

    const statusPill = mode === 'archive'
        ? `<span class="task-pill ${task.status === 'done' ? 'status-done' : 'status-dropped'}">${task.status === 'done' ? '✔ Готово' : 'Отпущено'} ${formatTaskShortDate(task.completed_at)}</span>`
        : '';

    return `
    <div class="task-row ${isDrawerOpen ? 'active-drawer' : ''}" data-id="${escTaskHtml(task.id)}">
        ${mode !== 'archive'
            ? `<button class="task-done-btn js-task-done" data-id="${escTaskHtml(task.id)}" title="Отметить выполненным">✓</button>
               <button class="task-star-btn ${isCore ? 'is-core' : ''} js-task-toggle-core" data-id="${escTaskHtml(task.id)}" title="${isCore ? 'Убрать из Core' : 'Поднять в Core (Главное)'}">${isCore ? '★' : '☆'}</button>`
            : ''
        }
        <div class="task-row-main js-task-open-drawer" data-id="${escTaskHtml(task.id)}">
            <div class="task-row-title-line">
                <span class="task-row-title ${task.status === 'done' ? 'is-done' : ''}">${escTaskHtml(task.title)}</span>
                ${task.sphere ? `<span class="task-pill">${escTaskHtml(task.sphere)}</span>` : ''}
                ${isSticky && mode !== 'archive' ? `<span class="task-pill sticky">🧱 Вязко</span>` : ''}
                ${srcCount > 0 ? `<span class="task-pill sources">🔗 ${srcCount}</span>` : ''}
                ${statusPill}
            </div>
            ${snippet ? `<div class="task-row-sub">${task.blocker ? '🧱 ' : ''}${escTaskHtml(snippet)}</div>` : ''}
        </div>
        <div class="task-row-actions">
            ${actionsHtml}
        </div>
    </div>`;
}

function renderTasksListContent(filteredTasks) {
    const host = document.getElementById('tasks-list-host');
    if (!host) return;

    const quickAddBar = document.getElementById('tasks-quick-add-wrap');
    if (quickAddBar) {
        quickAddBar.classList.toggle('hidden', tasksSubTab === 'archive');
    }

    if (tasksSubTab === 'focus') {
        const active = filteredTasks.filter((t) => t.status === 'active');
        const coreTasks = active.filter((t) => t.layer === 'core');
        const normalTasks = active.filter((t) => t.layer === 'normal');

        host.innerHTML = `
            <div class="tasks-section tasks-core-section">
                <div class="tasks-section-head">
                    <span>★ Главное (Core)</span>
                    <span class="cluster-badge">${coreTasks.length}</span>
                </div>
                ${coreTasks.length > 0
                    ? coreTasks.map((t) => renderTaskRowHtml(t, 'focus')).join('')
                    : `<div class="tasks-empty-hint">Здесь живут самые важные задачи. Отметьте любую задачу звёздочкой ★ или создайте новую в слое Core.</div>`
                }
            </div>
            <div class="tasks-section">
                <div class="tasks-section-head">
                    <span>⚡ В работе</span>
                    <span class="cluster-badge">${normalTasks.length}</span>
                </div>
                ${normalTasks.length > 0
                    ? normalTasks.map((t) => renderTaskRowHtml(t, 'focus')).join('')
                    : `<div class="tasks-empty-hint">Список текущих дел пуст.</div>`
                }
            </div>
        `;
        return;
    }

    if (tasksSubTab === 'frozen') {
        const frozen = filteredTasks.filter((t) => t.status === 'active' && t.layer === 'frozen');
        host.innerHTML = `
            <div class="tasks-frozen-banner">
                🧊 <b>Морозилка (FROZEN_ENERGY)</b> — дела с затыками, нюансами или низкой мотивацией. Здесь нет сроков и просрочек: возвращайтесь к ним только когда появится ресурс и желание.
            </div>
            <div class="tasks-section">
                <div class="tasks-section-head">
                    <span>Замороженные задачи</span>
                    <span class="cluster-badge">${frozen.length}</span>
                </div>
                ${frozen.length > 0
                    ? frozen.map((t) => renderTaskRowHtml(t, 'frozen')).join('')
                    : `<div class="tasks-empty-hint">В морозилке пока пусто. Сюда можно в один клик убирать дела из Фокуса или прикреплять вкладки из Разбора.</div>`
                }
            </div>
        `;
        return;
    }

    const archived = filteredTasks.filter((t) => t.status === 'done' || t.status === 'dropped');
    host.innerHTML = `
        <div class="tasks-section">
            <div class="tasks-section-head">
                <span>Архив завершённых и отпущенных дел</span>
                <span class="cluster-badge">${archived.length}</span>
            </div>
            ${archived.length > 0
                ? archived.map((t) => renderTaskRowHtml(t, 'archive')).join('')
                : `<div class="tasks-empty-hint">Архив пока пуст.</div>`
            }
        </div>
    `;
}

const ORIGIN_LABELS = {
    triage: 'Разбор вкладок',
    bookmark: 'Закладки',
    manual: 'Вручную'
};

function renderTaskDetailDrawer(task) {
    const drawer = document.getElementById('tasks-detail-drawer');
    const body = document.getElementById('tasks-drawer-body');
    if (!drawer || !body) return;

    if (!task) {
        drawer.classList.add('hidden');
        body.innerHTML = '';
        return;
    }

    drawer.classList.remove('hidden');
    const sources = task.sources || [];

    const sourcesHtml = sources.length > 0
        ? sources.map((src, idx) => {
            const localThumb = (typeof toAssetUrl === 'function') ? toAssetUrl(src.preview_local) : '';
            const localFav = (typeof toAssetUrl === 'function') ? toAssetUrl(src.favicon_local) : '';
            const thumbUrl = localThumb || src.preview_img || '';
            const favUrl = localFav || src.favicon || '';
            const tags = Array.isArray(src.tags) ? src.tags : [];
            const kind = (src.kind || '').trim();
            const thumbHtml = thumbUrl
                ? `<div class="task-source-thumb js-open-task-source" data-url="${escTaskHtml(src.url)}" title="Открыть ссылку">${typeof thumbImgTag === 'function' ? thumbImgTag(thumbUrl, favUrl, '') : `<img src="${escTaskHtml(thumbUrl)}" alt="">`}</div>`
                : (favUrl
                    ? `<div class="task-source-favbox js-open-task-source" data-url="${escTaskHtml(src.url)}" title="Открыть ссылку">${typeof thumbImgTag === 'function' ? thumbImgTag(favUrl, '', '') : `<img src="${escTaskHtml(favUrl)}" alt="">`}</div>`
                    : '');
            return `
            <div class="task-source-card">
                ${thumbHtml}
                <div class="task-source-main">
                    <div class="task-source-title js-open-task-source" data-url="${escTaskHtml(src.url)}">${escTaskHtml(src.title || src.url)}</div>
                    <div class="task-source-meta">
                        ${kind ? `<span class="kind-badge kind-${escTaskHtml(kind)}">${escTaskHtml((typeof KIND_LABELS !== 'undefined' && KIND_LABELS[kind]) || kind)}</span>` : ''}
                        ${src.domain ? `<span class="domain-chip">${escTaskHtml(src.domain)}</span>` : ''}
                        <span>${escTaskHtml(ORIGIN_LABELS[src.origin] || src.origin || 'Ссылка')}</span>
                    </div>
                    ${src.note ? `<div class="task-source-note">${escTaskHtml(src.note)}</div>` : ''}
                    ${src.use_case ? `<div class="task-source-usecase">💡 ${escTaskHtml(src.use_case)}</div>` : ''}
                    ${tags.length > 0 ? `<div class="task-source-tags">${tags.map((t) => `<span class="row-tag">#${escTaskHtml(t)}</span>`).join('')}</div>` : ''}
                    ${src.summary_text ? `<div style="margin-top:5px;"><button class="cluster-mini-btn js-view-task-source-summary" data-idx="${idx}" style="color:#7ee787;">🧠 Читать саммари</button></div>` : ''}
                </div>
                <button class="cluster-mini-btn js-remove-task-source" data-idx="${idx}" title="Удалить источник из задачи">✕</button>
            </div>`;
        }).join('')
        : `<div style="font-size:12px; color:#777;">В этой задаче пока нет сохранённых закладок и ссылок.</div>`;

    body.innerHTML = `
        <div class="drawer-field">
            <label>Название задачи</label>
            <input type="text" class="drawer-input js-drawer-field" data-field="title" value="${escTaskHtml(task.title)}">
        </div>
        <div class="drawer-grid-2">
            <div class="drawer-field">
                <label>Слой</label>
                <select class="drawer-select js-drawer-field" data-field="layer">
                    <option value="core" ${task.layer === 'core' ? 'selected' : ''}>★ Главное (Core)</option>
                    <option value="normal" ${task.layer === 'normal' ? 'selected' : ''}>⚡ В работе</option>
                    <option value="frozen" ${task.layer === 'frozen' ? 'selected' : ''}>🧊 Морозилка</option>
                </select>
            </div>
            <div class="drawer-field">
                <label>Порог входа</label>
                <select class="drawer-select js-drawer-field" data-field="friction">
                    <option value="ready" ${task.friction !== 'sticky' ? 'selected' : ''}>🟢 Чисто</option>
                    <option value="sticky" ${task.friction === 'sticky' ? 'selected' : ''}>🧱 Вязко (затыки)</option>
                </select>
            </div>
        </div>
        <div class="drawer-field">
            <label>Сфера / проект</label>
            <input type="text" class="drawer-input js-drawer-field" data-field="sphere" list="tasks-spheres-datalist" value="${escTaskHtml(task.sphere || '')}" placeholder="Сфера или проект…">
        </div>
        <div class="drawer-field">
            <label>🎯 Цель (Goal)</label>
            <textarea class="drawer-textarea js-drawer-field" data-field="goal" placeholder="Зачем это нужно и какой итоговый результат ожидается…">${escTaskHtml(task.goal || '')}</textarea>
        </div>
        <div class="drawer-field">
            <label>🧱 Где застрял / Нюансы (Blocker)</label>
            <textarea class="drawer-textarea js-drawer-field" data-field="blocker" placeholder="Конкретное препятствие, ошибка или сложный нюанс…">${escTaskHtml(task.blocker || '')}</textarea>
        </div>
        <div class="drawer-field">
            <label>🚫 Проверенные тупики (Dead Ends)</label>
            <textarea class="drawer-textarea js-drawer-field" data-field="dead_ends" placeholder="Что уже проверено и не сработало…">${escTaskHtml(task.dead_ends || '')}</textarea>
        </div>
        <div class="drawer-field">
            <label>⚡ Условие возврата</label>
            <input type="text" class="drawer-input js-drawer-field" data-field="wake_condition" value="${escTaskHtml(task.wake_condition || '')}" placeholder="При каких условиях или настрое вернуться к задаче…">
        </div>

        <div class="drawer-sources-box">
            <div style="display:flex; justify-content:space-between; align-items:center;">
                <span style="font-size:12px; font-weight:700; color:#ddd;">📎 Сохранённые вкладки и ссылки (${sources.length})</span>
            </div>
            ${sourcesHtml}
            <div class="task-source-add-row">
                <input type="text" id="drawer-new-source-url" class="drawer-input" placeholder="https://… (добавить ссылку вручную)">
                <div style="display:flex; gap:6px;">
                    <input type="text" id="drawer-new-source-title" class="drawer-input" placeholder="Название (необязательно)" style="flex:1;">
                    <button class="triage-btn primary" id="btn-drawer-add-source" style="padding:6px 12px;">＋</button>
                </div>
            </div>
        </div>
    `;
}