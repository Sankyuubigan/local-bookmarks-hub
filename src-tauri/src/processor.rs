use crate::ai_engine::{estimate_tokens, LocalEngine};
use crate::cloud_gateway;
use crate::domain::{load_subtitles, load_chapters, load_video_title, parse_time_to_secs, SubtitleSegment};
use std::fs;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tauri::{AppHandle, Emitter};
use tokio::process::Command;
use std::hash::{Hash, Hasher};
use std::collections::hash_map::DefaultHasher;
use std::time::Instant;
use regex::Regex;
use std::process::Stdio;

pub fn emit_status(app: &AppHandle, msg: &str, progress: u8) {
    let _ = app.emit("summary-status", msg);
    let _ = app.emit("summary-progress", progress);
}

fn find_yt_dlp() -> std::path::PathBuf {
    let target = env!("TARGET");
    let dev_name = format!("yt-dlp-{}.exe", target);
    
    let mut paths = vec![
        std::path::PathBuf::from("binaries").join(&dev_name),
        std::path::PathBuf::from("src-tauri").join("binaries").join(&dev_name),
    ];
    
    if let Ok(mut exe) = std::env::current_exe() {
        exe.pop();
        paths.push(exe.join(&dev_name));
        paths.push(exe.join("binaries").join(&dev_name));
    }
    
    for p in paths {
        if p.exists() { 
            if p.is_absolute() {
                return p;
            } else if let Ok(cwd) = std::env::current_dir() {
                return cwd.join(p);
            }
            return p;
        }
    }
    std::path::PathBuf::from("yt-dlp")
}

fn find_portable_node() -> std::path::PathBuf {
    let target = env!("TARGET");
    let dev_name = format!("node-{}.exe", target);
    
    let mut paths = vec![
        std::path::PathBuf::from("binaries").join(&dev_name),
        std::path::PathBuf::from("src-tauri").join("binaries").join(&dev_name),
    ];
    
    if let Ok(mut exe) = std::env::current_exe() {
        exe.pop();
        paths.push(exe.join(&dev_name));
        paths.push(exe.join("binaries").join(&dev_name));
    }
    
    for p in paths {
        if p.exists() { 
            if p.is_absolute() {
                return p;
            } else if let Ok(cwd) = std::env::current_dir() {
                return cwd.join(p);
            }
            return p;
        }
    }
    std::path::PathBuf::from("node")
}

fn calculate_hash<T: Hash>(t: &T) -> u64 {
    let mut s = DefaultHasher::new();
    t.hash(&mut s);
    s.finish()
}

fn load_prompt(filename: &str) -> String {
    let paths = vec![
        std::path::PathBuf::from("prompts").join(filename),
        std::path::PathBuf::from("../prompts").join(filename),
    ];
    
    for p in paths {
        if let Ok(content) = fs::read_to_string(&p) {
            return content.trim().to_string();
        }
    }
    
    format!("ОШИБКА: Файл промпта {} не найден в папке prompts!", filename)
}

pub async fn fetch_sponsorblock(url: &str) -> Result<Vec<(f64, f64)>, String> {
    let re = Regex::new(r"(?:v=|youtu\.be/|embed/|shorts/)([a-zA-Z0-9_-]{11})").unwrap();
    let video_id = match re.captures(url) {
        Some(cap) => cap[1].to_string(),
        None => return Err("Не удалось найти ID видео в ссылке".to_string()),
    };

    let api_url = format!(
        "https://sponsor.ajay.app/api/skipSegments?videoID={}&categories=[\"sponsor\",\"selfpromo\",\"interaction\"]",
        video_id
    );

    let client = crate::net_proxy::apply(reqwest::Client::builder())
        .build()
        .map_err(|e| e.to_string())?;
    let resp = client.get(&api_url).send().await.map_err(|e| e.to_string())?;
    
    if resp.status() == reqwest::StatusCode::NOT_FOUND {
        return Ok(Vec::new()); 
    }
    
    if !resp.status().is_success() {
        return Err(format!("Код ответа: {}", resp.status()));
    }

    let json: serde_json::Value = resp.json().await.map_err(|e| e.to_string())?;
    let mut segments = Vec::new();

    if let Some(arr) = json.as_array() {
        for item in arr {
            if let Some(seg) = item.get("segment").and_then(|s| s.as_array()) {
                if seg.len() == 2 {
                    let start = seg[0].as_f64().unwrap_or(0.0);
                    let end = seg[1].as_f64().unwrap_or(0.0);
                    segments.push((start, end));
                }
            }
        }
    }

    Ok(segments)
}

