const WebSocket = require('ws');

// ========== НАСТРОЙКИ СЕРВЕРА ==========
const PORT = process.env.PORT || 8081;
// ========================================

const wss = new WebSocket.Server({ port: PORT });

// Хранилище данных
const clients = new Map(); // clientId -> { ws, username, prefix, muted, muteExpiry }
const mutedUsers = new Map(); // clientId -> { reason, expiresAt }

console.log(`\n🚀 Nexaware IRC Server запущен на порту ${PORT}`);
console.log(`📡 WebSocket URL: ws://localhost:${PORT}`);
console.log(`🌐 Для внешнего доступа используй свой IP: ws://ВАШ_IP:${PORT}\n`);

// XOR шифрование/дешифрование (совместимо с клиентом)
function cypher(input) {
    const buffer = Buffer.from(input, 'utf8');
    for (let i = 0; i < buffer.length; i++) {
        buffer[i] ^= 0x15;
    }
    return buffer.toString('utf8');
}

// Отправка сообщения клиенту
function sendToClient(ws, data) {
    if (ws.readyState === WebSocket.OPEN) {
        const json = JSON.stringify(data);
        ws.send(cypher(json));
    }
}

// Рассылка всем клиентам
function broadcast(data, excludeClientId = null) {
    const json = JSON.stringify(data);
    const encrypted = cypher(json);

    clients.forEach((client, clientId) => {
        if (clientId !== excludeClientId && client.ws.readyState === WebSocket.OPEN) {
            client.ws.send(encrypted);
        }
    });
}

// Проверка мута
function checkMute(clientId) {
    const muteInfo = mutedUsers.get(clientId);
    if (muteInfo) {
        if (Date.now() < muteInfo.expiresAt) {
            return true;
        } else {
            // Мут истёк
            mutedUsers.delete(clientId);
            const client = clients.get(clientId);
            if (client) {
                client.muted = false;
                sendToClient(client.ws, { type: 'unmute' });
            }
            return false;
        }
    }
    return false;
}

// Замутить пользователя
function muteUser(clientId, reason, durationMinutes) {
    const client = clients.get(clientId);
    if (!client) return;

    const expiresAt = Date.now() + (durationMinutes * 60 * 1000);
    mutedUsers.set(clientId, { reason, expiresAt });
    client.muted = true;

    sendToClient(client.ws, {
        type: 'mute',
        reason: reason,
        duration_minutes: durationMinutes
    });

    console.log(`🔇 Пользователь ${client.username} (${clientId}) замучен на ${durationMinutes} мин. Причина: ${reason}`);
}

// Обработка входящих сообщений
function handleMessage(ws, clientId, message) {
    try {
        const decrypted = cypher(message);
        const data = JSON.parse(decrypted);

        if (!data.type) return;

        switch (data.type) {
            case 'text':
                handleTextMessage(clientId, data);
                break;

            case 'get_prefix':
                handleGetPrefix(clientId);
                break;

            case 'set_prefix':
                handleSetPrefix(clientId, data.new_prefix);
                break;
        }
    } catch (error) {
        console.error('Ошибка парсинга сообщения:', error.message);
    }
}

// Обработка текстового сообщения
function handleTextMessage(clientId, data) {
    const client = clients.get(clientId);
    if (!client) return;

    // Проверка мута
    if (checkMute(clientId)) {
        sendToClient(client.ws, {
            type: 'mute_attempt',
            reason: 'Вы замучены',
            duration_minutes: Math.ceil((mutedUsers.get(clientId).expiresAt - Date.now()) / 60000)
        });
        return;
    }

    const author = data.author || client.username || 'Unknown';
    const message = data.message || '';
    const prefix = client.prefix || '';

    // Проверка на спам/мат (простая защита)
    const spamCheck = checkForViolations(message);
    if (spamCheck.violation) {
        muteUser(clientId, spamCheck.reason, spamCheck.duration);
        return;
    }

    console.log(`💬 [${prefix || 'no-prefix'}] ${author}: ${message}`);

    // Рассылка сообщения всем (включая отправителя)
    broadcast({
        type: 'text',
        author: author,
        message: message,
        prefix: prefix
    });
}

