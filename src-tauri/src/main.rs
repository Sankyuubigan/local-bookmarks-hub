#![cfg_attr(
    all(not(debug_assertions), target_os = "windows"),
    windows_subsystem = "windows"
)]

use futures_util::StreamExt;
use tauri::Manager;
use tokio::net::TcpListener;
use tauri::api::process::{Command, CommandEvent};

fn main() {
    tauri::Builder::default()
        .setup(|app| {
            let app_handle = app.handle();
            
            tauri::async_runtime::spawn(async move {
                let addr = "127.0.0.1:14253";
                if let Ok(listener) = TcpListener::bind(&addr).await {
                    println!("WebSocket Server listening on {}", addr);
                    while let Ok((stream, _)) = listener.accept().await {
                        let app_handle_clone = app_handle.clone();
                        tauri::async_runtime::spawn(async move {
                            if let Ok(mut ws_stream) = tokio_tungstenite::accept_async(stream).await {
                                while let Some(msg) = ws_stream.next().await {
                                    if let Ok(msg) = msg {
                                        if msg.is_text() {
                                            let text = msg.to_text().unwrap();
                                            
                                            // Проверяем, не плейлист ли это
                                            if let Ok(parsed) = serde_json::from_str::<serde_json::Value>(text) {
                                                if parsed["type"] == "youtube_playlist" {
                                                    let app_handle_playlist = app_handle_clone.clone();
                                                    let text_clone = text.to_string();
                                                    
                                                    tauri::async_runtime::spawn(async move {
                                                        handle_playlist_export(app_handle_playlist, text_clone).await;
                                                    });
                                                    continue;
                                                }
                                            }
                                            
                                            // Если обычная закладка
                                            app_handle_clone.emit_all("new-bookmark", text).unwrap();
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

async fn handle_playlist_export(app_handle: tauri::AppHandle, json_text: String) {
    let parsed: serde_json::Value = serde_json::from_str(&json_text).unwrap();
    let url = parsed["url"].as_str().unwrap_or("");
    let cookies = parsed["cookies"].as_str().unwrap_or("");
    let mut title = parsed["title"].as_str().unwrap_or("Плейлист YouTube").to_string();

    // Сохраняем куки во временный файл системы
    let temp_dir = std::env::temp_dir();
    let cookie_path = temp_dir.join("yt_cookies.txt");
    let _ = std::fs::write(&cookie_path, cookies);

    // Уведомляем UI о начале с предварительным названием
    app_handle.emit_all("playlist-start", &title).unwrap();

    // Запускаем yt-dlp через Sidecar
    let (mut rx, _child) = Command::new_sidecar("yt-dlp")
        .expect("Не удалось найти yt-dlp. Запустите update_ytdlp.bat!")
        .args(["--dump-json", "--flat-playlist", "--cookies", cookie_path.to_str().unwrap(), url])
        .spawn()
        .expect("Не удалось запустить yt-dlp");

    let mut videos = Vec::new();
    let mut count = 0;

    // Читаем вывод yt-dlp построчно
    while let Some(event) = rx.recv().await {
        if let CommandEvent::Stdout(line) = event {
            if let Ok(video_data) = serde_json::from_str::<serde_json::Value>(&line) {
                
                // Пытаемся получить реальное название плейлиста из данных первого видео
                if count == 0 {
                    if let Some(real_title) = video_data.get("playlist_title").and_then(|t| t.as_str()) {
                        if !real_title.is_empty() && real_title != "NA" {
                            title = real_title.to_string();
                            // Обновляем заголовок в UI (чтобы сменить "Плейлисты - YouTube" на реальное имя)
                            app_handle.emit_all("playlist-start", &title).unwrap();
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
                    
                    // Отправляем прогресс (число обработанных видео)
                    app_handle.emit_all("playlist-progress", count).unwrap();
                }
            }
        }
    }

    let payload = serde_json::json!({
        "title": title,
        "videos": videos
    });
    
    // Удаляем временный файл
    let _ = std::fs::remove_file(cookie_path);

    app_handle.emit_all("new-playlist", payload.to_string()).unwrap();
}