pub async fn fetch_media_data(app: &AppHandle, url: &str, cancel_flag: Arc<AtomicBool>) -> Result<(String, String), String> {
    let temp_dir = std::env::temp_dir().join("local_bookmarks_hub");
    if !temp_dir.exists() {
        let _ = fs::create_dir_all(&temp_dir);
    }
    
    let re = Regex::new(r"(?:v=|youtu\.be/|embed/|shorts/)([a-zA-Z0-9_-]{11})").unwrap();
    let video_id = match re.captures(url) {
        Some(cap) => cap[1].to_string(),
        None => calculate_hash(&url).to_string(),
    };
    let base_name = format!("sub_{}", video_id);

    let mut sub_path_opt: Option<String> = None;
    let mut info_path_opt: Option<String> = None;
    
    if let Ok(entries) = fs::read_dir(&temp_dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_file() {
                let name = path.file_name().unwrap().to_string_lossy();
                if name.starts_with(&base_name) && (name.ends_with(".srt") || name.ends_with(".vtt")) {
                    if let Some(ref current) = sub_path_opt {
                        if current.contains(".ru") && !name.contains(".ru") {
                            continue;
                        }
                    }
                    sub_path_opt = Some(path.to_string_lossy().to_string());
                }
                if name.starts_with(&base_name) && name.ends_with(".info.json") {
                    info_path_opt = Some(path.to_string_lossy().to_string());
                }
            }
        }
    }

    if let (Some(sub), Some(info)) = (&sub_path_opt, &info_path_opt) {
        log::info!("✅ Субтитры и метаданные найдены в кэшe. Пропускаем скачивание.");
        return Ok((sub.clone(), info.clone()));
    }

    let yt_dlp_path = find_yt_dlp();
    let node_path = find_portable_node();
    
    let js_runtime_arg = format!("node:{}", node_path.to_string_lossy());
    
    emit_status(app, "Получение данных (yt-dlp)...", 2);
    log::info!("Используем JS движок: {}", js_runtime_arg);
    log::info!("Рабочая папка: {}", temp_dir.to_string_lossy());
    log::info!("Скачивание недостающих субтитров или метаданных...");
    
    // Единый прокси приложения (net_proxy): включён — yt-dlp ходит через него же.
    let proxy_arg = crate::net_proxy::yt_dlp_proxy_arg();
    let proxy_owned;
    let proxy_flags: Vec<String> = match &proxy_arg {
        Some(url) => {
            proxy_owned = url.clone();
            vec!["--proxy".to_string(), proxy_owned]
        }
        None => Vec::new(),
    };
    let proxy_refs: Vec<&str> = proxy_flags.iter().map(|s| s.as_str()).collect();

    // Убрали проблемные флаги, оставили только базовые и задержку
    let args: Vec<&str> = vec![
        // Флаги прокси — в начало вектора (см. proxy_refs ниже).
        "--write-auto-sub",
        "--write-subs",
        "--sub-langs", "ru.*,en.*,ru,en",
        "--convert-subs", "srt",
        "--write-info-json", 
        "--skip-download",
        "--js-runtimes", &js_runtime_arg,
        "--ignore-errors",
        "--sleep-subtitles", "2",
        "--sleep-requests", "1",
        "-o", &base_name,
        url
    ];
    let mut full_args: Vec<&str> = proxy_refs.clone();
    full_args.extend(args.iter().copied());
    let args = full_args;

    let cmd_str = format!("\"{}\" {}", yt_dlp_path.to_string_lossy(), args.join(" "));
    log::info!("🚀 Запуск yt-dlp. Команда:\n{}", cmd_str);

    let mut cmd = Command::new(&yt_dlp_path);
    cmd.current_dir(&temp_dir)
        .args(&args)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    #[cfg(target_os = "windows")]
    {
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let mut child = cmd.spawn().map_err(|e| format!("Ошибка запуска yt-dlp: {}", e))?;

    let output = loop {
        if cancel_flag.load(Ordering::SeqCst) {
            let _ = child.kill().await;
            return Err("Скачивание прервано пользователем".to_string());
        }
        
        if let Ok(Some(_)) = child.try_wait() {
            break child.wait_with_output().await.map_err(|e| format!("Ошибка ожидания yt-dlp: {}", e))?;
        }
        
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    };

    let stdout_str = String::from_utf8_lossy(&output.stdout);
    let stderr_str = String::from_utf8_lossy(&output.stderr);

    if !stdout_str.trim().is_empty() {
        log::info!("yt-dlp stdout:\n{}", stdout_str.trim());
    }
    if !stderr_str.trim().is_empty() {
        log::info!("yt-dlp stderr:\n{}", stderr_str.trim());
    }

    let mut final_sub_path: Option<String> = None;
    let mut final_info_path: Option<String> = None;

    if let Ok(entries) = fs::read_dir(&temp_dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_file() {
                let name = path.file_name().unwrap().to_string_lossy();
                if name.starts_with(&base_name) && (name.ends_with(".srt") || name.ends_with(".vtt")) {
                    if let Some(ref current) = final_sub_path {
                        if current.contains(".ru") && !name.contains(".ru") {
                            continue;
                        }
                    }
                    final_sub_path = Some(path.to_string_lossy().to_string());
                }
                if name.starts_with(&base_name) && name.ends_with(".info.json") {
                    final_info_path = Some(path.to_string_lossy().to_string());
                }
            }
        }
    }

    let info_result = match final_info_path {
        Some(p) => p,
        None => {
            let dummy_path = temp_dir.join(format!("{}.dummy.info.json", base_name));
            let _ = fs::write(&dummy_path, "{}");
            dummy_path.to_string_lossy().to_string()
        }
    };

    if let Some(sub_path) = final_sub_path {
        log::info!("✅ Данные успешно скачаны и сохранены в кэш.");
        return Ok((sub_path, info_result));
    }

    // Обработка блокировки по IP от YouTube
    if stderr_str.contains("HTTP Error 429") {
        return Err("YouTube временно заблокировал ваш IP-адрес за частые запросы (Ошибка 429).\nПожалуйста, включите VPN или подождите пару часов.".to_string());
    }

    Err(format!("Субтитры не найдены после скачивания.\nВозможно, у видео нет субтитров.\nДетали ошибки yt-dlp:\n{}", stderr_str.trim()))
}

