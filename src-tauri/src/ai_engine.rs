//! Единая точка локальной генерации хоста поверх ядра `llama-engine-core`
//! (плагин-фасад `plugin-llama-engine`, эталон — King Orch `api/translate.rs`).
//!
//! Движок — ОТДЕЛЬНЫЙ процесс `llama-server.exe` внутри ядра плагина (HTTP
//! localhost, random-порт + api-key); приложение llama.cpp нативно НЕ линкует.
//! Старые самописные `llm.rs`/`llamacpp_installer.rs` удалены при миграции
//! на плагин (12.12.26).

use std::path::Path;
use std::sync::atomic::AtomicBool;
use std::sync::Arc;

use llama_engine_core::engine::{LlamaEngine, LlmMessage, ModelParams, CHARS_PER_TOKEN};
use tauri::AppHandle;

/// Приблизительный подсчёт токенов эвристикой ядра (~2 символа/токен).
/// Точный токенизатор плагина живёт только внутри запущенного llama-server
/// (команды `/tokenize`), а для seam-лимита саммари консервативной оценки
/// с запасом 0.85 достаточно.
pub fn estimate_tokens(text: &str) -> usize {
    text.chars().count() / CHARS_PER_TOKEN.max(1)
}

/// Локальная обёртка: поднимает движок один раз на задачу (саммари/triage) и
/// держит его до конца задачи; Drop ядра убивает процесс дерева.
pub struct LocalEngine {
    engine: LlamaEngine,
    pub params: ModelParams,
}

impl LocalEngine {
    /// Запуск движка с моделью хоста. Параметры сэмплинга — из конфига плагина
    /// (`get_model_params`): их правит панель `<llama-models-panel>`.
    /// temperature вызывающего переопределяет плагинную (как раньше в llm.rs:
    /// `_temperature.max(0.01)`).
    pub fn new(
        app: &AppHandle,
        model_path: &str,
        context_size: u32,
        kv_quantization: bool,
        temperature: f32,
    ) -> Result<Self, String> {
        if model_path.trim().is_empty() || !Path::new(model_path).exists() {
            return Err(format!(
                "Локальная модель не выбрана или файл не найден: {model_path}. \
                 Выберите модель в Настройках (панель llama-engine) или переключитесь на шлюз."
            ));
        }
        let engine_dir = plugin_llama_engine::get_engine_dir(app);
        let mut params =
            plugin_llama_engine::commands::get_model_params(app.clone(), model_path.to_string());
        if temperature > 0.0 {
            params.temperature = temperature.max(0.01);
        }
        let engine = LlamaEngine::new(
            &engine_dir,
            model_path,
            context_size.max(4096),
            kv_quantization,
            kv_quantization,
            0,
            |msg| log::info!("[llama-engine] {}", msg),
            |delta| {
                if !delta.is_empty() {
                    // stream_cb ядра получает дельты; хосту без чата они не нужны,
                    // но лог спамить не будем — только контрольные точки ниже.
                }
            },
        )?;
        Ok(Self { engine, params })
    }

    /// Одноразовая генерация system+user → чистый текст ответа.
    /// `disable_reasoning=true`: саммари и разметка вкладок — не чат, думатель
    /// не нужен (в processor текст дополнительно чистится от <think> regex'ом).
    pub fn generate<F>(
        &self,
        system_prompt: &str,
        user_prompt: &str,
        max_tokens: usize,
        cancel_flag: Arc<AtomicBool>,
        mut progress_cb: F,
    ) -> Result<String, String>
    where
        F: FnMut(f32, &str),
    {
        let messages = vec![
            LlmMessage {
                role: "system".into(),
                content: system_prompt.to_string(),
                ..Default::default()
            },
            LlmMessage {
                role: "user".into(),
                content: user_prompt.to_string(),
                ..Default::default()
            },
        ];
        let result = self.engine.generate_chat(
            &messages,
            max_tokens,
            &self.params,
            "text",
            true,
            cancel_flag,
            "host-generate",
            None,
            |p, msg| progress_cb(p, msg),
            |msg| log::info!("[llama-engine] {}", msg),
        )?;
        // Страховка от артефактов формата (как старый llm.rs): думатель мог
        // прийти отдельным полем/в тексте у reasoning-моделей.
        let mut clean = result.text.clone();
        while let Some(start) = clean.find("<think>") {
            if let Some(rel_end) = clean[start..].find("</think>") {
                clean.replace_range(start..start + rel_end + "</think>".len(), "");
            } else {
                clean.truncate(start);
                break;
            }
        }
        Ok(clean.trim().to_string())
    }
}
