'use strict';

function escapeHtml(str) {
    if (str === null || str === undefined) return '';
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function formatRelativeTime(iso) {
    if (!iso) return '';
    const ts = Date.parse(iso);
    if (Number.isNaN(ts)) return '';
    const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
    if (diffSec < 3600) return `${Math.max(1, Math.floor(diffSec / 60))}м назад`;
    if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}ч назад`;
    const days = Math.floor(diffSec / 86400);
    if (days < 30) return `${days}д назад`;
    return `${Math.floor(days / 30)}мес назад`;
}

function getFaviconUrl(entry) {
    if (entry.favicon && (entry.favicon.startsWith('http') || entry.favicon.startsWith('data:'))) {
        return entry.favicon;
    }
    if (entry.domain) {
        return `https://www.google.com/s2/favicons?domain=${encodeURIComponent(entry.domain)}&sz=64`;
    }
    return '';
}

// Локальный кэш картинок (thumb_cache/ на Rust): путь файла -> asset URL.
// window.__TAURI__.core.convertFileSrc доступен при withGlobalTauri.
function toAssetUrl(filePath) {
    if (!filePath) return '';
    try {
        const cfs = window.__TAURI__ && window.__TAURI__.core && window.__TAURI__.core.convertFileSrc;
        if (typeof cfs === 'function') return cfs(filePath);
    } catch (e) { /* не Tauri — пусто */ }
    return '';
}

// Порядок источников превью: локальный кэш -> скриншот (data) -> удалённый URL.
function getThumbSrc(entry) {
    const local = toAssetUrl(entry.preview_local);
    if (local) return local;
    if (entry.screenshot_img) return entry.screenshot_img;
    if (entry.preview_img) return entry.preview_img;
    return '';
}

function getLocalOrRemoteFavicon(entry) {
    const local = toAssetUrl(entry.favicon_local);
    if (local) return local;
    return getFaviconUrl(entry);
}

// Цепочка фолбэка картинки при ошибке загрузки (data-fb: следующий src).
// Один ретрай с cache-bust — на случай временного сетевого глюка.
function thumbImgTag(src, fallback, extraAttrs, style) {
    const styleAttr = style ? ` style="${style}"` : '';
    const fb = fallback ? ` data-fb="${escapeHtml(fallback)}"` : '';
    return `<img src="${escapeHtml(src)}"${fb}${styleAttr} onerror="thumbImgFallback(this)" ${extraAttrs || ''} alt="">`;
}

function thumbImgFallback(img) {
    const fb = img.getAttribute('data-fb');
    if (fb) {
        img.removeAttribute('data-fb');
        img.src = fb;
        return;
    }
    if (!img.dataset.retried) {
        img.dataset.retried = '1';
        const sep = img.src.includes('?') ? '&' : '?';
        img.src = img.src + sep + 'cb=' + Date.now();
        return;
    }
    img.onerror = null;
    img.style.display = 'none';
    const fbEl = img.closest('.thumb-box, .map-card-thumb, .task-source-thumb');
    if (fbEl && !fbEl.querySelector('.thumb-fallback-emoji')) {
        const span = document.createElement('span');
        span.className = 'thumb-fallback-emoji';
        span.textContent = '🔗';
        fbEl.appendChild(span);
    }
}

function collectFolderOptionsFromDb() {
    const names = [];
    const seen = new Set();
    function walk(nodes) {
        if (!Array.isArray(nodes)) return;
        for (const n of nodes) {
            if (n.type === 'folder') {
                if (!seen.has(n.title)) {
                    seen.add(n.title);
                    names.push({ id: n.id, title: n.title });
                }
                if (n.children) walk(n.children);
            }
        }
    }
    walk(db || []);
    return names;
}

const KIND_LABELS = {
    tool: 'TOOL',
    docs: 'DOCS',
    guide: 'GUIDE',
    article: 'ARTICLE',
    resource: 'RESOURCE',
    project_ref: 'REF',
    media: 'MEDIA',
    life: 'LIFE'
};

const TIER_LABELS = {
    high_utility: '★ Высокая польза',
    reference: '📘 Справочник',
    contextual: '🧩 По ситуации',
    ephemeral: '⏳ Временная'
};

