//! Файловый доступ к базе закладок: команды хоста на `std::fs`.
//!
//! Формат на диске — единственный источник правды (SSOT, core §2.1), поэтому
//! чтение и запись сосредоточены здесь, а фронт только вызывает команды.
//! Плагин `tauri-plugin-fs` в v2 не используется: его `fs:default` разрешает
//! запись только в каталоги приложения, а БД живёт по произвольному пути,
//! выбранному пользователем.

use std::path::Path;

#[tauri::command]
pub fn read_text_file(path: String) -> Result<String, String> {
    let p = Path::new(&path);
    std::fs::read_to_string(p).map_err(|e| {
        log::error!("Не удалось прочитать '{}': {}", path, e);
        format!("Не удалось прочитать '{}': {}", path, e)
    })
}

#[tauri::command]
pub fn write_text_file(path: String, contents: String) -> Result<(), String> {
    let p = Path::new(&path);
    if let Some(parent) = p.parent() {
        std::fs::create_dir_all(parent).map_err(|e| {
            log::error!("Не удалось создать каталог '{}': {}", parent.display(), e);
            format!("Не удалось создать каталог '{}': {}", parent.display(), e)
        })?;
    }
    std::fs::write(p, contents).map_err(|e| {
        log::error!("Не удалось записать '{}': {}", path, e);
        format!("Не удалось записать '{}': {}", path, e)
    })
}
