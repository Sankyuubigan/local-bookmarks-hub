const VIDEO_SELECTORS =['ytd-rich-item-renderer', 'ytd-video-renderer', 'ytd-compact-video-renderer', 'ytd-grid-video-renderer', 'ytd-rich-slim-video-renderer'].join(', ');
const TITLE_SELECTORS =['#video-title', 'h3 a', 'a.yt-simple-endpoint', '.ytp-title-link', 'a.slimTile'].join(', ');
const CHANNEL_SELECTORS =['ytd-channel-name a', 'ytd-channel-name yt-formatted-string', '#channel-name a', '.ytd-channel-name a', '[aria-label*="-channel"]'].join(', ');

function handleContextMenu(e) {
    try {
        const videoCard = e.target.closest(VIDEO_SELECTORS);
        if (videoCard) extractAndSendVideoData(videoCard);
        else clearContextData();
    } catch (err) {
        clearContextData();
    }
}

function extractAndSendVideoData(videoCard) {
    try {
        const titleEl = videoCard.querySelector(TITLE_SELECTORS);
        if (!titleEl) { clearContextData(); return; }
        
        const title = titleEl.innerText?.trim() || titleEl.textContent?.trim() || '';
        if (!title) { clearContextData(); return; }
        
        const channelEl = videoCard.querySelector(CHANNEL_SELECTORS);
        const channel = channelEl?.innerText?.trim() || channelEl?.textContent?.trim() || '';
        
        chrome.runtime.sendMessage({
            type: 'SET_CONTEXT_DATA',
            data: { title: title, channel: channel }
        }).catch(() => {});
    } catch (err) {
        clearContextData();
    }
}

function clearContextData() {
    try {
        chrome.runtime.sendMessage({ type: 'CLEAR_CONTEXT_DATA' }).catch(() => {});
    } catch (err) {}
}

try {
    document.addEventListener('contextmenu', handleContextMenu, true);
} catch (err) {}

let observer = null;
let observerReconnectCount = 0;

function reconnectListener() {
    try {
        if (observerReconnectCount >= 10) return;
        document.removeEventListener('contextmenu', handleContextMenu, true);
        document.addEventListener('contextmenu', handleContextMenu, true);
        observerReconnectCount++;
    } catch (err) {}
}

try {
    const observationTarget = document.body || document.documentElement;
    observer = new MutationObserver((mutations) => {
        for (const mutation of mutations) {
            if (mutation.removedNodes.length > 50) {
                reconnectListener();
                break;
            }
        }
    });
    observer.observe(observationTarget, { childList: true, subtree: true });
} catch (err) {}