fn is_ad_chapter(title: &str) -> bool {
    let lower = title.to_lowercase();
    lower.contains("реклам") || lower.contains("спонсор") || lower.contains("интеграци") ||
    lower.contains("boosty") || lower.contains("патреон") || lower.contains("patreon") ||
    lower.contains("подпиш") || lower.contains("телеграм")
}

fn time_instruction_str(include_timestamps: bool) -> &'static str {
    if include_timestamps {
        "\nОбязательно сохраняй таймкоды [ММ:СС] для каждой новости/темы."
    } else {
        "\nВАЖНО: Пиши текст без таймкодов. Строго запрещено писать в конце примечания вроде 'таймкоды не указаны'."
    }
}

/// Транскрипт после фильтрации рекламы (SponsorBlock + рекламные главы):
/// общая подготовка локального и шлюзового саммари.
struct PreparedTranscript {
    video_title: String,
    segments: Vec<SubtitleSegment>,
    full_text: String,
}

fn prepare_transcript(
    sub_path: &str,
    info_path: &str,
    sponsor_segments: &[(f64, f64)],
) -> Result<PreparedTranscript, String> {
    let raw_segments = load_subtitles(sub_path)?;
    if raw_segments.is_empty() {
        return Err("Субтитры пусты или не найдены.".to_string());
    }

    let chapters = load_chapters(info_path);
    let video_title = load_video_title(info_path);
    if !chapters.is_empty() {
        log::info!("✅ Загружено {} глав автора.", chapters.len());
    }
    log::info!("Название видео: {}", video_title);

    let mut segments = Vec::new();
    let mut ads_skipped = 0;

    for seg in &raw_segments {
        let secs = parse_time_to_secs(&seg.start_time);
        let mut is_ad = false;

        for chap in &chapters {
            if secs >= chap.start_time && secs <= chap.end_time {
                if is_ad_chapter(&chap.title) {
                    is_ad = true;
                }
                break;
            }
        }

        if !is_ad {
            for (start, end) in sponsor_segments {
                if secs >= *start && secs <= *end {
                    is_ad = true;
                    break;
                }
            }
        }

        if is_ad {
            ads_skipped += 1;
        } else {
            segments.push(seg.clone());
        }
    }

    if segments.is_empty() {
        return Err("После фильтрации рекламы не осталось субтитров для анализа.".to_string());
    }

    if ads_skipped > 0 {
        log::info!("🗑️ Удалено {} сегментов с рекламой (SponsorBlock + Главы)!", ads_skipped);
    }
    log::info!("К обработке готово {} сегментов субтитров.", segments.len());

    let mut full_text = String::new();
    for s in &segments {
        full_text.push_str(&format!("[{}] {}\n", s.get_clean_start(), s.text));
    }

    Ok(PreparedTranscript { video_title, segments, full_text })
}

