'use strict';

document.addEventListener('DOMContentLoaded', async () => {
    systemLog('info', 'Запуск интерфейса...');

    installFrontendErrorCapture();

    setupEventListeners();
    initLazyLoading();
    await loadData(true);
    await loadAiSettings();
    await loadProxySettings();
    if (typeof initTasksModule === 'function') await initTasksModule();
    if (typeof switchAppZone === 'function') switchAppZone('tasks');
    setupTabs();
    systemLog('info', 'Инициализация интерфейса завершена.');

    if (isTauri && listen) {
        listen('new-bookmark', (event) => {
            const bookmark = JSON.parse(event.payload);
            handleAddBookmark(bookmark);
        });

        listen('playlist-start', (event) => showProgress(`Экспорт: ${event.payload}`));
        listen('playlist-progress', (event) => updateProgress(event.payload));
        listen('new-playlist', (event) => {
            const data = JSON.parse(event.payload);
            hideProgress();
            handleAddPlaylist(data.title, data.videos);
        });

        listen('summary-status', e => {
            if (window.currentGeneratingId) {
                const el = document.getElementById(`summary-status-${window.currentGeneratingId}`);
                if (el) el.innerText = e.payload;
            }
        });

        listen('summary-progress', e => {
            if (window.currentGeneratingId) {
                const el = document.getElementById(`summary-bar-${window.currentGeneratingId}`);
                if (el) el.style.width = `${e.payload}%`;
            }
        });

        listen('download-progress', e => {
            const bar = document.getElementById('download-progress-bar');
            const status = document.getElementById('download-status');
            if (bar) bar.style.width = `${e.payload}%`;
            if (status) status.innerText = `Скачивание... ${Math.round(e.payload)}%`;
        });
    }
});

function setupTabs() {
    const tabBtns = document.querySelectorAll('.tab-btn');
    const panes = document.querySelectorAll('#settings-panel [id^="tab-"]');
    tabBtns.forEach(btn => {
        btn.addEventListener('click', () => {
            const tabName = btn.dataset.tab;
            tabBtns.forEach(b => b.classList.remove('active'));
            btn.classList.add('active');
            panes.forEach(p => p.classList.toggle('hidden', p.id !== `tab-${tabName}`));
        });
    });
}
