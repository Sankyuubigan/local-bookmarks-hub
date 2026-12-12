//! Хостовая обёртка над `plugin-cloud-routers` (наш нативный шлюз, RouterId "gateway").
//!
//! ТОЛЬКО ОДИН запущенный шлюз на все хосты: плагин владеет процессом
//! (`APPDATA/cloud-routers/gateway/server.json`, порт 20131, reconcile на старте).
//! `ensure_started` идемпотентен — если гейтвей уже поднят King Orch или прошлой
//! сессией этого приложения, второй хост его переиспользует, а не плодит второй.
//! «Два пульта — один гейтвей»: хосты только клиенты, процессом владеет плагин.

use serde_json::json;
use tauri::AppHandle;

const ROUTER: &str = "gateway";

/// Убедиться, что единый шлюз запущен (переиспользовать живой процесс, если есть).
pub async fn ensure_started(app: &AppHandle) -> Result<(), String> {
    let status = plugin_cloud_routers::commands::ensure_started(app.clone(), ROUTER.to_string())
        .await
        .map_err(|e| format!("Не удалось запустить единый шлюз cloud-routers: {e}"))?;
    if !status.running {
        return Err(format!(
            "Шлюз cloud-routers не запустился ({}). Открой панель в Настройках и нажми «Установить».",
            status.message
        ));
    }
    Ok(())
}

/// Список моделей для выпадающего списка хоста: имена комбо шлюза в порядке
/// `get_combos` плагина (сначала пользовательские связки, затем per-provider
/// `provider/model`). В список идёт именно `name` комбо — то, что принимает
/// поле `model` запроса шлюза; `models[]` — участники связки (для per-provider
/// там голый id без префикса провайдера), подставлять их вместо имени нельзя:
/// пользовательская связка теряла своё имя, а per-provider комбо получали
/// невалидный id. Эталон — King Orch `renderCloudRouterOptions`.
/// Сервер для списка не поднимается: плагин читает конфиг с диска.
pub async fn list_models(app: &AppHandle) -> Result<Vec<String>, String> {
    let combos = plugin_cloud_routers::commands::get_combos(app.clone(), ROUTER.to_string())
        .await
        .map_err(|e| format!("Не удалось получить список моделей шлюза: {e}"))?;
    let mut out: Vec<String> = Vec::new();
    for c in &combos {
        if !c.is_llm() {
            continue;
        }
        if !c.name.is_empty() && !out.contains(&c.name) {
            out.push(c.name.clone());
        }
    }
    Ok(out)
}

/// Одна генерация через единый шлюз — content-only вариант для машинных
/// JSON-задач: плагин не примешивает reasoning к контенту, пустой `length`
/// приходит Err с маркером `[cloud_length_no_content]`, отмена — по
/// `cancel_flag` (реестр плагина по `request_id`, поллинг в стриме).
/// `reasoning_effort` пробрасывается провайдеру как есть; `None` — поля в
/// запросе нет (поддержка effort различается у провайдеров).
#[allow(clippy::too_many_arguments)]
pub async fn chat_cancellable(
    app: &AppHandle,
    model: &str,
    system_prompt: &str,
    user_prompt: &str,
    max_tokens: u32,
    temperature: f32,
    reasoning_effort: Option<serde_json::Value>,
    request_id: &str,
    verb: &str,
) -> Result<String, String> {
    if model.trim().is_empty() {
        return Err("Модель шлюза не выбрана. Выберите её в Настройках.".to_string());
    }
    ensure_started(app).await?;
    let messages = vec![
        plugin_cloud_routers::router::ChatMessage {
            role: "system".to_string(),
            content: json!(system_prompt),
            tool_calls: None,
            tool_call_id: None,
        },
        plugin_cloud_routers::router::ChatMessage {
            role: "user".to_string(),
            content: json!(user_prompt),
            tool_calls: None,
            tool_call_id: None,
        },
    ];
    plugin_cloud_routers::commands::chat_completion_content(
        app.clone(),
        ROUTER.to_string(),
        model.to_string(),
        messages,
        Some(max_tokens),
        Some(temperature),
        reasoning_effort,
        Some(request_id.to_string()),
    )
    .await
    .map_err(|e| format!("{verb}: {e}"))
}

/// Отменить активный content-only запрос шлюза по id (см. `chat_cancellable`).
pub async fn cancel_chat(app: &AppHandle, request_id: &str) -> Result<(), String> {
    let _ = app;
    plugin_cloud_routers::commands::cancel_chat_completion(request_id.to_string())
}

/// Одна генерация через единый шлюз. Плагин сам гарантирует старт процесса
/// (lazy start в chat_completion) — но вызываем ensure_started явно, чтобы
/// ошибка «шлюз не установлен» была честной и на русском до первой генерации.
pub async fn chat(
    app: &AppHandle,
    model: &str,
    system_prompt: &str,
    user_prompt: &str,
    max_tokens: u32,
    temperature: f32,
) -> Result<String, String> {
    if model.trim().is_empty() {
        return Err("Модель шлюза не выбрана. Выберите её в Настройках или в модалке AI.".to_string());
    }
    ensure_started(app).await?;
    let messages = vec![
        plugin_cloud_routers::router::ChatMessage {
            role: "system".to_string(),
            content: json!(system_prompt),
            tool_calls: None,
            tool_call_id: None,
        },
        plugin_cloud_routers::router::ChatMessage {
            role: "user".to_string(),
            content: json!(user_prompt),
            tool_calls: None,
            tool_call_id: None,
        },
    ];
    plugin_cloud_routers::commands::chat_completion(
        app.clone(),
        ROUTER.to_string(),
        model.to_string(),
        messages,
        Some(max_tokens),
        Some(temperature),
        Some("bookmarks-host".to_string()),
    )
    .await
}

/// Tauri-команда для UI: список моделей единого шлюза (для выпадающего списка).
#[tauri::command]
pub async fn list_gateway_models(app: AppHandle) -> Result<Vec<String>, String> {
    list_models(&app).await
}
