# AGENTS.md — LocalBookmarksHub

## Обязательное правило: читай глобальную документацию первым делом

Перед любой работой в этом проекте (сборка, правка кода, дебаг, рефакторинг) **ОБЯЗАТЕЛЬНО**
прочитай глобальную документацию по пути:

```
D:\Projects\docusaurus-starter\docs\Sega Mega Note\Моя картотека\software\настройки\global_ai_docs
```

Читать в первую очередь:
- `desktop_rust_tauri/rules.md` — базовые правила Rust + Tauri (скрипты сборки, запрет нативной
  линковки llama.cpp, SSOT профиля, честные ошибки, маршрутизация логов, запуск сборки без зависания).
- `desktop_rust_tauri/llama_cpp_engine.md` — как правильно подключать движок LLM (только внешний
  `llama-server.exe` через HTTP, НЕ нативная линковка `llama-cpp-sys-2`/`llama-cpp-2`).
- `core/rules.md` — универсальные правила (чистота рабочей папки,
  поиск корня бага, папка `tasks/` для крупных задач, архитектурная чистота).

**Ключевые запреты, нарушение которых = критическая ошибка:**
1. Нельзя линковать `llama.cpp`/`llama-cpp-2`/`llama-cpp-sys-2` нативно в main-бинарь. Инференс —
   только через отдельный процесс `llama-server.exe` по HTTP (localhost, random port + api-key).
2. Нельзя делать `cargo tauri build` / сборку `.exe` установщика внутри `build.bat`. `build.bat` —
   только dev-сборка. Инсталлер — в `generate_installer.bat`, релиз — в `release.bat`.
3. Нельзя молчать об ошибках (core §2.2).
4. Сборку/запуск через opencode запускать только через `Start-Process` с редиректом в `test/`
   (rules.md §9), иначе tool-call зависнет на живом GUI-процессе.
