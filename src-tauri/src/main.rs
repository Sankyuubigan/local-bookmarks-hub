#![cfg_attr(target_os = "windows", windows_subsystem = "windows")]

mod ai_engine;
mod cloud_gateway;
mod domain;
mod processor;
mod db_file;
mod net_proxy;
mod tabs_triage;
mod thumb_cache;
mod tabs_ai;
mod tasks_store;

use futures_util::{SinkExt, StreamExt};
use tauri::{AppHandle, Emitter, Manager};
use tokio::net::TcpListener;
use tokio_tungstenite::tungstenite::Message;
use std::path::Path;
use std::fs;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;

#[cfg(windows)]
use std::os::windows::process::CommandExt;

pub struct AppState {
    pub cancel_flag: Arc<AtomicBool>,
    pub tabs_cancel_flag: Arc<AtomicBool>,
    /// request_id активного gateway-запроса разметки (реестр отмены плагина):
    /// `stop_tabs_ai` ставит ему cancel, иначе блокирующий chat не прервётся.
    pub tabs_gateway_request_id: std::sync::Mutex<Option<String>>,
}

/// Канал в активное WebSocket-подключение расширения. Позволяет приложению
/// самому попросить свежие кукисы, не дожидаясь, пока service worker проснётся.
static EXTENSION_TX: std::sync::Mutex<Option<tokio::sync::mpsc::UnboundedSender<Message>>> =
    std::sync::Mutex::new(None);

/// Поколение импортов кукисов: request_youtube_cookies ждёт его изменения.
static COOKIE_IMPORT_GEN: AtomicU64 = AtomicU64::new(0);

/// Команду UPDATE_EXTENSION отправляем не больше раза за запуск приложения.
static EXT_RELOAD_SENT: AtomicBool = AtomicBool::new(false);

