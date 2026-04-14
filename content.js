/**
 * Content Script для YouTube Chrome Extension (Manifest V3)
 * Задача: Fallback-получение названия видео через DOM при правом клике
 * 
 * Логика:
 * 1. Перехватывает правый клик на документе
 * 2. Находит карточку видео через closest()
 * 3. Скрапит название и канал
 * 4. Отправляет данные в background.js
 * 5. Очищает данные при клике не по видео
 */

// ============================================================================
// СИСТЕМА ЛОГИРОВАНИЯ (systemLog)
// ============================================================================

/**
 * Функция логирования для контентного скрипта
 * Сохраняет логи в chrome.storage.local с ограничением 300 записей
 * @param {string} level - Уровень лога: 'info', 'warn', 'error', 'success', 'debug'
 * @param {string} msg - Сообщение для логирования
 * @param {object} [data] - Дополнительные данные для DEBUG логов
 */
function systemLog(level, msg, data = null) {
    // DEBUG логи также выводим в console для удобства отладки
    if (level === 'debug' && data) {
        console.debug('[ContentScript DEBUG]', msg, data);
    }

    // Используем синхронную обертку для chrome.storage
    chrome.storage.local.get({ app_logs: [] }).then((data) => {
        let logs = data.app_logs || [];
        
        const logEntry = {
            time: new Date().toLocaleTimeString('ru-RU'),
            source: 'ContentScript',
            level: level,
            msg: msg,
            data: data // Добавляем дополнительные данные в лог
        };
        
        logs.push(logEntry);
        
        // Ограничиваем массив до 300 элементов
        if (logs.length > 300) {
            logs = logs.slice(-300);
        }
        
        return chrome.storage.local.set({ app_logs: logs });
    }).catch((err) => {
        // Если storage недоступен, выводим в console
        console.error('[ContentScript Log Error]', err.message);
    });
}

// ============================================================================
// ПОИСК КАРТОЧКИ ВИДЕО (DOM Traversal)
// ============================================================================

/**
 * Селекторы для поиска карточек видео на YouTube
 * Поддерживаются различные типы рендереров:
 * - ytd-rich-item-renderer: основная карточка в ленте (главная страница)
 * - ytd-video-renderer: стандартная карточка видео
 * - ytd-compact-video-renderer: компактная карточка (поиск,sidebar)
 * - ytd-grid-video-renderer: карточка в сетке каналов
 * - ytd-rich-slim-video-renderer: тонкая карточка (推荐)
 */
const VIDEO_SELECTORS = [
    'ytd-rich-item-renderer',
    'ytd-video-renderer', 
    'ytd-compact-video-renderer',
    'ytd-grid-video-renderer',
    'ytd-rich-slim-video-renderer'
].join(', ');

/**
 * Селекторы для поиска названия видео
 * Приоритет от более специфичных к менее
 */
const TITLE_SELECTORS = [
    '#video-title',
    'h3 a', 
    'a.yt-simple-endpoint',
    '.ytp-title-link',
    'a.slimTile'
].join(', ');

/**
 * Селекторы для поиска канала/автора
 * Несколько вариантов для разных типов карточек
 */
const CHANNEL_SELECTORS = [
    'ytd-channel-name a',           // Основной селектор канала
    'ytd-channel-name yt-formatted-string',  // Форматированная строка
    '#channel-name a',              // Альтернатива
    '.ytd-channel-name a',           // Класс канала
    '[aria-label*="-channel"]'      // ARIA атрибут
].join(', ');

// ============================================================================
// ОСНОВНАЯ ЛОГИКА ОБРАБОТКИ КЛИКА
// ============================================================================

/**
 * Обработчик правого клика
 * Перехватывает событие на фазе погружения (capture phase)
 * @param {MouseEvent} e - Событие контекстного меню
 */
function handleContextMenu(e) {
    systemLog('debug', 'Перехвачен contextmenu', {
        target: e.target?.tagName,
        x: e.clientX,
        y: e.clientY
    });

    // Предотвращаем стандартное поведение, если клик по видео
    // Но не блокируем полностью, чтобы контекстное меню работало для других элементов
    
    try {
        // Ищем ближайшего родителя-карточку видео
        const videoCard = e.target.closest(VIDEO_SELECTORS);
        
        systemLog('debug', 'Поиск карточки видео', {
            found: !!videoCard,
            selectors: VIDEO_SELECTORS
        });
        
        if (videoCard) {
            // Клик произошел по карточке видео - извлекаем данные
            systemLog('info', 'Обнаружен клик по карточке видео');
            extractAndSendVideoData(videoCard);
        } else {
            // Клик произошел НЕ по видео - очищаем данные
            systemLog('info', 'Клик вне карточки видео - очистка контекста');
            clearContextData();
        }
    } catch (err) {
        // Логируем ошибку и отправляем сигнал очистки
        systemLog('error', `Ошибка в handleContextMenu: ${err.message}`, {
            stack: err.stack,
            target: e.target?.tagName
        });
        clearContextData();
    }
}

