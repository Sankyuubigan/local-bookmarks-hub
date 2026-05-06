'use strict';

document.addEventListener('DOMContentLoaded', async () => {
    // Очищаем старые логи при каждом запуске приложения!
    localStorage.removeItem('app_logs');

    setupEventListeners();
    initLazyLoading();
    await loadData();
    loadAiSettings();
    loadModelsList();
    
    if (isTauri) {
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

        // Слушатели для AI Саммари
        listen('summary-log', e => systemLog('info', e.payload));
        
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