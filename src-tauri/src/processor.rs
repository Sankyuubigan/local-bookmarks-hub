use crate::domain::{load_subtitles, load_chapters, load_video_title, parse_time_to_secs, SubtitleSegment};
use crate::llm::LlamaEngine;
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
    
    format!("РћРЁРР‘РљРђ: Р¤Р°Р№Р» РїСЂРѕРјРїС‚Р° {} РЅРµ РЅР°Р№РґРµРЅ РІ РїР°РїРєРµ prompts!", filename)
}

pub async fn fetch_sponsorblock(url: &str) -> Result<Vec<(f64, f64)>, String> {
    let re = Regex::new(r"(?:v=|youtu\.be/|embed/|shorts/)([a-zA-Z0-9_-]{11})").unwrap();
    let video_id = match re.captures(url) {
        Some(cap) => cap[1].to_string(),
        None => return Err("РќРµ СѓРґР°Р»РѕСЃСЊ РЅР°Р№С‚Рё ID РІРёРґРµРѕ РІ СЃСЃС‹Р»РєРµ".to_string()),
    };

    let api_url = format!(
        "https://sponsor.ajay.app/api/skipSegments?videoID={}&categories=[\"sponsor\",\"selfpromo\",\"interaction\"]",
        video_id
    );

    let resp = reqwest::get(&api_url).await.map_err(|e| e.to_string())?;
    
    if resp.status() == reqwest::StatusCode::NOT_FOUND {
        return Ok(Vec::new()); 
    }
    
    if !resp.status().is_success() {
        return Err(format!("РљРѕРґ РѕС‚РІРµС‚Р°: {}", resp.status()));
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
        log::info!("вњ… РЎСѓР±С‚РёС‚СЂС‹ Рё РјРµС‚Р°РґР°РЅРЅС‹Рµ РЅР°Р№РґРµРЅС‹ РІ РєСЌС€e. РџСЂРѕРїСѓСЃРєР°РµРј СЃРєР°С‡РёРІР°РЅРёРµ.");
        return Ok((sub.clone(), info.clone()));
    }

    let yt_dlp_path = find_yt_dlp();
    let node_path = find_portable_node();
    
    let js_runtime_arg = format!("node:{}", node_path.to_string_lossy());
    
    emit_status(app, "РџРѕР»СѓС‡РµРЅРёРµ РґР°РЅРЅС‹С… (yt-dlp)...", 2);
    log::info!("РСЃРїРѕР»СЊР·СѓРµРј JS РґРІРёР¶РѕРє: {}", js_runtime_arg);
    log::info!("Р Р°Р±РѕС‡Р°СЏ РїР°РїРєР°: {}", temp_dir.to_string_lossy());
    log::info!("РЎРєР°С‡РёРІР°РЅРёРµ РЅРµРґРѕСЃС‚Р°СЋС‰РёС… СЃСѓР±С‚РёС‚СЂРѕРІ РёР»Рё РјРµС‚Р°РґР°РЅРЅС‹С…...");
    
    // РЈР±СЂР°Р»Рё РїСЂРѕР±Р»РµРјРЅС‹Рµ С„Р»Р°РіРё, РѕСЃС‚Р°РІРёР»Рё С‚РѕР»СЊРєРѕ Р±Р°Р·РѕРІС‹Рµ Рё Р·Р°РґРµСЂР¶РєСѓ
    let args = vec![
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

    let cmd_str = format!("\"{}\" {}", yt_dlp_path.to_string_lossy(), args.join(" "));
    log::info!("рџљЂ Р—Р°РїСѓСЃРє yt-dlp. РљРѕРјР°РЅРґР°:\n{}", cmd_str);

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

    let mut child = cmd.spawn().map_err(|e| format!("РћС€РёР±РєР° Р·Р°РїСѓСЃРєР° yt-dlp: {}", e))?;

    let output = loop {
        if cancel_flag.load(Ordering::SeqCst) {
            let _ = child.kill().await;
            return Err("РЎРєР°С‡РёРІР°РЅРёРµ РїСЂРµСЂРІР°РЅРѕ РїРѕР»СЊР·РѕРІР°С‚РµР»РµРј".to_string());
        }
        
        if let Ok(Some(_)) = child.try_wait() {
            break child.wait_with_output().await.map_err(|e| format!("РћС€РёР±РєР° РѕР¶РёРґР°РЅРёСЏ yt-dlp: {}", e))?;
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
        log::info!("вњ… Р”Р°РЅРЅС‹Рµ СѓСЃРїРµС€РЅРѕ СЃРєР°С‡Р°РЅС‹ Рё СЃРѕС…СЂР°РЅРµРЅС‹ РІ РєСЌС€.");
        return Ok((sub_path, info_result));
    }

    // РћР±СЂР°Р±РѕС‚РєР° Р±Р»РѕРєРёСЂРѕРІРєРё РїРѕ IP РѕС‚ YouTube
    if stderr_str.contains("HTTP Error 429") {
        return Err("YouTube РІСЂРµРјРµРЅРЅРѕ Р·Р°Р±Р»РѕРєРёСЂРѕРІР°Р» РІР°С€ IP-Р°РґСЂРµСЃ Р·Р° С‡Р°СЃС‚С‹Рµ Р·Р°РїСЂРѕСЃС‹ (РћС€РёР±РєР° 429).\nРџРѕР¶Р°Р»СѓР№СЃС‚Р°, РІРєР»СЋС‡РёС‚Рµ VPN РёР»Рё РїРѕРґРѕР¶РґРёС‚Рµ РїР°СЂСѓ С‡Р°СЃРѕРІ.".to_string());
    }

    Err(format!("РЎСѓР±С‚РёС‚СЂС‹ РЅРµ РЅР°Р№РґРµРЅС‹ РїРѕСЃР»Рµ СЃРєР°С‡РёРІР°РЅРёСЏ.\nР’РѕР·РјРѕР¶РЅРѕ, Сѓ РІРёРґРµРѕ РЅРµС‚ СЃСѓР±С‚РёС‚СЂРѕРІ.\nР”РµС‚Р°Р»Рё РѕС€РёР±РєРё yt-dlp:\n{}", stderr_str.trim()))
}

fn is_ad_chapter(title: &str) -> bool {
    let lower = title.to_lowercase();
    lower.contains("СЂРµРєР»Р°Рј") || lower.contains("СЃРїРѕРЅСЃРѕСЂ") || lower.contains("РёРЅС‚РµРіСЂР°С†Рё") || 
    lower.contains("boosty") || lower.contains("РїР°С‚СЂРµРѕРЅ") || lower.contains("patreon") ||
    lower.contains("РїРѕРґРїРёС€") || lower.contains("С‚РµР»РµРіСЂР°Рј")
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

    emit_status(&app, "Р§С‚РµРЅРёРµ С„Р°Р№Р»Р° СЃСѓР±С‚РёС‚СЂРѕРІ...", 5);
    let raw_segments = load_subtitles(&sub_path)?;
    if raw_segments.is_empty() {
        return Err("РЎСѓР±С‚РёС‚СЂС‹ РїСѓСЃС‚С‹ РёР»Рё РЅРµ РЅР°Р№РґРµРЅС‹.".to_string());
    }

    let chapters = load_chapters(&info_path);
    let video_title = load_video_title(&info_path);
    if !chapters.is_empty() {
        log::info!("вњ… Р—Р°РіСЂСѓР¶РµРЅРѕ {} РіР»Р°РІ Р°РІС‚РѕСЂР°.", chapters.len());
    }
    log::info!("РќР°Р·РІР°РЅРёРµ РІРёРґРµРѕ: {}", video_title);
    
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
            for (start, end) in &sponsor_segments {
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
        return Err("РџРѕСЃР»Рµ С„РёР»СЊС‚СЂР°С†РёРё СЂРµРєР»Р°РјС‹ РЅРµ РѕСЃС‚Р°Р»РѕСЃСЊ СЃСѓР±С‚РёС‚СЂРѕРІ РґР»СЏ Р°РЅР°Р»РёР·Р°.".to_string());
    }

    if ads_skipped > 0 {
        log::info!("рџ—‘пёЏ РЈРґР°Р»РµРЅРѕ {} СЃРµРіРјРµРЅС‚РѕРІ СЃ СЂРµРєР»Р°РјРѕР№ (SponsorBlock + Р“Р»Р°РІС‹)!", ads_skipped);
    }
    log::info!("Рљ РѕР±СЂР°Р±РѕС‚РєРµ РіРѕС‚РѕРІРѕ {} СЃРµРіРјРµРЅС‚РѕРІ СЃСѓР±С‚РёС‚СЂРѕРІ.", segments.len());

    let mut full_text = String::new();
    for s in &segments {
        full_text.push_str(&format!("[{}] {}\n", s.get_clean_start(), s.text));
    }

    emit_status(&app, "Р—Р°РіСЂСѓР·РєР° РјРѕРґРµР»Рё РІ VRAM...", 10);
    let engine = LlamaEngine::new(&model_path, context_size, kv_quantization)?;

    if cancel_flag.load(Ordering::SeqCst) { return Err("РћС‚РјРµРЅРµРЅРѕ".to_string()); }

    let exact_tokens = engine.count_tokens(&full_text)?;
    let limit_tokens = (context_size as f64 * 0.85) as usize; 
    
    log::info!("Р Р°Р·РјРµСЂ С‚РµРєСЃС‚Р°: {} С‚РѕРєРµРЅРѕРІ. РљРѕРЅС‚РµРєСЃС‚: {} (KV Quant: {}).", exact_tokens, context_size, kv_quantization);

    let mut sys_map = load_prompt("system_map.txt");
    let mut sys_final = load_prompt("system_final.txt");

    let time_instruction = if include_timestamps {
        "\nРћР±СЏР·Р°С‚РµР»СЊРЅРѕ СЃРѕС…СЂР°РЅСЏР№ С‚Р°Р№РјРєРѕРґС‹ [РњРњ:РЎРЎ] РґР»СЏ РєР°Р¶РґРѕР№ РЅРѕРІРѕСЃС‚Рё/С‚РµРјС‹."
    } else {
        "\nР’РђР–РќРћ: РџРёС€Рё С‚РµРєСЃС‚ Р±РµР· С‚Р°Р№РјРєРѕРґРѕРІ. РЎС‚СЂРѕРіРѕ Р·Р°РїСЂРµС‰РµРЅРѕ РїРёСЃР°С‚СЊ РІ РєРѕРЅС†Рµ РїСЂРёРјРµС‡Р°РЅРёСЏ РІСЂРѕРґРµ 'С‚Р°Р№РјРєРѕРґС‹ РЅРµ СѓРєР°Р·Р°РЅС‹'."
    };

    sys_map.push_str(time_instruction);
    sys_final.push_str(time_instruction);

    let final_result: String;

    if exact_tokens < limit_tokens {
        emit_status(&app, "РћР±СЂР°Р±РѕС‚РєР° РІСЃРµРіРѕ РІРёРґРµРѕ Р·Р° РѕРґРёРЅ СЂР°Р·...", 20);
        log::info!("РўРµРєСЃС‚ РїРѕРјРµС‰Р°РµС‚СЃСЏ РІ РєРѕРЅС‚РµРєСЃС‚. РћР±СЂР°Р±Р°С‚С‹РІР°РµРј С†РµР»РёРєРѕРј...");
        let user_prompt = format!("РќРђР—Р’РђРќРР• Р’РР”Р•Рћ: {}\nР’РҐРћР”РќР«Р• Р”РђРќРќР«Р• (РўРµРєСЃС‚ РІРёРґРµРѕ):\n{}", video_title, full_text);
        
        let app_clone = app.clone();
        final_result = engine.generate(&sys_final, &user_prompt, 2500, temperature, cancel_flag.clone(), move |local_p, msg| {
            let global_p = 20.0 + (local_p as f64 / 100.0 * 70.0);
            emit_status(&app_clone, msg, global_p as u8);
        })?;
    } else {
        emit_status(&app, "РЈРјРЅРѕРµ СЂР°Р·Р±РёРµРЅРёРµ С‚РµРєСЃС‚Р°...", 20);
        let chunks = smart_chunking_with_overlap(&engine, &segments, limit_tokens);
        let total_chunks = chunks.len();
        log::info!("РўРµРєСЃС‚ СЃР»РёС€РєРѕРј Р±РѕР»СЊС€РѕР№. Р Р°Р·Р±РёС‚ РЅР° {} С‡Р°СЃС‚РµР№.", total_chunks);
        let mut chunk_summaries = Vec::new();

        for (i, chunk_text) in chunks.iter().enumerate() {
            if cancel_flag.load(Ordering::SeqCst) { return Err("РћС‚РјРµРЅРµРЅРѕ".to_string()); }
            
            log::info!("-> РћР±СЂР°Р±РѕС‚РєР° С‡Р°СЃС‚Рё {} РёР· {}...", i + 1, total_chunks);
            
            let base_percent = 20.0 + ((i as f64 / total_chunks as f64) * 60.0);
            let chunk_step = 60.0 / total_chunks as f64;
            
            let user_prompt = format!("РќРђР—Р’РђРќРР• Р’РР”Р•Рћ: {}\nРљРЈРЎРћРљ РўР РђРќРЎРљР РРџРўРђ:\n{}", video_title, chunk_text);
            
            let app_clone = app.clone();
            let out = engine.generate(&sys_map, &user_prompt, 1000, temperature, cancel_flag.clone(), move |local_p, msg| {
                let global_p = base_percent + (local_p as f64 / 100.0 * chunk_step);
                emit_status(&app_clone, &format!("[Р§Р°СЃС‚СЊ {}/{}] {}", i + 1, total_chunks, msg), global_p as u8);
            })?;
            
            let clean_out = out.trim().to_uppercase();
            if clean_out.contains("Р Р•РљР›РђРњРђ") {
                log::info!("->[Р РµРІРёР·РѕСЂ] Р§Р°СЃС‚СЊ {} СЂР°СЃРїРѕР·РЅР°РЅР° РєР°Рє Р Р•РљР›РђРњРђ. РЈРґР°Р»СЏРµРј.", i + 1);
            } else if clean_out.contains("РќР•Рў Р’РђР–РќРћР™ РРќР¤РћР РњРђР¦РР") {
                log::info!("->[Р РµРІРёР·РѕСЂ] Р§Р°СЃС‚СЊ {} РїСѓСЃС‚Р°СЏ. РџСЂРѕРїСѓСЃРєР°РµРј.", i + 1);
            } else {
                chunk_summaries.push(out);
            }
        }

        if cancel_flag.load(Ordering::SeqCst) { return Err("РћС‚РјРµРЅРµРЅРѕ".to_string()); }
        emit_status(&app, "Р¤РёРЅР°Р»СЊРЅР°СЏ СЃР±РѕСЂРєР° РѕС‚С‡РµС‚Р°...", 80);
        log::info!("-> Р¤РёРЅР°Р»СЊРЅР°СЏ СЃР±РѕСЂРєР° Рё РѕР±СЉРµРґРёРЅРµРЅРёРµ СЂРµР·СѓР»СЊС‚Р°С‚РѕРІ...");
        
        let combined = chunk_summaries.join("\n\n=== РЎР»РµРґСѓСЋС‰Р°СЏ С‡Р°СЃС‚СЊ ===\n\n");
        let user_final = format!("РќРђР—Р’РђРќРР• Р’РР”Р•Рћ: {}\nР’РҐРћР”РќР«Р• Р”РђРќРќР«Р• (Р§РµСЂРЅРѕРІРёРєРё):\n{}", video_title, combined);
        
        let app_clone = app.clone();
        final_result = engine.generate(&sys_final, &user_final, 3000, temperature, cancel_flag, move |local_p, msg| {
            let global_p = 80.0 + (local_p as f64 / 100.0 * 15.0);
            emit_status(&app_clone, &format!("[Р¤РёРЅР°Р»] {}", msg), global_p as u8);
        })?;
    }

    let re_think = Regex::new(r"(?is)<think>.*?</think>").unwrap();
    let clean_result = re_think.replace_all(&final_result, "").trim().to_string();

    let elapsed = start_time.elapsed();
    log::info!("вњ… Р“РѕС‚РѕРІРѕ! РћР±С‰РµРµ РІСЂРµРјСЏ: {:.1} СЃРµРє.", elapsed.as_secs_f32());
    emit_status(&app, "Р“РѕС‚РѕРІРѕ!", 100);
    
    Ok(clean_result)
}

fn smart_chunking_with_overlap(engine: &LlamaEngine, segments: &[SubtitleSegment], limit_tokens: usize) -> Vec<String> {
    let mut chunks: Vec<String> = Vec::new();
    let mut current_chunk_lines: Vec<String> = Vec::new();
    let mut current_tokens: usize = 0;
    let overlap_count = 15;

    for seg in segments {
        let line = format!("[{}] {}\n", seg.get_clean_start(), seg.text);
        let line_tokens = engine.count_tokens(&line).unwrap_or_else(|_| line.chars().count() / 2);

        if current_tokens + line_tokens > limit_tokens && !current_chunk_lines.is_empty() {
            chunks.push(current_chunk_lines.join(""));
            let start_idx = current_chunk_lines.len().saturating_sub(overlap_count);
            current_chunk_lines = current_chunk_lines[start_idx..].to_vec();
            current_tokens = current_chunk_lines.iter()
                .map(|l| engine.count_tokens(l.as_str()).unwrap_or_else(|_| l.chars().count() / 2))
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