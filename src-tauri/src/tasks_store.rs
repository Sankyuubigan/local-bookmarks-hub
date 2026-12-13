use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, Manager};

const LAST_TASKS_PATH_FILE: &str = "last_tasks_path.txt";
const DEFAULT_TASKS_FILE_NAME: &str = "tasks.json";

static TASKS_LOCK: Mutex<()> = Mutex::new(());
static TASK_SEQ: AtomicU64 = AtomicU64::new(1);

fn default_layer() -> String {
    "normal".to_string()
}

fn default_task_status() -> String {
    "active".to_string()
}

fn default_friction() -> String {
    "ready".to_string()
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct TaskSource {
    #[serde(default)]
    pub id: String,
    pub url: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub domain: String,
    #[serde(default)]
    pub note: String,
    #[serde(default)]
    pub origin: String,
    #[serde(default)]
    pub added_at: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub favicon: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub preview_img: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub kind: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub use_case: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tags: Vec<String>,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub summary_text: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct TaskItem {
    #[serde(default)]
    pub id: String,
    pub title: String,
    #[serde(default = "default_layer")]
    pub layer: String,
    #[serde(default = "default_task_status")]
    pub status: String,
    #[serde(default = "default_friction")]
    pub friction: String,
    #[serde(default)]
    pub sphere: String,
    #[serde(default)]
    pub goal: String,
    #[serde(default)]
    pub blocker: String,
    #[serde(default)]
    pub dead_ends: String,
    #[serde(default)]
    pub wake_condition: String,
    #[serde(default)]
    pub sources: Vec<TaskSource>,
    #[serde(default)]
    pub created_at: String,
    #[serde(default)]
    pub updated_at: String,
    #[serde(default)]
    pub completed_at: Option<String>,
}

fn pointer_file(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|d| d.join(LAST_TASKS_PATH_FILE))
        .map_err(|e| format!("Не удалось получить каталог данных приложения: {e}"))
}

pub fn resolve_tasks_path(app: &AppHandle) -> Result<PathBuf, String> {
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
        .map(|d| d.join(DEFAULT_TASKS_FILE_NAME))
        .map_err(|e| format!("Не удалось получить путь к tasks.json: {e}"))
}

fn unix_secs_to_iso(secs: u64) -> String {
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    let hour = rem / 3_600;
    let minute = (rem % 3_600) / 60;
    let second = rem % 60;

    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + if m <= 2 { 1 } else { 0 };
    format!("{year:04}-{m:02}-{d:02}T{hour:02}:{minute:02}:{second:02}Z")
}

fn now_iso() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    unix_secs_to_iso(secs)
}

fn make_task_id() -> String {
    let millis = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let seq = TASK_SEQ.fetch_add(1, Ordering::Relaxed);
    format!("task_{millis}_{seq}")
}

fn make_source_id(url: &str) -> String {
    let norm = normalize_url(url);
    let mut hasher = Sha256::new();
    hasher.update(norm.as_bytes());
    let digest = hasher.finalize();
    let hex: String = digest.iter().take(6).map(|b| format!("{b:02x}")).collect();
    format!("src_{hex}")
}

fn normalize_url(url: &str) -> String {
    url.trim().trim_end_matches('#').to_string()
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
    without_scheme
        .strip_prefix("www.")
        .unwrap_or(without_scheme)
        .to_lowercase()
}

fn normalize_layer(layer: &str) -> String {
    match layer.trim().to_lowercase().as_str() {
        "core" => "core".to_string(),
        "frozen" => "frozen".to_string(),
        _ => "normal".to_string(),
    }
}

fn normalize_status(status: &str) -> String {
    match status.trim().to_lowercase().as_str() {
        "done" => "done".to_string(),
        "dropped" => "dropped".to_string(),
        _ => "active".to_string(),
    }
}

fn normalize_friction(friction: &str) -> String {
    match friction.trim().to_lowercase().as_str() {
        "sticky" => "sticky".to_string(),
        _ => "ready".to_string(),
    }
}

