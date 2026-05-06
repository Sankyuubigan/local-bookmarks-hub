'use strict';

const isTauri = !!window.__TAURI__;
const listen = isTauri ? window.__TAURI__.event.listen : null;
const invoke = isTauri ? window.__TAURI__.invoke : null;
const { open, save, ask } = isTauri ? window.__TAURI__.dialog : {};
const { readTextFile, writeTextFile } = isTauri ? window.__TAURI__.fs : {};
const shellOpen = isTauri ? window.__TAURI__.shell.open : null;

const getVersion = isTauri ? window.__TAURI__.app.getVersion : null;
const checkUpdate = isTauri ? window.__TAURI__.updater.checkUpdate : null;
const installUpdate = isTauri ? window.__TAURI__.updater.installUpdate : null;
const relaunchApp = isTauri ? window.__TAURI__.process.relaunch : null;

let db =[];
let currentFolderId = 'root';
let currentFilePath = localStorage.getItem('bookmarks_file_path') || null;

let contextMenuTargetId = null;
let contextMenuTargetType = null; 
let clipboard = null; 

let selectedIds = new Set();
let currentVisibleIds =[];

// --- Настройки AI Саммари ---
let aiSettings = JSON.parse(localStorage.getItem('ai_settings')) || {
    modelPath: '',
    contextSize: 24576,
    includeTimestamps: true,
    kvQuant: false
};
let currentSummaryItemId = null; // ID видео, чье саммари сейчас открыто