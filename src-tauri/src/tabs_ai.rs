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

/// Срезать `<think>...` блоки из сырого ответа модели (reasoning-артефакты
/// локальных моделей): закрытый блок вырезается целиком, незакрытый —
/// отрезает остаток ответа (там контента всё равно не было бы).
fn strip_think_blocks(raw: &str) -> String {
    let mut cleaned = raw.trim().to_string();
    while let Some(start) = cleaned.find("<think>") {
        if let Some(rel_end) = cleaned[start..].find("</think>") {
            cleaned.replace_range(start..start + rel_end + "</think>".len(), "");
        } else {
            cleaned.truncate(start);
            break;
        }
    }
    cleaned
}

/// Балансный сканер JSON-объектов: находит все полные `{...}`-блоки в тексте
/// (строки и экранирование внутри строк учитываются), независимо от того,
/// лежат ли они по одному на строку (JSONL), напечатаны pretty-многострочно
/// или обёрнуты в массив `[...]`. Оборванный по `length` хвост просто не
/// даёт закрывающего баланса и пропускается — уже найденные объекты
/// вызывающий сохраняет сразу, а пропавшие id добиваются одиночными
/// запросами. Это не `lines()` (Баг №1 спеца: многострочный пример в
/// промпте ломал построчный разбор целиком).
fn scan_json_objects(text: &str) -> Vec<String> {
    let bytes = text.as_bytes();
    let mut out: Vec<String> = Vec::new();
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] != b'{' {
            i += 1;
            continue;
        }
        // Балансный проход от '{': глубина скобок, внутри строки — с учётом \".
        let mut depth: i32 = 0;
        let mut in_string = false;
        let mut escaped = false;
        let mut j = i;
        while j < bytes.len() {
            let b = bytes[j];
            if in_string {
                if escaped {
                    escaped = false;
                } else if b == b'\\' {
                    escaped = true;
                } else if b == b'"' {
                    in_string = false;
                }
            } else if b == b'"' {
                in_string = true;
            } else if b == b'{' {
                depth += 1;
            } else if b == b'}' {
                depth -= 1;
                if depth == 0 {
                    break;
                }
            }
            j += 1;
        }
        if depth == 0 && j < bytes.len() {
            out.push(text[i..=j].to_string());
            i = j + 1;
        } else {
            // Незакрытый объект (оборван по length) — дальше балансных
            // объектов быть не может, остаток не разбираем.
            break;
        }
    }
    out
}

/// Разбор ответа батча: объекты с `"id"`-якорями. Дубли одного id в ответе
/// выбрасываются (Баг №3 спеца: иначе `stats.processed` накручивается
/// дважды и кластеризация стартует раньше времени). Fallback: один
/// JSON-объект без id (модель проигнорировала батч-формат) при пачке из
/// одной вкладки — прежнее поведение одиночного пути.
fn parse_batch_response(raw: &str, batch_ids: &[String]) -> Vec<(String, Value)> {
    let cleaned = strip_think_blocks(raw);
    let allowed: HashSet<&str> = batch_ids.iter().map(String::as_str).collect();
    let mut seen: HashSet<String> = HashSet::new();
    let mut out: Vec<(String, Value)> = Vec::new();
    for candidate in scan_json_objects(&cleaned) {
        let Ok(v) = serde_json::from_str::<Value>(&candidate) else {
            continue;
        };
        if v.is_array() {
            // Модель обернула ответ в массив вопреки JSONL — элементы те же
            // объекты-строки, разбираем их как обычные кандидаты.
            if let Some(items) = v.as_array() {
                for item in items {
                    push_batch_row(item, &allowed, &mut seen, &mut out);
                }
            }
            continue;
        }
        if v.is_object() {
            push_batch_row(&v, &allowed, &mut seen, &mut out);
        }
    }
    if out.is_empty() && batch_ids.len() == 1 {
        if let Ok(v) = extract_json_object(&cleaned) {
            out.push((batch_ids[0].clone(), v));
        }
    }
    out
}

