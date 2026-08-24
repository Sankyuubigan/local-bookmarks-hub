#![allow(deprecated)]

use std::io::{Cursor, Read, Write};
use std::path::{Path, PathBuf};
use std::process::Command;

use serde_json::{json, Value};

const LLAMA_CPP_API: &str = "https://api.github.com/repos/ggml-org/llama.cpp/releases/latest";

fn now_iso() -> String {
    format!("{:?}", std::time::SystemTime::now())
}

/// Engine directory = <exe_dir>/llamacpp (core rules.md: current_exe().parent(), NOT app.executable_dir())
pub fn default_dir() -> PathBuf {
    std::env::current_exe()
        .ok()
        .map(|mut p| {
            p.pop();
            p.join("llamacpp")
        })
        .unwrap_or_else(|| PathBuf::from("llamacpp"))
}

fn is_known_variant(v: &str) -> bool {
    matches!(v, "cpu" | "cuda-12.4" | "cuda-13.3" | "vulkan" | "hip-radeon" | "auto")
}

/// Best-effort auto-select: NVIDIA present -> CUDA 12.4, otherwise CPU.
pub fn select_variant() -> String {
    match detect_cuda_gen() {
        Some(_) => "cuda-12.4".to_string(),
        None => "cpu".to_string(),
    }
}

pub fn resolve_variant(pref: Option<String>) -> String {
    match pref.as_deref().unwrap_or("auto") {
        "auto" => select_variant(),
        v if is_known_variant(v) => v.to_string(),
        _ => select_variant(),
    }
}

pub fn variant_is_gpu(variant: &str) -> bool {
    variant.starts_with("cuda") || variant.starts_with("vulkan") || variant.starts_with("hip")
}

fn detect_cuda_gen() -> Option<u8> {
    let out = Command::new("nvidia-smi")
        .args(["--query-gpu=driver_version", "--format=csv,noheader"])
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let s = String::from_utf8_lossy(&out.stdout);
    let line = s.lines().next()?.trim();
    let major: u8 = line.split('.').next()?.parse().ok()?;
    if major >= 1 {
        Some(major)
    } else {
        None
    }
}

pub fn variant_dir(engine_dir: &Path, variant: &str) -> PathBuf {
    engine_dir.join("backends").join(variant)
}

/// Find llama-server.exe, erroring honestly if not installed (core rules §2.2).
pub fn resolve_server_exe() -> Result<PathBuf, String> {
    let engine_dir = default_dir();
    let variant = resolve_variant(None);
    let cand = variant_dir(&engine_dir, &variant).join("llama-server.exe");
    if cand.exists() {
        return Ok(cand);
    }
    let legacy = engine_dir.join("llama-server.exe");
    if legacy.exists() {
        return Ok(legacy);
    }
    Err(format!(
        "Движок llama.cpp не найден. Установите его через команду install_engine (вариант: {}), либо поместите llama-server.exe в {:?}.",
        variant,
        variant_dir(&engine_dir, &variant)
    ))
}

pub fn engine_status() -> Value {
    let engine_dir = default_dir();
    let variant = resolve_variant(None);
    let server = variant_dir(&engine_dir, &variant).join("llama-server.exe");
    json!({
        "installed": server.exists(),
        "variant": variant,
        "path": server.to_string_lossy()
    })
}

