use std::collections::{BTreeMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use serde::Deserialize;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter};

use crate::ai_engine::LocalEngine;
use crate::cloud_gateway;
use crate::tabs_triage::{load_entries, mutate_entries_locked, update_single_entry, TabEntry};
use crate::AppState;

const PROMPT_TRIAGE: &str = include_str!("../../prompts/system_tabs_triage.txt");
const PROMPT_CLUSTERS: &str = include_str!("../../prompts/system_tabs_clusters.txt");

#[derive(Debug, Clone, Deserialize)]
pub struct TabsAiRequest {
    pub mode: String, // "local_gguf" | "cloud_gateway" | "openai_api"
    #[serde(default)]
    pub model_path: String,
    /// Модель обязательного шлюза (комбо/`provider/model`) для режима cloud_gateway.
    #[serde(default)]
    pub gateway_model: String,
    #[serde(default = "default_ctx")]
    pub context_size: u32,
    #[serde(default)]
    pub kv_quantization: bool,
    #[serde(default)]
    pub api_base_url: String,
    #[serde(default)]
    pub api_key: String,
    #[serde(default)]
    pub api_model: String,
    #[serde(default)]
    pub target_ids: Option<Vec<String>>,
    #[serde(default)]
    pub reanalyze_all: bool,
}

fn default_ctx() -> u32 {
    8192
}

pub fn apply_basic_heuristics(entry: &mut TabEntry) {
    let d = entry.domain.to_lowercase();
    let u = entry.url.to_lowercase();
    let t = entry.title.to_lowercase();

    if d.contains("github.com") || d.contains("gitlab.com") {
        entry.ai.kind = if u.contains("/issues") || u.contains("/pull") {
            "project_ref".into()
        } else {
            "tool".into()
        };
        entry.ai.domain_area = "backend".into();
        entry.ai.cluster = "Репозитории и код".into();
        entry.ai.value_tier = "high_utility".into();
    } else if d.contains("stackoverflow.com") || d.contains("stackexchange.com") {
        entry.ai.kind = "guide".into();
        entry.ai.domain_area = "backend".into();
        entry.ai.cluster = "Вопросы и отладка".into();
        entry.ai.value_tier = "contextual".into();
    } else if d.contains("youtube.com") || d.contains("youtu.be") {
        entry.ai.kind = "media".into();
        entry.ai.domain_area = "other".into();
        entry.ai.cluster = "Видеоматериалы".into();
        entry.ai.value_tier = "contextual".into();
    } else if d.starts_with("docs.") || u.contains("/docs/") || u.contains("/documentation") || d.contains("readthedocs") {
        entry.ai.kind = "docs".into();
        entry.ai.domain_area = "backend".into();
        entry.ai.cluster = "Документация и API".into();
        entry.ai.value_tier = "reference".into();
    } else if d.contains("habr.com") || d.contains("medium.com") || d.contains("substack.com") || t.contains("how to") {
        entry.ai.kind = "article".into();
        entry.ai.domain_area = "other".into();
        entry.ai.cluster = "Статьи и лонгриды".into();
        entry.ai.value_tier = "reference".into();
    } else if d.contains("huggingface.co") || d.contains("arxiv.org") || d.contains("openai.com") || d.contains("anthropic.com") {
        entry.ai.kind = "resource".into();
        entry.ai.domain_area = "ai".into();
        entry.ai.cluster = "AI и модели".into();
        entry.ai.value_tier = "high_utility".into();
    } else {
        entry.ai.kind = "article".into();
        entry.ai.domain_area = "other".into();
        entry.ai.cluster = "Общее / Неразобрано".into();
        entry.ai.value_tier = "reference".into();
    }

    if entry.ai.tags.is_empty() && !d.is_empty() {
        let base_tag = d.split('.').next().unwrap_or(&d).to_string();
        if !base_tag.is_empty() && base_tag.len() <= 24 {
            entry.ai.tags.push(base_tag);
        }
    }
}

fn entry_text_sample(entry: &TabEntry, budget_chars: usize) -> String {
    if !entry.raw_text.trim().is_empty() {
        entry.raw_text.chars().take(budget_chars).collect()
    } else {
        entry.description.chars().take(500).collect()
    }
}

/// Бюджет текста страницы в батч-режиме (инцидент 12.12.2026: 3200 симв. × 41
/// вкладка в один запрос не влезает): если метаданные полные (title+h1+
/// description), для классификации достаточно начала текста; полный объём —
/// только когда метаданных не хватает.
fn batch_text_budget(entry: &TabEntry) -> usize {
    let meta_full = !entry.title.trim().is_empty()
        && !entry.h1.trim().is_empty()
        && !entry.description.trim().is_empty();
    if meta_full {
        900
    } else {
        3200
    }
}

