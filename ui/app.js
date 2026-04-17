'use strict';

document.addEventListener('DOMContentLoaded', async () => {
    setupEventListeners();
    initLazyLoading();
    await loadData();
    
    if (isTauri) {
        listen('new-bookmark', (event) => {
            const bookmark = JSON.parse(event.payload);
            handleAddBookmark(bookmark);
        });

        // Слушатели для экспорта плейлистов
        listen('playlist-start', (event) => {
            showProgress(`Экспорт: ${event.payload}`);
        });

        listen('playlist-progress', (event) => {
            updateProgress(event.payload);
        });

        listen('new-playlist', (event) => {
            const data = JSON.parse(event.payload);
            hideProgress();
            handleAddPlaylist(data.title, data.videos);
        });
    }
});