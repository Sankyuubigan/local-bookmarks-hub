#![cfg_attr(
    all(not(debug_assertions), target_os = "windows"),
    windows_subsystem = "windows"
)]

use futures_util::StreamExt;
use tauri::Manager;
use tokio::net::TcpListener;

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
                                            // Отправляем событие во фронтенд Tauri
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