use std::env;
use std::fs;
use std::path::Path;
use std::process::Command;

fn main() {
    let target = env::var("TARGET").unwrap_or_default(); 
    println!("cargo:rustc-env=TARGET={}", target);
    
    if target.contains("windows") {
        let bin_dir = Path::new("binaries");
        if !bin_dir.exists() {
            fs::create_dir_all(bin_dir).expect("Не удалось создать папку binaries");
        }

        // Скачивание node.exe (нужен для обхода защит YouTube в yt-dlp)
        let node_exe_name = format!("node-{}.exe", target);
        let node_exe_path = bin_dir.join(node_exe_name);

        if !node_exe_path.exists() {
            println!("cargo:warning=Скачивание node.exe для yt-dlp...");
            
            let status = Command::new("curl")
                .args(&[
                    "-L",
                    "-o",
                    node_exe_path.to_str().unwrap(),
                    "https://nodejs.org/dist/v20.12.2/win-x64/node.exe"
                ])
                .status()
                .expect("Не удалось запустить curl.");

            if !status.success() {
                panic!("Не удалось скачать node.exe.");
            }
        }
    }

    tauri_build::build()
}