fn build_tab_block(entry: &TabEntry, text_budget: usize) -> String {
    format!(
        "=== TAB id={} ===\nURL: {}\nDOMAIN: {}\nTITLE: {}\nH1: {}\nDESCRIPTION: {}\nPAGE_TEXT:\n{}",
        entry.id,
        entry.url,
        entry.domain,
        entry.title,
        entry.h1,
        entry.description,
        entry_text_sample(entry, text_budget)
    )
}

fn build_batch_user_prompt(entries: &[TabEntry], existing_clusters: &[String]) -> String {
    let clusters_str = if existing_clusters.is_empty() {
        "(пока нет)".to_string()
    } else {
        existing_clusters.join(", ")
    };
    let blocks: Vec<String> = entries
        .iter()
        .map(|e| build_tab_block(e, batch_text_budget(e)))
        .collect();
    format!(
        "EXISTING_CLUSTERS: [{}]\n\nРазметь каждую вкладку ниже. Ответ — JSONL: одна строка-объект на вкладку, с полем \"id\" из заголовка блока.\n\n{}",
        clusters_str,
        blocks.join("\n\n")
    )
}

fn build_tab_user_prompt(entry: &TabEntry, existing_clusters: &[String]) -> String {
    let clusters_str = if existing_clusters.is_empty() {
        "(пока нет)".to_string()
    } else {
        existing_clusters.join(", ")
    };
    format!(
        "EXISTING_CLUSTERS: [{}]\n\n{}",
        clusters_str,
        build_tab_block(entry, 3200)
    )
}

/// Разбор ответа батча: JSONL-строки с `"id"`-якорем. Строка, оборванная по
/// `length` на середине, просто не парсится — уже пришедшие строки вызывающий
/// сохраняет сразу, а пропавшие id уходят в ретрай одиночными запросами.
/// Fallback: один JSON-объект без id (модель проигнорировала батч-формат) при
/// пачке из одной вкладки — прежнее поведение одиночного пути.
fn parse_batch_response(raw: &str, batch_ids: &[String]) -> Vec<(String, Value)> {
    let mut cleaned = raw.trim().to_string();
    while let Some(start) = cleaned.find("<think>") {
        if let Some(rel_end) = cleaned[start..].find("</think>") {
            cleaned.replace_range(start..start + rel_end + "</think>".len(), "");
        } else {
            cleaned.truncate(start);
            break;
        }
    }
    let mut out: Vec<(String, Value)> = Vec::new();
    for line in cleaned.lines() {
        let line = line.trim().trim_end_matches(',');
        if line.is_empty() {
            continue;
        }
        // Строки-кандидаты: вся строка целиком, либо срез первого {...}..последнего }.
        let candidates = std::iter::once(line).chain(
            line.find('{')
                .and_then(|s| line.rfind('}').map(|e| &line[s..=e])),
        );
        for cand in candidates {
            if let Ok(v) = serde_json::from_str::<Value>(cand) {
                if v.is_object() {
                    if let Some(id) = v.get("id").and_then(|x| x.as_str()) {
                        if batch_ids.iter().any(|b| b == id) {
                            out.push((id.to_string(), v));
                            break;
                        }
                    }
                }
            }
        }
    }
    if out.is_empty() && batch_ids.len() == 1 {
        if let Ok(v) = extract_json_object(&cleaned) {
            out.push((batch_ids[0].clone(), v));
        }
    }
    out
}

fn extract_json_object(raw: &str) -> Result<Value, String> {
    let mut cleaned = raw.trim().to_string();
    while let Some(start) = cleaned.find("<think>") {
        if let Some(rel_end) = cleaned[start..].find("</think>") {
            cleaned.replace_range(start..start + rel_end + "</think>".len(), "");
        } else {
            cleaned.truncate(start);
            break;
        }
    }
    let trimmed = cleaned.trim();
    let stripped = trimmed
        .strip_prefix("```json")
        .or_else(|| trimmed.strip_prefix("```"))
        .unwrap_or(trimmed);
    let stripped = stripped.strip_suffix("```").unwrap_or(stripped).trim();

    if let Ok(v) = serde_json::from_str::<Value>(stripped) {
        if v.is_object() {
            return Ok(v);
        }
    }
    if let (Some(start), Some(end)) = (stripped.find('{'), stripped.rfind('}')) {
        if end > start {
            let slice = &stripped[start..=end];
            if let Ok(v) = serde_json::from_str::<Value>(slice) {
                if v.is_object() {
                    return Ok(v);
                }
            }
        }
    }
    Err(format!("Модель вернула невалидный JSON: {}", stripped.chars().take(160).collect::<String>()))
}

