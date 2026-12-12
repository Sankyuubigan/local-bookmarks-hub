#![allow(deprecated)]

use std::io::Read;
use std::net::TcpListener;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use crate::llamacpp_installer;

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

const HEALTH_TIMEOUT: Duration = Duration::from_secs(120);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
const READ_TIMEOUT: Duration = Duration::from_secs(120);
const DEFAULT_STOP_WORDS: &[&str] = &[
    "<|im_end|>", "<end_of_turn>", "</s>", "<|eot_id|>", "<turn>", "<|eot|>", "User:",
    "System:", "<eos>", "<|endoftext|>", "<|im_start|>", "<turn|>",
];

pub struct LlamaEngine {
    child: Mutex<Option<Child>>,
    base_url: String,
    api_key: String,
    n_ctx: u32,
}

fn find_free_port() -> u16 {
    // bind to ephemeral port, grab it, drop the listener
    TcpListener::bind("127.0.0.1:0")
        .ok()
        .and_then(|l| l.local_addr().ok())
        .map(|a| a.port())
        .unwrap_or(18500)
}

fn gen_api_key() -> String {
    let seed = (Instant::now().elapsed().as_nanos() ^ (std::process::id() as u128)) as u64;
    let mut s = seed;
    let mut out = String::with_capacity(32);
    for _ in 0..32 {
        s ^= s << 13;
        s ^= s >> 7;
        s ^= s << 17;
        let nib = (s & 0xf) as u8;
        out.push(std::char::from_digit(nib as u32, 16).unwrap_or('0'));
    }
    out
}

impl LlamaEngine {
    pub fn new(model_path: &str, n_ctx: u32, kv_quant: bool) -> Result<Self, String> {
        let server_exe = llamacpp_installer::resolve_server_exe()?;

        let port = find_free_port();
        let api_key = gen_api_key();

        let mut cmd = Command::new(&server_exe);
        cmd.arg("-m").arg(model_path)
            .arg("--host").arg("127.0.0.1")
            .arg("--port").arg(port.to_string())
            .arg("--api-key").arg(&api_key)
            .arg("--ctx-size").arg(n_ctx.to_string())
            .arg("-t").arg(((std::thread::available_parallelism().map(|n| n.get()).unwrap_or(8) / 2).max(4)).to_string())
            .arg("--flash-attn").arg("on")
            .arg("--no-webui")
            .arg("--log-file").arg(server_exe.parent().unwrap_or(std::path::Path::new(".")).join("llama_server.log"));

        // GPU offload for known GPU families, CPU otherwise (mirrors llama_cpp_engine.md)
        let variant = llamacpp_installer::resolve_variant(None);
        let gpu_layers = if llamacpp_installer::variant_is_gpu(&variant) { 999 } else { 0 };
        cmd.arg("-ngl").arg(gpu_layers.to_string());

        if kv_quant {
            cmd.arg("--cache-type-k").arg("q8_0").arg("--cache-type-v").arg("q8_0");
        }

        #[cfg(target_os = "windows")]
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        #[cfg(target_os = "windows")]
        cmd.creation_flags(CREATE_NO_WINDOW);

        cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());

        let mut child = cmd.spawn().map_err(|e| format!("Не удалось запустить llama-server.exe: {}", e))?;

        // Pipe server stderr to capture CUDA/ggml errors
        if let Some(mut stderr) = child.stderr.take() {
            std::thread::spawn(move || {
                let mut buf = String::new();
                let _ = stderr.read_to_string(&mut buf);
                if !buf.trim().is_empty() {
                    log::info!("[llama-server] {}", buf.trim());
                }
            });
        }

        let base_url = format!("http://127.0.0.1:{}", port);
        let client = reqwest::blocking::Client::builder()
            .connect_timeout(CONNECT_TIMEOUT)
            .timeout(READ_TIMEOUT)
            .build()
            .map_err(|e| e.to_string())?;

        // Wait for /health
        let started = Instant::now();
        loop {
            if let Some(status) = child.try_wait().map_err(|e| e.to_string())? {
                let tail = read_log_tail(server_exe.parent().unwrap_or(std::path::Path::new(".")));
                return Err(format!(
                    "llama-server завершился с кодом {} при старте.\n{}",
                    status, tail
                ));
            }
            if started.elapsed() > HEALTH_TIMEOUT {
                let _ = child.kill();
                return Err(format!(
                    "Таймаут ожидания готовности llama-server ({} c).\n{}",
                    HEALTH_TIMEOUT.as_secs(),
                    read_log_tail(server_exe.parent().unwrap_or(std::path::Path::new(".")))
                ));
            }
            match client.get(&format!("{}/health", base_url)).send() {
                Ok(resp) if resp.status().is_success() => break,
                _ => std::thread::sleep(Duration::from_millis(500)),
            }
        }