const STATUS_LABELS = {
    pending: 'Ожидает',
    keep: 'Оставить',
    later: 'На потом',
    attached_to_task: 'В задаче',
    archived_to_db: 'В БД',
    drop: 'Отбросить'
};

function renderTriageFacets(allEntries, filteredEntries) {
    const container = document.getElementById('triage-facets-content');
    if (!container) return;

    const countBy = (fn) => {
        const map = {};
        for (const e of allEntries) {
            const k = fn(e) || '';
            if (!k) continue;
            map[k] = (map[k] || 0) + 1;
        }
        return Object.entries(map).sort((a, b) => b[1] - a[1]);
    };

    const statuses = countBy((e) => e.user?.status || 'pending');
    const kinds = countBy((e) => e.ai?.kind || '');
    const tiers = countBy((e) => e.ai?.value_tier || '');
    const browsers = countBy((e) => e.browser_window || '');
    const domains = countBy((e) => e.domain || '').slice(0, 12);

    const tagCounts = {};
    for (const e of allEntries) {
        for (const t of (e.ai?.tags || [])) {
            tagCounts[t] = (tagCounts[t] || 0) + 1;
        }
    }
    const topTags = Object.entries(tagCounts).sort((a, b) => b[1] - a[1]).slice(0, 24);

    const renderFacetGroup = (title, facetKey, items, labelMap = null) => {
        if (items.length === 0) return '';
        const currentVal = triageFilters[facetKey];
        const rows = items.map(([val, cnt]) => {
            const active = currentVal === val ? 'active' : '';
            const label = labelMap && labelMap[val] ? labelMap[val] : val;
            return `<button class="facet-item ${active}" data-facet="${escapeHtml(facetKey)}" data-val="${escapeHtml(val)}">
                <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(label)}</span>
                <span class="facet-count">${cnt}</span>
            </button>`;
        }).join('');
        return `<div><div class="facet-group-title">${escapeHtml(title)}</div><div class="facet-list">${rows}</div></div>`;
    };

    const tagsHtml = topTags.length > 0 ? `
        <div>
            <div class="facet-group-title">Теги</div>
            <div class="facet-tags-wrap">
                ${topTags.map(([t, cnt]) => {
                    const active = triageFilters.tag === t ? 'active' : '';
                    return `<span class="facet-tag-pill ${active}" data-facet="tag" data-val="${escapeHtml(t)}">#${escapeHtml(t)} (${cnt})</span>`;
                }).join('')}
            </div>
        </div>` : '';

    container.innerHTML = `
        <div style="font-size:12px; color:#999; display:flex; justify-content:space-between; align-items:center;">
            <span>Показано: <strong style="color:#fff;">${filteredEntries.length}</strong> / ${allEntries.length}</span>
            <button id="btn-triage-reset-filters" class="row-mini-link" style="color:#3ea6ff;">Сбросить</button>
        </div>
        ${renderFacetGroup('Статус', 'status', statuses, STATUS_LABELS)}
        ${renderFacetGroup('Тип ресурса', 'kind', kinds, KIND_LABELS)}
        ${renderFacetGroup('Ценность', 'value_tier', tiers, TIER_LABELS)}
        ${renderFacetGroup('Браузер / Окно', 'browser_window', browsers)}
        ${renderFacetGroup('Топ домены', 'domain', domains)}
        ${tagsHtml}
    `;
}

function hasActiveTriageFilter() {
    if (typeof triageFilters === 'undefined' || !triageFilters) return false;
    return Boolean(
        (triageFilters.query || '').trim() ||
        triageFilters.status ||
        triageFilters.kind ||
        triageFilters.value_tier ||
        triageFilters.browser_window ||
        triageFilters.domain ||
        triageFilters.tag
    );
}

function groupEntriesByCluster(entries) {
    const groups = new Map();
    for (const e of entries) {
        const c = (e.ai?.cluster || '').trim() || TRIAGE_DEFAULT_CLUSTER;
        if (!groups.has(c)) groups.set(c, []);
        groups.get(c).push(e);
    }
    const orderList = (typeof triageClusterOrder !== 'undefined' && Array.isArray(triageClusterOrder))
        ? triageClusterOrder
        : [];
    const orderIndex = new Map(orderList.map((name, idx) => [name, idx]));
    return Array.from(groups.entries()).sort((a, b) => {
        const ia = a[0] === TRIAGE_TRASH_NAME
            ? Number.MAX_SAFE_INTEGER
            : (orderIndex.has(a[0]) ? orderIndex.get(a[0]) : Number.MAX_SAFE_INTEGER - 1);
        const ib = b[0] === TRIAGE_TRASH_NAME
            ? Number.MAX_SAFE_INTEGER
            : (orderIndex.has(b[0]) ? orderIndex.get(b[0]) : Number.MAX_SAFE_INTEGER - 1);
        if (ia !== ib) return ia - ib;
        return b[1].length - a[1].length;
    });
}

function renderThumbnailHtml(entry) {
    const thumb = getThumbSrc(entry);
    const fav = getLocalOrRemoteFavicon(entry);
    const thumbImg = thumb
        ? thumbImgTag(thumb, fav, `class="thumb-preview js-triage-thumb" data-zoom-src="${escapeHtml(thumb)}" data-zoom-title="${escapeHtml(entry.title)}"`)
        : (fav
            ? thumbImgTag(fav, '', 'class="thumb-fallback-fav"')
            : `<span style="font-size:16px;">🔗</span>`);
    const cornerFav = thumb && fav
        ? thumbImgTag(fav, '', 'class="thumb-fav-corner"')
        : '';
    return `<div class="thumb-box js-open-tab" data-url="${escapeHtml(entry.url)}" title="Открыть в браузере">${thumbImg}${cornerFav}</div>`;
}

function renderTriageTable(filteredEntries) {
    const host = document.getElementById('triage-content-host');
    if (!host) return;

    if (filteredEntries.length === 0) {
        if (triageEntries.length === 0) {
            host.innerHTML = `
                <div class="triage-empty-box">
                    <h3>Пока нет собранных вкладок в tabs.jsonl</h3>
                    <p>Как перенести сюда текущие вкладки из двух браузеров за 30 секунд:</p>
                    <ol>
                        <li>Перезагрузи расширение <b>LocalBookmarksHub Sender</b> в <code>chrome://extensions/</code> в каждом браузере.</li>
                        <li>Открой попап расширения и нажми <b>«🗂️ Собрать вкладки в Tauri (JSONL)»</b> — вкладки из обоих браузеров сольются в один файл <code>tabs.jsonl</code>.</li>
                        <li>После загрузки нажми сверху <b>«🤖 Разметить через AI»</b> для авто-группировки, тегов и выжимок.</li>
                    </ol>
                </div>`;
        } else {
            host.innerHTML = `<div class="triage-empty-box"><p>По текущим фильтрам ничего не найдено.</p></div>`;
        }
        return;
    }

    const clusters = groupEntriesByCluster(filteredEntries);
    const dbFolders = collectFolderOptionsFromDb();

    const html = clusters.map(([clusterName, items]) => {
        const collapsed = triageCollapsedClusters.has(clusterName);
        const rowsHtml = collapsed ? '' : items.map((entry) => {
            const st = entry.user?.status || 'pending';
            const kind = entry.ai?.kind || 'article';
            const tier = entry.ai?.value_tier || '';
            const selected = triageSelectedIds.has(entry.id);
            const relTime = formatRelativeTime(entry.last_accessed);
            const summaryText = entry.ai?.summary || entry.description || (entry.fetch_status === 'auth_or_failed' ? '⚠️ Спящая/закрытая авторизацией страница (доступен только URL и заголовок)' : 'Ожидает AI-разметки...');
            const useCase = entry.ai?.use_case || '';
            const tags = entry.ai?.tags || [];
            const targetFolder = entry.user?.target_folder || clusterName;

            const folderSuggestions = dbFolders.map((f) => `<option value="${escapeHtml(f.title)}"></option>`).join('');

            return `
            <div class="triage-row ${selected ? 'selected' : ''} status-${escapeHtml(st)}" data-id="${escapeHtml(entry.id)}">
                <div>
                    <input type="checkbox" class="js-row-select" data-id="${escapeHtml(entry.id)}" ${selected ? 'checked' : ''} style="width:16px;height:16px;cursor:pointer;accent-color:#3ea6ff;">
                </div>
                ${renderThumbnailHtml(entry)}
                <div style="min-width:0;">
                    <div class="row-title-line">
                        <span class="row-title js-open-tab" data-url="${escapeHtml(entry.url)}">${escapeHtml(entry.title || entry.url)}</span>
                        ${entry.domain ? `<span class="domain-chip">${escapeHtml(entry.domain)}</span>` : ''}
                        ${entry.browser_window ? `<span class="browser-chip">${escapeHtml(entry.browser_window)}</span>` : ''}
                        ${relTime ? `<span class="browser-chip">${escapeHtml(relTime)}</span>` : ''}
                    </div>
                    <div class="row-summary">${escapeHtml(summaryText)}</div>
                    ${useCase ? `<div class="row-usecase">💡 ${escapeHtml(useCase)}</div>` : ''}
                    <div class="row-tags-line">
                        ${tags.map((t) => `<span class="row-tag js-filter-tag" data-tag="${escapeHtml(t)}">#${escapeHtml(t)}</span>`).join('')}
                        <button class="row-mini-link js-edit-tags" data-id="${escapeHtml(entry.id)}" title="Изменить теги">✏️ теги</button>
                        <button class="row-mini-link js-edit-cluster" data-id="${escapeHtml(entry.id)}" title="Сменить кластер">📁 кластер</button>
                        ${entry.raw_text ? `<button class="row-mini-link js-inspect-raw" data-id="${escapeHtml(entry.id)}">📄 текст (${entry.raw_text.length})</button>` : ''}
                    </div>
                </div>
                <div class="kind-col">
                    <span class="kind-badge kind-${escapeHtml(kind)}">${escapeHtml(KIND_LABELS[kind] || kind)}</span>
                    ${tier ? `<span class="tier-badge">${escapeHtml(TIER_LABELS[tier] || tier)}</span>` : ''}
                </div>
                <div class="intent-col">
                    <input type="text" class="triage-inline-input js-edit-intent" data-id="${escapeHtml(entry.id)}" value="${escapeHtml(entry.user?.intent || '')}" placeholder="Зачем сохраняю…">
                    <input type="text" class="triage-inline-input js-edit-folder" data-id="${escapeHtml(entry.id)}" list="triage-folders-datalist" value="${escapeHtml(targetFolder)}" placeholder="Папка в БД…">
                    <datalist id="triage-folders-datalist">${folderSuggestions}</datalist>
                </div>
                <div class="verdict-col">
                    <div class="verdict-seg">
                        <button class="v-btn ${st === 'keep' ? 'active-keep' : ''} js-set-status" data-id="${escapeHtml(entry.id)}" data-status="keep">Keep</button>
                        <button class="v-btn ${st === 'later' ? 'active-later' : ''} js-set-status" data-id="${escapeHtml(entry.id)}" data-status="later">Later</button>
                        <button class="v-btn ${st === 'drop' ? 'active-drop' : ''} js-set-status" data-id="${escapeHtml(entry.id)}" data-status="drop">Drop</button>
                    </div>
                    <div class="verdict-actions-row">
                        <button class="cluster-mini-btn js-entry-to-task" data-id="${escapeHtml(entry.id)}" title="Переместить в задачу / Создать дело" style="color:#7eb8f7;">📌</button>
                        <button class="cluster-mini-btn js-push-one-db" data-id="${escapeHtml(entry.id)}" style="flex:1; color:#7ee787;">${st === 'archived_to_db' ? '✓ В БД' : '📥 В БД'}</button>
                        <button class="cluster-mini-btn js-delete-one" data-id="${escapeHtml(entry.id)}" title="Убрать из JSONL">🗑️</button>
                    </div>
                </div>
            </div>`;
        }).join('');

        return `
        <div class="cluster-block">
            <div class="cluster-header js-toggle-cluster" data-cluster="${escapeHtml(clusterName)}">
                <div class="cluster-title-wrap">
                    <span>${collapsed ? '▶' : '▼'}</span>
                    <span>${escapeHtml(clusterName)}</span>
                    <span class="cluster-badge">${items.length}</span>
                </div>
                <div class="cluster-actions">
                    <button class="cluster-mini-btn js-cluster-select" data-cluster="${escapeHtml(clusterName)}">☑ Выбрать всё</button>
                    <button class="cluster-mini-btn js-cluster-keep" data-cluster="${escapeHtml(clusterName)}">✓ Все в Keep</button>
                    <button class="cluster-mini-btn js-cluster-to-task" data-cluster="${escapeHtml(clusterName)}" title="Переместить группу в задачу / Создать дело" style="color:#7eb8f7;">📌 В задачу</button>
                    <button class="cluster-mini-btn js-cluster-push" data-cluster="${escapeHtml(clusterName)}">📥 Группу в БД</button>
                </div>
            </div>
            ${collapsed ? '' : `
                <div class="triage-table-head">
                    <div></div>
                    <div>Превью</div>
                    <div>Ресурс / Суть</div>
                    <div>Тип / Ценность</div>
                    <div>Зачем &amp; Папка</div>
                    <div>Вердикт</div>
                </div>
                ${rowsHtml}
            `}
        </div>`;
    }).join('');

    const mainEl = host.closest('.triage-main');
    const prevScroll = mainEl ? mainEl.scrollTop : 0;
    host.innerHTML = html;
    if (mainEl) mainEl.scrollTop = prevScroll;
}

// Острова карты: строго в зафиксированном порядке triageClusterOrder (+ новые в конец).
// Корзина рендерится отдельно справа и всегда (даже пустая); из сетки исключена.
function getMapClusterNames(filteredEntries) {
    const filtering = hasActiveTriageFilter();
    const filteredSet = filtering
        ? new Set(filteredEntries.map((e) => (e.ai?.cluster || '').trim() || TRIAGE_DEFAULT_CLUSTER))
        : null;
    const names = [];
    const seen = new Set();
    const push = (name) => {
        if (!name || name === TRIAGE_TRASH_NAME || seen.has(name)) return;
        if (filteredSet && !filteredSet.has(name)) return;
        seen.add(name);
        names.push(name);
    };
    const orderList = (typeof triageClusterOrder !== 'undefined' && Array.isArray(triageClusterOrder))
        ? triageClusterOrder
        : [];
    for (const n of orderList) push(n);
    for (const n of triageUserClusters) push(n);
    for (const e of filteredEntries) push((e.ai?.cluster || '').trim() || TRIAGE_DEFAULT_CLUSTER);
    return names;
}

function renderMapCardHtml(entry) {
    const thumb = getThumbSrc(entry);
    const fav = getLocalOrRemoteFavicon(entry);
    const st = entry.user?.status || 'pending';
    const imgHtml = thumb
        ? thumbImgTag(thumb, fav, 'draggable="false"')
        : (fav ? thumbImgTag(fav, '', 'draggable="false"', 'width:20px;height:20px;object-fit:contain;') : '🔗');
    return `
    <div class="map-card js-open-tab" draggable="true" data-id="${escapeHtml(entry.id)}" data-url="${escapeHtml(entry.url)}" title="${escapeHtml(entry.ai?.summary || entry.title)}">
        <div class="map-card-thumb">${imgHtml}</div>
        <div class="map-card-info">
            <div class="map-card-title">${escapeHtml(entry.title || entry.url)}</div>
            <div class="map-card-sub">${escapeHtml(entry.domain)} · ${escapeHtml(STATUS_LABELS[st] || st)}</div>
        </div>
        <span class="kind-badge kind-${escapeHtml(entry.ai?.kind || 'article')}">${escapeHtml(KIND_LABELS[entry.ai?.kind || 'article'] || '')}</span>
        <button class="map-card-pin js-entry-to-task" data-id="${escapeHtml(entry.id)}" title="Переместить в задачу / Создать дело">📌</button>
    </div>`;
}

function renderTriageClusterMap(filteredEntries) {
    const host = document.getElementById('triage-content-host');
    if (!host) return;
    if (triageEntries.length === 0) {
        renderTriageTable(filteredEntries);
        return;
    }

    const mainEl = host.closest('.triage-main');
    const prevMainScroll = mainEl ? mainEl.scrollTop : 0;
    const prevTrashEl = host.querySelector('.map-trash');
    const prevTrashScroll = prevTrashEl ? prevTrashEl.scrollTop : 0;

    const byCluster = groupEntriesByCluster(filteredEntries);
    const itemsOf = new Map(byCluster);
    const trashItems = itemsOf.get(TRIAGE_TRASH_NAME) || [];

    const islandsHtml = getMapClusterNames(filteredEntries).map((clusterName) => {
        const items = itemsOf.get(clusterName) || [];
        const cardsHtml = items.length > 0
            ? items.map(renderMapCardHtml).join('')
            : `<div class="map-island-empty">Перетащите сюда закладки</div>`;
        const isDefault = clusterName === TRIAGE_TRASH_NAME || clusterName === TRIAGE_DEFAULT_CLUSTER;
        const canDelete = clusterName !== TRIAGE_TRASH_NAME && (clusterName !== TRIAGE_DEFAULT_CLUSTER || items.length === 0);
        const renameBtn = isDefault
            ? ''
            : `<button class="cluster-mini-btn js-rename-cluster" data-cluster="${escapeHtml(clusterName)}" title="Переименовать кластер">✏️</button>`;
        const delBtn = canDelete
            ? `<button class="cluster-mini-btn js-delete-cluster" data-cluster="${escapeHtml(clusterName)}" title="${items.length === 0 ? 'Убрать пустой кластер с карты' : 'Удалить кластер (записи — в корзину)'}">✕</button>`
            : '';
        const pinClusterBtn = items.length > 0
            ? `<button class="cluster-mini-btn js-cluster-to-task" data-cluster="${escapeHtml(clusterName)}" style="color:#7eb8f7;" title="Переместить весь кластер в задачу / Создать дело">📌 В задачу</button>`
            : '';
        return `
        <div class="map-island js-drop-target" data-cluster="${escapeHtml(clusterName)}">
            <div class="map-island-header">
                <div class="map-island-title-group">
                    <span class="map-cluster-grip js-cluster-drag-handle" draggable="true" data-cluster="${escapeHtml(clusterName)}" title="Перетащить кластер на другое место">⠿</span>
                    <span class="map-island-title" title="${escapeHtml(clusterName)}">${escapeHtml(clusterName)}</span>
                </div>
                <div class="cluster-actions">
                    <span class="cluster-badge">${items.length}</span>
                    ${pinClusterBtn}
                    ${renameBtn}
                    ${delBtn}
                </div>
            </div>
            ${cardsHtml}
        </div>`;
    }).join('');

    const gridInner = islandsHtml || (hasActiveTriageFilter()
        ? `<div class="triage-empty-box" style="margin:0;"><p>По текущим фильтрам ничего не найдено.</p></div>`
        : '');

    const trashCardsHtml = trashItems.length > 0
        ? trashItems.map(renderMapCardHtml).join('')
        : `<div class="map-island-empty">Пусто — перетаскивайте сюда ненужное</div>`;
    const trashHtml = `
    <aside class="map-trash js-drop-target" data-cluster="${escapeHtml(TRIAGE_TRASH_NAME)}">
        <div class="map-trash-header">
            <span>🗑 Корзина</span>
            <span class="cluster-badge">${trashItems.length}</span>
            <button class="cluster-mini-btn js-clear-trash" ${trashItems.length === 0 ? 'disabled' : ''} title="Удалить все записи корзины безвозвратно">Очистить</button>
        </div>
        ${trashCardsHtml}
    </aside>`;

    host.innerHTML = `
    <div class="triage-map-layout">
        <div class="triage-map-grid">${gridInner}</div>
        ${trashHtml}
    </div>`;

    if (mainEl) mainEl.scrollTop = prevMainScroll;
    const nextTrashEl = host.querySelector('.map-trash');
    if (nextTrashEl) nextTrashEl.scrollTop = prevTrashScroll;
}