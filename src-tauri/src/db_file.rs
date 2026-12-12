//! Файловый доступ к базе закладок: команды хоста на `std::fs`.
//!
//! Формат на диске — единственный источник правды (SSOT, core §2.1), поэтому
//! чтение и запись сосредоточены здесь, а фронт только вызывает команды.
//! Плагин `tauri-plugin-fs` в v2 не используется: его `fs:default` разрешает
//! запись только в каталоги приложения, а БД живёт по произвольному пути,
//! выбранному пользователем.

use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager};

/// Последний выбранный путь к БД хранится в данных приложения, а НЕ только в
/// localStorage WebView2: профиль WebView2 может смениться (dev/release,
/// пересоздание профиля), и тогда путь терялся. Файл — стабильный SSOT.
const LAST_DB_FILE: &str = "last_db_path.txt";

fn last_db_file(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|dir| dir.join(LAST_DB_FILE))
        .map_err(|e| format!("Не удалось получить каталог данных приложения: {e}"))
}

#[tauri::command]
pub fn get_last_db_path(app: AppHandle) -> Option<String> {
    let path = last_db_file(&app).ok()?;
    let text = std::fs::read_to_string(path).ok()?;
    let text = text.trim().to_string();
    if text.is_empty() {
        None
    } else {
        Some(text)
    }
}

#[tauri::command]
pub fn set_last_db_path(app: AppHandle, path: String) -> Result<(), String> {
    let file = last_db_file(&app)?;
    if let Some(parent) = file.parent() {
        std::fs::create_dir_all(parent).map_err(|e| {
            format!(
                "Не удалось создать каталог '{}': {}",
                parent.display(),
                e
            )
        })?;
    }
    std::fs::write(&file, path.trim()).map_err(|e| {
        log::error!("Не удалось сохранить путь к БД '{}': {}", file.display(), e);
        format!("Не удалось сохранить путь к БД: {e}")
    })
}

/// Настройки AI (`ai_settings.json` в данных приложения) — та же причина,
/// что у `last_db_path.txt`: localStorage WebView2 при dev-сборках живёт в
/// изолированном/пересоздаваемом профиле (`webview2-dev/<app>`), и выбор
/// модели после перезапуска «съезжал» на первую локальную. Файл — SSOT;
/// фронт мигрирует в него legacy-значение из localStorage при отсутствии.
const AI_SETTINGS_FILE: &str = "ai_settings.json";

fn ai_settings_file(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|dir| dir.join(AI_SETTINGS_FILE))
        .map_err(|e| format!("Не удалось получить каталог данных приложения: {e}"))
}

/// Сырой JSON настроек AI или `None`, если файла ещё нет (первый запуск —
/// фронт подхватит legacy localStorage и запишет файл ниже).
#[tauri::command]
pub fn get_ai_settings(app: AppHandle) -> Option<String> {
    let path = ai_settings_file(&app).ok()?;
    let text = std::fs::read_to_string(path).ok()?;
    let text = text.trim().to_string();
    if text.is_empty() {
        None
    } else {
        Some(text)
    }
}

#[tauri::command]
pub fn set_ai_settings(app: AppHandle, json: String) -> Result<(), String> {
    let file = ai_settings_file(&app)?;
    if let Some(parent) = file.parent() {
        std::fs::create_dir_all(parent).map_err(|e| {
            format!(
                "Не удалось создать каталог '{}': {}",
                parent.display(),
                e
            )
        })?;
    }
    std::fs::write(&file, json.trim()).map_err(|e| {
        log::error!("Не удалось сохранить настройки AI '{}': {}", file.display(), e);
        format!("Не удалось сохранить настройки AI: {e}")
    })
}

#[tauri::command]
pub fn read_text_file(path: String) -> Result<String, String> {
    let p = Path::new(&path);
    std::fs::read_to_string(p).map_err(|e| {
        log::error!("Не удалось прочитать '{}': {}", path, e);
        format!("Не удалось прочитать '{}': {}", path, e)
    })
}

#[tauri::command]
pub fn write_text_file(path: String, contents: String) -> Result<(), String> {
    let p = Path::new(&path);
    if let Some(parent) = p.parent() {
        std::fs::create_dir_all(parent).map_err(|e| {
            log::error!("Не удалось создать каталог '{}': {}", parent.display(), e);
            format!("Не удалось создать каталог '{}': {}", parent.display(), e)
        })?;
    }
    std::fs::write(p, contents).map_err(|e| {
        log::error!("Не удалось записать '{}': {}", path, e);
        format!("Не удалось записать '{}': {}", path, e)
    })
}
