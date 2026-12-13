//! Единый прокси приложения (SSOT сетевой политики хоста).
//!
//! Одна настройка в UI («Настройки → Общие → Сеть и прокси») решает, ходит ли
//! ВЕСЬ исходящий трафик хоста через прокси: включён — все reqwest-клиенты и
//! yt-dlp идут через него, выключен — напрямую (env-прокси игнорируются).
//! Хранение — файл `proxy_settings.json` в данных приложения (тот же паттерн,
//! что у `ai_settings.json`/`last_db_path.txt` в db_file.rs: localStorage
//! WebView2 пересоздаётся у dev-сборок и теряет значения).
//!
//! Вне скоupa (свои процессы плагинов, НЕ хост): cloud gateway
//! (plugin-cloud-routers, localhost), локальный llama-engine, updater и
//! vendor-панели — их трафик этот модуль не контролирует.

use std::path::PathBuf;
use std::sync::RwLock;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

const PROXY_SETTINGS_FILE: &str = "proxy_settings.json";

/// Настройки прокси; сериализуется и в файл, и в UI (invoke payload).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProxySettings {
    /// Трафик идёт через прокси (true) или напрямую (false).
    pub enabled: bool,
    /// URL прокси: http://127.0.0.1:7897, socks5://127.0.0.1:1080 и т.п.
    /// Пустая строка при enabled — невалидна (set_proxy_settings вернёт Err).
    pub url: String,
}

impl Default for ProxySettings {
    fn default() -> Self {
        Self {
            enabled: false,
            url: String::new(),
        }
    }
}

static CURRENT: RwLock<Option<ProxySettings>> = RwLock::new(None);

fn settings_file(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|dir| dir.join(PROXY_SETTINGS_FILE))
        .map_err(|e| format!("Не удалось получить каталог данных приложения: {e}"))
}

fn read_from_disk(app: &AppHandle) -> ProxySettings {
    let Ok(path) = settings_file(app) else {
        return ProxySettings::default();
    };
    let Ok(text) = std::fs::read_to_string(&path) else {
        return ProxySettings::default();
    };
    serde_json::from_str(text.trim()).unwrap_or_default()
}

/// Текущие настройки (память; до init — default: напрямую, без прокси).
pub fn current() -> ProxySettings {
    CURRENT
        .read()
        .ok()
        .and_then(|g| g.clone())
        .unwrap_or_default()
}

/// Загрузить с диска в память; вызывается один раз на старте (setup).
pub fn init(app: &AppHandle) {
    let settings = read_from_disk(app);
    if let Ok(mut g) = CURRENT.write() {
        *g = Some(settings);
    }
    log::info!(
        "Прокси: enabled={}, url={}",
        current().enabled,
        current().url
    );
}

fn validate(settings: &ProxySettings) -> Result<(), String> {
    if !settings.enabled {
        return Ok(());
    }
    let url = settings.url.trim();
    if url.is_empty() {
        return Err("Включите прокси и укажите его адрес (например http://127.0.0.1:7897).".into());
    }
    reqwest::Proxy::all(url)
        .map_err(|e| format!("Невалидный адрес прокси '{url}': {e}"))?;
    Ok(())
}

/// Применить текущую политику к билдеру reqwest-клиента.
///
/// Включён → весь трафик через прокси (localhost — всегда мимо, no_proxy).
/// Выключен → `no_proxy()`: env HTTP_PROXY/HTTPS_PROXY не действуют, иначе
/// «выключил в настройках» не означало бы «иду напрямую».
pub fn apply(builder: reqwest::ClientBuilder) -> reqwest::ClientBuilder {
    let settings = current();
    if settings.enabled && !settings.url.trim().is_empty() {
        match reqwest::Proxy::all(settings.url.trim()) {
            Ok(proxy) => builder.proxy(
                proxy.no_proxy(reqwest::NoProxy::from_string("localhost,127.0.0.1,::1")),
            ),
            Err(e) => {
                log::warn!(
                    "Прокси из настроек невалиден ('{}'): {e}; иду напрямую",
                    settings.url
                );
                builder.no_proxy()
            }
        }
    } else {
        builder.no_proxy()
    }
}

/// URL прокси для внешних процессов (yt-dlp --proxy), если включён.
pub fn yt_dlp_proxy_arg() -> Option<String> {
    let settings = current();
    if settings.enabled && !settings.url.trim().is_empty() {
        Some(settings.url.trim().to_string())
    } else {
        None
    }
}

#[tauri::command]
pub fn get_proxy_settings(app: AppHandle) -> ProxySettings {
    let settings = read_from_disk(&app);
    if let Ok(mut g) = CURRENT.write() {
        *g = Some(settings.clone());
    }
    settings
}

#[tauri::command]
pub fn set_proxy_settings(app: AppHandle, settings: ProxySettings) -> Result<(), String> {
    validate(&settings)?;
    let file = settings_file(&app)?;
    if let Some(parent) = file.parent() {
        std::fs::create_dir_all(parent).map_err(|e| {
            format!(
                "Не удалось создать каталог '{}': {}",
                parent.display(),
                e
            )
        })?;
    }
    let json = serde_json::to_string(&settings)
        .map_err(|e| format!("Не удалось подготовить настройки прокси: {e}"))?;
    std::fs::write(&file, json.trim()).map_err(|e| {
        log::error!("Не удалось сохранить настройки прокси '{}': {}", file.display(), e);
        format!("Не удалось сохранить настройки прокси: {e}")
    })?;
    if let Ok(mut g) = CURRENT.write() {
        *g = Some(settings);
    }
    log::info!(
        "Прокси сохранён: enabled={}, url={}",
        current().enabled,
        current().url
    );
    Ok(())
}

/// Проверка связи текущим путём (через прокси, если включён): лёгкий GET
/// на https://www.google.com/generate_204. Возвращает человекочитаемый статус.
#[tauri::command]
pub async fn test_proxy_connection() -> Result<String, String> {
    let client = apply(
        reqwest::Client::builder()
            .timeout(Duration::from_secs(10))
            .user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"),
    )
    .build()
    .map_err(|e| format!("Не удалось создать HTTP-клиент: {e}"))?;
    let settings = current();
    let via = if settings.enabled {
        format!("через прокси {}", settings.url)
    } else {
        "напрямую (прокси выключен)".to_string()
    };
    match client.get("https://www.google.com/generate_204").send().await {
        Ok(resp) => Ok(format!(
            "Связь есть ({via}): HTTP {}",
            resp.status().as_u16()
        )),
        Err(e) => Err(format!("Нет связи {via}: {e}")),
    }
}
