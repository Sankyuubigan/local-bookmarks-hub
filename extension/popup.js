const STORAGE_KEY = 'bookmarkQueue';

// Элементы DOM
const countBadge = document.getElementById('count-badge');
const queueList = document.getElementById('queue-list');
const emptyMessage = document.getElementById('empty-message');
const clearBtn = document.getElementById('clear-btn');
const grabCookiesBtn = document.getElementById('grab-cookies-btn');
const cookiesStatus = document.getElementById('cookies-status');
const collectAllBtn = document.getElementById('collect-all-btn');
const collectSelectedBtn = document.getElementById('collect-selected-btn');
const chkAllWindows = document.getElementById('chk-all-windows');
const chkCaptureShots = document.getElementById('chk-capture-shots');
const allCountEl = document.getElementById('all-count');
const selectedCountEl = document.getElementById('selected-count');
const selectedHint = document.getElementById('selected-hint');
const triageStatus = document.getElementById('triage-status');
const downloadJsonlBtn = document.getElementById('download-jsonl-btn');

const TRIAGE_STATE_KEY = 'lastTriageState';
const OFFLINE_JSONL_KEY = 'offlineTriageJsonl';
const OPTIONS_KEY = 'triageOptions';

// Окно резолвит background (в service worker `currentWindow` ненадёжен).
let selectedTabsCount = 0;
let allTabsCount = 0;

// Получить очередь из хранилища
function getQueue() {
    return new Promise((resolve) => {
        chrome.storage.local.get(STORAGE_KEY, (result) => {
            resolve(result[STORAGE_KEY] || []);
        });
    });
}

// Сохранить очередь в хранилище
function saveQueue(queue) {
    return new Promise((resolve) => {
        chrome.storage.local.set({ [STORAGE_KEY]: queue }, () => {
            updateBadge();
            resolve();
        });
    });
}

// Обновить бейдж на иконке
function updateBadge() {
    getQueue().then((queue) => {
        const count = queue.length;
        if (count > 0) {
            chrome.action.setBadgeText({ text: String(count) });
            chrome.action.setBadgeBackgroundColor({ color: '#FF8C00' });
        } else {
            chrome.action.setBadgeText({ text: '' });
        }
    });
}

// Получить текст типа закладки
function getTypeLabel(type) {
    switch (type) {
        case 'youtube': return 'Видео';
        case 'youtube_playlist': return 'Плейлист';
        case 'page': return 'Страница';
        default: return 'Ссылка';
    }
}

// Получить CSS класс типа
function getTypeClass(type) {
    switch (type) {
        case 'youtube': return 'video';
        case 'youtube_playlist': return 'playlist';
        case 'page': return 'page';
        default: return 'page';
    }
}

// Создать SVG иконку крестика
function createDeleteIcon() {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');

    const line1 = document.createElementNS('http://www.w3.org/2000/svg', 'line');
    line1.setAttribute('x1', '18');
    line1.setAttribute('y1', '6');
    line1.setAttribute('x2', '6');
    line1.setAttribute('y2', '18');

    const line2 = document.createElementNS('http://www.w3.org/2000/svg', 'line');
    line2.setAttribute('x1', '6');
    line2.setAttribute('y1', '6');
    line2.setAttribute('x2', '18');
    line2.setAttribute('y2', '18');

    svg.appendChild(line1);
    svg.appendChild(line2);

    return svg;
}