fn apply_ai_json(entry: &mut TabEntry, v: &Value) {
    let str_or = |key: &str, allowed: &[&str], fallback: &str| -> String {
        let raw = v.get(key).and_then(|x| x.as_str()).unwrap_or("").trim().to_lowercase();
        if allowed.contains(&raw.as_str()) {
            raw
        } else {
            fallback.to_string()
        }
    };

    entry.ai.kind = str_or(
        "kind",
        &["tool", "docs", "guide", "article", "resource", "project_ref", "media", "life"],
        "article",
    );
    entry.ai.domain_area = str_or(
        "domain_area",
        &["backend", "frontend", "infra", "ai", "data", "security", "design", "career", "life", "other"],
        "other",
    );
    entry.ai.value_tier = str_or(
        "value_tier",
        &["high_utility", "reference", "contextual", "ephemeral"],
        "reference",
    );

    if let Some(cluster) = v.get("cluster").and_then(|x| x.as_str()) {
        let c = cluster.trim();
        if !c.is_empty() {
            entry.ai.cluster = c.chars().take(60).collect();
        }
    }
    if let Some(summary) = v.get("summary").and_then(|x| x.as_str()) {
        let s = summary.trim();
        if !s.is_empty() {
            entry.ai.summary = s.to_string();
        }
    }
    if let Some(use_case) = v.get("use_case").and_then(|x| x.as_str()) {
        let u = use_case.trim();
        if !u.is_empty() {
            entry.ai.use_case = u.to_string();
        }
    }
    if let Some(arr) = v.get("tags").and_then(|x| x.as_array()) {
        let tags: Vec<String> = arr
            .iter()
            .filter_map(|x| x.as_str())
            .map(|s| s.trim().trim_start_matches('#').to_lowercase())
            .filter(|s| !s.is_empty())
            .take(6)
            .collect();
        if !tags.is_empty() {
            entry.ai.tags = tags;
        }
    }
    if let Some(arr) = v.get("key_terms").and_then(|x| x.as_array()) {
        let terms: Vec<String> = arr
            .iter()
            .filter_map(|x| x.as_str())
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .take(8)
            .collect();
        if !terms.is_empty() {
            entry.ai.key_terms = terms;
        }
    }
}

fn build_cluster_consolidation_prompt(entries: &[TabEntry]) -> Option<String> {
    let mut by_cluster: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for e in entries {
        let c = e.ai.cluster.trim();
        if c.is_empty() {
            continue;
        }
        by_cluster
            .entry(c.to_string())
            .or_default()
            .push(e.title.chars().take(60).collect());
    }
    if by_cluster.len() < 4 {
        return None;
    }
    let mut lines = Vec::new();
    for (cluster, titles) in &by_cluster {
        let sample = titles.iter().take(3).cloned().collect::<Vec<_>>().join(" | ");
        lines.push(format!("- \"{}\" ({} шт.): {}", cluster, titles.len(), sample));
    }
    Some(format!(
        "Сгруппируй и унифицируй следующие кластеры:\n{}",
        lines.join("\n")
    ))
}

fn apply_cluster_mapping(entries: &mut [TabEntry], json_val: &Value) -> usize {
    let Some(map) = json_val.get("mapping").and_then(|m| m.as_object()) else {
        return 0;
    };
    let mut changed = 0usize;
    for e in entries.iter_mut() {
        if let Some(new_name) = map.get(&e.ai.cluster).and_then(|v| v.as_str()) {
            let clean = new_name.trim();
            if !clean.is_empty() {
                let clean: String = clean.chars().take(60).collect();
                if clean != e.ai.cluster {
                    e.ai.cluster = clean;
                    changed += 1;
                }
            }
        }
    }
    changed
}

fn call_openai_sync_or_async_url(base_url: &str) -> String {
    let base = base_url.trim().trim_end_matches('/');
    if base.ends_with("/chat/completions") {
        base.to_string()
    } else {
        format!("{base}/chat/completions")
    }
}