fn merge_sources(existing: &mut Vec<TaskSource>, incoming: Vec<TaskSource>, ts: &str) -> usize {
    let mut seen: HashSet<String> = existing.iter().map(|s| normalize_url(&s.url)).collect();
    let mut added = 0usize;
    for mut src in incoming {
        let norm = normalize_url(&src.url);
        if norm.is_empty() || !seen.insert(norm.clone()) {
            continue;
        }
        src.url = src.url.trim().to_string();
        if src.id.trim().is_empty() {
            src.id = make_source_id(&norm);
        }
        if src.domain.trim().is_empty() {
            src.domain = extract_domain(&src.url);
        }
        if src.title.trim().is_empty() {
            src.title = src.url.clone();
        }
        if src.origin.trim().is_empty() {
            src.origin = "manual".to_string();
        }
        if src.added_at.trim().is_empty() {
            src.added_at = ts.to_string();
        }
        existing.push(src);
        added += 1;
    }
    added
}

fn normalize_task(task: &mut TaskItem, ts: &str) {
    task.title = task.title.trim().to_string();
    task.layer = normalize_layer(&task.layer);
    task.status = normalize_status(&task.status);
    task.friction = normalize_friction(&task.friction);
    task.sphere = task.sphere.trim().to_string();
    if task.id.trim().is_empty() {
        task.id = make_task_id();
    }
    if task.created_at.trim().is_empty() {
        task.created_at = ts.to_string();
    }
    task.updated_at = ts.to_string();
    if task.status == "active" {
        task.completed_at = None;
    } else if task.completed_at.is_none() {
        task.completed_at = Some(ts.to_string());
    }
}

fn read_tasks_unlocked(path: &Path) -> Result<Vec<TaskItem>, String> {
    if !path.exists() {
        return Ok(Vec::new());
    }
    let content = std::fs::read_to_string(path).map_err(|e| {
        log::error!("Ошибка чтения '{}': {}", path.display(), e);
        format!("Не удалось прочитать '{}': {}", path.display(), e)
    })?;
    if content.trim().is_empty() {
        return Ok(Vec::new());
    }
    let mut items: Vec<TaskItem> = serde_json::from_str(&content).map_err(|e| {
        log::error!("Повреждён JSON задач '{}': {}", path.display(), e);
        format!("Повреждён файл задач '{}': {}", path.display(), e)
    })?;
    for item in &mut items {
        if item.id.trim().is_empty() {
            item.id = make_task_id();
        }
        item.layer = normalize_layer(&item.layer);
        item.status = normalize_status(&item.status);
        item.friction = normalize_friction(&item.friction);
    }
    Ok(items)
}

fn write_tasks_unlocked(path: &Path, tasks: &[TaskItem]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| {
            format!("Не удалось создать каталог '{}': {}", parent.display(), e)
        })?;
    }
    let json = serde_json::to_string_pretty(tasks)
        .map_err(|e| format!("Ошибка сериализации списка задач: {e}"))?;

    let mut tmp_os = path.as_os_str().to_os_string();
    tmp_os.push(".tmp");
    let tmp_path = PathBuf::from(tmp_os);

    std::fs::write(&tmp_path, &json).map_err(|e| {
        log::error!("Ошибка записи временного файла '{}': {}", tmp_path.display(), e);
        format!("Ошибка записи '{}': {}", tmp_path.display(), e)
    })?;
    if let Err(e) = std::fs::rename(&tmp_path, path) {
        log::warn!("Атомарный rename задач не удался ({e}), выполняем прямую запись");
        let _ = std::fs::remove_file(&tmp_path);
        std::fs::write(path, json).map_err(|e2| {
            log::error!("Ошибка записи '{}': {}", path.display(), e2);
            format!("Ошибка записи '{}': {}", path.display(), e2)
        })?;
    }
    Ok(())
}

#[tauri::command]
pub fn get_tasks_path(app: AppHandle) -> Result<String, String> {
    resolve_tasks_path(&app).map(|p| p.to_string_lossy().to_string())
}

#[tauri::command]
pub fn set_tasks_path(app: AppHandle, path: String) -> Result<String, String> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Err("Путь к файлу задач не может быть пустым".to_string());
    }
    let ptr = pointer_file(&app)?;
    if let Some(parent) = ptr.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    std::fs::write(&ptr, trimmed).map_err(|e| format!("Не удалось сохранить путь к задачам: {e}"))?;
    Ok(trimmed.to_string())
}

#[tauri::command]
pub fn load_tasks(app: AppHandle) -> Result<Vec<TaskItem>, String> {
    let path = resolve_tasks_path(&app)?;
    let _guard = TASKS_LOCK
        .lock()
        .map_err(|_| "Блокировка хранилища задач повреждена".to_string())?;
    read_tasks_unlocked(&path)
}