/// Попросить расширение прислать свежие кукисы YouTube и дождаться записи.
///
/// YouTube ротирует cookie-значения в браузере, поэтому сохранённый jar
/// протухает даже с живым LOGIN_INFO. Перед загрузкой подписок UI вызывает
/// эту команду; если расширение не подключено — быстрый отказ, и плагин
/// работает с тем, что есть.
#[tauri::command]
async fn request_youtube_cookies() -> Result<bool, String> {
    let tx = {
        let guard = EXTENSION_TX
            .lock()
            .map_err(|_| "Состояние подключения расширения повреждено".to_string())?;
        guard.clone().ok_or_else(|| {
            "Расширение LocalBookmarksHub Sender не подключено — открой браузер.".to_string()
        })?
    };
    let before = COOKIE_IMPORT_GEN.load(Ordering::SeqCst);
    tx.send(Message::Text(
        serde_json::json!({ "type": "REQUEST_YOUTUBE_COOKIES" }).to_string(),
    ))
    .map_err(|e| format!("Не удалось отправить запрос расширению: {e}"))?;

    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    while std::time::Instant::now() < deadline {
        if COOKIE_IMPORT_GEN.load(Ordering::SeqCst) != before {
            return Ok(true);
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    Err("Расширение не прислало кукисы за 5 секунд. Нажми «Забрать кукисы YouTube» в расширении.".to_string())
}

/// Если установленное расширение старее файлов, которые приложение копирует в
/// app_data/extension при старте, просим его перезагрузиться: новый service
/// worker сам переподключится и пришлёт актуальные кукисы.
fn maybe_reload_extension(app: &AppHandle, ext_version: &str) {
    if EXT_RELOAD_SENT.load(Ordering::SeqCst) {
        return;
    }
    let expected = app
        .path()
        .app_data_dir()
        .ok()
        .map(|dir| dir.join("extension").join("manifest.json"))
        .and_then(|path| std::fs::read_to_string(path).ok())
        .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
        .and_then(|v| v["version"].as_str().map(str::to_string))
        .unwrap_or_default();
    if expected.is_empty() || ext_version == expected {
        return;
    }
    if EXT_RELOAD_SENT.swap(true, Ordering::SeqCst) {
        return;
    }
    if let Ok(guard) = EXTENSION_TX.lock() {
        if let Some(tx) = guard.as_ref() {
            let payload = serde_json::json!({ "type": "UPDATE_EXTENSION" }).to_string();
            let _ = tx.send(Message::Text(payload));
            log::info!(
                "Расширение {} устарело (ожидается {}): отправлена команда перезагрузки",
                if ext_version.is_empty() { "без версии" } else { ext_version },
                expected
            );
        }
    }
}

fn copy_dir_all(src: impl AsRef<Path>, dst: impl AsRef<Path>) -> std::io::Result<()> {
    fs::create_dir_all(&dst)?;
    for entry in fs::read_dir(src)? {
        let entry = entry?;
        let ty = entry.file_type()?;
        if ty.is_dir() {
            let _ = copy_dir_all(entry.path(), dst.as_ref().join(entry.file_name()));
        } else {
            let _ = fs::copy(entry.path(), dst.as_ref().join(entry.file_name()));
        }
    }
    Ok(())
}

#[tauri::command]
async fn start_processing(
    app: AppHandle,
    state: tauri::State<'_, AppState>,
    model_path: String,
    gateway_model: String,
    engine: String,
    url: String,
    include_timestamps: bool,
    context_size: u32,
    kv_quantization: bool,
) -> Result<String, String> {
    let use_gateway = engine.eq_ignore_ascii_case("gateway");
    if use_gateway {
        if gateway_model.trim().is_empty() {
            return Err("Движок «gateway»: модель шлюза не выбрана. Выберите её в Настройках (↻ обновить список моделей шлюза).".to_string());
        }
        log::info!("Используется единый шлюз cloud-routers, модель: {}", gateway_model);
    } else {
        log::info!("Используемая модель: {}", model_path);
    }

    state.cancel_flag.store(false, Ordering::SeqCst);
    let cancel_flag = state.cancel_flag.clone();

    let sponsor_segments = match processor::fetch_sponsorblock(&url).await {
        Ok(segs) => {
            log::info!("SponsorBlock: найдено {} рекламных интеграций", segs.len());
            segs
        },
        Err(e) => {
            log::warn!("SponsorBlock: запрос не удался ({})", e);
            Vec::new()
        }
    };

    let (sub_path, info_path) = processor::fetch_media_data(&app, &url, cancel_flag.clone()).await?;

    if use_gateway {
        // Шлюз: один генеративный процесс на все хосты (ensure_started внутри
        // chat идемпотентен). Spawn_blocking не нужен: весь путь асинхронен.
        return processor::run_smart_summary_gateway(
            app,
            gateway_model,
            sub_path,
            info_path,
            include_timestamps,
            sponsor_segments,
            cancel_flag,
        )
        .await;
    }

    let result = tokio::task::spawn_blocking(move || {
        processor::run_smart_summary(
            app,
            model_path,
            sub_path,
            info_path,
            include_timestamps,
            0.2,
            context_size,
            kv_quantization,
            sponsor_segments,
            cancel_flag
        )
    })
    .await
    .map_err(|e| e.to_string())??;

    Ok(result)
}

#[tauri::command]
async fn stop_processing(state: tauri::State<'_, AppState>) -> Result<(), String> {
    state.cancel_flag.store(true, Ordering::SeqCst);
    Ok(())
}

// install_engine/get_engine_status удалены при миграции на plugin-llama-engine:
// установкой движка и статусом владеет плагин (команды llama-engine:* + панель
// <llama-engine-panel>). Наша старая обёртка llamacpp_installer.rs мертва.

fn main() {
    plugin_log_collector::early_init("bookmarks.log");
    plugin_log_collector::early_log("INFO", "=== запуск LocalBookmarksHub ===");

    tauri::Builder::default()
        .plugin(plugin_log_collector::init())
        .plugin(plugin_ytdlp_wrapper::init())
        .plugin(plugin_llama_engine::init())
        .plugin(plugin_cloud_routers::init())
        .plugin(plugin_about_updates::init())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(AppState {
            cancel_flag: Arc::new(AtomicBool::new(false)),
            tabs_cancel_flag: Arc::new(AtomicBool::new(false)),
            tabs_gateway_request_id: std::sync::Mutex::new(None),
        })
        .invoke_handler(tauri::generate_handler![
            start_processing,
            stop_processing,
            cloud_gateway::list_gateway_models,
            db_file::read_text_file,
            db_file::write_text_file,
            db_file::get_last_db_path,
            db_file::set_last_db_path,
            db_file::get_ai_settings,
            db_file::set_ai_settings,
            net_proxy::get_proxy_settings,
            net_proxy::set_proxy_settings,
            net_proxy::test_proxy_connection,
            thumb_cache::ensure_thumb,
            request_youtube_cookies,
            tabs_triage::get_tabs_jsonl_path,
            tabs_triage::set_tabs_jsonl_path,
            tabs_triage::load_tabs_jsonl,
            tabs_triage::save_tabs_jsonl,
            tabs_triage::update_tab_entry,
            tabs_triage::delete_tab_entries,
            tabs_triage::import_tabs_jsonl_file,
            tabs_triage::export_tabs_jsonl_copy,
            tabs_triage::mark_tabs_status,
            tabs_ai::analyze_tabs_ai,
            tabs_ai::stop_tabs_ai,
            tasks_store::get_tasks_path,
            tasks_store::set_tasks_path,
            tasks_store::load_tasks,
            tasks_store::upsert_task,
            tasks_store::delete_tasks,
            tasks_store::attach_sources_to_task,
            tasks_store::create_task_with_sources,
            tasks_store::export_tasks_copy,
            tasks_store::import_tasks_file
        ])
        .setup(|app| {
            let app_handle = app.handle().clone();
            net_proxy::init(&app_handle);
            // Бэкфилл кэша картинок: докачать недостающие превью/фавиконы
            // (импортированные до появления кэша) через единый прокси.
            let thumbs_app = app_handle.clone();
            tauri::async_runtime::spawn(async move {
                tabs_triage::backfill_thumbs(thumbs_app).await;
            });
            log::info!("Tauri setup завершён, версия {}", app.package_info().version);

            if let Some(app_data_dir) = app_handle.path().app_data_dir().ok() {
                let dest_ext = app_data_dir.join("extension");

                if let Some(res_dir) = app_handle.path().resource_dir().ok() {
                    let mut src_ext = res_dir.join("_up_").join("extension");
                    if !src_ext.exists() {
                        let candidate = res_dir.join("../extension");
                        if candidate.exists() {
                            src_ext = candidate;
                        }
                    }
                    if !src_ext.exists() { src_ext = res_dir.join("extension"); }
                    if src_ext.exists() { let _ = copy_dir_all(&src_ext, &dest_ext); }
                }
            }

            tauri::async_runtime::spawn(async move {
                let addr = "127.0.0.1:14253";
                // Порт может быть занят при быстром рестарте (TIME_WAIT/старый процесс):
                // не сдаёмся после первой ошибки и не молчим — иначе расширение
                // навсегда получает «Tauri не запущен» при живом приложении.
                let listener = loop {
                    match TcpListener::bind(&addr).await {
                        Ok(listener) => break listener,
                        Err(e) => {
                            log::error!("WebSocket-сервер: bind {} не удался: {}; повтор через 2 с", addr, e);
                            tokio::time::sleep(std::time::Duration::from_secs(2)).await;
                        }
                    }
                };
                log::info!("WebSocket-сервер слушает {}", addr);
                loop {
                    // Одиночная ошибка accept (например, оборванный клиент) не должна
                    // убивать сервер: раньше `while let Ok(..)` выходил из цикла навсегда.
                    let (stream, _) = match listener.accept().await {
                        Ok(pair) => pair,
                        Err(e) => {
                            log::warn!("WebSocket-сервер: accept error: {}; продолжаю", e);
                            tokio::time::sleep(std::time::Duration::from_millis(200)).await;
                            continue;
                        }
                    };
                    {
                        let app_handle_clone = app_handle.clone();
                        tauri::async_runtime::spawn(async move {
                            if let Ok(mut ws_stream) = tokio_tungstenite::accept_async(stream).await {
                                // Держим канал в это подключение: приложение может
                                // само попросить свежие кукисы (request_youtube_cookies).
                                let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<Message>();
                                if let Ok(mut guard) = EXTENSION_TX.lock() {
                                    *guard = Some(tx.clone());
                                }
                                loop {
                                    tokio::select! {
                                        incoming = ws_stream.next() => {
                                            let msg = match incoming {
                                                Some(Ok(m)) => m,
                                                _ => break,
                                            };
                                            if !msg.is_text() {
                                                continue;
                                            }
                                            let text = msg.to_text().unwrap_or("").to_string();
                                            if let Ok(parsed) = serde_json::from_str::<serde_json::Value>(&text) {
                                                if parsed["type"] == "youtube_playlist" {
                                                    let app_handle_playlist = app_handle_clone.clone();
                                                    let text_clone = text.clone();
                                                    tauri::async_runtime::spawn(async move {
                                                        handle_playlist_export(app_handle_playlist, text_clone).await;
                                                    });
                                                    continue;
                                                }
                                                if parsed["type"] == "youtube_cookies" {
                                                    // Наше расширение прислало Netscape-кукисы
                                                    // (chrome.cookies, браузер может быть открыт).
                                                    // Пишем в штатный ytdlp_cookies.txt плагина.
                                                    let cookies = parsed["cookies"]
                                                        .as_str()
                                                        .unwrap_or("")
                                                        .to_string();
                                                    let ext_version = parsed["version"]
                                                        .as_str()
                                                        .unwrap_or("")
                                                        .to_string();
                                                    let app_handle_cookies = app_handle_clone.clone();
                                                    tauri::async_runtime::spawn(async move {
                                                        match plugin_ytdlp_wrapper::browser_cookies::save_netscape_content(
                                                            &app_handle_cookies,
                                                            &cookies,
                                                        ) {
                                                            Ok((count, has_login)) => {
                                                                log::info!(
                                                                    "Кукисы из расширения: {} шт. (LOGIN_INFO: {})",
                                                                    count,
                                                                    has_login
                                                                );
                                                                let _ = app_handle_cookies.emit(
                                                                    "ytdlp-cookies-imported",
                                                                    serde_json::json!({
                                                                        "count": count,
                                                                        "login_info": has_login
                                                                    }),
                                                                );
                                                                COOKIE_IMPORT_GEN.fetch_add(1, Ordering::SeqCst);
                                                                maybe_reload_extension(
                                                                    &app_handle_cookies,
                                                                    &ext_version,
                                                                );
                                                            }
                                                            Err(e) => {
                                                                log::error!(
                                                                    "Кукисы из расширения не сохранены: {}",
                                                                    e
                                                                );
                                                            }
                                                        }
                                                    });
                                                    continue;
                                                }
                                                if parsed["type"] == "tab_triage_batch_start" {
                                                    let ext_ver = parsed["version"].as_str().unwrap_or("");
                                                    maybe_reload_extension(&app_handle_clone, ext_ver);
                                                    let _ = app_handle_clone.emit("tab-triage-batch-start", parsed.clone());
                                                    continue;
                                                }
                                                if parsed["type"] == "tab_triage_item" {
                                                    let app_handle_tab = app_handle_clone.clone();
                                                    let item_val = parsed["item"].clone();
                                                    tauri::async_runtime::spawn(async move {
                                                        tabs_triage::ingest_tab_from_extension(app_handle_tab, item_val).await;
                                                    });
                                                    continue;
                                                }
                                                if parsed["type"] == "tab_triage_batch_end" {
                                                    let _ = app_handle_clone.emit("tab-triage-batch-done", parsed.clone());
                                                    continue;
                                                }
                                            }
                                            if let Err(e) = app_handle_clone.emit("new-bookmark", text) {
                                                log::error!("Не удалось отправить закладку в UI: {}", e);
                                            }
                                        }
                                        outgoing = rx.recv() => {
                                            match outgoing {
                                                Some(out) => {
                                                    if ws_stream.send(out).await.is_err() {
                                                        break;
                                                    }
                                                }
                                                None => break,
                                            }
                                        }
                                    }
                                }
                                if let Ok(mut guard) = EXTENSION_TX.lock() {
                                    let still_current = guard
                                        .as_ref()
                                        .map(|current| current.same_channel(&tx))
                                        .unwrap_or(false);
                                    if still_current {
                                        *guard = None;
                                    }
                                }
                            }
                        });
                    }
                }
            });

            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

async fn handle_playlist_export(app_handle: AppHandle, json_text: String) {
    let parsed: serde_json::Value = match serde_json::from_str(&json_text) {
        Ok(v) => v,
        Err(e) => {
            log::error!("Плейлист: невалидный JSON от расширения: {}", e);
            return;
        }
    };
    let url = parsed["url"].as_str().unwrap_or("");
    let cookies = parsed["cookies"].as_str().unwrap_or("");
    let mut title = parsed["title"].as_str().unwrap_or("Плейлист YouTube").to_string();

    let temp_dir = std::env::temp_dir();
    let cookie_path = temp_dir.join("yt_cookies.txt");
    if let Err(e) = std::fs::write(&cookie_path, cookies) {
        log::error!("Плейлист: не удалось записать cookies во временный файл: {}", e);
        return;
    }

    if let Err(e) = app_handle.emit("playlist-start", &title) {
        log::error!("Плейлист: не удалось отправить старт в UI: {}", e);
    }

    let yt_dlp_path = find_yt_dlp_sidecar();
    let mut cmd = Command::new(&yt_dlp_path);
    cmd.args(["--dump-json", "--flat-playlist", "--cookies", cookie_path.to_str().unwrap_or(""), url]);
    cmd.stdout(Stdio::piped());
    cmd.stderr(Stdio::piped());
    #[cfg(windows)]
    cmd.creation_flags(0x08000000);

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            log::error!("Плейлист: не удалось запустить yt-dlp ({}): {}", yt_dlp_path.display(), e);
            let _ = std::fs::remove_file(&cookie_path);
            return;
        }
    };
    let stdout = match child.stdout.take() {
        Some(s) => s,
        None => {
            log::error!("Плейлист: у yt-dlp отсутствует stdout");
            let _ = std::fs::remove_file(&cookie_path);
            return;
        }
    };

    use std::io::{BufRead, BufReader};
    let mut reader = BufReader::new(stdout);

    let mut videos = Vec::new();
    let mut count = 0;

    // Байты декодируются через from_utf8_lossy: stdout yt-dlp на Windows в
    // cp1251, и строгий UTF-8-разбор рвал цикл, закрывая pipe (EINVAL у
    // yt-dlp). Прерываемся только на реальной I/O-ошибке.
    let mut raw: Vec<u8> = Vec::new();
    loop {
        raw.clear();
        let n = match reader.read_until(b'\n', &mut raw) {
            Ok(n) => n,
            Err(e) => {
                log::error!("Плейлист: ошибка чтения stdout yt-dlp: {}", e);
                break;
            }
        };
        if n == 0 {
            break;
        }
        let line = String::from_utf8_lossy(&raw);
        let line = line.trim_end_matches(['\r', '\n']);
        if line.trim().is_empty() {
            continue;
        }
        if let Ok(video_data) = serde_json::from_str::<serde_json::Value>(line) {
            if count == 0 {
                if let Some(real_title) = video_data.get("playlist_title").and_then(|t| t.as_str()) {
                    if !real_title.is_empty() && real_title != "NA" {
                        title = real_title.to_string();
                        if let Err(e) = app_handle.emit("playlist-start", &title) {
                            log::error!("Плейлист: не удалось отправить заголовок в UI: {}", e);
                        }
                    }
                }
            }
            let id = video_data["id"].as_str().unwrap_or("");
            let v_title = video_data["title"].as_str().unwrap_or("Без названия");
            let channel = video_data["uploader"].as_str().unwrap_or("");

            if !id.is_empty() {
                let timestamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis();
                let bookmark = serde_json::json!({
                    "id": format!("bm_{}_{}", timestamp, id),
                    "type": "youtube",
                    "url": format!("https://www.youtube.com/watch?v={}", id),
                    "title": v_title,
                    "channel": channel,
                    "uploadDate": null,
                    "watched": false
                });
                videos.push(bookmark);
                count += 1;
                if let Err(e) = app_handle.emit("playlist-progress", count) {
                    log::error!("Плейлист: не удалось отправить прогресс в UI: {}", e);
                }
            }
        }
    }

    let _ = child.wait();
    log::info!("Плейлист '{}': обработано {} видео", title, count);
    let payload = serde_json::json!({ "title": title, "videos": videos });
    let _ = std::fs::remove_file(cookie_path);
    if let Err(e) = app_handle.emit("new-playlist", payload.to_string()) {
        log::error!("Плейлист: не удалось отправить результат в UI: {}", e);
    }
}

fn find_yt_dlp_sidecar() -> std::path::PathBuf {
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

    for p in &paths {
        if p.exists() {
            return p.clone();
        }
    }

    std::path::PathBuf::from("yt-dlp")
}