async fn call_openai_chat_with_tokens(
    client: &reqwest::Client,
    base_url: &str,
    api_key: &str,
    model: &str,
    system_prompt: &str,
    user_prompt: &str,
    max_tokens: u32,
    temperature: f32,
) -> Result<String, String> {
    let url = call_openai_sync_or_async_url(base_url);
    let body = json!({
        "model": model,
        "temperature": temperature,
        "max_tokens": max_tokens,
        "messages": [
            { "role": "system", "content": system_prompt },
            { "role": "user", "content": user_prompt }
        ]
    });

    let mut req = client.post(&url).json(&body);
    if !api_key.trim().is_empty() {
        req = req.bearer_auth(api_key.trim());
    }
    let resp = req
        .send()
        .await
        .map_err(|e| format!("Ошибка HTTP запроса к AI API: {e}"))?;

    let status = resp.status();
    let text = resp.text().await.map_err(|e| format!("Ошибка чтения ответа API: {e}"))?;
    if !status.is_success() {
        return Err(format!("AI API вернул HTTP {}: {}", status, text.chars().take(250).collect::<String>()));
    }

    let v: Value = serde_json::from_str(&text)
        .map_err(|e| format!("Невалидный JSON от AI API: {e}"))?;
    let content = v
        .pointer("/choices/0/message/content")
        .and_then(|c| c.as_str())
        .ok_or_else(|| "В ответе AI API отсутствует choices[0].message.content".to_string())?;
    Ok(content.to_string())
}

#[tauri::command]
pub async fn stop_tabs_ai(app: AppHandle, state: tauri::State<'_, AppState>) -> Result<(), String> {
    state.tabs_cancel_flag.store(true, Ordering::SeqCst);
    // Gateway-ветка: прерываем и сам блокирующий сетевой запрос (реестр
    // плагина по request_id), иначе отмена сработает только между батчами.
    let request_id = state
        .tabs_gateway_request_id
        .lock()
        .ok()
        .and_then(|g| g.clone());
    if let Some(id) = request_id {
        if let Err(e) = cloud_gateway::cancel_chat(&app, &id).await {
            log::warn!("stop_tabs_ai: cancel_chat_completion({id}) — {e}");
        }
    }
    Ok(())
}

// ── Единый оркестратор разметки (батчи + JSONL) ─────────────────────────
// Инцидент 12.12.2026: 41 одиночный запрос × max_tokens=450 на reasoning-
// модели дал 41 пустой Ok("") — бюджет выгорел на скрытый reasoning до
// первого полезного токена. Теперь: мини-батчи (облако 15, локалка по ctx),
// бюджет выхода 8192, ответ — JSONL с "id" на каждую вкладку; оборванные по
// length строки не теряют уже пришедшие, пропавшие id добиваются одиночными
// запросами с бюджетом 2000. Три backend-ветки сведены в один цикл.

const BATCH_CLOUD: usize = 15;
const BATCH_TOKENS_CLOUD: u32 = 8192;
const SINGLE_TOKENS: u32 = 2000;
const CLUSTER_TOKENS: u32 = 2000;
const LENGTH_MARKER: &str = "[cloud_length_no_content]";

#[derive(Debug, Default)]
struct ErrorBreakdown {
    transport: usize,
    empty_length: usize,
    json_parse: usize,
}

fn classify_transport_error(e: &str) -> &'static str {
    if e.contains(LENGTH_MARKER) {
        "empty_length"
    } else {
        "transport"
    }
}

fn sample_raw(raw: &str) -> String {
    raw.chars().take(300).collect()
}

fn now_request_id(prefix: &str) -> String {
    let millis = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    format!("{prefix}-{millis}")
}