#[tauri::command]
pub fn upsert_task(app: AppHandle, mut task: TaskItem) -> Result<TaskItem, String> {
    if task.title.trim().is_empty() {
        return Err("Название задачи не может быть пустым".to_string());
    }
    let ts = now_iso();
    let incoming_sources = std::mem::take(&mut task.sources);
    normalize_task(&mut task, &ts);
    merge_sources(&mut task.sources, incoming_sources, &ts);

    let path = resolve_tasks_path(&app)?;
    let _guard = TASKS_LOCK
        .lock()
        .map_err(|_| "Блокировка хранилища задач повреждена".to_string())?;
    let mut tasks = read_tasks_unlocked(&path)?;
    if let Some(pos) = tasks.iter().position(|t| t.id == task.id) {
        tasks[pos] = task.clone();
    } else {
        tasks.insert(0, task.clone());
    }
    write_tasks_unlocked(&path, &tasks)?;
    let _ = app.emit("tasks-updated", serde_json::json!({ "id": task.id }));
    Ok(task)
}

#[tauri::command]
pub fn delete_tasks(app: AppHandle, ids: Vec<String>) -> Result<usize, String> {
    let id_set: HashSet<String> = ids.into_iter().collect();
    if id_set.is_empty() {
        return Ok(0);
    }
    let path = resolve_tasks_path(&app)?;
    let _guard = TASKS_LOCK
        .lock()
        .map_err(|_| "Блокировка хранилища задач повреждена".to_string())?;
    let mut tasks = read_tasks_unlocked(&path)?;
    let before = tasks.len();
    tasks.retain(|t| !id_set.contains(&t.id));
    let removed = before - tasks.len();
    if removed > 0 {
        write_tasks_unlocked(&path, &tasks)?;
        let _ = app.emit("tasks-updated", serde_json::json!({ "deleted": removed }));
    }
    Ok(removed)
}

#[tauri::command]
pub fn attach_sources_to_task(
    app: AppHandle,
    task_id: String,
    sources: Vec<TaskSource>,
) -> Result<TaskItem, String> {
    let ts = now_iso();
    let path = resolve_tasks_path(&app)?;
    let _guard = TASKS_LOCK
        .lock()
        .map_err(|_| "Блокировка хранилища задач повреждена".to_string())?;
    let mut tasks = read_tasks_unlocked(&path)?;
    let Some(task) = tasks.iter_mut().find(|t| t.id == task_id) else {
        return Err(format!("Задача '{task_id}' не найдена"));
    };
    merge_sources(&mut task.sources, sources, &ts);
    task.updated_at = ts;
    let updated = task.clone();
    write_tasks_unlocked(&path, &tasks)?;
    let _ = app.emit("tasks-updated", serde_json::json!({ "id": updated.id }));
    Ok(updated)
}

#[tauri::command]
pub fn create_task_with_sources(
    app: AppHandle,
    mut task: TaskItem,
    sources: Vec<TaskSource>,
) -> Result<TaskItem, String> {
    if task.title.trim().is_empty() {
        return Err("Название задачи не может быть пустым".to_string());
    }
    let ts = now_iso();
    let mut combined = std::mem::take(&mut task.sources);
    combined.extend(sources);
    normalize_task(&mut task, &ts);
    merge_sources(&mut task.sources, combined, &ts);

    let path = resolve_tasks_path(&app)?;
    let _guard = TASKS_LOCK
        .lock()
        .map_err(|_| "Блокировка хранилища задач повреждена".to_string())?;
    let mut tasks = read_tasks_unlocked(&path)?;
    tasks.insert(0, task.clone());
    write_tasks_unlocked(&path, &tasks)?;
    let _ = app.emit("tasks-updated", serde_json::json!({ "id": task.id }));
    Ok(task)
}

#[tauri::command]
pub fn export_tasks_copy(app: AppHandle, dest_path: String) -> Result<usize, String> {
    let path = resolve_tasks_path(&app)?;
    let _guard = TASKS_LOCK
        .lock()
        .map_err(|_| "Блокировка хранилища задач повреждена".to_string())?;
    let tasks = read_tasks_unlocked(&path)?;
    let dest = PathBuf::from(dest_path.trim());
    write_tasks_unlocked(&dest, &tasks)?;
    Ok(tasks.len())
}

