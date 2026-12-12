'use strict';

// Единственная дверь ко всем Tauri-вызовам фронтенда (core rules §2.3).
//
// ВАЖНО: имя `isTauri` ЗАНЯТО самим Tauri — tauri/src/manager/webview.rs делает
//   Object.defineProperty(window, 'isTauri', { value: true })
// без configurable, поэтому глобальный `const isTauri` в classic-скрипте даёт
// SyntaxError: Identifier 'isTauri' has already been declared и убивает весь
// файл. Поэтому здесь `isTauri` НЕ объявляется: используется штатный
// window.isTauri, который Tauri ставит сам (в браузере он undefined -> false).
//
// В v2 верхнеуровневого window.__TAURI__.invoke НЕТ — invoke живёт в
// window.__TAURI__.core.invoke. Пространства имён плагинов (dialog, shell,
// updater, process) приходят из api-iife.js, который Tauri вшивает в бинарь и
// подставляет в страницу до скриптов хоста (build.rs global_api_script_path).
const tauriGlobal = window.__TAURI__ || null;

const listen = window.isTauri && tauriGlobal.event ? tauriGlobal.event.listen.bind(tauriGlobal.event) : null;

// Вызов команд самого хоста (start_processing, read_text_file, ...).
async function tauriInvoke(cmd, args) {
    if (!window.isTauri || !tauriGlobal || !tauriGlobal.core || !tauriGlobal.core.invoke) {
        throw new Error('Tauri core.invoke недоступен: приложение запущено вне Tauri');
    }
    return tauriGlobal.core.invoke(cmd, args || {});
}

// --- Плагин логов (tauri-plugin-logs): единственная точка записи логов фронта ---
const LOG_LEVELS = { error: 'ERROR', warn: 'WARN', success: 'INFO', info: 'INFO' };

function logFrontend(level, msg) {
    if (!window.isTauri) return;
    tauriInvoke('plugin:logs|log_frontend_event', {
        level: LOG_LEVELS[level] || 'INFO',
        msg: String(msg)
    }).catch(() => {});
}

// --- Файловый доступ к БД: команды хоста (db_file.rs), не fs-плагин ---
function readTextFile(path) {
    return tauriInvoke('read_text_file', { path: path });
}

function writeTextFile(path, contents) {
    return tauriInvoke('write_text_file', { path: path, contents: contents });
}

// Стабильное хранение последнего пути к БД (не только localStorage WebView2).
function getLastDbPath() {
    return tauriInvoke('get_last_db_path');
}

function setLastDbPath(path) {
    return tauriInvoke('set_last_db_path', { path: path });
}

// --- Диалоги (tauri-plugin-dialog, api-iife.js) ---
function open(opts) {
    return tauriGlobal.dialog.open(opts);
}

function save(opts) {
    return tauriGlobal.dialog.save(opts);
}

function ask(message, opts) {
    return tauriGlobal.dialog.ask(message, opts);
}

// --- Shell: открыть ссылку во внешнем браузере ---
function shellOpen(url) {
    return tauriGlobal.shell.open(url);
}

// --- Версия приложения: app — ЯДРО Tauri, не плагин; core:default уже даёт
// core:app:default -> allow-version ---
function getVersion() {
    return tauriGlobal.app.getVersion();
}

// --- Автообновление. В v2 check() возвращает Update | null (в v1 был объект
// { shouldUpdate, manifest }), а скачивание+установка это downloadAndInstall() ---
async function checkUpdate() {
    const update = await tauriGlobal.updater.check();
    return {
        shouldUpdate: !!update,
        version: update ? update.version : null,
        body: update ? update.body : null,
        _update: update
    };
}

function installUpdate(update) {
    if (!update || !update.downloadAndInstall) {
        return Promise.reject(new Error('Обновление не подготовлено к установке'));
    }
    return update.downloadAndInstall();
}

function relaunchApp() {
    return tauriGlobal.process.relaunch();
}

let db = [];
let currentFolderId = 'root';
let currentFilePath = localStorage.getItem('bookmarks_file_path') || null;

let contextMenuTargetId = null;
let contextMenuTargetType = null;
let clipboard = null;

let selectedIds = new Set();
let currentVisibleIds = [];

// --- Настройки AI Саммари ---
let aiSettings = JSON.parse(localStorage.getItem('ai_settings')) || {
    modelPath: '',
    gatewayModel: '',
    contextSize: 24576,
    includeTimestamps: true,
    kvQuant: false
};
let currentSummaryItemId = null; // ID видео, чье саммари сейчас открыто