pub fn run_smart_summary(
    app: AppHandle,
    model_path: String,
    sub_path: String,
    info_path: String,
    include_timestamps: bool,
    temperature: f32,
    context_size: u32,
    kv_quantization: bool,
    sponsor_segments: Vec<(f64, f64)>,
    cancel_flag: Arc<AtomicBool>,
) -> Result<String, String> {
    let start_time = Instant::now();

    emit_status(&app, "Чтение файла субтитров...", 5);
    let prepared = prepare_transcript(&sub_path, &info_path, &sponsor_segments)?;
    let PreparedTranscript { video_title, segments, full_text } = prepared;

    emit_status(&app, "Загрузка модели в VRAM...", 10);
    let engine = LocalEngine::new(&app, &model_path, context_size, kv_quantization, temperature)?;

    if cancel_flag.load(Ordering::SeqCst) { return Err("Отменено".to_string()); }

    let exact_tokens = estimate_tokens(&full_text);
    let limit_tokens = (context_size as f64 * 0.85) as usize;

    log::info!("Размер текста: {} токенов. Контекст: {} (KV Quant: {}).", exact_tokens, context_size, kv_quantization);

    let mut sys_map = load_prompt("system_map.txt");
    let mut sys_final = load_prompt("system_final.txt");

    let time_instruction = time_instruction_str(include_timestamps);
    sys_map.push_str(time_instruction);
    sys_final.push_str(time_instruction);

    let final_result: String;

    if exact_tokens < limit_tokens {
        emit_status(&app, "Обработка всего видео за один раз...", 20);
        log::info!("Текст помещается в контекст. Обрабатываем целиком...");
        let user_prompt = format!("НАЗВАНИЕ ВИДЕО: {}\nВХОДНЫЕ ДАННЫЕ (Текст видео):\n{}", video_title, full_text);
        
        let app_clone = app.clone();
        final_result = engine.generate(&sys_final, &user_prompt, 2500, cancel_flag.clone(), move |local_p, msg| {
            let global_p = 20.0 + (local_p as f64 / 100.0 * 70.0);
            emit_status(&app_clone, msg, global_p as u8);
        })?;
    } else {
        emit_status(&app, "Умное разбиение текста...", 20);
        let chunks = smart_chunking_with_overlap(&segments, limit_tokens);
        let total_chunks = chunks.len();
        log::info!("Текст слишком большой. Разбит на {} частей.", total_chunks);
        let mut chunk_summaries = Vec::new();

        for (i, chunk_text) in chunks.iter().enumerate() {
            if cancel_flag.load(Ordering::SeqCst) { return Err("Отменено".to_string()); }
            
            log::info!("-> Обработка части {} из {}...", i + 1, total_chunks);
            
            let base_percent = 20.0 + ((i as f64 / total_chunks as f64) * 60.0);
            let chunk_step = 60.0 / total_chunks as f64;
            
            let user_prompt = format!("НАЗВАНИЕ ВИДЕО: {}\nКУСОК ТРАНСКРИПТА:\n{}", video_title, chunk_text);
            
            let app_clone = app.clone();
            let out = engine.generate(&sys_map, &user_prompt, 1000, cancel_flag.clone(), move |local_p, msg| {
                let global_p = base_percent + (local_p as f64 / 100.0 * chunk_step);
                emit_status(&app_clone, &format!("[Часть {}/{}] {}", i + 1, total_chunks, msg), global_p as u8);
            })?;
            
            let clean_out = out.trim().to_uppercase();
            if clean_out.contains("РЕКЛАМА") {
                log::info!("->[Ревизор] Часть {} распознана как РЕКЛАМА. Удаляем.", i + 1);
            } else if clean_out.contains("НЕТ ВАЖНОЙ ИНФОРМАЦИИ") {
                log::info!("->[Ревизор] Часть {} пустая. Пропускаем.", i + 1);
            } else {
                chunk_summaries.push(out);
            }
        }

        if cancel_flag.load(Ordering::SeqCst) { return Err("Отменено".to_string()); }
        emit_status(&app, "Финальная сборка отчета...", 80);
        log::info!("-> Финальная сборка и объединение результатов...");
        
        let combined = chunk_summaries.join("\n\n=== Следующая часть ===\n\n");
        let user_final = format!("НАЗВАНИЕ ВИДЕО: {}\nВХОДНЫЕ ДАННЫЕ (Черновики):\n{}", video_title, combined);
        
        let app_clone = app.clone();
        final_result = engine.generate(&sys_final, &user_final, 3000, cancel_flag, move |local_p, msg| {
            let global_p = 80.0 + (local_p as f64 / 100.0 * 15.0);
            emit_status(&app_clone, &format!("[Финал] {}", msg), global_p as u8);
        })?;
    }

    let re_think = Regex::new(r"(?is)<think>.*?</think>").unwrap();
    let clean_result = re_think.replace_all(&final_result, "").trim().to_string();

    let elapsed = start_time.elapsed();
    log::info!("✅ Готово! Общее время: {:.1} сек.", elapsed.as_secs_f32());
    emit_status(&app, "Готово!", 100);
    
    Ok(clean_result)
}

