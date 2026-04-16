'use strict';

const isTauri = !!window.__TAURI__;
const listen = isTauri ? window.__TAURI__.event.listen : null;
const { open, save, ask } = isTauri ? window.__TAURI__.dialog : {};
const { readTextFile, writeTextFile } = isTauri ? window.__TAURI__.fs : {};
const shellOpen = isTauri ? window.__TAURI__.shell.open : null;

let db =[];
let currentFolderId = 'root';
let currentFilePath = localStorage.getItem('bookmarks_file_path') || null;

// Переменные для контекстного меню и буфера обмена
let contextMenuTargetId = null;
let contextMenuTargetType = null; // 'folder', 'bookmark', 'space'
let clipboard = null; // { action: 'cut'|'copy', items: [...] }

// Переменные для выделения
let selectedIds = new Set();
let currentVisibleIds =[];