'use strict';

function customPrompt(title, defaultValue = '') {
    return new Promise(resolve => {
        const modal = document.getElementById('prompt-modal');
        const input = document.getElementById('prompt-input');
        const titleEl = document.getElementById('prompt-title');
        
        titleEl.textContent = title;
        input.value = defaultValue;
        modal.classList.remove('hidden');
        input.focus();
        
        const cleanup = () => {
            modal.classList.add('hidden');
            document.getElementById('prompt-ok').onclick = null;
            document.getElementById('prompt-cancel').onclick = null;
            input.onkeydown = null;
        };
        
        document.getElementById('prompt-ok').onclick = () => {
            cleanup();
            resolve(input.value);
        };
        
        document.getElementById('prompt-cancel').onclick = () => {
            cleanup();
            resolve(null);
        };
        
        input.onkeydown = (e) => {
            if (e.key === 'Enter') { cleanup(); resolve(input.value); }
            if (e.key === 'Escape') { cleanup(); resolve(null); }
        };
    });
}

function systemLog(level, msg) {
    try {
        let logs = JSON.parse(localStorage.getItem('app_logs') || '[]');
        logs.push({ time: new Date().toLocaleTimeString(), level, msg });
        if (logs.length > 200) logs = logs.slice(-200);
        localStorage.setItem('app_logs', JSON.stringify(logs));
        
        if (!document.getElementById('log-content').classList.contains('hidden')) {
            renderLogs();
        }
    } catch (e) {}
}

function renderLogs() {
    const terminal = document.getElementById('log-terminal');
    const logs = JSON.parse(localStorage.getItem('app_logs') || '[]');
    terminal.innerHTML = logs.map(log => {
        let colorClass = '';
        if (log.level === 'error') colorClass = 'log-error';
        if (log.level === 'warn') colorClass = 'log-warn';
        if (log.level === 'success') colorClass = 'log-success';
        return `<div class="log-entry ${colorClass}">
            <span class="log-time">[${log.time}]</span>
            <span class="log-level">[${log.level.toUpperCase()}]</span>
            <span>${log.msg}</span>
        </div>`;
    }).join('');
    terminal.scrollTop = terminal.scrollHeight;
}

function showExportStatus(msg) {
    const el = document.getElementById('export-status');
    el.textContent = msg;
    el.classList.remove('hidden');
    setTimeout(() => el.classList.add('hidden'), 2000);
}

function findItemById(nodes, id) {
    for (let node of nodes) {
        if (node.id === id) return node;
        if (node.children) {
            let found = findItemById(node.children, id);
            if (found) return found;
        }
    }
    return null;
}

function findParentFolder(nodes, itemId) {
    for (let node of nodes) {
        if (node.children && node.children.some(c => c.id === itemId)) return node;
        if (node.children) {
            let found = findParentFolder(node.children, itemId);
            if (found) return found;
        }
    }
    return null;
}

function regenerateIds(node) {
    node.id = (node.type === 'folder' ? 'folder_' : 'bm_') + Date.now() + '_' + Math.random().toString(36).substr(2, 5);
    if (node.children) {
        node.children.forEach(regenerateIds);
    }
    return node;
}

function extractYouTubeId(url) {
    try {
        let urlObj = new URL(url);
        if (urlObj.hostname.includes('youtu.be')) return urlObj.pathname.slice(1).split('?')[0];
        if (urlObj.pathname.includes('/shorts/')) return urlObj.pathname.split('/shorts/')[1].split('?')[0];
        if (urlObj.pathname.includes('/live/')) return urlObj.pathname.split('/live/')[1].split('?')[0];
        return urlObj.searchParams.get('v') || '';
    } catch(e) { return ''; }
}