        Ok(Self {
            child: Mutex::new(Some(child)),
            base_url,
            api_key,
            n_ctx,
        })
    }

    pub fn count_tokens(&self, text: &str) -> Result<usize, String> {
        let client = reqwest::blocking::Client::new();
        let resp = client
            .post(format!("{}/tokenize", self.base_url))
            .bearer_auth(&self.api_key)
            .json(&json!({"content": text, "add_special": true, "parse_special": true}))
            .send()
            .map_err(|e| format!("Ошибка токенизации: {}", e))?;
        if !resp.status().is_success() {
            return Err(format!("Ошибка токенизации (HTTP {}).", resp.status()));
        }
        let v: Value = resp.json().map_err(|e| e.to_string())?;
        let tokens = v.get("tokens").and_then(|t| t.as_array()).map(|a| a.len()).unwrap_or(0);
        Ok(tokens)
    }

    pub fn generate<F>(
        &self,
        system_prompt: &str,
        user_prompt: &str,
        max_tokens: usize,
        _temperature: f32,
        cancel_flag: Arc<AtomicBool>,
        mut progress_cb: F,
    ) -> Result<String, String>
    where
        F: FnMut(f32, &str),
    {
        let client = reqwest::blocking::Client::new();
        let body = json!({
            "messages": [
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": user_prompt}
            ],
            "n_predict": max_tokens,
            "stream": true,
            "temperature": _temperature.max(0.01),
            "stop": DEFAULT_STOP_WORDS,
            "cache_prompt": true,
            "seed": -1
        });

        progress_cb(5.0, "Ожидание первого токена...");

        let resp = client
            .post(format!("{}/v1/chat/completions", self.base_url))
            .bearer_auth(&self.api_key)
            .json(&body)
            .send()
            .map_err(|e| format!("Ошибка запроса к llama-server: {}", e))?;

        if !resp.status().is_success() {
            return Err(format!("Ошибка генерации (HTTP {}).", resp.status()));
        }

        let mut result_text = String::new();
        let mut generated = 0usize;
        let mut first_token = true;

        // Read full SSE body and parse "data: {json}" lines
        let bytes = resp.bytes().map_err(|e| format!("Ошибка чтения ответа: {}", e))?;
        let full = String::from_utf8_lossy(&bytes);
        for raw_line in full.split('\n') {
            if cancel_flag.load(Ordering::SeqCst) {
                return Err("Прервано пользователем".to_string());
            }
            let line = raw_line.trim_start_matches('\r').trim();
            if !line.starts_with("data:") {
                continue;
            }
            let data = line.trim_start_matches("data:").trim();
            if data == "[DONE]" {
                break;
            }
            let v: Value = match serde_json::from_str::<Value>(data) {
                Ok(v) => v,
                Err(_) => continue,
            };
            if let Some(err) = v.get("error") {
                return Err(format!("Ошибка движка: {}", err));
            }
            let delta = v
                .pointer("/choices/0/delta/content")
                .and_then(|c| c.as_str())
                .unwrap_or("");
            if !delta.is_empty() {
                result_text.push_str(delta);
                generated += 1;
                if first_token {
                    first_token = false;
                    progress_cb(50.0, "Генерация ответа...");
                } else {
                    let p = 50.0 + ((generated as f32 / max_tokens as f32) * 50.0).min(50.0);
                    progress_cb(p, "Написание ответа...");
                }
            }
            if v.pointer("/choices/0/finish_reason").is_some() {
                break;
            }
        }

        // Post-process: strip artifacts (mirrors previous native behaviour)
        let mut clean = result_text.clone();
        for w in DEFAULT_STOP_WORDS {
            if let Some(pos) = clean.find(w) {
                clean.truncate(pos);
            }
        }
        while let Some(start) = clean.find("<think>") {
            if let Some(rel_end) = clean[start..].find("</think>") {
                clean.replace_range(start..start + rel_end + "</think>".len(), "");
            } else {
                clean.truncate(start);
                break;
            }
        }
        if clean.ends_with(">>><") {
            clean = clean.trim_end_matches(">>><").to_string();
        }
        while clean.ends_with('=') || clean.ends_with('\n') {
            let trimmed = clean.trim_end_matches('=').trim_end().to_string();
            if trimmed.len() == clean.len() {
                break;
            }
            clean = trimmed;
        }

        progress_cb(100.0, &format!("Ответ готов ({} токенов)", generated));
        Ok(clean.trim().to_string())
    }
}

fn read_log_tail(server_dir: &std::path::Path) -> String {
    let p = server_dir.join("llama_server.log");
    match std::fs::read_to_string(&p) {
        Ok(s) => {
            let mut lines: Vec<&str> = s.lines().rev().take(15).collect();
            lines.reverse();
            format!("--- llama_server.log ---\n{}", lines.join("\n"))
        }
        Err(_) => String::new(),
    }
}

impl Drop for LlamaEngine {
    fn drop(&mut self) {
        if let Some(mut child) = self.child.lock().ok().and_then(|mut g| g.take()) {
            let pid = child.id();
            let _ = child.kill();
            let _ = child.wait();
            // Kill the whole tree on Windows so no zombie llama-server stays in VRAM
            #[cfg(target_os = "windows")]
            {
                let _ = Command::new("taskkill")
                    .args(["/f", "/pid", &pid.to_string(), "/t"])
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .status();
            }
        }
    }
}