/**
 * Извлекает название и канал из карточки видео и отправляет в background
 * @param {Element} videoCard - DOM-элемент карточки видео
 */
function extractAndSendVideoData(videoCard) {
    systemLog('debug', 'Начало извлечения данных из карточки видео');
    
    try {
        // Логируем структуру карточки для отладки
        systemLog('debug', 'Структура карточки видео', {
            tagName: videoCard.tagName,
            className: videoCard.className?.substring(0, 50),
            id: videoCard.id?.substring(0, 30)
        });

        // Ищем элемент с названием видео
        const titleEl = videoCard.querySelector(TITLE_SELECTORS);
        
        systemLog('debug', 'Поиск элемента названия', {
            selectors: TITLE_SELECTORS,
            found: !!titleEl
        });
        
        if (!titleEl) {
            systemLog('warn', 'Элемент названия видео не найден в карточке', {
                availableTags: Array.from(videoCard.querySelectorAll('*')).slice(0, 10).map(el => el.tagName)
            });
            clearContextData();
            return;
        }
        
        // Извлекаем название
        const title = titleEl.innerText?.trim() || titleEl.textContent?.trim() || '';
        
        systemLog('debug', 'Извлечено название видео', {
            titleLength: title.length,
            titlePreview: title.substring(0, 30)
        });
        
        if (!title) {
            systemLog('warn', 'Название видео пустое', {
                innerText: titleEl.innerText,
                textContent: titleEl.textContent,
                href: titleEl.href
            });
            clearContextData();
            return;
        }
        
        // Ищем элемент с названием канала
        const channelEl = videoCard.querySelector(CHANNEL_SELECTORS);
        const channel = channelEl?.innerText?.trim() || 
                        channelEl?.textContent?.trim() || 
                        '';
        
        systemLog('debug', 'Извлечен канал', {
            found: !!channelEl,
            channelPreview: channel?.substring(0, 30)
        });
        
        // Логируем успешное распознавание
        systemLog('success', `Распознано видео: "${title.substring(0, 40)}..." (канал: "${channel || 'неизвестен'}")`);
        
        // Отправляем данные в background.js
        systemLog('debug', 'Отправка данных в background.js', {
            type: 'SET_CONTEXT_DATA',
            title: title.substring(0, 30),
            channel: channel?.substring(0, 30)
        });
        
        chrome.runtime.sendMessage({
            type: 'SET_CONTEXT_DATA',
            data: {
                title: title,
                channel: channel
            }
        }).then(() => {
            systemLog('info', 'Сообщение SET_CONTEXT_DATA успешно отправлено');
        }).catch((err) => {
            // Ошибка отправки (расширение может быть закрыто)
            systemLog('error', `Ошибка отправки SET_CONTEXT_DATA: ${err.message}`, {
                errorType: err.name
            });
        });
        
    } catch (err) {
        systemLog('error', `Ошибка извлечения данных: ${err.message}`, {
            stack: err.stack
        });
        clearContextData();
    }
}

/**
 * Отправляет сигнал очистки данных в background.js
 * Используется когда пользователь кликнул не по видео
 */
function clearContextData() {
    systemLog('debug', 'Начало очистки контекстных данных');
    
    try {
        chrome.runtime.sendMessage({
            type: 'CLEAR_CONTEXT_DATA'
        }).then(() => {
            systemLog('info', 'Сигнал CLEAR_CONTEXT_DATA успешно отправлен');
        }).catch((err) => {
            // Игнорируем ошибку - расширение может быть закрыто
            systemLog('debug', 'Ошибка отправки CLEAR_CONTEXT_DATA (игнорировано)', {
                error: err.message
            });
        });
    } catch (err) {
        //Игнорируем ошибки очистки
        systemLog('debug', 'Исключение в clearContextData (игнорировано)', {
            error: err.message
        });
    }
}