#[tauri::command]
pub fn import_tasks_file(app: AppHandle, file_path: String) -> Result<usize, String> {
    let raw = std::fs::read_to_string(&file_path)
        .map_err(|e| format!("Не удалось прочитать '{}': {}", file_path, e))?;
    let incoming: Vec<TaskItem> = serde_json::from_str(raw.trim())
        .map_err(|e| format!("Невалидный JSON задач в '{}': {}", file_path, e))?;
    let ts = now_iso();
    let path = resolve_tasks_path(&app)?;
    let _guard = TASKS_LOCK
        .lock()
        .map_err(|_| "Блокировка хранилища задач повреждена".to_string())?;
    let mut existing = read_tasks_unlocked(&path)?;
    let mut added = 0usize;
    for mut item in incoming {
        if item.title.trim().is_empty() {
            continue;
        }
        let inc_sources = std::mem::take(&mut item.sources);
        normalize_task(&mut item, &ts);
        merge_sources(&mut item.sources, inc_sources, &ts);
        if let Some(pos) = existing.iter().position(|t| t.id == item.id) {
            existing[pos] = item;
        } else {
            existing.push(item);
        }
        added += 1;
    }
    write_tasks_unlocked(&path, &existing)?;
    let _ = app.emit("tasks-updated", serde_json::json!({ "imported": added }));
    Ok(added)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unix_secs_to_iso_formats_known_dates() {
        assert_eq!(unix_secs_to_iso(0), "1970-01-01T00:00:00Z");
        assert_eq!(unix_secs_to_iso(946_684_800), "2000-01-01T00:00:00Z");
    }

    #[test]
    fn merge_sources_deduplicates_normalized_urls() {
        let mut existing = vec![TaskSource {
            id: "src_1".into(),
            url: "https://example.com/guide".into(),
            title: "Guide".into(),
            domain: "example.com".into(),
            note: String::new(),
            origin: "triage".into(),
            added_at: "2026-01-01T00:00:00Z".into(),
            ..Default::default()
        }];
        let incoming = vec![
            TaskSource {
                url: "https://example.com/guide#".into(),
                title: "Duplicate".into(),
                ..Default::default()
            },
            TaskSource {
                url: "  ".into(),
                ..Default::default()
            },
            TaskSource {
                url: "https://rust-lang.org/learn".into(),
                title: "Learn Rust".into(),
                origin: "bookmark".into(),
                ..Default::default()
            },
        ];
        let added = merge_sources(&mut existing, incoming, "2026-12-12T10:00:00Z");
        assert_eq!(added, 1);
        assert_eq!(existing.len(), 2);
        assert_eq!(existing[1].domain, "rust-lang.org");
        assert_eq!(existing[1].origin, "bookmark");
        assert!(existing[1].id.starts_with("src_"));
    }

    #[test]
    fn normalize_task_handles_layers_and_completion() {
        let mut task = TaskItem {
            title: "  Разобрать задачу  ".into(),
            layer: "CORE".into(),
            status: "done".into(),
            friction: "sticky".into(),
            ..Default::default()
        };
        normalize_task(&mut task, "2026-12-12T10:00:00Z");
        assert_eq!(task.title, "Разобрать задачу");
        assert_eq!(task.layer, "core");
        assert_eq!(task.status, "done");
        assert_eq!(task.friction, "sticky");
        assert!(task.completed_at.is_some());
    }

    #[test]
    fn task_source_preserves_backward_compat_and_rich_fields() {
        let legacy_json = r#"{"id":"src_1","url":"https://example.com","title":"Old","domain":"example.com","note":"","origin":"manual","added_at":"2026-01-01T00:00:00Z"}"#;
        let legacy: TaskSource = serde_json::from_str(legacy_json).unwrap();
        assert!(legacy.tags.is_empty());
        assert!(legacy.summary_text.is_empty());
        let serialized_legacy = serde_json::to_string(&legacy).unwrap();
        assert!(!serialized_legacy.contains("summary_text"));

        let rich = TaskSource {
            url: "https://example.com/docs".into(),
            title: "Docs".into(),
            kind: "docs".into(),
            tags: vec!["rust".into()],
            summary_text: "Полное саммари".into(),
            ..Default::default()
        };
        let serialized_rich = serde_json::to_string(&rich).unwrap();
        assert!(serialized_rich.contains("summary_text"));
        let decoded_rich: TaskSource = serde_json::from_str(&serialized_rich).unwrap();
        assert_eq!(decoded_rich.kind, "docs");
        assert_eq!(decoded_rich.tags, vec!["rust"]);
        assert_eq!(decoded_rich.summary_text, "Полное саммари");
    }
}