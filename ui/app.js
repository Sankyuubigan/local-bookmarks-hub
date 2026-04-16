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
    }
});