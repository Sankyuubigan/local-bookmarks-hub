//! Локальный кэш картинок UI (превью и фавиконы) — SSOT сети для картинок.
//!
//! В данных (tabs.jsonl, закладки, дела) лежат только исходные URL — сами
//! картинки при импорте НЕ скачивались, поэтому UI при каждом открытии ходил в
//! сеть за каждым `<img src>` (его делал WebView2 напрямую, мимо прокси
//! приложения) и при блокировке/404 показывал пустой блок. Здесь картинки
//! скачиваются ОДИН раз (через единый прокси из net_proxy) в `thumb_cache/`,
//! имя файла — sha256(url)[:32].ext. UI просит локальный путь через команду
//! `ensure_thumb` и рендерит файлы через asset protocol; URL в записях остаются
//! портативным SSOT, локальные пути — производные (tabs_triage их дорисовывает).

use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::Duration;

use sha2::{Digest, Sha256};
use tauri::{AppHandle, Manager};
use tokio::sync::Semaphore;

use crate::tabs_triage::TabEntry;

const THUMB_CACHE_DIR: &str = "thumb_cache";
/// Лимит одной картинки: обложки/фавиконы больше не нужны, а битый URL
/// не должен забивать диск.
const MAX_IMAGE_BYTES: u64 = 5 * 1024 * 1024;
/// Сколько картинок качаем одновременно (защита сети/диска от лавины запросов).
const MAX_CONCURRENT_DOWNLOADS: usize = 6;

fn download_limit() -> &'static Semaphore {
    static LIMIT: OnceLock<Semaphore> = OnceLock::new();
    LIMIT.get_or_init(|| Semaphore::new(MAX_CONCURRENT_DOWNLOADS))
}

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
/// Весь трафик — через единый прокси (net_proxy::apply). Любая неудача
/// возвращается с причиной и пишется в лог (без молчаливых отказов).
pub async fn ensure_cached(app: &AppHandle, url: &str) -> Result<PathBuf, String> {
    match ensure_cached_inner(app, url).await {
        Ok(path) => Ok(path),
        Err(reason) => {
            log::warn!("thumb_cache: не загрузить {url}: {reason}");
            Err(reason)
        }
    }
}

async fn ensure_cached_inner(app: &AppHandle, url: &str) -> Result<PathBuf, String> {
    if !url.starts_with("http://") && !url.starts_with("https://") {
        return Err(format!("неподдерживаемая схема URL: {url}"));
    }
    let dir = cache_dir(app)?;
    if let Some(p) = find_cached(&dir, url) {
        return Ok(p);
    }
    let _permit = download_limit()
        .acquire()
        .await
        .map_err(|e| format!("семафор скачивания закрыт: {e}"))?;
    // Пока ждали слот, тот же URL мог скачать другой запрос — не качаем дважды.
    if let Some(p) = find_cached(&dir, url) {
        return Ok(p);
    }
    if let Err(e) = std::fs::create_dir_all(&dir) {
        return Err(format!("не создать каталог {}: {e}", dir.display()));
    }
    let client = crate::net_proxy::apply(
        reqwest::Client::builder()
            .timeout(Duration::from_secs(10))
            .user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"),
    )
    .build()
    .map_err(|e| format!("не создать HTTP-клиент: {e}"))?;
    let resp = client
        .get(url)
        .send()
        .await
        .map_err(|e| format!("сетевая ошибка: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("HTTP {}", resp.status().as_u16()));
    }
    let content_type = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    let bytes = resp
        .bytes()
        .await
        .map_err(|e| format!("не прочитать тело ответа: {e}"))?;
    if bytes.is_empty() {
        return Err("пустой ответ".to_string());
    }
    if bytes.len() as u64 > MAX_IMAGE_BYTES {
        return Err(format!(
            "слишком большой файл: {} байт (лимит {})",
            bytes.len(),
            MAX_IMAGE_BYTES
        ));
    }
    let ext = ext_for(url, &content_type);
    let dest = dir.join(format!("{}.{ext}", cache_stem(url)));
    if let Err(e) = std::fs::write(&dest, &bytes) {
        return Err(format!("не записать {}: {e}", dest.display()));
    }
    Ok(dest)
}

/// Команда Tauri: гарантировать локальную копию картинки и вернуть путь к файлу.
/// Единственная точка сети для картинок UI (SSOT): WebView2 напрямую за ними
/// не ходит, весь трафик — через net_proxy (прокси из настроек).
#[tauri::command]
pub async fn ensure_thumb(app: AppHandle, url: String) -> Result<String, String> {
    ensure_cached(&app, &url)
        .await
        .map(|p| p.to_string_lossy().to_string())
}

/// Догрузить недостающие картинки записей (превью + фавиконы) и вернуть,
/// изменилось ли что-то. Вызывается после импорта/enrich и на старте (бэкфилл).
pub async fn backfill(app: &AppHandle, entries: &[TabEntry]) -> bool {
    let mut changed = false;
    for e in entries {
        for url in [&e.preview_img, &e.favicon] {
            if url.starts_with("http") && ensure_cached(app, url).await.is_ok() {
                changed = true;
            }
        }
    }
    changed
}
