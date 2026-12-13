use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use regex::Regex;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::Semaphore;

use crate::tabs_ai::apply_basic_heuristics;

const LAST_TABS_JSONL_FILE: &str = "last_tabs_jsonl_path.txt";
const DEFAULT_TABS_JSONL_NAME: &str = "tabs.jsonl";

static JSONL_LOCK: Mutex<()> = Mutex::new(());
static HTTP_SEMAPHORE: OnceLock<Arc<Semaphore>> = OnceLock::new();

fn default_status() -> String {
    "pending".to_string()
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct TabAiMeta {
    #[serde(default)]
    pub cluster: String,
    #[serde(default)]
    pub kind: String,
    #[serde(default)]
    pub domain_area: String,
    #[serde(default)]
    pub value_tier: String,
    #[serde(default)]
    pub summary: String,
    #[serde(default)]
    pub use_case: String,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub key_terms: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TabUserMeta {
    #[serde(default = "default_status")]
    pub status: String,
    #[serde(default)]
    pub intent: String,
    #[serde(default)]
    pub target_folder: String,
    #[serde(default)]
    pub priority: Option<u8>,
    #[serde(default)]
    pub saved_to_db_at: Option<String>,
}

impl Default for TabUserMeta {
    fn default() -> Self {
        Self {
            status: default_status(),
            intent: String::new(),
            target_folder: String::new(),
            priority: None,
            saved_to_db_at: None,
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct TabEntry {
    #[serde(default)]
    pub id: String,
    pub url: String,
    #[serde(default)]
    pub canonical_url: String,
    #[serde(default)]
    pub domain: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub h1: String,
    #[serde(default)]
    pub favicon: String,
    #[serde(default)]
    pub preview_img: String,
    /// Локальный файл превью в thumb_cache/ (путь). Производное поле кэша:
    /// писатель JSONL всегда очищает, загрузчик заполняет из кэша.
    #[serde(default)]
    pub preview_local: String,
    /// Локальный файл фавикона в thumb_cache/ (путь). См. preview_local.
    #[serde(default)]
    pub favicon_local: String,
    #[serde(default)]
    pub screenshot_img: String,
    #[serde(default)]
    pub last_accessed: Option<String>,
    #[serde(default)]
    pub captured_at: String,
    #[serde(default)]
    pub browser_window: String,
    #[serde(default)]
    pub tab_index: Option<i64>,
    #[serde(default)]
    pub discarded: bool,
    #[serde(default)]
    pub fetch_status: String,
    #[serde(default)]
    pub raw_text: String,
    #[serde(default)]
    pub ai: TabAiMeta,
    #[serde(default)]
    pub user: TabUserMeta,
}

fn pointer_file(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|d| d.join(LAST_TABS_JSONL_FILE))
        .map_err(|e| format!("Не удалось получить каталог данных приложения: {e}"))
}

pub fn resolve_tabs_jsonl_path(app: &AppHandle) -> Result<PathBuf, String> {
    if let Ok(p) = pointer_file(app) {
        if let Ok(text) = std::fs::read_to_string(&p) {
            let trimmed = text.trim();
            if !trimmed.is_empty() {
                return Ok(PathBuf::from(trimmed));
            }
        }
    }
    app.path()
        .app_data_dir()
        .map(|d| d.join(DEFAULT_TABS_JSONL_NAME))
        .map_err(|e| format!("Не удалось получить путь к tabs.jsonl: {e}"))
}

pub fn make_tab_id(url: &str) -> String {
    let norm = url.trim().trim_end_matches('#');
    let mut hasher = Sha256::new();
    hasher.update(norm.as_bytes());
    let digest = hasher.finalize();
    let hex: String = digest.iter().take(8).map(|b| format!("{:02x}", b)).collect();
    format!("tab_{}", hex)
}

fn normalize_url_key(url: &str) -> String {
    url.trim().trim_end_matches('#').to_string()
}

/// Video ID текущего видео, если URL — YouTube watch/shorts/live/youtu.be.
fn youtube_video_id(url: &str) -> Option<String> {
    let domain = extract_domain(url);
    let is_yt = domain == "youtube.com" || domain == "m.youtube.com"
        || domain == "music.youtube.com" || domain == "youtu.be";
    if !is_yt {
        return None;
    }
    let after_host = url
        .split("://").nth(1).unwrap_or(url)
        .split_once('/').map(|(_, rest)| rest).unwrap_or("");
    if domain == "youtu.be" {
        let id: String = after_host.chars()
            .take_while(|c| c.is_alphanumeric() || *c == '_' || *c == '-').collect();
        return (!id.is_empty()).then_some(id);
    }
    // ?v=ID
    if let Some(q) = url.split_once('?').map(|(_, q)| q) {
        for pair in q.split('&') {
            if let Some(v) = pair.strip_prefix("v=") {
                let id = v.split(['#', '&']).next().unwrap_or("");
                if !id.is_empty() {
                    return Some(id.to_string());
                }
            }
        }
    }
    // /shorts/ID, /live/ID, /embed/ID
    for prefix in ["/shorts/", "/live/", "/embed/"] {
        if let Some(pos) = after_host.find(prefix) {
            let seg = &after_host[pos + prefix.len()..];
            let id: String = seg.chars()
                .take_while(|c| c.is_alphanumeric() || *c == '_' || *c == '-').collect();
            if !id.is_empty() {
                return Some(id);
            }
        }
    }
    None
}

/// SPA-страж превью: для YouTube превью обязано быть обложкой ТЕКУЩЕГО видео.
/// Чужая/аватарная og-картинка (метатеги в фоне отстают от URL) заменяется
/// детерминированной обложкой по videoId. Вызывается на чтении файла, upsert
/// и HTTP-enrich — лечит уже сохранённый tabs.jsonl без пере-переноса вкладок.
fn fix_preview_for_url(url: &str, preview_img: &str) -> String {
    if let Some(id) = youtube_video_id(url) {
        let ok = preview_img.contains(&format!("/vi/{}/", id));
        if !ok {
            return format!("https://i.ytimg.com/vi/{}/hqdefault.jpg", id);
        }
    }
    preview_img.to_string()
}

fn fix_entry_preview(entry: &mut TabEntry) {
    entry.preview_img = fix_preview_for_url(&entry.url, &entry.preview_img);
}

fn read_entries_unlocked(path: &Path) -> Result<Vec<TabEntry>, String> {
    if !path.exists() {
        return Ok(Vec::new());
    }
    let content = std::fs::read_to_string(path).map_err(|e| {
        log::error!("Ошибка чтения '{}': {}", path.display(), e);
        format!("Не удалось прочитать '{}': {}", path.display(), e)
    })?;

    let mut out = Vec::new();
    for (idx, line) in content.lines().enumerate() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let mut entry: TabEntry = serde_json::from_str(trimmed).map_err(|e| {
            log::error!(
                "Повреждена строка {} в '{}': {}",
                idx + 1,
                path.display(),
                e
            );
            format!(
                "Повреждена строка {} в '{}': {}",
                idx + 1,
                path.display(),
                e
            )
        })?;
        if entry.id.is_empty() {
            entry.id = make_tab_id(&entry.url);
        }
        fix_entry_preview(&mut entry);
        out.push(entry);
    }
    Ok(out)
}

fn write_entries_unlocked(path: &Path, entries: &[TabEntry]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| {
            format!("Не удалось создать каталог '{}': {}", parent.display(), e)
        })?;
    }
    let mut buf = String::new();
    for item in entries {
        // Производные поля кэша картинок на диск НЕ пишем: в tabs.jsonl —
        // только исходные URL (портируемость), локальные пути восстанавливает
        // загрузчик из thumb_cache/ (см. fill_local_thumbs).
        let mut clean = (*item).clone();
        clean.preview_local.clear();
        clean.favicon_local.clear();
        let line = serde_json::to_string(&clean)
            .map_err(|e| format!("Ошибка сериализации вкладки '{}': {}", item.url, e))?;
        buf.push_str(&line);
        buf.push('\n');
    }

    let tmp_path = path.with_extension("jsonl.tmp");
    std::fs::write(&tmp_path, &buf).map_err(|e| {
        log::error!("Ошибка записи временного файла '{}': {}", tmp_path.display(), e);
        format!("Ошибка записи '{}': {}", tmp_path.display(), e)
    })?;
    if let Err(e) = std::fs::rename(&tmp_path, path) {
        log::warn!("Атомарный rename не удался ({e}), выполняем прямую запись");
        let _ = std::fs::remove_file(&tmp_path);
        std::fs::write(path, buf).map_err(|e2| {
            log::error!("Ошибка записи '{}': {}", path.display(), e2);
            format!("Ошибка записи '{}': {}", path.display(), e2)
        })?;
    }
    Ok(())
}

pub fn load_entries(app: &AppHandle) -> Result<Vec<TabEntry>, String> {
    let path = resolve_tabs_jsonl_path(app)?;
    let mut entries = {
        let _guard = JSONL_LOCK
            .lock()
            .map_err(|_| "Блокировка JSONL повреждена".to_string())?;
        read_entries_unlocked(&path)?
    };
    fill_local_thumbs(app, &mut entries);
    Ok(entries)
}

/// Дорисовать производные локальные пути картинок из thumb_cache/
/// (только уже скачанные файлы; недостающие докачает backfill).
pub fn fill_local_thumbs(app: &AppHandle, entries: &mut [TabEntry]) {
    for e in entries.iter_mut() {
        e.preview_local = crate::thumb_cache::local_path(app, &e.preview_img)
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_default();
        e.favicon_local = crate::thumb_cache::local_path(app, &e.favicon)
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_default();
    }
}

pub fn save_entries(app: &AppHandle, entries: &[TabEntry]) -> Result<(), String> {
    let path = resolve_tabs_jsonl_path(app)?;
    let _guard = JSONL_LOCK
        .lock()
        .map_err(|_| "Блокировка JSONL повреждена".to_string())?;
    write_entries_unlocked(&path, entries)
}

/// Атомарное «перечитать под локом → изменить → записать» для шагов, чьё
/// решение модель приняла ДО долгого сетевого запроса (кластерный mapping):
/// перечитывание ПОСЛЕ ответа LLM гарантирует, что правки пользователя,
/// внесённые за время запроса, не затираются снимком, устаревшим на момент
/// его отправки. Возвращает (изменено_записей, всего_записей).
pub fn mutate_entries_locked<F>(app: &AppHandle, mutate: F) -> Result<(usize, usize), String>
where
    F: FnOnce(&mut Vec<TabEntry>) -> usize,
{
    let path = resolve_tabs_jsonl_path(app)?;
    let _guard = JSONL_LOCK
        .lock()
        .map_err(|_| "Блокировка JSONL повреждена".to_string())?;
    let mut entries = read_entries_unlocked(&path)?;
    let total = entries.len();
    let changed = mutate(&mut entries);
    if changed > 0 {
        write_entries_unlocked(&path, &entries)?;
    }
    Ok((changed, total))
}

pub fn upsert_entries_batch(app: &AppHandle, incoming: Vec<TabEntry>) -> Result<usize, String> {
    let path = resolve_tabs_jsonl_path(app)?;
    let _guard = JSONL_LOCK
        .lock()
        .map_err(|_| "Блокировка JSONL повреждена".to_string())?;
    let mut existing = read_entries_unlocked(&path)?;
    let mut index_by_url: HashMap<String, usize> = existing
        .iter()
        .enumerate()
        .map(|(i, e)| (normalize_url_key(&e.url), i))
        .collect();

    let mut changed = 0usize;
    for mut item in incoming {
        if item.url.trim().is_empty() {
            continue;
        }
        if item.id.is_empty() {
            item.id = make_tab_id(&item.url);
        }
        if item.domain.is_empty() {
            item.domain = extract_domain(&item.url);
        }

        let key = normalize_url_key(&item.url);
        if let Some(&pos) = index_by_url.get(&key) {
            let cur = &mut existing[pos];
            if !item.title.is_empty() {
                cur.title = item.title;
            }
            if !item.description.is_empty() {
                cur.description = item.description;
            }
            if !item.h1.is_empty() {
                cur.h1 = item.h1;
            }
            if !item.favicon.is_empty() {
                cur.favicon = item.favicon;
            }
            if !item.preview_img.is_empty() {
                cur.preview_img = item.preview_img;
            }
            if !item.screenshot_img.is_empty() {
                cur.screenshot_img = item.screenshot_img;
            }
            if item.last_accessed.is_some() {
                cur.last_accessed = item.last_accessed;
            }
            if !item.captured_at.is_empty() {
                cur.captured_at = item.captured_at;
            }
            if !item.browser_window.is_empty() {
                cur.browser_window = item.browser_window;
            }
            if !item.raw_text.trim().is_empty() {
                cur.raw_text = item.raw_text;
                cur.fetch_status = item.fetch_status;
            }
            if cur.ai.kind.is_empty() {
                apply_basic_heuristics(cur);
            }
        } else {
            if item.ai.kind.is_empty() {
                apply_basic_heuristics(&mut item);
            }
            index_by_url.insert(key, existing.len());
            existing.push(item);
        }
        changed += 1;
    }

    write_entries_unlocked(&path, &existing)?;
    Ok(changed)
}

pub fn update_single_entry(app: &AppHandle, updated: TabEntry) -> Result<(), String> {
    let path = resolve_tabs_jsonl_path(app)?;
    let _guard = JSONL_LOCK
        .lock()
        .map_err(|_| "Блокировка JSONL повреждена".to_string())?;
    let mut entries = read_entries_unlocked(&path)?;
    if let Some(pos) = entries.iter().position(|e| e.id == updated.id) {
        entries[pos] = updated;
    } else {
        entries.push(updated);
    }
    write_entries_unlocked(&path, &entries)
}

fn extract_domain(url: &str) -> String {
    let without_scheme = url
        .split("://")
        .nth(1)
        .unwrap_or(url)
        .split('/')
        .next()
        .unwrap_or("")
        .split(':')
        .next()
        .unwrap_or("");
    without_scheme.strip_prefix("www.").unwrap_or(without_scheme).to_lowercase()
}

/// Догрузить недостающие картинки текущих записей в thumb_cache (фон,
/// батчем по 8 через семафор) и пинговать UI, если что-то новое появилось.
pub async fn backfill_thumbs(app: AppHandle) {
    let entries = match load_entries(&app) {
        Ok(v) => v,
        Err(_) => return,
    };
    let mut urls: Vec<String> = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for e in &entries {
        for u in [&e.preview_img, &e.favicon] {
            if u.starts_with("http") && seen.insert(u.clone()) {
                urls.push(u.clone());
            }
        }
    }
    if let Ok(dir) = crate::thumb_cache::cache_dir(&app) {
        let _ = std::fs::create_dir_all(&dir);
    }
    let mut changed = false;
    for chunk in urls.chunks(8) {
        let mut handles = Vec::new();
        for url in chunk {
            let app2 = app.clone();
            let u = url.clone();
            handles.push(tauri::async_runtime::spawn(async move {
                crate::thumb_cache::ensure_local(&app2, &u)
                    .await
                    .is_some()
            }));
        }
        for h in handles {
            if let Ok(true) = h.await {
                changed = true;
            }
        }
    }
    if changed {
        let _ = app.emit("tab-triage-updated", serde_json::json!({ "thumbs": true }));
    }
}

pub async fn ingest_tab_from_extension(app: AppHandle, raw_item: serde_json::Value) {
    let mut entry: TabEntry = match serde_json::from_value(raw_item) {
        Ok(v) => v,
        Err(e) => {
            log::error!("Tab triage: невалидный объект вкладки от расширения: {}", e);
            return;
        }
    };
    if entry.id.is_empty() {
        entry.id = make_tab_id(&entry.url);
    }
    if entry.domain.is_empty() {
        entry.domain = extract_domain(&entry.url);
    }
    if entry.user.status.is_empty() {
        entry.user.status = default_status();
    }
    fix_entry_preview(&mut entry);

    let needs_http = entry.raw_text.trim().is_empty()
        && (entry.url.starts_with("http://") || entry.url.starts_with("https://"));
    let tab_id = entry.id.clone();
    let tab_url = entry.url.clone();

    let thumb_urls = vec![entry.preview_img.clone(), entry.favicon.clone()];

    if let Err(e) = upsert_entries_batch(&app, vec![entry]) {
        log::error!("Tab triage: ошибка сохранения вкладки: {}", e);
        return;
    }

    let _ = app.emit("tab-triage-updated", serde_json::json!({ "id": tab_id }));

    if needs_http {
        let app_clone = app.clone();
        let enrich_id = tab_id.clone();
        tauri::async_runtime::spawn(async move {
            enrich_tab_via_http(app_clone, enrich_id, tab_url).await;
        });
    }

    // Картинки — в локальный кэш сразу при импорте (UI не ходит в сеть за ними).
    let app_clone = app.clone();
    tauri::async_runtime::spawn(async move {
        let mut any = false;
        for u in &thumb_urls {
            if crate::thumb_cache::ensure_local(&app_clone, u).await.is_some() {
                any = true;
            }
        }
        if any {
            let _ = app_clone.emit(
                "tab-triage-updated",
                serde_json::json!({ "id": tab_id, "thumbs": true }),
            );
        }
    });
}

async fn enrich_tab_via_http(app: AppHandle, tab_id: String, url: String) {
    let sem = HTTP_SEMAPHORE
        .get_or_init(|| Arc::new(Semaphore::new(8)))
        .clone();
    let _permit = match sem.acquire().await {
        Ok(p) => p,
        Err(_) => return,
    };

    let client = match crate::net_proxy::apply(
        reqwest::Client::builder()
            .timeout(Duration::from_secs(6))
            .user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"),
    )
    .build()
    {
        Ok(c) => c,
        Err(e) => {
            log::warn!("HTTP client init error for {}: {}", url, e);
            return;
        }
    };

    let resp = match client.get(&url).send().await {
        Ok(r) => r,
        Err(e) => {
            mark_fetch_status(&app, &tab_id, "auth_or_failed");
            log::debug!("HTTP enrich failed for {}: {}", url, e);
            return;
        }
    };

    if !resp.status().is_success() {
        mark_fetch_status(&app, &tab_id, "auth_or_failed");
        return;
    }

    let is_html = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(|ct| ct.contains("text/html") || ct.contains("application/xhtml"))
        .unwrap_or(true);
    if !is_html {
        return;
    }

    let bytes = match resp.bytes().await {
        Ok(b) => b,
        Err(_) => {
            mark_fetch_status(&app, &tab_id, "auth_or_failed");
            return;
        }
    };
    let slice = &bytes[..bytes.len().min(512 * 1024)];
    let html = String::from_utf8_lossy(slice);
    let parsed = extract_html_metadata_and_text(&html, &url);

    let path = match resolve_tabs_jsonl_path(&app) {
        Ok(p) => p,
        Err(_) => return,
    };
    let updated = {
        let _guard = match JSONL_LOCK.lock() {
            Ok(g) => g,
            Err(_) => return,
        };
        let mut entries = match read_entries_unlocked(&path) {
            Ok(v) => v,
            Err(_) => return,
        };
        let mut changed = false;
        if let Some(entry) = entries.iter_mut().find(|e| e.id == tab_id) {
            if !parsed.title.is_empty() && (entry.title.is_empty() || entry.title == entry.url) {
                entry.title = parsed.title;
            }
            if entry.description.is_empty() && !parsed.description.is_empty() {
                entry.description = parsed.description;
            }
            if entry.preview_img.is_empty() && !parsed.og_image.is_empty() {
                entry.preview_img = parsed.og_image;
            }
            fix_entry_preview(entry);
            if entry.raw_text.trim().is_empty() && !parsed.plain_text.is_empty() {
                entry.raw_text = parsed.plain_text;
                entry.fetch_status = "http_ok".to_string();
            } else if entry.fetch_status == "sleeping_pending" {
                entry.fetch_status = "metadata_only".to_string();
            }
            changed = true;
        }
        if changed {
            let _ = write_entries_unlocked(&path, &entries);
        }
        changed
    };

    if updated {
        let _ = app.emit("tab-triage-updated", serde_json::json!({ "id": tab_id }));
    }
}

fn mark_fetch_status(app: &AppHandle, tab_id: &str, status: &str) {
    let Ok(path) = resolve_tabs_jsonl_path(app) else {
        return;
    };
    let Ok(_guard) = JSONL_LOCK.lock() else {
        return;
    };
    if let Ok(mut entries) = read_entries_unlocked(&path) {
        if let Some(entry) = entries.iter_mut().find(|e| e.id == tab_id) {
            entry.fetch_status = status.to_string();
            let _ = write_entries_unlocked(&path, &entries);
            let _ = app.emit("tab-triage-updated", serde_json::json!({ "id": tab_id }));
        }
    }
}

struct ParsedHtml {
    title: String,
    description: String,
    og_image: String,
    plain_text: String,
}

fn extract_html_metadata_and_text(html: &str, base_url: &str) -> ParsedHtml {
    static RE_TITLE: OnceLock<Regex> = OnceLock::new();
    static RE_STRIP_BLOCKS: OnceLock<Regex> = OnceLock::new();
    static RE_TAGS: OnceLock<Regex> = OnceLock::new();
    static RE_WS: OnceLock<Regex> = OnceLock::new();

    let re_title = RE_TITLE.get_or_init(|| Regex::new(r"(?is)<title[^>]*>(.*?)</title>").unwrap());
    let re_strip = RE_STRIP_BLOCKS
        .get_or_init(|| Regex::new(r"(?is)<(script|style|noscript|svg)[^>]*>.*?</(script|style|noscript|svg)>|<!--.*?-->").unwrap());
    let re_tags = RE_TAGS.get_or_init(|| Regex::new(r"(?s)<[^>]+>").unwrap());
    let re_ws = RE_WS.get_or_init(|| Regex::new(r"\s+").unwrap());

    let title = re_title
        .captures(html)
        .and_then(|c| c.get(1))
        .map(|m| decode_basic_entities(m.as_str()).trim().to_string())
        .unwrap_or_default();

    let og_image = extract_meta_content(html, &["og:image", "og:image:secure_url", "twitter:image"]);
    let og_image = resolve_relative_img(&og_image, base_url);
    let description = extract_meta_content(html, &["og:description", "description", "twitter:description"]);

    let no_scripts = re_strip.replace_all(html, " ");
    let no_tags = re_tags.replace_all(&no_scripts, " ");
    let decoded = decode_basic_entities(&no_tags);
    let normalized = re_ws.replace_all(&decoded, " ");
    let plain_text: String = normalized.trim().chars().take(6000).collect();

    ParsedHtml {
        title,
        description: description.chars().take(500).collect(),
        og_image,
        plain_text,
    }
}

fn extract_meta_content(html: &str, keys: &[&str]) -> String {
    static RE_META: OnceLock<Regex> = OnceLock::new();
    static RE_ATTR_NAME: OnceLock<Regex> = OnceLock::new();
    static RE_ATTR_CONTENT: OnceLock<Regex> = OnceLock::new();

    let re_meta = RE_META.get_or_init(|| Regex::new(r"(?is)<meta\b[^>]*>").unwrap());
    let re_name = RE_ATTR_NAME
        .get_or_init(|| Regex::new(r#"(?is)(?:property|name)\s*=\s*["']([^"']+)["']"#).unwrap());
    let re_content = RE_ATTR_CONTENT
        .get_or_init(|| Regex::new(r#"(?is)content\s*=\s*["']([^"']+)["']"#).unwrap());

    for tag in re_meta.find_iter(html) {
        let s = tag.as_str();
        if let Some(name_cap) = re_name.captures(s) {
            let name_val = name_cap[1].to_lowercase();
            if keys.iter().any(|k| *k == name_val) {
                if let Some(content_cap) = re_content.captures(s) {
                    return decode_basic_entities(&content_cap[1]).trim().to_string();
                }
            }
        }
    }
    String::new()
}

fn resolve_relative_img(img: &str, base_url: &str) -> String {
    if img.is_empty() || img.starts_with("http://") || img.starts_with("https://") || img.starts_with("data:") {
        return img.to_string();
    }
    if img.starts_with("//") {
        let scheme = base_url.split("://").next().unwrap_or("https");
        return format!("{scheme}:{img}");
    }
    if let Some(idx) = base_url.find("://") {
        let rest = &base_url[idx + 3..];
        let origin_end = rest.find('/').map(|p| idx + 3 + p).unwrap_or(base_url.len());
        let origin = &base_url[..origin_end];
        if img.starts_with('/') {
            return format!("{origin}{img}");
        }
    }
    img.to_string()
}

fn decode_basic_entities(s: &str) -> String {
    s.replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&apos;", "'")
        .replace("&nbsp;", " ")
}

#[tauri::command]
pub fn get_tabs_jsonl_path(app: AppHandle) -> Result<String, String> {
    resolve_tabs_jsonl_path(&app).map(|p| p.to_string_lossy().to_string())
}

#[tauri::command]
pub fn set_tabs_jsonl_path(app: AppHandle, path: String) -> Result<String, String> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Err("Путь к JSONL файлу не может быть пустым".to_string());
    }
    let ptr = pointer_file(&app)?;
    if let Some(parent) = ptr.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    std::fs::write(&ptr, trimmed).map_err(|e| format!("Не удалось сохранить путь к JSONL: {e}"))?;
    Ok(trimmed.to_string())
}

#[tauri::command]
pub fn load_tabs_jsonl(app: AppHandle) -> Result<Vec<TabEntry>, String> {
    load_entries(&app)
}

#[tauri::command]
pub fn save_tabs_jsonl(app: AppHandle, entries: Vec<TabEntry>) -> Result<(), String> {
    save_entries(&app, &entries)
}

#[tauri::command]
pub fn update_tab_entry(app: AppHandle, entry: TabEntry) -> Result<(), String> {
    update_single_entry(&app, entry)
}

#[tauri::command]
pub fn delete_tab_entries(app: AppHandle, ids: Vec<String>) -> Result<usize, String> {
    let path = resolve_tabs_jsonl_path(&app)?;
    let _guard = JSONL_LOCK
        .lock()
        .map_err(|_| "Блокировка JSONL повреждена".to_string())?;
    let mut entries = read_entries_unlocked(&path)?;
    let before = entries.len();
    entries.retain(|e| !ids.contains(&e.id));
    let removed = before - entries.len();
    write_entries_unlocked(&path, &entries)?;
    Ok(removed)
}

#[tauri::command]
pub async fn import_tabs_jsonl_file(app: AppHandle, file_path: String) -> Result<usize, String> {
    let raw = std::fs::read_to_string(&file_path)
        .map_err(|e| format!("Не удалось прочитать '{}': {}", file_path, e))?;
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(0);
    }

    let mut incoming: Vec<TabEntry> = Vec::new();
    if trimmed.starts_with('[') {
        incoming = serde_json::from_str(trimmed)
            .map_err(|e| format!("Невалидный JSON-массив в '{}': {}", file_path, e))?;
    } else {
        for (idx, line) in raw.lines().enumerate() {
            let l = line.trim();
            if l.is_empty() {
                continue;
            }
            let item: TabEntry = serde_json::from_str(l)
                .map_err(|e| format!("Ошибка в строке {} файла '{}': {}", idx + 1, file_path, e))?;
            incoming.push(item);
        }
    }

    let count = upsert_entries_batch(&app, incoming.clone())?;
    for item in incoming {
        if item.raw_text.trim().is_empty()
            && (item.url.starts_with("http://") || item.url.starts_with("https://"))
        {
            let id = if item.id.is_empty() { make_tab_id(&item.url) } else { item.id };
            let url = item.url;
            let app_clone = app.clone();
            tauri::async_runtime::spawn(async move {
                enrich_tab_via_http(app_clone, id, url).await;
            });
        }
    }
    let _ = app.emit("tab-triage-updated", serde_json::json!({ "imported": count }));

    // Картинки импортированных записей — в локальный кэш (фон).
    let app_clone = app.clone();
    tauri::async_runtime::spawn(async move {
        backfill_thumbs(app_clone).await;
    });
    Ok(count)
}

#[tauri::command]
pub fn export_tabs_jsonl_copy(app: AppHandle, dest_path: String) -> Result<usize, String> {
    let entries = load_entries(&app)?;
    let dest = PathBuf::from(dest_path.trim());
    write_entries_unlocked(&dest, &entries)?;
    Ok(entries.len())
}

#[tauri::command]
pub fn mark_tabs_status(app: AppHandle, ids: Vec<String>, status: String) -> Result<usize, String> {
    let id_set: std::collections::HashSet<String> = ids.into_iter().collect();
    if id_set.is_empty() {
        return Ok(0);
    }
    let next_status = status.trim().to_string();
    if next_status.is_empty() {
        return Err("Статус не может быть пустым".to_string());
    }
    let (changed, _) = mutate_entries_locked(&app, |entries| {
        let mut count = 0usize;
        for e in entries.iter_mut() {
            if id_set.contains(&e.id) && e.user.status != next_status {
                e.user.status = next_status.clone();
                count += 1;
            }
        }
        count
    })?;
    let _ = app.emit("tab-triage-updated", serde_json::json!({ "marked": changed }));
    Ok(changed)
}