// Отобразить очередь
function renderQueue() {
    getQueue().then((queue) => {
        const count = queue.length;

        // Обновляем счетчик
        countBadge.textContent = String(count);

        // Очищаем контейнер
        queueList.innerHTML = '';

        if (count === 0) {
            // Показываем сообщение о пустой очереди
            const emptyDiv = document.createElement('div');
            emptyDiv.className = 'queue-empty';
            emptyDiv.textContent = 'Очередь пуста';
            queueList.appendChild(emptyDiv);

            // Скрываем кнопку очистки
            clearBtn.classList.add('hidden');
            return;
        }

        // Показываем кнопку очистки
        clearBtn.classList.remove('hidden');

        // Создаем элементы очереди
        queue.forEach((item, index) => {
            const itemDiv = document.createElement('div');
            itemDiv.className = 'queue-item';
            itemDiv.dataset.index = index;

            // Заголовок с типом и названием
            const headerDiv = document.createElement('div');
            headerDiv.className = 'item-header';

            const typeSpan = document.createElement('span');
            typeSpan.className = `item-type ${getTypeClass(item.type)}`;
            typeSpan.textContent = getTypeLabel(item.type);

            const titleDiv = document.createElement('div');
            titleDiv.className = 'item-title';
            titleDiv.textContent = item.title || 'Без названия';
            titleDiv.title = item.title || 'Без названия';

            headerDiv.appendChild(typeSpan);
            headerDiv.appendChild(titleDiv);

            // URL
            const urlDiv = document.createElement('div');
            urlDiv.className = 'item-url';
            urlDiv.textContent = item.url || '';
            urlDiv.title = item.url || '';

            // Кнопка удаления
            const deleteBtn = document.createElement('button');
            deleteBtn.className = 'delete-btn';
            deleteBtn.title = 'Удалить из очереди';
            deleteBtn.appendChild(createDeleteIcon());

            deleteBtn.addEventListener('click', async () => {
                const currentQueue = await getQueue();
                const itemIndex = currentQueue.findIndex(i => i.url === item.url);
                if (itemIndex !== -1) {
                    currentQueue.splice(itemIndex, 1);
                    await saveQueue(currentQueue);
                    renderQueue();
                }
            });

            itemDiv.appendChild(deleteBtn);
            itemDiv.appendChild(headerDiv);
            itemDiv.appendChild(urlDiv);

            queueList.appendChild(itemDiv);
        });
    });
}

// Обработчик кнопки очистки очереди
clearBtn.addEventListener('click', async () => {
    if (confirm('Очистить всю очередь закладок?')) {
        await saveQueue([]);
        renderQueue();
    }
});

// Отправить кукисы YouTube в приложение (браузер можно не закрывать)
grabCookiesBtn.addEventListener('click', () => {
    grabCookiesBtn.disabled = true;
    cookiesStatus.className = 'cookies-status';
    cookiesStatus.textContent = 'Собираю кукисы YouTube…';
    chrome.runtime.sendMessage({ type: 'GRAB_YOUTUBE_COOKIES' }, (res) => {
        grabCookiesBtn.disabled = false;
        if (chrome.runtime.lastError) {
            cookiesStatus.className = 'cookies-status err';
            cookiesStatus.textContent = `Ошибка: ${chrome.runtime.lastError.message}`;
            return;
        }
        if (!res || !res.ok) {
            cookiesStatus.className = 'cookies-status err';
            cookiesStatus.textContent = (res && res.error) || 'Не удалось отправить кукисы';
            return;
        }
        cookiesStatus.textContent = `Отправлено ${res.count} кукисов. ` +
            (res.hasLogin
                ? 'Вход в YouTube подтверждён (LOGIN_INFO есть).'
                : 'LOGIN_INFO нет — войди в youtube.com и повтори.');
        cookiesStatus.className = 'cookies-status ' + (res.hasLogin ? 'ok' : 'warn');
    });
});

function applyTriageUiState(state) {
    if (!state) return;
    triageStatus.className = 'triage-status ' + (state.level || '');
    triageStatus.textContent = state.message || '';
    const running = !!state.running;
    collectAllBtn.disabled = running;
    collectSelectedBtn.disabled = running || selectedTabsCount === 0;
    chrome.storage.local.get(OFFLINE_JSONL_KEY, (res) => {
        const hasOffline = !!(res[OFFLINE_JSONL_KEY] && res[OFFLINE_JSONL_KEY].length > 0);
        downloadJsonlBtn.classList.toggle('hidden', !hasOffline);
    });
}

function applyTabsInfo(info) {
    if (!info) return;
    selectedTabsCount = info.selectedCount || 0;
    allTabsCount = info.allCount || 0;

    allCountEl.textContent = String(allTabsCount);
    selectedCountEl.textContent = String(selectedTabsCount);

    const hasSelection = selectedTabsCount > 0;
    collectSelectedBtn.disabled = !hasSelection;
    selectedHint.classList.toggle('hidden', hasSelection);
}

