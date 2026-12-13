//! Локальный кэш картинок вкладок (превью и фавиконы).
//!
//! В tabs.jsonl лежат только исходные URL — сами картинки при импорте НЕ
//! скачивались, поэтому UI при каждом открытии карты ходил в сеть за каждым
//! `<img src>` и при блокировке/404 показывал пустой блок. Здесь картинки
//! скачиваются ОДИН раз (через единый прокси из net_proxy) в
//! `thumb_cache/` рядом с tabs.jsonl, имя файла — sha256(url)[:32].ext.
//! UI рендерит локальные файлы через asset protocol; URL в записях остаются
//! портативным SSOT, локальные пути — производные (tabs_triage их дорисовывает).

use std::path::{Path, PathBuf};
use std::time::Duration;

use sha2::{Digest, Sha256};
use tauri::{AppHandle, Manager};

use crate::tabs_triage::TabEntry;

const THUMB_CACHE_DIR: &str = "thumb_cache";
/// Лимит одной картинки: обложки/фавиконы больше не нужны, а битый URL
/// не должен забивать диск.
const MAX_IMAGE_BYTES: u64 = 5 * 1024 * 1024;

pub fn cache_dir(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|dir| dir.join(THUMB_CACHE_DIR))
        .map_err(|e| format!("Не удалось получить каталог данных приложения: {e}"))
}

/// Имя файла кэша по URL (без расширения — расширение из content-type/URL).
pub fn cache_stem(url: &str) -> String {
    let digest = Sha256::digest(url.as_bytes());
    digest[..16]
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

fn ext_for(url: &str, content_type: &str) -> &'static str {
    let ct = content_type.to_ascii_lowercase();
    if ct.contains("png") {
        return "png";
    }
    if ct.contains("webp") {
        return "webp";
    }
    if ct.contains("gif") {
        return "gif";
    }
    if ct.contains("svg") {
        return "svg";
    }
    if ct.contains("ico") {
        return "ico";
    }
    if ct.contains("jpeg") || ct.contains("jpg") {
        return "jpg";
    }
    let path = url.split(['?', '#']).next().unwrap_or(url).to_ascii_lowercase();
    for (ext, known) in [
        ("jpg", "jpg"),
        ("jpeg", "jpg"),
        ("png", "png"),
        ("webp", "webp"),
        ("gif", "gif"),
        ("svg", "svg"),
        ("ico", "ico"),
    ] {
        if path.ends_with(&format!(".{ext}")) {
            return known;
        }
    }
    "jpg"
}

/// Найти уже закэшированный файл этого URL (любое расширение).
fn find_cached(dir: &Path, url: &str) -> Option<PathBuf> {
    let stem = cache_stem(url);
    let rd = std::fs::read_dir(dir).ok()?;
    for entry in rd.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if let Some(rest) = name.strip_prefix(&format!("{stem}.")) {
            if !rest.is_empty() {
                let p = entry.path();
                if p.is_file() && p.metadata().map(|m| m.len()).unwrap_or(0) > 0 {
                    return Some(p);
                }
            }
        }
    }
    None
}

/// Путь к локальной копии картинки (только если уже скачана).
pub fn local_path(app: &AppHandle, url: &str) -> Option<PathBuf> {
    if !url.starts_with("http://") && !url.starts_with("https://") {
        return None;
    }
    let dir = cache_dir(app).ok()?;
    find_cached(&dir, url)
}

/// Скачать картинку в кэш (идемпотентно: есть файл — возвращаем его путь).
/// Весь трафик — через единый прокси (net_proxy::apply).
pub async fn ensure_local(app: &AppHandle, url: &str) -> Option<PathBuf> {
    if !url.starts_with("http://") && !url.starts_with("https://") {
        return None;
    }
    let dir = cache_dir(app).ok()?;
    if let Some(p) = find_cached(&dir, url) {
        return Some(p);
    }
    if let Err(e) = std::fs::create_dir_all(&dir) {
        log::warn!("thumb_cache: не создать каталог: {e}");
        return None;
    }
    let client = crate::net_proxy::apply(
        reqwest::Client::builder()
            .timeout(Duration::from_secs(10))
            .user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"),
    )
    .build()
    .ok()?;
    let resp = client.get(url).send().await.ok()?;
    if !resp.status().is_success() {
        log::debug!("thumb_cache: {} -> {}", url, resp.status());
        return None;
    }
    let content_type = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    let bytes = resp.bytes().await.ok()?;
    if bytes.is_empty() || bytes.len() as u64 > MAX_IMAGE_BYTES {
        log::debug!(
            "thumb_cache: пропуск {} (размер {})",
            url,
            bytes.len()
        );
        return None;
    }
    let ext = ext_for(url, &content_type);
    let dest = dir.join(format!("{}.{ext}", cache_stem(url)));
    match std::fs::write(&dest, &bytes) {
        Ok(()) => Some(dest),
        Err(e) => {
            log::warn!("thumb_cache: не записать {}: {e}", dest.display());
            None
        }
    }
}

/// Догрузить недостающие картинки записей (превью + фавиконы) и вернуть,
/// изменилось ли что-то. Вызывается после импорта/enrich и на старте (бэкфилл).
pub async fn backfill(app: &AppHandle, entries: &[TabEntry]) -> bool {
    let mut changed = false;
    for e in entries {
        for url in [&e.preview_img, &e.favicon] {
            if url.starts_with("http") && ensure_local(app, url).await.is_some() {
                changed = true;
            }
        }
    }
    changed
}