/// Download + install llama-server.exe for the given variant (or auto).
pub fn install(variant_pref: Option<String>) -> Result<String, String> {
    let variant = resolve_variant(variant_pref);
    let engine_dir = default_dir();
    let vdir = variant_dir(&engine_dir, &variant);
    std::fs::create_dir_all(&vdir).map_err(|e| e.to_string())?;

    let client = reqwest::blocking::Client::builder()
        .user_agent("local-bookmarks-hub")
        .build()
        .map_err(|e| e.to_string())?;

    let rel: Value = client
        .get(LLAMA_CPP_API)
        .header("Accept", "application/vnd.github+json")
        .send()
        .map_err(|e| format!("Ошибка запроса релиза llama.cpp: {}", e))?
        .json()
        .map_err(|e| e.to_string())?;

    let tag = rel
        .get("tag_name")
        .and_then(|t| t.as_str())
        .ok_or("Не удалось получить тег релиза llama.cpp")?;
    let assets = rel
        .get("assets")
        .and_then(|a| a.as_array())
        .ok_or("В релизе llama.cpp нет ассетов")?;

    let bin_name = format!("llama-{}-bin-win-{}-x64.zip", tag, variant);
    let bin_asset = assets
        .iter()
        .find(|a| a.get("name").and_then(|n| n.as_str()) == Some(bin_name.as_str()))
        .ok_or_else(|| format!("Ассет {} не найден в релизе {}", bin_name, tag))?;

    download_and_extract(&client, bin_asset, &vdir)?;

    if variant.starts_with("cuda") {
        let cudart_name = format!("cudart-llama-bin-win-{}-x64.zip", variant);
        if let Some(ca) = assets
            .iter()
            .find(|a| a.get("name").and_then(|n| n.as_str()) == Some(cudart_name.as_str()))
        {
            download_and_extract(&client, ca, &vdir)?;
        }
    }

    let meta = json!({
        "tag": tag,
        "variant": variant,
        "installed_at": now_iso()
    });
    std::fs::write(
        vdir.join("engine_meta.json"),
        serde_json::to_string_pretty(&meta).unwrap_or_default(),
    )
    .map_err(|e| e.to_string())?;

    let server = vdir.join("llama-server.exe");
    if server.exists() {
        Ok(format!("Движок {} установлен в {:?}", variant, vdir))
    } else {
        Err("llama-server.exe не найден после распаковки".to_string())
    }
}

fn download_and_extract(
    client: &reqwest::blocking::Client,
    asset: &Value,
    dest: &Path,
) -> Result<(), String> {
    let url = asset
        .get("browser_download_url")
        .and_then(|u| u.as_str())
        .ok_or("У ассета нет URL для скачивания")?;
    let name = asset.get("name").and_then(|n| n.as_str()).unwrap_or("asset.zip");
    let digest = asset.get("digest").and_then(|d| d.as_str());

    let bytes = client
        .get(url)
        .send()
        .map_err(|e| format!("Ошибка скачивания {}: {}", name, e))?
        .bytes()
        .map_err(|e| format!("Ошибка чтения {}: {}", name, e))?;

    if let Some(d) = digest {
        verify_sha256(&bytes, d)?;
    }

    unzip(&bytes, dest).map_err(|e| format!("Ошибка распаковки {}: {}", name, e))?;
    Ok(())
}

fn verify_sha256(data: &[u8], digest: &str) -> Result<(), String> {
    let hex = digest
        .strip_prefix("sha256=")
        .or_else(|| digest.strip_prefix("sha256:"))
        .unwrap_or(digest)
        .trim();
    if hex.is_empty() {
        return Ok(());
    }
    use sha2::{Digest, Sha256};
    let mut hasher = Sha256::new();
    hasher.update(data);
    let actual = hex_encode(&hasher.finalize());
    if actual.eq_ignore_ascii_case(hex) {
        Ok(())
    } else {
        Err(format!(
            "Контрольная сумма SHA-256 не совпала (ожидалось {}, получено {})",
            hex, actual
        ))
    }
}

fn hex_encode(bytes: &[u8]) -> String {
    let mut s = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        s.push_str(&format!("{:02x}", b));
    }
    s
}

fn unzip(data: &[u8], dest: &Path) -> std::io::Result<()> {
    let reader = Cursor::new(data);
    let mut archive = zip::ZipArchive::new(reader)?;
    for i in 0..archive.len() {
        let mut file = archive.by_index(i)?;
        let outpath = match file.enclosed_name() {
            Some(p) => dest.join(p),
            None => continue,
        };
        // Path-traversal guard
        if !outpath.starts_with(dest) {
            continue;
        }
        if file.is_dir() {
            std::fs::create_dir_all(&outpath)?;
        } else {
            if let Some(parent) = outpath.parent() {
                std::fs::create_dir_all(parent)?;
            }
            let mut outfile = std::fs::File::create(&outpath)?;
            let mut buf = [0u8; 8192];
            loop {
                let n = file.read(&mut buf)?;
                if n == 0 {
                    break;
                }
                outfile.write_all(&buf[..n])?;
            }
        }
    }
    Ok(())
}
