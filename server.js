// СЕРВЕР МУЛЬТИПЛЕЕРА
// У него две работы:
//   1) отдать игру тому, кто открыл адрес в браузере (обычный HTTP);
//   2) пересылать игрокам, где находятся остальные (WebSocket).

const http = require('http');            // встроен в Node.js
const fs = require('fs');                // чтение файлов
const path = require('path');
const os = require('os');                // чтобы узнать адрес компьютера в Wi-Fi
const { WebSocketServer } = require('ws'); // библиотека, ставится через npm install

const PORT = process.env.PORT || 3000;

// ---------- 1. Раздаём файлы игры ----------
// Разрешены только эти два файла: попросить через сервер что-то другое не получится.
const FILES = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/net.js': ['net.js', 'text/javascript; charset=utf-8'],
};

const server = http.createServer((request, response) => {
  const file = FILES[request.url.split('?')[0]];
  if (!file) {
    response.writeHead(404);
    return response.end('Нет такой страницы');
  }
  fs.readFile(path.join(__dirname, file[0]), (error, data) => {
    if (error) {
      response.writeHead(500);
      return response.end('Не получилось прочитать файл');
    }
    response.writeHead(200, { 'Content-Type': file[1], 'Cache-Control': 'no-cache' });
    response.end(data);
  });
});

// ---------- 2. Мультиплеер ----------
// WebSocket это постоянное соединение: и сервер, и браузер могут слать сообщения в любой момент.
// maxPayload: сообщения больше 1 КБ не принимаем, нам нужны только маленькие.
const wss = new WebSocketServer({ server, maxPayload: 1024 });

const players = new Map(); // соединение -> { id, state }
let nextId = 1;            // номер для следующего вошедшего

function send(socket, message) {
  if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(message));
}

// отправить всем, кроме автора сообщения
function sendToOthers(author, message) {
  for (const socket of players.keys()) {
    if (socket !== author) send(socket, message);
  }
}

// Никогда не верим присланному на слово: проверяем и берём только нужные поля.
function cleanState(s) {
  if (!s || !['knight', 'archer', 'mage'].includes(s.c)) return null;
  if (![s.x, s.y, s.z, s.r].every(Number.isFinite)) return null;
  return { c: s.c, x: s.x, y: s.y, z: s.z, r: s.r };
}

// эта функция запускается каждый раз, когда кто-то подключается
wss.on('connection', (socket) => {
  const player = { id: nextId++, state: null };
  players.set(socket, player);
  console.log(`Вошёл игрок ${player.id}. Всего: ${players.size}`);

  // новичку сообщаем его номер и кто уже в мире
  const alreadyHere = [...players.values()]
    .filter((p) => p !== player && p.state)
    .map((p) => ({ id: p.id, s: p.state }));
  send(socket, { type: 'welcome', id: player.id, players: alreadyHere });

  // пришло сообщение от этого игрока
  socket.on('message', (text) => {
    let message;
    try { message = JSON.parse(text); } catch { return; } // мусор пропускаем
    if (!message || message.type !== 'state') return;
    const state = cleanState(message.s);
    if (!state) return;
    player.state = state;
    sendToOthers(socket, { type: 'state', id: player.id, s: state });
  });

  // игрок закрыл игру или пропала связь
  socket.on('close', () => {
    players.delete(socket);
    sendToOthers(socket, { type: 'leave', id: player.id });
    console.log(`Вышел игрок ${player.id}. Всего: ${players.size}`);
  });
  socket.on('error', () => {}); // ошибка одного соединения не должна ронять сервер

  // отметка "живой" для проверки ниже
  socket.alive = true;
  socket.on('pong', () => { socket.alive = true; });
});

// Если телефон просто пропал из сети, событие close может не прийти.
// Поэтому раз в 10 секунд "пингуем" всех и отключаем тех, кто не ответил.
setInterval(() => {
  for (const socket of players.keys()) {
    if (!socket.alive) { socket.terminate(); continue; }
    socket.alive = false;
    socket.ping();
  }
}, 10000);

// 0.0.0.0 значит "принимать подключения и с этого компьютера, и из локальной сети"
server.listen(PORT, '0.0.0.0', () => {
  console.log('Сервер запущен.');
  console.log(`На этом компьютере открой:   http://localhost:${PORT}`);
  for (const list of Object.values(os.networkInterfaces())) {
    for (const net of list) {
      if (net.family === 'IPv4' && !net.internal) {
        console.log(`С телефона в той же Wi-Fi:   http://${net.address}:${PORT}`);
      }
    }
  }
});