/// Саммари через единый шлюз cloud-routers (RouterId "gateway") вместо
/// локальной llama-server. Тот же map/final конвейер, что run_smart_summary,
/// но генерация — cloud_gateway::chat; лимит чанков — консервативные
/// ~24k токенов входа (контекст облачных моделей обычно >=128k, запас на
/// системный промт и ответ). Один запущенный шлюз на все хосты: ensure_started
/// идемпотентен (см. cloud_gateway.rs).
pub async fn run_smart_summary_gateway(
    app: AppHandle,
    gateway_model: String,
    sub_path: String,
    info_path: String,
    include_timestamps: bool,
    sponsor_segments: Vec<(f64, f64)>,
    cancel_flag: Arc<AtomicBool>,
) -> Result<String, String> {
    let start_time = Instant::now();

    emit_status(&app, "Чтение файла субтитров...", 5);
    let prepared = prepare_transcript(&sub_path, &info_path, &sponsor_segments)?;
    let PreparedTranscript { video_title, segments, full_text } = prepared;

    emit_status(&app, "Подключение к единому шлюзу...", 10);
    cloud_gateway::ensure_started(&app).await?;

    const GATEWAY_LIMIT_TOKENS: usize = 24_000;
    let exact_tokens = estimate_tokens(&full_text);
    log::info!(
        "Размер текста: {} токенов. Шлюз: {} (лимит входа ~{} токенов).",
        exact_tokens, gateway_model, GATEWAY_LIMIT_TOKENS
    );

    let mut sys_map = load_prompt("system_map.txt");
    let mut sys_final = load_prompt("system_final.txt");
    let time_instruction = time_instruction_str(include_timestamps);
    sys_map.push_str(time_instruction);
    sys_final.push_str(time_instruction);

    let final_result: String;

    if exact_tokens < GATEWAY_LIMIT_TOKENS {
        emit_status(&app, "Обработка всего видео за один раз (шлюз)...", 20);
        log::info!("Текст помещается в лимит. Обрабатываем целиком через шлюз...");
        let user_prompt = format!("НАЗВАНИЕ ВИДЕО: {}\nВХОДНЫЕ ДАННЫЕ (Текст видео):\n{}", video_title, full_text);
        final_result = cloud_gateway::chat(&app, &gateway_model, &sys_final, &user_prompt, 2500, 0.2).await?;
    } else {
        emit_status(&app, "Умное разбиение текста...", 20);
        let chunks = smart_chunking_with_overlap(&segments, GATEWAY_LIMIT_TOKENS);
        let total_chunks = chunks.len();
        log::info!("Текст слишком большой. Разбит на {} частей.", total_chunks);
        let mut chunk_summaries = Vec::new();

        for (i, chunk_text) in chunks.iter().enumerate() {
            if cancel_flag.load(Ordering::SeqCst) { return Err("Отменено".to_string()); }

            log::info!("-> Обработка части {} из {} (шлюз)...", i + 1, total_chunks);
            let base_percent = 20.0 + ((i as f64 / total_chunks as f64) * 60.0);
            emit_status(&app, &format!("[Часть {}/{}] Генерация через шлюз...", i + 1, total_chunks), base_percent as u8);

            let user_prompt = format!("НАЗВАНИЕ ВИДЕО: {}\nКУСОК ТРАНСКРИПТА:\n{}", video_title, chunk_text);
            let out = cloud_gateway::chat(&app, &gateway_model, &sys_map, &user_prompt, 1000, 0.2).await?;

            let clean_out = out.trim().to_uppercase();
            if clean_out.contains("РЕКЛАМА") {
                log::info!("->[Ревизор] Часть {} распознана как РЕКЛАМА. Удаляем.", i + 1);
            } else if clean_out.contains("НЕТ ВАЖНОЙ ИНФОРМАЦИИ") {
                log::info!("->[Ревизор] Часть {} пустая. Пропускаем.", i + 1);
            } else {
                chunk_summaries.push(out);
            }
        }

        if cancel_flag.load(Ordering::SeqCst) { return Err("Отменено".to_string()); }
        emit_status(&app, "Финальная сборка отчета (шлюз)...", 80);
        log::info!("-> Финальная сборка и объединение результатов...");

        let combined = chunk_summaries.join("\n\n=== Следующая часть ===\n\n");
        let user_final = format!("НАЗВАНИЕ ВИДЕО: {}\nВХОДНЫЕ ДАННЫЕ (Черновики):\n{}", video_title, combined);
        final_result = cloud_gateway::chat(&app, &gateway_model, &sys_final, &user_final, 3000, 0.2).await?;
    }

    let re_think = Regex::new(r"(?is)<think>.*?</think>").unwrap();
    let clean_result = re_think.replace_all(&final_result, "").trim().to_string();

    let elapsed = start_time.elapsed();
    log::info!("✅ Готово (шлюз)! Общее время: {:.1} сек.", elapsed.as_secs_f32());
    emit_status(&app, "Готово!", 100);

    Ok(clean_result)
}

fn smart_chunking_with_overlap(segments: &[SubtitleSegment], limit_tokens: usize) -> Vec<String> {
    let mut chunks: Vec<String> = Vec::new();
    let mut current_chunk_lines: Vec<String> = Vec::new();
    let mut current_tokens: usize = 0;
    let overlap_count = 15;

    for seg in segments {
        let line = format!("[{}] {}\n", seg.get_clean_start(), seg.text);
        let line_tokens = estimate_tokens(&line);

        if current_tokens + line_tokens > limit_tokens && !current_chunk_lines.is_empty() {
            chunks.push(current_chunk_lines.join(""));
            let start_idx = current_chunk_lines.len().saturating_sub(overlap_count);
            current_chunk_lines = current_chunk_lines[start_idx..].to_vec();
            current_tokens = current_chunk_lines.iter()
                .map(|l| estimate_tokens(l))
                .sum();
        }
        current_chunk_lines.push(line);
        current_tokens += line_tokens;
    }

    if !current_chunk_lines.is_empty() {
        chunks.push(current_chunk_lines.join(""));
    }
    chunks
}