/// Единый интерфейс генерации для трёх backend-ов. Ошибка — уже готовая
/// строка (с маркерами плагина, если применимо); классификация — выше.
trait TriageBackend {
    fn complete(
        &mut self,
        system_prompt: &str,
        user_prompt: &str,
        max_tokens: u32,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<String, String>> + Send + '_>>;
}

struct GatewayBackend {
    app: AppHandle,
    model: String,
    request_id: String,
}

impl TriageBackend for GatewayBackend {
    fn complete(
        &mut self,
        system_prompt: &str,
        user_prompt: &str,
        max_tokens: u32,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<String, String>> + Send + '_>> {
        let app = self.app.clone();
        let model = self.model.clone();
        let system_prompt = system_prompt.to_string();
        let user_prompt = user_prompt.to_string();
        let request_id = self.request_id.clone();
        Box::pin(async move {
            cloud_gateway::chat_cancellable(
                &app,
                &model,
                &system_prompt,
                &user_prompt,
                max_tokens,
                0.15,
                None,
                &request_id,
                "Ошибка запроса к шлюзу",
            )
            .await
        })
    }
}

struct OpenAiBackend {
    client: reqwest::Client,
    base_url: String,
    api_key: String,
    model: String,
}

impl TriageBackend for OpenAiBackend {
    fn complete(
        &mut self,
        system_prompt: &str,
        user_prompt: &str,
        max_tokens: u32,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<String, String>> + Send + '_>> {
        let client = self.client.clone();
        let base_url = self.base_url.clone();
        let api_key = self.api_key.clone();
        let model = self.model.clone();
        let system_prompt = system_prompt.to_string();
        let user_prompt = user_prompt.to_string();
        Box::pin(async move {
            call_openai_chat_with_tokens(
                &client,
                &base_url,
                &api_key,
                &model,
                &system_prompt,
                &user_prompt,
                max_tokens,
                0.15,
            )
            .await
        })
    }
}

/// Локальный backend: generate() блокирующий — крутим через spawn_blocking;
/// engine в Arc<Mutex>, cancel пробрасывается в ядро.
struct LocalBackend {
    engine: Arc<std::sync::Mutex<LocalEngine>>,
    cancel_flag: Arc<AtomicBool>,
}

impl TriageBackend for LocalBackend {
    fn complete(
        &mut self,
        system_prompt: &str,
        user_prompt: &str,
        max_tokens: u32,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<String, String>> + Send + '_>> {
        let engine = self.engine.clone();
        let cancel_flag = self.cancel_flag.clone();
        let system_prompt = system_prompt.to_string();
        let user_prompt = user_prompt.to_string();
        Box::pin(async move {
            tokio::task::spawn_blocking(move || {
                let guard = engine
                    .lock()
                    .map_err(|_| "Локальный движок заблокирован".to_string())?;
                guard.generate(
                    &system_prompt,
                    &user_prompt,
                    max_tokens as usize,
                    cancel_flag,
                    |_, _| {},
                )
            })
            .await
            .map_err(|e| e.to_string())?
        })
    }
}

/// Применение одного распознанного объекта к записи + сохранение под локом
/// файла (update_single_entry). known_clusters дополняется новым именем.
fn apply_and_save(
    app: &AppHandle,
    entry: &mut TabEntry,
    v: &Value,
    known_clusters: &mut Vec<String>,
) -> Result<(), String> {
    apply_ai_json(entry, v);
    if !entry.ai.cluster.is_empty() && !known_clusters.contains(&entry.ai.cluster) {
        known_clusters.push(entry.ai.cluster.clone());
    }
    update_single_entry(app, entry.clone())?;
    let _ = app.emit("tab-triage-updated", json!({ "id": entry.id }));
    Ok(())
}

#[derive(Default)]
struct RunStats {
    processed: usize,
    errors: ErrorBreakdown,
    batches: usize,
    last_error: String,
    sample_shown: usize,
}

impl RunStats {
    fn new() -> Self {
        Self::default()
    }
    fn error_total(&self) -> usize {
        self.errors.transport + self.errors.empty_length + self.errors.json_parse
    }
    fn bump_transport(&mut self, kind: &str, count: usize) {
        match kind {
            "empty_length" => self.errors.empty_length += count,
            _ => self.errors.transport += count,
        }
    }
}

/// Главный цикл по батчам. Работаем с клонированными записями выборки;
/// после каждого батча пропавшие id добиваются одиночными запросами.
async fn run_triage_batches<B: TriageBackend>(
    app: &AppHandle,
    backend: &mut B,
    cancel_flag: &Arc<AtomicBool>,
    to_process: Vec<TabEntry>,
    batch_size: usize,
    batch_tokens: u32,
    label: &str,
) -> RunStats {
    let total = to_process.len();
    let mut stats = RunStats::new();
    // Порядок батчей — порядок в tabs.jsonl (порядок поступления), не сортировка id.
    let order: Vec<String> = to_process.iter().map(|e| e.id.clone()).collect();
    let mut map: std::collections::HashMap<String, TabEntry> =
        to_process.into_iter().map(|e| (e.id.clone(), e)).collect();

    let mut known_clusters: Vec<String> = Vec::new();
    for e in map.values() {
        let c = e.ai.cluster.trim();
        if !c.is_empty() && c != "Общее / Неразобрано" && !known_clusters.iter().any(|k| k == c) {
            known_clusters.push(c.to_string());
        }
    }

    let mut done: HashSet<String> = HashSet::new();
    for chunk in order.chunks(batch_size.max(1)) {
        if cancel_flag.load(Ordering::SeqCst) {
            break;
        }
        stats.batches += 1;
        let entries: Vec<TabEntry> = chunk.iter().filter_map(|id| map.get(id).cloned()).collect();
        let batch_ids: Vec<String> = entries.iter().map(|e| e.id.clone()).collect();
        let title0 = entries.first().map(|e| e.title.clone()).unwrap_or_default();
        let _ = app.emit(
            "tabs-ai-progress",
            json!({
                "current": done.len(), "total": total, "stage": "analyze",
                "message": format!("{label} батч {}: {} вкладок ({})", stats.batches, batch_ids.len(), title0)
            }),
        );
        let user_prompt = build_batch_user_prompt(&entries, &known_clusters);
        match backend.complete(PROMPT_TRIAGE, &user_prompt, batch_tokens).await {
            Ok(raw) => {
                let parsed = parse_batch_response(&raw, &batch_ids);
                if parsed.is_empty() {
                    log::warn!(
                        "Tab AI batch parse empty (label={}, {} вкладок): {}",
                        label,
                        batch_ids.len(),
                        sample_raw(&raw)
                    );
                    // Ошибку батча НЕ считаем здесь: каждая вкладка уйдёт в
                    // одиночный ретрай ниже и будет посчитана по его исходу
                    // (иначе одна вкладка даст две ошибки в статистике).
                    stats.last_error = format!(
                        "Модель вернула невалидный JSONL на батч из {} вкладок",
                        batch_ids.len()
                    );
                }
                let parsed_ids: HashSet<String> = parsed.iter().map(|(id, _)| id.clone()).collect();
                for (id, v) in &parsed {
                    if let Some(entry) = map.get_mut(id) {
                        match apply_and_save(app, entry, v, &mut known_clusters) {
                            Ok(()) => {
                                stats.processed += 1;
                                done.insert(id.clone());
                            }
                            Err(e) => {
                                stats.errors.transport += 1;
                                stats.last_error = e;
                                log::warn!("Tab AI save error ({}): {}", entry.url, stats.last_error);
                            }
                        }
                    }
                }
                // Пропавшие id батча — одиночный ретрай с полным бюджетом.
                for id in &batch_ids {
                    if done.contains(id) || parsed_ids.contains(id) {
                        continue;
                    }
                    if cancel_flag.load(Ordering::SeqCst) {
                        break;
                    }
                    retry_single(app, backend, &mut map, id, &mut known_clusters, &mut stats).await;
                }
            }
            Err(e) => {
                let kind = classify_transport_error(&e);
                // Батч целиком не считаем ошибкой: одиночные ретраи ниже
                // посчитают каждую вкладку по своему исходу.
                stats.last_error = e.clone();
                log::warn!(
                    "Tab AI batch {} error (label={}, {} вкладок): {}",
                    kind,
                    label,
                    batch_ids.len(),
                    e
                );
                // Транспортный фейл батча — одиночный ретрай каждой вкладки
                // (бюджет 2000 против пустого length при 450 в инциденте).
                for id in &batch_ids {
                    if cancel_flag.load(Ordering::SeqCst) {
                        break;
                    }
                    retry_single(app, backend, &mut map, id, &mut known_clusters, &mut stats).await;
                }
            }
        }
    }
    stats
}

/// Одиночный ретрай одной вкладки полным бюджетом (пропавший id батча или
/// вкладка из упавшего батча). Ошибки классифицируются и пишутся в warn.
async fn retry_single<B: TriageBackend>(
    app: &AppHandle,
    backend: &mut B,
    map: &mut std::collections::HashMap<String, TabEntry>,
    id: &str,
    known_clusters: &mut Vec<String>,
    stats: &mut RunStats,
) {
    let Some(snapshot) = map.get(id).cloned() else {
        return;
    };
    let user_prompt = build_tab_user_prompt(&snapshot, known_clusters);
    match backend.complete(PROMPT_TRIAGE, &user_prompt, SINGLE_TOKENS).await {
        Ok(raw) => match extract_json_object(&raw) {
            Ok(v) => {
                if let Some(entry) = map.get_mut(id) {
                    match apply_and_save(app, entry, &v, known_clusters) {
                        Ok(()) => stats.processed += 1,
                        Err(e) => {
                            stats.errors.transport += 1;
                            stats.last_error = e;
                        }
                    }
                }
            }
            Err(e) => {
                stats.errors.json_parse += 1;
                stats.last_error = e;
                if stats.sample_shown < 3 {
                    stats.sample_shown += 1;
                    log::warn!(
                        "Tab AI single parse error ({}): сырой ответ (первые 300 симв.): {}",
                        snapshot.url,
                        sample_raw(&raw)
                    );
                } else {
                    log::warn!(
                        "Tab AI single parse error ({}): {}",
                        snapshot.url,
                        stats.last_error
                    );
                }
            }
        },
        Err(e) => {
            let kind = classify_transport_error(&e);
            stats.bump_transport(kind, 1);
            stats.last_error = e;
            log::warn!(
                "Tab AI single {} error ({}): {}",
                kind,
                snapshot.url,
                stats.last_error
            );
        }
    }
}

#[tauri::command]
pub async fn analyze_tabs_ai(
    app: AppHandle,
    state: tauri::State<'_, AppState>,
    req: TabsAiRequest,
) -> Result<Value, String> {
    state.tabs_cancel_flag.store(false, Ordering::SeqCst);
    let cancel_flag = state.tabs_cancel_flag.clone();

    let entries = load_entries(&app)?;
    let target_set: Option<HashSet<String>> =
        req.target_ids.as_ref().map(|v| v.iter().cloned().collect());

    let to_process: Vec<TabEntry> = entries
        .iter()
        .filter(|e| {
            if let Some(ref set) = target_set {
                set.contains(&e.id)
            } else if req.reanalyze_all {
                true
            } else {
                e.ai.summary.trim().is_empty()
            }
        })
        .cloned()
        .collect();

    if to_process.is_empty() {
        return Ok(json!({
            "processed": 0, "errors": 0, "lastError": "",
            "errorBreakdown": {"transport": 0, "empty_length": 0, "json_parse": 0},
            "batches": 0,
            "message": "Нет вкладок для разметки"
        }));
    }

    let total = to_process.len();
    let stats: RunStats = match req.mode.as_str() {
        "local_gguf" => {
            if req.model_path.trim().is_empty() || !std::path::Path::new(&req.model_path).exists() {
                return Err("Не выбрана или не найдена локальная .gguf модель. Укажите модель в Настройках или переключитесь на шлюз.".to_string());
            }
            let n_ctx = req.context_size.max(4096);
            let engine = LocalEngine::new(&app, &req.model_path, n_ctx, req.kv_quantization, 0.15)?;
            let batch_size = if n_ctx <= 8192 {
                3
            } else if n_ctx <= 16384 {
                6
            } else {
                10
            };
            let batch_tokens = ((n_ctx / 2).max(1024)).min(8192) as u32;
            let mut backend = LocalBackend {
                engine: Arc::new(std::sync::Mutex::new(engine)),
                cancel_flag: cancel_flag.clone(),
            };
            run_triage_batches(
                &app,
                &mut backend,
                &cancel_flag,
                to_process.clone(),
                batch_size,
                batch_tokens,
                "Локально",
            )
            .await
        }
        "cloud_gateway" => {
            let model = req.gateway_model.trim().to_string();
            if model.is_empty() {
                return Err("Модель единого шлюза не выбрана. Выберите её в Настройках.".to_string());
            }
            cloud_gateway::ensure_started(&app).await?;
            let request_id = now_request_id("tabs-ai");
            if let Ok(mut slot) = state.tabs_gateway_request_id.lock() {
                *slot = Some(request_id.clone());
            }
            let mut backend = GatewayBackend {
                app: app.clone(),
                model,
                request_id,
            };
            let _ = app.emit(
                "tabs-ai-progress",
                json!({
                    "current": 0, "total": total, "stage": "load",
                    "message": "Единый шлюз cloud-routers..."
                }),
            );
            let result = run_triage_batches(
                &app,
                &mut backend,
                &cancel_flag,
                to_process.clone(),
                BATCH_CLOUD,
                BATCH_TOKENS_CLOUD,
                "Шлюз",
            )
            .await;
            if let Ok(mut slot) = state.tabs_gateway_request_id.lock() {
                *slot = None;
            }
            result
        }
        "openai_api" => {
            if req.api_base_url.trim().is_empty() || req.api_model.trim().is_empty() {
                return Err("Укажите Base URL и имя модели для OpenAI-совместимого API.".to_string());
            }
            let client = reqwest::Client::builder()
                .timeout(Duration::from_secs(120))
                .build()
                .map_err(|e| e.to_string())?;
            let mut backend = OpenAiBackend {
                client,
                base_url: req.api_base_url.clone(),
                api_key: req.api_key.clone(),
                model: req.api_model.clone(),
            };
            run_triage_batches(
                &app,
                &mut backend,
                &cancel_flag,
                to_process.clone(),
                BATCH_CLOUD,
                BATCH_TOKENS_CLOUD,
                "API",
            )
            .await
        }
        other => return Err(format!("Неизвестный режим AI: {other}")),
    };

    // Кластерная унификация: prompt считаем по снимку, применение mapping —
    // перечитыванием ПОД ЛОКОМ файла уже после ответа модели (mutate_entries_locked):
    // правки юзера за время сетевого запроса не затираются устаревшим снимком.
    let cancelled = cancel_flag.load(Ordering::SeqCst);
    if !cancelled && stats.processed >= 4 {
        match load_entries(&app) {
            Ok(all_entries) => {
                if let Some(cluster_prompt) = build_cluster_consolidation_prompt(&all_entries) {
                    let _ = app.emit(
                        "tabs-ai-progress",
                        json!({
                            "current": total, "total": total, "stage": "cluster",
                            "message": "Унификация кластеров..."
                        }),
                    );
                    match run_cluster_step(&app, &req, &state, &cancel_flag, &cluster_prompt).await {
                        Ok(changed) => {
                            if changed > 0 {
                                log::info!(
                                    "Tab AI cluster consolidation: обновлено кластеров у {} вкладок",
                                    changed
                                );
                            }
                        }
                        Err(e) => {
                            log::warn!("Tab AI cluster consolidation пропущена: {}", e);
                        }
                    }
                }
            }
            Err(e) => log::warn!("Tab AI cluster step: не удалось перечитать tabs.jsonl: {}", e),
        }
    }

    let _ = app.emit("tab-triage-updated", json!({ "finished": true }));
    Ok(json!({
        "processed": stats.processed,
        "errors": stats.error_total(),
        "lastError": stats.last_error,
        "errorBreakdown": {
            "transport": stats.errors.transport,
            "empty_length": stats.errors.empty_length,
            "json_parse": stats.errors.json_parse,
        },
        "batches": stats.batches,
        "cancelled": cancel_flag.load(Ordering::SeqCst),
    }))
}

/// Один кластерный запрос выбранным backend-ом + применение под локом.
async fn run_cluster_step(
    app: &AppHandle,
    req: &TabsAiRequest,
    state: &tauri::State<'_, AppState>,
    cancel_flag: &Arc<AtomicBool>,
    cluster_prompt: &str,
) -> Result<usize, String> {
    let raw = match req.mode.as_str() {
        "cloud_gateway" => {
            let request_id = now_request_id("tabs-clusters");
            if let Ok(mut slot) = state.tabs_gateway_request_id.lock() {
                *slot = Some(request_id.clone());
            }
            let r = cloud_gateway::chat_cancellable(
                app,
                req.gateway_model.trim(),
                PROMPT_CLUSTERS,
                cluster_prompt,
                CLUSTER_TOKENS,
                0.1,
                None,
                &request_id,
                "Ошибка запроса унификации кластеров",
            )
            .await;
            if let Ok(mut slot) = state.tabs_gateway_request_id.lock() {
                *slot = None;
            }
            r?
        }
        "openai_api" => {
            let client = reqwest::Client::builder()
                .timeout(Duration::from_secs(120))
                .build()
                .map_err(|e| e.to_string())?;
            call_openai_chat_with_tokens(
                &client,
                &req.api_base_url,
                &req.api_key,
                &req.api_model,
                PROMPT_CLUSTERS,
                cluster_prompt,
                CLUSTER_TOKENS,
                0.1,
            )
            .await?
        }
        "local_gguf" => {
            let n_ctx = req.context_size.max(4096);
            let engine = LocalEngine::new(app, &req.model_path, n_ctx, req.kv_quantization, 0.1)?;
            let cf = cancel_flag.clone();
            let prompt = cluster_prompt.to_string();
            tokio::task::spawn_blocking(move || {
                engine.generate(PROMPT_CLUSTERS, &prompt, CLUSTER_TOKENS as usize, cf, |_, _| {})
            })
            .await
            .map_err(|e| e.to_string())??
        }
        other => return Err(format!("Неизвестный режим AI: {other}")),
    };
    let mapping = extract_json_object(&raw)
        .map_err(|e| format!("кластерный ответ не распарсился: {e}"))?;
    let (changed, _total) =
        mutate_entries_locked(app, |entries| apply_cluster_mapping(entries, &mapping))?;
    Ok(changed)
}