// Счётчики и фильтрацию системных вкладок держит background (SSOT isInternalBrowserUrl).
function refreshTabsInfo() {
    chrome.runtime.sendMessage({
        type: 'GET_TABS_INFO',
        allWindows: chkAllWindows.checked
    }, (info) => {
        if (chrome.runtime.lastError) {
            triageStatus.className = 'triage-status err';
            triageStatus.textContent = `Счётчики недоступны: ${chrome.runtime.lastError.message}`;
            return;
        }
        if (info && info.error) {
            triageStatus.className = 'triage-status err';
            triageStatus.textContent = `Счётчики недоступны: ${info.error}`;
            return;
        }
        applyTabsInfo(info);
    });
}

// Настройки сбора переживают закрытие popup: храним в chrome.storage.local.
function getTriageOptions() {
    return new Promise((resolve) => {
        chrome.storage.local.get(OPTIONS_KEY, (res) => {
            const o = res[OPTIONS_KEY] || {};
            resolve({
                allWindows: o.allWindows !== false,
                captureScreenshots: o.captureScreenshots === true
            });
        });
    });
}

function applyTriageOptions(opts) {
    chkAllWindows.checked = opts.allWindows;
    chkCaptureShots.checked = opts.captureScreenshots;
}

function saveTriageOptions() {
    chrome.storage.local.set({
        [OPTIONS_KEY]: {
            allWindows: chkAllWindows.checked,
            captureScreenshots: chkCaptureShots.checked
        }
    });
}

chkAllWindows.addEventListener('change', () => {
    saveTriageOptions();
    refreshTabsInfo();
});

chkCaptureShots.addEventListener('change', saveTriageOptions);

if (chrome.tabs && chrome.tabs.onHighlighted) {
    chrome.tabs.onHighlighted.addListener(() => refreshTabsInfo());
}

chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes[TRIAGE_STATE_KEY]) {
        applyTriageUiState(changes[TRIAGE_STATE_KEY].newValue);
    }
});

function startCollect(selectedOnly) {
    if (selectedOnly && selectedTabsCount === 0) {
        triageStatus.className = 'triage-status warn';
        triageStatus.textContent = 'Не выделено ни одной веб-вкладки. Выдели вкладки в полосе: Ctrl+клик или Shift+клик.';
        return;
    }

    collectAllBtn.disabled = true;
    collectSelectedBtn.disabled = true;
    downloadJsonlBtn.classList.add('hidden');
    triageStatus.className = 'triage-status';
    triageStatus.textContent = selectedOnly
        ? `Сканирую выделенные вкладки (${selectedTabsCount})…`
        : `Сканирую все вкладки (${allTabsCount})…`;

    chrome.runtime.sendMessage({
        type: 'COLLECT_ALL_TABS',
        allWindows: chkAllWindows.checked,
        captureScreenshots: chkCaptureShots.checked,
        selectedOnly
    }, (res) => {
        if (chrome.runtime.lastError) {
            // Popup мог закрыться или переподключиться: состояние восстановится через storage
            return;
        }
        if (res) {
            applyTriageUiState(res);
        } else {
            collectAllBtn.disabled = false;
            collectSelectedBtn.disabled = selectedTabsCount === 0;
        }
    });
}

collectAllBtn.addEventListener('click', () => startCollect(false));
collectSelectedBtn.addEventListener('click', () => startCollect(true));

downloadJsonlBtn.addEventListener('click', () => {
    chrome.storage.local.get(OFFLINE_JSONL_KEY, (res) => {
        const text = res[OFFLINE_JSONL_KEY] || '';
        if (!text) return;
        const blob = new Blob([text], { type: 'application/x-ndjson;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `tabs_export_${Date.now()}.jsonl`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    });
});

// Инициализация при загрузке
document.addEventListener('DOMContentLoaded', async () => {
    renderQueue();
    applyTriageOptions(await getTriageOptions());
    refreshTabsInfo();
    chrome.storage.local.get(TRIAGE_STATE_KEY, (res) => {
        if (res[TRIAGE_STATE_KEY]) applyTriageUiState(res[TRIAGE_STATE_KEY]);
    });
});