use futures_util::StreamExt;
use std::fs::File;
use std::io::Write;
use tauri::{AppHandle, Manager};

#[tauri::command]
pub async fn download_model(app: AppHandle, url: String, dest_path: String) -> Result<(), String> {
    let res = reqwest::get(&url).await.map_err(|e| e.to_string())?;
    
    if !res.status().is_success() {
        return Err(format!("Ошибка скачивания: HTTP {}", res.status()));
    }

    let total_size = res.content_length().unwrap_or(0);
    let mut file = File::create(&dest_path).map_err(|e| format!("Не удалось создать файл: {}", e))?;
    
    let mut downloaded: u64 = 0;
    let mut stream = res.bytes_stream();

    while let Some(chunk) = stream.next().await {
        if let Ok(chunk) = chunk {
            file.write_all(&chunk).map_err(|e| format!("Ошибка записи: {}", e))?;
            downloaded += chunk.len() as u64;
            
            if total_size > 0 {
                let progress = (downloaded as f64 / total_size as f64) * 100.0;
                let _ = app.emit_all("download-progress", progress);
            }
        } else {
            return Err("Ошибка при чтении потока данных".to_string());
        }
    }
    
    Ok(())
}