/// Одна строка батч-ответа в результат: только объекты с id из текущего
/// батча, и только первая встреча id (дедупликация, Баг №3).
fn push_batch_row(
    v: &Value,
    allowed: &HashSet<&str>,
    seen: &mut HashSet<String>,
    out: &mut Vec<(String, Value)>,
) {
    if !v.is_object() {
        return;
    }
    let Some(id) = v.get("id").and_then(|x| x.as_str()) else {
        return;
    };
    if !allowed.contains(id) || !seen.insert(id.to_string()) {
        return;
    }
    out.push((id.to_string(), v.clone()));
}

fn extract_json_object(raw: &str) -> Result<Value, String> {
    let cleaned = strip_think_blocks(raw);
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

/// Сколько подряд транспортных отказов одиночных ретраев подряд терпим,
/// прежде чем признать провайдера/шлюз мёртвым и прекратить долбёж
/// (Баг №4 спеца: упавший батч из 15 иначе превращался в 15 последовательных
/// `retry_single` в мёртвый ключ/URL/сеть, ×3 батча = до 44 запросов впустую).
/// Успешный ретрай счётчик сбрасывает, транспортный Err — наращивает;
/// json_parse отказы счётчик НЕ трогают (модель жива, ломается формат —
/// это другая болезнь, её лечит parse_batch_response).
const DEAD_PROVIDER_MAX_CONSECUTIVE: usize = 3;
/// Короткий backoff после rate-limit отказов (429/rate/quota/limit в тексте
/// ошибки): провайдер прямо говорит «подожди», игнорировать нельзя.
const RATE_LIMIT_BACKOFF: Duration = Duration::from_secs(2);

/// Признак rate-limit в тексте транспортной ошибки провайдера/шлюза.
fn is_rate_limit_error(e: &str) -> bool {
    let lower = e.to_lowercase();
    lower.contains("429")
        || lower.contains("rate")
        || lower.contains("quota")
        || lower.contains("too many")
        || lower.contains("limit")
}

/// Состояние «дохлый провайдер» для цикла ретраев (Баг №4 спеца).
/// Чистая логика счётчика — тестируема без бэкенда и AppHandle.
#[derive(Debug, Default)]
struct RetryGuard {
    consecutive_transport: usize,
    /// true после срабатывания порога: вызывающий обязан прекратить ретраи
    /// и посчитать оставшиеся вкладки транспортными ошибками (не молчать).
    tripped: bool,
}

impl RetryGuard {
    /// Исход одного ретрая. `transport_err` — текст ошибки, если запрос
    /// ушёл в транспортную ветку (не json_parse и не успех).
    fn record(&mut self, transport_err: Option<&str>) {
        match transport_err {
            None => self.consecutive_transport = 0,
            Some(_) => {
                self.consecutive_transport += 1;
                if self.consecutive_transport >= DEAD_PROVIDER_MAX_CONSECUTIVE {
                    self.tripped = true;
                }
            }
        }
    }
}

/// Разбивка списка вкладок на батчи с двумя лимитами сразу: по числу штук
/// (`batch_size`) И по суммарному объёму текста вкладок (`max_chars` —
/// Баг №5 спеца: при n_ctx=8192 три вкладки по 3200 симв. + system + резерв
/// выхода вылезали за окно; чистый count-лимит это не ловил). Одна вкладка
/// больше капа всё равно идёт одна (иначе она не разметится никогда), но
/// напарников в её батч не добавляем.
fn chunk_entries(
    entries: &[TabEntry],
    batch_size: usize,
    max_chars: Option<usize>,
) -> Vec<Vec<TabEntry>> {
    let batch_size = batch_size.max(1);
    let mut chunks: Vec<Vec<TabEntry>> = Vec::new();
    let mut current: Vec<TabEntry> = Vec::new();
    let mut current_chars: usize = 0;
    for entry in entries {
        let chars = entry_input_chars(entry);
        let fits_count = current.len() < batch_size;
        let fits_chars = match max_chars {
            None => true,
            Some(cap) => current.is_empty() || current_chars + chars <= cap,
        };
        if !current.is_empty() && (!fits_count || !fits_chars) {
            chunks.push(std::mem::take(&mut current));
            current_chars = 0;
        }
        current_chars += chars;
        current.push(entry.clone());
    }
    if !current.is_empty() {
        chunks.push(current);
    }
    chunks
}

/// Объём входного текста вкладки для капа локального окна: блок промпта
/// целиком (метаданные + PAGE_TEXT с бюджетом батча). Клоны не нужны —
/// считаем по полям, тем же объёмом, что реально уходит в промпт.
fn entry_input_chars(entry: &TabEntry) -> usize {
    entry.url.chars().count()
        + entry.domain.chars().count()
        + entry.title.chars().count()
        + entry.h1.chars().count()
        + entry.description.chars().count()
        + entry_text_sample(entry, batch_text_budget(entry))
            .chars()
            .count()
}

/// Кап суммарного входа локального батча из окна контекста (Баг №5):
/// окно минус резерв выхода (batch_tokens), минус system-промт; остаток —
/// в символы с запасом ×2 на токенизацию кириллицы (1 символ ≈ до 2 токенов
/// у byte-level токенизаторов русских текстов; недооценка опаснее переоценки).
fn local_input_chars_cap(n_ctx: u32, batch_tokens: u32) -> usize {
    let system_chars = PROMPT_TRIAGE.chars().count();
    let usable_tokens = (n_ctx as i64 - batch_tokens as i64 - 256).max(1024);
    let usable_chars = (usable_tokens as usize / 2).saturating_sub(system_chars);
    usable_chars.max(900)
}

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

/// Эмиссия прогресса в UI: единый формат события tabs-ai-progress.
fn emit_progress(app: &AppHandle, current: usize, total: usize, message: String) {
    let _ = app.emit(
        "tabs-ai-progress",
        json!({
            "current": current, "total": total, "stage": "analyze",
            "message": message
        }),
    );
}

/// Главный цикл по батчам. Работаем с клонированными записями выборки;
/// после каждого батча пропавшие id добиваются одиночными запросами.
/// `max_input_chars` ограничивает суммарный вход батча (локальный кап окна,
/// Баг №5); None — только count-лимит, как у облака.
async fn run_triage_batches<B: TriageBackend>(
    app: &AppHandle,
    backend: &mut B,
    cancel_flag: &Arc<AtomicBool>,
    to_process: Vec<TabEntry>,
    batch_size: usize,
    batch_tokens: u32,
    max_input_chars: Option<usize>,
    label: &str,
) -> RunStats {
    let total = to_process.len();
    let mut stats = RunStats::new();
    let mut map: std::collections::HashMap<String, TabEntry> =
        to_process.iter().map(|e| (e.id.clone(), e.clone())).collect();
    // Нарезку делаем ДО mutable map по исходному порядку (порядок в
    // tabs.jsonl — порядок поступления), кап считаем по снимкам.
    let chunks = chunk_entries(&to_process, batch_size, max_input_chars);

    let mut known_clusters: Vec<String> = Vec::new();
    for e in map.values() {
        let c = e.ai.cluster.trim();
        if !c.is_empty() && c != "Общее / Неразобрано" && !known_clusters.iter().any(|k| k == c) {
            known_clusters.push(c.to_string());
        }
    }

    let mut done: HashSet<String> = HashSet::new();
    let mut guard = RetryGuard::default();
    'batches: for (chunk_idx, chunk) in chunks.iter().enumerate() {
        if cancel_flag.load(Ordering::SeqCst) {
            break;
        }
        stats.batches += 1;
        let entries: Vec<TabEntry> = chunk
            .iter()
            .filter_map(|e| map.get(&e.id).cloned())
            .collect();
        let batch_ids: Vec<String> = entries.iter().map(|e| e.id.clone()).collect();
        let title0 = entries.first().map(|e| e.title.clone()).unwrap_or_default();
        emit_progress(
            app,
            done.len(),
            total,
            format!(
                "{label} батч {}: {} вкладок ({})",
                stats.batches,
                batch_ids.len(),
                title0
            ),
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
                        break 'batches;
                    }
                    let outcome = retry_single(
                        app,
                        backend,
                        &mut map,
                        id,
                        &mut known_clusters,
                        &mut stats,
                        done.len(),
                        total,
                    )
                    .await;
                    if outcome.processed {
                        done.insert(id.clone());
                        guard.record(None);
                    } else if let Some(err) = &outcome.transport_err {
                        guard.record(Some(err));
                        if is_rate_limit_error(err) {
                            tokio::time::sleep(RATE_LIMIT_BACKOFF).await;
                        }
                    }
                    if guard.tripped {
                        let mut remaining: Vec<String> = batch_ids
                            .iter()
                            .filter(|id| !done.contains(*id))
                            .cloned()
                            .collect();
                        for later in chunks.iter().skip(chunk_idx + 1) {
                            for e in later {
                                if !done.contains(&e.id) {
                                    remaining.push(e.id.clone());
                                }
                            }
                        }
                        abort_remaining(app, &mut stats, &remaining, label);
                        break 'batches;
                    }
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
                if is_rate_limit_error(&e) {
                    tokio::time::sleep(RATE_LIMIT_BACKOFF).await;
                }
                // Транспортный фейл батча — одиночный ретрай каждой вкладки
                // (бюджет 2000 против пустого length при 450 в инциденте),
                // но не долбим мёртвого провайдера дальше порога (Баг №4).
                for id in &batch_ids {
                    if cancel_flag.load(Ordering::SeqCst) {
                        break 'batches;
                    }
                    let outcome = retry_single(
                        app,
                        backend,
                        &mut map,
                        id,
                        &mut known_clusters,
                        &mut stats,
                        done.len(),
                        total,
                    )
                    .await;
                    if outcome.processed {
                        done.insert(id.clone());
                        guard.record(None);
                    } else if let Some(err) = &outcome.transport_err {
                        guard.record(Some(err));
                        if is_rate_limit_error(err) {
                            tokio::time::sleep(RATE_LIMIT_BACKOFF).await;
                        }
                    }
                    if guard.tripped {
                        let mut remaining: Vec<String> = batch_ids
                            .iter()
                            .filter(|id| !done.contains(*id))
                            .cloned()
                            .collect();
                        for later in chunks.iter().skip(chunk_idx + 1) {
                            for e in later {
                                if !done.contains(&e.id) {
                                    remaining.push(e.id.clone());
                                }
                            }
                        }
                        abort_remaining(app, &mut stats, &remaining, label);
                        break 'batches;
                    }
                }
            }
        }
        emit_progress(
            app,
            done.len(),
            total,
            format!(
                "{label}: готово {}/{} (батч {})",
                done.len(),
                total,
                stats.batches
            ),
        );
    }
    stats
}

