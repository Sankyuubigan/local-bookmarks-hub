use std::collections::{BTreeMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use serde::Deserialize;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter};

use crate::ai_engine::LocalEngine;
use crate::cloud_gateway;
use crate::tabs_triage::{load_entries, save_entries, update_single_entry, TabEntry};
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

fn build_tab_user_prompt(entry: &TabEntry, existing_clusters: &[String]) -> String {
    let text_sample: String = if !entry.raw_text.trim().is_empty() {
        entry.raw_text.chars().take(3200).collect()
    } else {
        entry.description.chars().take(500).collect()
    };

    let clusters_str = if existing_clusters.is_empty() {
        "(пока нет)".to_string()
    } else {
        existing_clusters.join(", ")
    };

    format!(
        "URL: {}\nDOMAIN: {}\nTITLE: {}\nH1: {}\nDESCRIPTION: {}\nEXISTING_CLUSTERS: [{}]\n\nPAGE_TEXT:\n{}",
        entry.url,
        entry.domain,
        entry.title,
        entry.h1,
        entry.description,
        clusters_str,
        text_sample
    )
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

fn apply_cluster_mapping(entries: &mut [TabEntry], json_val: &Value) {
    let Some(map) = json_val.get("mapping").and_then(|m| m.as_object()) else {
        return;
    };
    for e in entries.iter_mut() {
        if let Some(new_name) = map.get(&e.ai.cluster).and_then(|v| v.as_str()) {
            let clean = new_name.trim();
            if !clean.is_empty() {
                e.ai.cluster = clean.chars().take(60).collect();
            }
        }
    }
}

fn call_openai_sync_or_async_url(base_url: &str) -> String {
    let base = base_url.trim().trim_end_matches('/');
    if base.ends_with("/chat/completions") {
        base.to_string()
    } else {
        format!("{base}/chat/completions")
    }
}

async fn call_openai_chat(
    client: &reqwest::Client,
    base_url: &str,
    api_key: &str,
    model: &str,
    system_prompt: &str,
    user_prompt: &str,
) -> Result<String, String> {
    let url = call_openai_sync_or_async_url(base_url);
    let body = json!({
        "model": model,
        "temperature": 0.1,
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
pub async fn stop_tabs_ai(state: tauri::State<'_, AppState>) -> Result<(), String> {
    state.tabs_cancel_flag.store(true, Ordering::SeqCst);
    Ok(())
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
    let target_set: Option<HashSet<String>> = req.target_ids.as_ref().map(|v| v.iter().cloned().collect());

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
        return Ok(json!({ "processed": 0, "errors": 0, "message": "Нет вкладок для разметки" }));
    }

    let total = to_process.len();
    let mut processed = 0usize;
    let mut error_count = 0usize;
    let mut last_error = String::new();

    if req.mode == "local_gguf" {
        if req.model_path.trim().is_empty() || !std::path::Path::new(&req.model_path).exists() {
            return Err("Не выбрана или не найдена локальная .gguf модель. Укажите модель в Настройках или переключитесь на OpenAI-совместимый API.".to_string());
        }

        let app_clone = app.clone();
        let model_path = req.model_path.clone();
        let n_ctx = req.context_size.max(4096);
        let kv_quant = req.kv_quantization;

        let res = tokio::task::spawn_blocking(move || -> Result<(usize, usize, String), String> {
            let _ = app_clone.emit("tabs-ai-progress", json!({
                "current": 0,
                "total": total,
                "stage": "load",
                "message": "Загрузка локальной GGUF модели..."
            }));

            let engine = LocalEngine::new(&app_clone, &model_path, n_ctx, kv_quant, 0.15)?;
            let mut known_clusters: Vec<String> = Vec::new();
            let mut ok_cnt = 0usize;
            let mut err_cnt = 0usize;
            let mut last_err = String::new();

            for (idx, mut entry) in to_process.into_iter().enumerate() {
                if cancel_flag.load(Ordering::SeqCst) {
                    return Err("Анализ вкладок отменён пользователем".to_string());
                }
                let _ = app_clone.emit("tabs-ai-progress", json!({
                    "current": idx + 1,
                    "total": total,
                    "stage": "analyze",
                    "message": format!("Разметка {}/{}: {}", idx + 1, total, entry.title)
                }));

                let user_prompt = build_tab_user_prompt(&entry, &known_clusters);
                match engine.generate(PROMPT_TRIAGE, &user_prompt, 450, cancel_flag.clone(), |_, _| {}) {
                    Ok(raw_out) => match extract_json_object(&raw_out) {
                        Ok(json_val) => {
                            apply_ai_json(&mut entry, &json_val);
                            if !entry.ai.cluster.is_empty() && !known_clusters.contains(&entry.ai.cluster) {
                                known_clusters.push(entry.ai.cluster.clone());
                            }
                            if let Err(e) = update_single_entry(&app_clone, entry.clone()) {
                                err_cnt += 1;
                                last_err = e;
                            } else {
                                ok_cnt += 1;
                                let _ = app_clone.emit("tab-triage-updated", json!({ "id": entry.id }));
                            }
                        }
                        Err(e) => {
                            err_cnt += 1;
                            last_err = e;
                            log::warn!("Tab AI parse error ({}): {}", entry.url, last_err);
                        }
                    },
                    Err(e) => {
                        if cancel_flag.load(Ordering::SeqCst) {
                            return Err("Анализ вкладок отменён пользователем".to_string());
                        }
                        err_cnt += 1;
                        last_err = e;
                        log::warn!("Tab AI generation error ({}): {}", entry.url, last_err);
                    }
                }
            }

            if !cancel_flag.load(Ordering::SeqCst) && ok_cnt >= 4 {
                if let Ok(mut all_entries) = load_entries(&app_clone) {
                    if let Some(cluster_prompt) = build_cluster_consolidation_prompt(&all_entries) {
                        let _ = app_clone.emit("tabs-ai-progress", json!({
                            "current": total,
                            "total": total,
                            "stage": "cluster",
                            "message": "Унификация названий кластеров..."
                        }));
                        if let Ok(raw_map) = engine.generate(PROMPT_CLUSTERS, &cluster_prompt, 800, cancel_flag.clone(), |_, _| {}) {
                            if let Ok(map_json) = extract_json_object(&raw_map) {
                                apply_cluster_mapping(&mut all_entries, &map_json);
                                let _ = save_entries(&app_clone, &all_entries);
                            }
                        }
                    }
                }
            }

            Ok((ok_cnt, err_cnt, last_err))
        })
        .await
        .map_err(|e| e.to_string())??;

        processed = res.0;
        error_count = res.1;
        last_error = res.2;
    } else if req.mode == "cloud_gateway" {
        let model = req.gateway_model.trim().to_string();
        if model.is_empty() {
            return Err("Модель единого шлюза не выбрана. Выберите её в выпадающем списке (Настройки → Шлюз или модалка AI).".to_string());
        }
        cloud_gateway::ensure_started(&app).await?;
        let _ = app.emit("tabs-ai-progress", json!({
            "current": 0, "total": total, "stage": "load",
            "message": format!("Единый шлюз cloud-routers, модель {}...", model)
        }));

        let mut known_clusters: Vec<String> = entries
            .iter()
            .filter_map(|e| {
                let c = e.ai.cluster.trim();
                if c.is_empty() || c == "Общее / Неразобрано" { None } else { Some(c.to_string()) }
            })
            .collect::<HashSet<_>>()
            .into_iter()
            .collect();

        for (idx, mut entry) in to_process.into_iter().enumerate() {
            if cancel_flag.load(Ordering::SeqCst) {
                return Err("Анализ вкладок отменён пользователем".to_string());
            }
            let _ = app.emit("tabs-ai-progress", json!({
                "current": idx + 1, "total": total, "stage": "analyze",
                "message": format!("Шлюз {}/{}: {}", idx + 1, total, entry.title)
            }));

            let user_prompt = build_tab_user_prompt(&entry, &known_clusters);
            match cloud_gateway::chat(&app, &model, PROMPT_TRIAGE, &user_prompt, 450, 0.15).await {
                Ok(raw_out) => match extract_json_object(&raw_out) {
                    Ok(json_val) => {
                        apply_ai_json(&mut entry, &json_val);
                        if !entry.ai.cluster.is_empty() && !known_clusters.contains(&entry.ai.cluster) {
                            known_clusters.push(entry.ai.cluster.clone());
                        }
                        if let Err(e) = update_single_entry(&app, entry.clone()) {
                            error_count += 1;
                            last_error = e;
                        } else {
                            processed += 1;
                            let _ = app.emit("tab-triage-updated", json!({ "id": entry.id }));
                        }
                    }
                    Err(e) => {
                        error_count += 1;
                        last_error = e;
                    }
                },
                Err(e) => {
                    error_count += 1;
                    last_error = e;
                    log::error!("Gateway error for {}: {}", entry.url, last_error);
                }
            }
        }

        if !cancel_flag.load(Ordering::SeqCst) && processed >= 4 {
            if let Ok(mut all_entries) = load_entries(&app) {
                if let Some(cluster_prompt) = build_cluster_consolidation_prompt(&all_entries) {
                    let _ = app.emit("tabs-ai-progress", json!({
                        "current": total, "total": total, "stage": "cluster",
                        "message": "Унификация кластеров через шлюз..."
                    }));
                    if let Ok(raw_map) = cloud_gateway::chat(&app, &model, PROMPT_CLUSTERS, &cluster_prompt, 800, 0.1).await {
                        if let Ok(map_json) = extract_json_object(&raw_map) {
                            apply_cluster_mapping(&mut all_entries, &map_json);
                            let _ = save_entries(&app, &all_entries);
                        }
                    }
                }
            }
        }
    } else if req.mode == "openai_api" {
        if req.api_base_url.trim().is_empty() || req.api_model.trim().is_empty() {
            return Err("Укажите Base URL и имя модели для OpenAI-совместимого API.".to_string());
        }

        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(60))
            .build()
            .map_err(|e| e.to_string())?;

        let mut known_clusters: Vec<String> = entries
            .iter()
            .filter_map(|e| {
                let c = e.ai.cluster.trim();
                if c.is_empty() || c == "Общее / Неразобрано" { None } else { Some(c.to_string()) }
            })
            .collect::<HashSet<_>>()
            .into_iter()
            .collect();

        for (idx, mut entry) in to_process.into_iter().enumerate() {
            if cancel_flag.load(Ordering::SeqCst) {
                return Err("Анализ вкладок отменён пользователем".to_string());
            }
            let _ = app.emit("tabs-ai-progress", json!({
                "current": idx + 1,
                "total": total,
                "stage": "analyze",
                "message": format!("API {}/{}: {}", idx + 1, total, entry.title)
            }));

            let user_prompt = build_tab_user_prompt(&entry, &known_clusters);
            match call_openai_chat(&client, &req.api_base_url, &req.api_key, &req.api_model, PROMPT_TRIAGE, &user_prompt).await {
                Ok(raw_out) => match extract_json_object(&raw_out) {
                    Ok(json_val) => {
                        apply_ai_json(&mut entry, &json_val);
                        if !entry.ai.cluster.is_empty() && !known_clusters.contains(&entry.ai.cluster) {
                            known_clusters.push(entry.ai.cluster.clone());
                        }
                        if let Err(e) = update_single_entry(&app, entry.clone()) {
                            error_count += 1;
                            last_error = e;
                        } else {
                            processed += 1;
                            let _ = app.emit("tab-triage-updated", json!({ "id": entry.id }));
                        }
                    }
                    Err(e) => {
                        error_count += 1;
                        last_error = e;
                    }
                },
                Err(e) => {
                    error_count += 1;
                    last_error = e;
                    log::error!("OpenAI API error for {}: {}", entry.url, last_error);
                }
            }
        }

        if !cancel_flag.load(Ordering::SeqCst) && processed >= 4 {
            if let Ok(mut all_entries) = load_entries(&app) {
                if let Some(cluster_prompt) = build_cluster_consolidation_prompt(&all_entries) {
                    let _ = app.emit("tabs-ai-progress", json!({
                        "current": total,
                        "total": total,
                        "stage": "cluster",
                        "message": "Унификация кластеров через API..."
                    }));
                    if let Ok(raw_map) = call_openai_chat(&client, &req.api_base_url, &req.api_key, &req.api_model, PROMPT_CLUSTERS, &cluster_prompt).await {
                        if let Ok(map_json) = extract_json_object(&raw_map) {
                            apply_cluster_mapping(&mut all_entries, &map_json);
                            let _ = save_entries(&app, &all_entries);
                        }
                    }
                }
            }
        }
    } else {
        return Err(format!("Неизвестный режим AI: {}", req.mode));
    }

    let _ = app.emit("tab-triage-updated", json!({ "finished": true }));
    Ok(json!({
        "processed": processed,
        "errors": error_count,
        "lastError": last_error
    }))
}