// ============================================================================
// ИНИЦИАЛИЗАЦИЯ СЛУШАТЕЛЕЙ СОБЫТИЙ
// ============================================================================

systemLog('info', 'Начало инициализации ContentScript');

try {
    // Проверяем доступность document
    if (!document) {
        throw new Error('document недоступен');
    }
    
    // Регистрируем слушатель на фазе погружения (capture phase = true)
    // Это гарантирует, что событие будет перехвачено до целевых элементов
    document.addEventListener('contextmenu', handleContextMenu, true);
    
    // Логируем успешную инициализацию
    systemLog('info', 'ContentScript инициализирован, слушатель contextmenu зарегистрирован', {
        capturePhase: true,
        selectors: VIDEO_SELECTORS
    });
} catch (err) {
    systemLog('error', 'Ошибка инициализации слушателя: ' + err.message, {
        stack: err.stack
    });
}

// ============================================================================
// ОБРАБОТКА ОШИБОК ИНЖЕКЦИИ (Mutation Observer для динамического контента)
// ============================================================================

/**
 * YouTube загружает контент динамически.
 * MutationObserver следит за добавлением новых элементов в DOM
 * и перерегистрирует слушатель при необходимости.
 */
let observer = null;
let observerReconnectCount = 0;
const MAX_RECONNECT_ATTEMPTS = 10;

/**
 * Функция для переподключения слушателя (если DOM был полностью перестроен)
 */
function reconnectListener() {
    systemLog('debug', 'Попытка переподключения слушателя contextmenu');
    
    try {
        if (observerReconnectCount >= MAX_RECONNECT_ATTEMPTS) {
            systemLog('warn', 'Превышен лимит переподключений слушателя', {
                attempts: observerReconnectCount,
                maxAttempts: MAX_RECONNECT_ATTEMPTS
            });
            return;
        }
        
        // Удаляем старый слушатель
        document.removeEventListener('contextmenu', handleContextMenu, true);
        
        // Регистрируем новый
        document.addEventListener('contextmenu', handleContextMenu, true);
        
        observerReconnectCount++;
        systemLog('info', `Слушатель contextmenu переподключен (попытка ${observerReconnectCount})`);
    } catch (err) {
        systemLog('error', `Ошибка переподключения: ${err.message}`, {
            stack: err.stack
        });
    }
}

/**
 * MutationObserver для отслеживания изменений в DOM
 * Если документ полностью очищается и перестраивается - переподключаем слушатель
 */
try {
    // Проверяем доступность document.body
    const observationTarget = document.body || document.documentElement;
    
    if (!observationTarget) {
        throw new Error('Цель для MutationObserver недоступна');
    }
    
    observer = new MutationObserver((mutations) => {
        systemLog('debug', 'MutationObserver triggered', {
            mutationsCount: mutations.length
        });
        
        for (const mutation of mutations) {
            // Если больше 50 узлов удалено - это может быть перестройка страницы
            if (mutation.removedNodes.length > 50) {
                systemLog('info', 'Обнаружена масштабная перестройка DOM (>50 узлов удалено)', {
                    removedCount: mutation.removedNodes.length
                });
                reconnectListener();
                break;
            }
        }
    });
    
    // Запускаем observer с конфигурацией
    observer.observe(observationTarget, {
        childList: true,
        subtree: true
    });
    
    systemLog('info', 'MutationObserver запущен для отслеживания динамического контента', {
        target: observationTarget.tagName,
        config: { childList: true, subtree: true }
    });
} catch (err) {
    // MutationObserver не поддерживается (очень старый браузер)
    systemLog('warn', `MutationObserver недоступен: ${err.message}`, {
        stack: err.stack
    });
}

// ============================================================================
// ЭКСПОРТ ДЛЯ ОТЛАДКИ (доступно в консоли браузера)
// ============================================================================

// Делаем функции доступными в глобальной области для отладки
if (typeof window !== 'undefined') {
    window.__YouTubeBookmarkExt = {
        reconnect: reconnectListener,
        clear: clearContextData,
        log: systemLog,
        selectors: {
            video: VIDEO_SELECTORS,
            title: TITLE_SELECTORS,
            channel: CHANNEL_SELECTORS
        },
        stats: {
            reconnectCount: () => observerReconnectCount,
            observerActive: () => !!observer
        }
    };
    
    systemLog('info', 'ContentScript загружен, отладочные функции доступны в window.__YouTubeBookmarkExt');
}