/// Срабатывание защиты от мёртвого провайдера (Баг №4): оставшиеся вкладки
/// текущего и следующих батчей честно считаются транспортными ошибками
/// (не молчим и не зависаем), юзеру — явное сообщение в прогрессе и логе.
fn abort_remaining(
    app: &AppHandle,
    stats: &mut RunStats,
    remaining_ids: &[String],
    label: &str,
) {
    let skipped = remaining_ids.len();
    let msg = format!(
        "Провайдер недоступен: {} подряд транспортных ошибок — оставшиеся {} вкладок не отправляю, исправьте ключ/URL/модель и повторите",
        DEAD_PROVIDER_MAX_CONSECUTIVE, skipped
    );
    log::error!("Tab AI: {msg} ({label})");
    stats.errors.transport += skipped;
    stats.last_error = msg.clone();
    emit_progress(app, stats.processed, stats.processed + skipped, msg);
}

/// Исход одного одиночного ретрая для RetryGuard и прогресса вызывающего.
struct RetryOutcome {
    processed: bool,
    transport_err: Option<String>,
}

/// Одиночный ретрай одной вкладки полным бюджетом (пропавший id батча или
/// вкладка из упавшего батча). Ошибки классифицируются и пишутся в warn.
/// Прогресс эмитится ДО запроса и после исхода (Баг №4 спеца: раньше бар
/// замерзал на всё время серии ретраев), вызывающий получает RetryOutcome
/// для RetryGuard и done-множества.
async fn retry_single<B: TriageBackend>(
    app: &AppHandle,
    backend: &mut B,
    map: &mut std::collections::HashMap<String, TabEntry>,
    id: &str,
    known_clusters: &mut Vec<String>,
    stats: &mut RunStats,
    done_before: usize,
    total: usize,
) -> RetryOutcome {
    let Some(snapshot) = map.get(id).cloned() else {
        return RetryOutcome {
            processed: false,
            transport_err: None,
        };
    };
    emit_progress(
        app,
        done_before,
        total,
        format!("Одиночный запрос: {}", snapshot.title),
    );
    let user_prompt = build_tab_user_prompt(&snapshot, known_clusters);
    match backend.complete(PROMPT_TRIAGE, &user_prompt, SINGLE_TOKENS).await {
        Ok(raw) => match extract_json_object(&raw) {
            Ok(v) => {
                if let Some(entry) = map.get_mut(id) {
                    match apply_and_save(app, entry, &v, known_clusters) {
                        Ok(()) => {
                            stats.processed += 1;
                            emit_progress(
                                app,
                                done_before + 1,
                                total,
                                format!("Готово: {}", snapshot.title),
                            );
                            return RetryOutcome {
                                processed: true,
                                transport_err: None,
                            };
                        }
                        Err(e) => {
                            stats.errors.transport += 1;
                            stats.last_error = e.clone();
                            log::warn!(
                                "Tab AI single save error ({}): {}",
                                snapshot.url,
                                e
                            );
                            return RetryOutcome {
                                processed: false,
                                transport_err: Some(e),
                            };
                        }
                    }
                }
                RetryOutcome {
                    processed: false,
                    transport_err: None,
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
                emit_progress(
                    app,
                    done_before,
                    total,
                    format!("Ошибка формата ответа: {}", snapshot.title),
                );
                RetryOutcome {
                    processed: false,
                    transport_err: None,
                }
            }
        },
        Err(e) => {
            let kind = classify_transport_error(&e);
            stats.bump_transport(kind, 1);
            stats.last_error = e.clone();
            log::warn!(
                "Tab AI single {} error ({}): {}",
                kind,
                snapshot.url,
                stats.last_error
            );
            emit_progress(
                app,
                done_before,
                total,
                format!("Ошибка запроса: {} — {}", snapshot.title, kind),
            );
            RetryOutcome {
                processed: false,
                transport_err: Some(e),
            }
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
            // Баг №5: суммарный кап входа от окна (count-лимита мало).
            let chars_cap = local_input_chars_cap(n_ctx, batch_tokens);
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
                Some(chars_cap),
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
                None,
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
            let client = crate::net_proxy::apply(
                reqwest::Client::builder().timeout(Duration::from_secs(120)),
            )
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
                None,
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
            let client = crate::net_proxy::apply(
                reqwest::Client::builder().timeout(Duration::from_secs(120)),
            )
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

#[cfg(test)]
mod tests {
    use super::*;

    fn tab(id: &str, raw_text: &str) -> TabEntry {
        TabEntry {
            id: id.to_string(),
            url: format!("https://example.com/{id}"),
            domain: "example.com".into(),
            title: format!("Заголовок {id}"),
            description: String::new(),
            h1: String::new(),
            raw_text: raw_text.to_string(),
            ..Default::default()
        }
    }

    /// Баг №1 спеца: модель копирует многострочный (pretty) пример —
    /// построчный разбор давал 0 строк. Сканер обязан достать объекты.
    #[test]
    fn parse_pretty_multiline_objects() {
        let raw = "{\n  \"id\": \"tab_1\",\n  \"kind\": \"tool\"\n}\n{\n  \"id\": \"tab_2\",\n  \"kind\": \"docs\"\n}\n";
        let ids = vec!["tab_1".to_string(), "tab_2".to_string()];
        let parsed = parse_batch_response(raw, &ids);
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0].0, "tab_1");
        assert_eq!(parsed[1].0, "tab_2");
    }

    /// Баг №1 спеца: ответ, обёрнутый моделью в массив `[...]`, тоже разбирается.
    #[test]
    fn parse_array_wrapped_response() {
        let raw = "[{\"id\":\"tab_1\",\"kind\":\"tool\"},{\"id\":\"tab_2\",\"kind\":\"docs\"}]";
        let ids = vec!["tab_1".to_string(), "tab_2".to_string()];
        let parsed = parse_batch_response(raw, &ids);
        assert_eq!(parsed.len(), 2);
    }

    /// Баг №3 спеца: дубль id в одном батче не должен дважды накручивать
    /// processed — парсер оставляет только первую встречу.
    #[test]
    fn parse_deduplicates_ids() {
        let raw = "{\"id\":\"tab_1\",\"kind\":\"tool\"}\n{\"id\":\"tab_1\",\"kind\":\"docs\"}\n";
        let ids = vec!["tab_1".to_string()];
        let parsed = parse_batch_response(raw, &ids);
        assert_eq!(parsed.len(), 1);
        assert_eq!(
            parsed[0].1.get("kind").and_then(|v| v.as_str()),
            Some("tool"),
            "первая строка выигрывает, дубль отброшен"
        );
    }

    /// Оборванный по length хвост не теряет уже пришедшие строки и не
    /// роняет разбор целиком.
    #[test]
    fn parse_keeps_complete_objects_before_truncated_tail() {
        let raw = "{\"id\":\"tab_1\",\"kind\":\"tool\"}\n{\"id\":\"tab_2\",\"kind\":\"do";
        let ids = vec!["tab_1".to_string(), "tab_2".to_string()];
        let parsed = parse_batch_response(raw, &ids);
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].0, "tab_1");
    }

    /// Баг №4 спеца: защита от мёртвого провайдера — три подряд
    /// транспортных фейла ретраев взводят tripped, json_parse порог не
    /// крутит, успех сбрасывает счётчик.
    #[test]
    fn retry_guard_trips_after_consecutive_transport() {
        let mut g = RetryGuard::default();
        g.record(Some("HTTP 401 invalid key"));
        g.record(Some("HTTP 401 invalid key"));
        assert!(!g.tripped);
        g.record(None);
        assert_eq!(g.consecutive_transport, 0, "успех сбрасывает серию");
        g.record(Some("HTTP 401 invalid key"));
        g.record(Some("HTTP 401 invalid key"));
        g.record(Some("HTTP 401 invalid key"));
        assert!(g.tripped);
        assert!(is_rate_limit_error("HTTP 429 Too Many Requests"));
        assert!(!is_rate_limit_error("HTTP 401 invalid key"));
    }

    /// Баг №5 спеца: нарезка по суммарным символам — две вкладки по 3000
    /// символов при капе 4000 не должны лежать в одном батче, а при капе
    /// None прежнее count-поведение сохраняется.
    #[test]
    fn chunk_entries_respects_char_cap() {
        let entries = vec![tab("a", &"x".repeat(3000)), tab("b", &"y".repeat(3000))];
        let capped = chunk_entries(&entries, 15, Some(4000));
        assert_eq!(capped.len(), 2, "кап разделил батч: {:?}", capped.iter().map(|c| c.len()).collect::<Vec<_>>());
        let uncapped = chunk_entries(&entries, 15, None);
        assert_eq!(uncapped.len(), 1);
        // Одна вкладка больше капа идёт одна, но не теряется.
        let huge = chunk_entries(&entries[..1], 15, Some(10));
        assert_eq!(huge.len(), 1);
        assert_eq!(huge[0].len(), 1);
    }

    /// Баг №5 спеца: кап локального входа при n_ctx=8192 обязан не
    /// позволять 3×3200 симв. + system + резерв 4096 (прежняя дыра > окна).
    #[test]
    fn local_chars_cap_fits_window() {
        let cap = local_input_chars_cap(8192, 4096);
        assert!(cap < 9600, "кап {cap} обязан быть меньше 3×3200");
        assert!(cap >= 900, "кап не должен схлопываться в ноль: {cap}");
    }
}