// Проверка на нарушения
function checkForViolations(message) {
    // Проверка на ссылки
    const urlPattern = /(https?:\/\/|www\.|\.com|\.ru|\.net|\.org)/i;
    if (urlPattern.test(message)) {
        return { violation: true, reason: 'Ссылки', duration: 5 };
    }

    // Проверка на капс (более 70% заглавных в сообщении > 5 символов)
    if (message.length > 5) {
        const upperCount = (message.match(/[A-ZА-ЯЁ]/g) || []).length;
        if (upperCount / message.length > 0.7) {
            return { violation: true, reason: 'Капс', duration: 3 };
        }
    }

    // Проверка на мат (добавь свои слова)
    const badWords = ['хуй', 'пизд', 'блять', 'ебать', 'сука'];
    const lowerMessage = message.toLowerCase();
    for (const word of badWords) {
        if (lowerMessage.includes(word)) {
            return { violation: true, reason: 'Мат', duration: 10 };
        }
    }

    return { violation: false };
}

// Получение префикса
function handleGetPrefix(clientId) {
    const client = clients.get(clientId);
    if (!client) return;

    sendToClient(client.ws, {
        type: 'prefix_info',
        prefix: client.prefix || ''
    });
}

// Установка префикса
function handleSetPrefix(clientId, newPrefix) {
    const client = clients.get(clientId);
    if (!client) return;

    client.prefix = newPrefix || '';

    sendToClient(client.ws, {
        type: 'prefix_updated',
        prefix: client.prefix
    });

    console.log(`🏷️  ${client.username} установил префикс: ${client.prefix || '(нет)'}`);
}

// Отправка системного сообщения
function sendSystemMessage(message, targetClientId = null) {
    const data = {
        type: 'system',
        message: message
    };

    if (targetClientId) {
        const client = clients.get(targetClientId);
        if (client) {
            sendToClient(client.ws, data);
        }
    } else {
        broadcast(data);
    }
}

// Обработка подключений
wss.on('connection', (ws, req) => {
    // Получение clientId из заголовка Sec-WebSocket-Key
    const clientId = req.headers['sec-websocket-key'] || `guest_${Date.now()}`;

    console.log(`✅ Новое подключение: ${clientId}`);

    // Регистрация клиента
    clients.set(clientId, {
        ws: ws,
        username: 'Unknown',
        prefix: '',
        muted: false,
        connectedAt: Date.now()
    });

    // Приветственное сообщение
    sendToClient(ws, {
        type: 'system',
        message: 'Добро пожаловать в IRC чат!'
    });

    // Оповещение о подключении
    const onlineCount = clients.size;
    broadcast({
        type: 'system',
        message: `Онлайн: ${onlineCount} ${onlineCount === 1 ? 'пользователь' : 'пользователей'}`
    });

    // Обработка сообщений
    ws.on('message', (message) => {
        const msgString = message.toString();

        // Обновляем username из первого сообщения
        try {
            const decrypted = cypher(msgString);
            const data = JSON.parse(decrypted);
            if (data.author) {
                const client = clients.get(clientId);
                if (client && client.username === 'Unknown') {
                    client.username = data.author;
                    console.log(`👤 Пользователь идентифицирован: ${data.author}`);
                }
            }
        } catch (e) { }

        handleMessage(ws, clientId, msgString);
    });

    // Обработка отключения
    ws.on('close', () => {
        const client = clients.get(clientId);
        const username = client ? client.username : 'Unknown';

        clients.delete(clientId);
        console.log(`❌ Отключен: ${username} (${clientId})`);

        // Оповещение об отключении
        const onlineCount = clients.size;
        if (onlineCount > 0) {
            broadcast({
                type: 'system',
                message: `${username} отключился. Онлайн: ${onlineCount}`
            });
        }
    });

    // Обработка ошибок
    ws.on('error', (error) => {
        console.error(`⚠️  Ошибка WebSocket: ${error.message}`);
    });
});

// Graceful shutdown
process.on('SIGINT', () => {
    console.log('\n🛑 Остановка сервера...');

    broadcast({
        type: 'system',
        message: 'Сервер отключается...'
    });

    wss.close(() => {
        console.log('✅ Сервер остановлен');
        process.exit(0);
    });
});

console.log('Ожидание подключений...\n');
