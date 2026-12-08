#![cfg_attr(target_os = "windows", windows_subsystem = "windows")]

mod domain;
mod llm;
mod processor;
mod downloader;
mod llamacpp_installer;
mod db_file;

use futures_util::StreamExt;
use tauri::{AppHandle, Emitter, Manager};
use tokio::net::TcpListener;
use std::path::Path;
use std::fs;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

#[cfg(windows)]
use std::os::windows::process::CommandExt;

pub struct AppState {
    pub cancel_flag: Arc<AtomicBool>,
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
    url: String,
    include_timestamps: bool,
    context_size: u32,
    kv_quantization: bool,
) -> Result<String, String> {
    log::info!("Используемая модель: {}", model_path);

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

#[tauri::command]
async fn install_engine(variant: Option<String>) -> Result<String, String> {
    llamacpp_installer::install(variant)
}

#[tauri::command]
async fn get_engine_status() -> Result<serde_json::Value, String> {
    Ok(llamacpp_installer::engine_status())
}

fn main() {
    plugin_log_collector::early_init("bookmarks.log");
    plugin_log_collector::early_log("INFO", "=== запуск LocalBookmarksHub ===");

    tauri::Builder::default()
        .plugin(plugin_log_collector::init())
        .plugin(plugin_ytdlp_wrapper::init())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(AppState {
            cancel_flag: Arc::new(AtomicBool::new(false)),
        })
        .invoke_handler(tauri::generate_handler![
            start_processing,
            stop_processing,
            downloader::download_model,
            install_engine,
            get_engine_status,
            db_file::read_text_file,
            db_file::write_text_file,
            db_file::get_last_db_path,
            db_file::set_last_db_path
        ])
        .setup(|app| {
            let app_handle = app.handle().clone();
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
                if let Ok(listener) = TcpListener::bind(&addr).await {
                    while let Ok((stream, _)) = listener.accept().await {
                        let app_handle_clone = app_handle.clone();
                        tauri::async_runtime::spawn(async move {
                            if let Ok(mut ws_stream) = tokio_tungstenite::accept_async(stream).await {
                                while let Some(msg) = ws_stream.next().await {
                                    if let Ok(msg) = msg {
                                        if msg.is_text() {
                                            let text = msg.to_text().unwrap();
                                            if let Ok(parsed) = serde_json::from_str::<serde_json::Value>(text) {
                                                if parsed["type"] == "youtube_playlist" {
                                                    let app_handle_playlist = app_handle_clone.clone();
                                                    let text_clone = text.to_string();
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
                                            }
                                            if let Err(e) = app_handle_clone.emit("new-bookmark", text) {
                                                log::error!("Не удалось отправить закладку в UI: {}", e);
                                            }
                                        }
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
