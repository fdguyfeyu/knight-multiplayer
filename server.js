// СЕРВЕР МУЛЬТИПЛЕЕРА
// У него шесть работ:
//   1) отдать игру тому, кто открыл адрес в браузере (обычный HTTP);
//   2) пересылать игрокам, где находятся остальные (WebSocket);
//   3) следить за общими гоблинами, кабанами и боссом: кто жив и кто кем управляет;
//   4) держать комнаты: у каждой свой код из 4 букв, свои игроки и свой мир;
//   5) подсказывать, кто из друзей сейчас в игре, и раздавать телефонам копию мира;
//   6) хранить выброшенные вещи (чтобы их мог подобрать только один) и передавать монеты;
//   7) следить за дверью логова: кто бьётся с боссом один, и кому передать зов на помощь.
// На диск сервер ничего не пишет: на бесплатном Render файлы всё равно пропадают.
// Ники, друзья и сохранения миров лежат в телефонах игроков.

const http = require('http');            // встроен в Node.js
const fs = require('fs');                // чтение файлов
const path = require('path');
const os = require('os');                // чтобы узнать адрес компьютера в Wi-Fi
const crypto = require('crypto');        // честный случайный выбор для кода комнаты
const { WebSocketServer } = require('ws'); // библиотека, ставится через npm install

const PORT = process.env.PORT || 3000;

// ---------- Админка ----------
// Пароль задаётся в Render (Environment: ADMIN_PASSWORD). Пока он не задан, админка выключена.
// Всё хранится в памяти: после перезапуска сервера баны, слова и статистика обнуляются.
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const stats = { start: Date.now(), joins: 0, peak: 0, hours: new Map() }; // hours: час -> { joins, peak }
const bans = { pids: new Map(), ips: new Map() };   // что -> { reason, nick, time }
// слова, которых не должно быть в нике (проверяем без пробелов, точек и цифр-замен). Админ может добавлять свои
const badWords = ['хуй', 'хуе', 'пизд', 'ебан', 'ебат', 'бляд', 'блят', 'сука', 'сучк', 'мразь', 'гандон', 'пидор', 'пидар', 'fuck', 'shit', 'nigg', 'hitler', 'гитлер'];
const adminLog = [];
function logEvent(text) {
  adminLog.unshift({ t: Date.now(), text });
  if (adminLog.length > 200) adminLog.pop();
}
const hourKey = () => Math.floor(Date.now() / 3600000);
function hourBucket() {
  const key = hourKey();
  if (!stats.hours.has(key)) {
    stats.hours.set(key, { joins: 0, peak: 0 });
    for (const old of stats.hours.keys()) if (old < key - 47) stats.hours.delete(old);
  }
  return stats.hours.get(key);
}
function ipOf(request) {
  const forwarded = String(request.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return forwarded || request.socket.remoteAddress || '?';
}
const LEET = { '0': 'о', '3': 'е', '4': 'а', '6': 'б', '@': 'а', '$': 's', '1': 'и', '!': 'и' };
function nickIsBad(nick) {
  const plain = [...nick.toLowerCase()].map((c) => LEET[c] || c).join('').replace(/[^a-zа-яё]/g, '').replace(/ё/g, 'е');
  return badWords.some((w) => plain.includes(w));
}

// ---------- 1. Раздаём файлы игры ----------
// Разрешены только эти два файла: попросить через сервер что-то другое не получится.
const FILES = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/net.js': ['net.js', 'text/javascript; charset=utf-8'],
};

const server = http.createServer((request, response) => {
  const url = request.url.split('?')[0];
  if (url === '/admin' || url === '/admin/') {
    return fs.readFile(path.join(__dirname, 'admin.html'), (error, data) => {
      if (error) { response.writeHead(404); return response.end('Админка не загружена'); }
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      response.end(data);
    });
  }
  if (url === '/admin/api' && request.method === 'POST') return handleAdmin(request, response);
  const file = FILES[url];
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
// maxPayload: сообщения больше 4 КБ не принимаем, нам нужны только маленькие.
const wss = new WebSocketServer({ server, maxPayload: 4096 });

function send(socket, message) {
  if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(message));
}

// ---------- кто есть кто ----------
// У каждого телефона есть секретный ключ. Остальным мы показываем не его,
// а короткий номер pid, посчитанный из ключа. Зная pid друга, нельзя притвориться им.
const goodKey = (key) => typeof key === 'string' && /^[0-9a-f]{32}$/.test(key);
const goodPid = (pid) => typeof pid === 'string' && /^[0-9a-f]{12}$/.test(pid);
const pidOf = (key) => (goodKey(key) ? crypto.createHash('sha256').update(key).digest('hex').slice(0, 12) : '');

// ник: без невидимых и управляющих символов, не длиннее 12 знаков
function cleanNick(nick) {
  if (typeof nick !== 'string') return 'Игрок';
  const text = nick.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, '').replace(/\s+/g, ' ').trim();
  const clean = [...text].slice(0, 12).join('').trim() || 'Игрок';
  return nickIsBad(clean) ? 'Игрок' : clean;
}

// ---------- комнаты ----------
// Комната это отдельный мир. Игроки из разных комнат друг друга не видят.
const LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ'; // без I и O: их путают с 1 и 0
const MAX_PLAYERS = 4;                // игроков в одной комнате
const MAX_ROOMS = 100;                // комнат на сервере
const EMPTY_ROOM_TTL = 15 * 60 * 1000; // пустая комната живёт 15 минут

const rooms = new Map(); // код -> комната

// ---------- общий хаб ----------
// Хаб это одна постоянная комната на всех: тут болтают и ищут команду.
// Мира, врагов и сохранений в ней нет; из неё игроки уходят в обычную комнату на 4 места.
const HUB_CODE = 'HUBB';
const HUB_MAX = 30;
const HUB_GOALS = 4;               // сколько целей в доске объявлений (номера, текст на телефоне)
const HUB_AD_TTL = 10 * 60 * 1000; // объявление живёт 10 минут
const HUB_HISTORY = 30;            // сколько последних реплик показывать новичку

function createRoom(code) {
  // мест нет: освобождаем комнату, которая пустует дольше всех
  if (rooms.size >= MAX_ROOMS) {
    const empty = [...rooms.values()].filter((r) => !r.players.size).sort((a, b) => a.emptySince - b.emptySince)[0];
    if (!empty) return null;
    rooms.delete(empty.code);
  }
  const room = {
    code,
    players: new Map(), // соединение -> игрок
    nextId: 1,          // номер для следующего вошедшего
    enemies: [],        // гоблины и кабаны этой комнаты
    boss: null,         // босс этой комнаты
    drops: new Map(),   // выброшенные вещи: номер -> вещь
    nextDrop: 1,
    restored: null,     // сохранение мира, присланное телефоном
    savedText: '',      // что мы раздали телефонам в последний раз
    emptySince: Date.now(),
    hub: code === HUB_CODE,
    ads: new Map(),     // хаб: id игрока -> объявление
    history: [],        // хаб: последние реплики чата
  };
  rooms.set(code, room);
  return room;
}

function newCode() {
  let code;
  do {
    code = Array.from({ length: 4 }, () => LETTERS[crypto.randomInt(LETTERS.length)]).join('');
  } while (rooms.has(code) || code === HUB_CODE);
  return code;
}

const goodCode = (code) => typeof code === 'string' && code.length === 4 && [...code].every((c) => LETTERS.includes(c));

// Первое сообщение игрока: "создай комнату" или "впусти в комнату".
// Возвращает комнату или причину отказа.
function findRoom(message) {
  if (message.type === 'join' && message.hub) {
    const hub = rooms.get(HUB_CODE) || createRoom(HUB_CODE);
    if (!hub) return { reason: 'busy' };
    if (hub.players.size >= HUB_MAX) return { reason: 'full' };
    return { room: hub };
  }
  if (message.code === HUB_CODE) return { reason: 'noroom' }; // в хаб только через кнопку хаба
  if (message.type === 'create') {
    const room = createRoom(newCode());
    return room ? { room } : { reason: 'busy' };
  }
  if (!goodCode(message.code)) return { reason: 'noroom' };
  let room = rooms.get(message.code);
  // restore: игрок уже был в этой комнате, а сервер перезапустился.
  // Создаём её заново с тем же кодом, чтобы друзья снова встретились.
  // Телефон присылает сохранение, чтобы убитые не ожили.
  if (!room && message.restore) {
    room = createRoom(message.code);
    if (room) room.restored = cleanWorld(message.world);
  }
  if (!room) return { reason: 'noroom' };
  if (room.players.size >= MAX_PLAYERS) return { reason: 'full' };
  return { room };
}

// ---------- сохранение мира ----------
// Общего в мире немного: кто из гоблинов и кабанов убит и жив ли босс.
// (Уровень, вещи и задания и так сохраняются в телефоне каждого.)
// Сохранение это "до какого времени лежит каждый убитый".
function worldSnapshot(room) {
  return {
    e: room.enemies.flatMap((enemy, i) => (enemy.deadUntil ? [[i, enemy.deadUntil]] : [])),
    b: room.boss ? room.boss.deadUntil : 0,
  };
}

function cleanWorld(world) {
  if (!world || !Array.isArray(world.e) || world.e.length > 64) return null;
  const good = world.e.filter((item) => Array.isArray(item) && Number.isInteger(item[0]) && Number.isFinite(item[1]));
  return { e: good, b: Number.isFinite(world.b) ? world.b : 0 };
}

// сколько секунд ещё лежать: берём большее из игры создателя и из сохранения
function mergeLeft(room, count, left, bossLeft) {
  const until = (time) => (time ? Math.max(0, (time - Date.now()) / 1000) : 0);
  const saved = new Map(room.restored ? room.restored.e : []);
  const number = (v) => (Number.isFinite(v) ? v : 0);
  return {
    left: Array.from({ length: count }, (_, i) => Math.max(number(Array.isArray(left) ? left[i] : 0), until(saved.get(i)))),
    bossLeft: Math.max(number(bossLeft), until(room.restored ? room.restored.b : 0)),
  };
}

// мир изменился (кто-то умер или вернулся): раздаём всем свежее сохранение
function shareSave(room) {
  if (!room.enemies.length) return;
  const world = worldSnapshot(room);
  const text = JSON.stringify(world);
  if (text === room.savedText) return;
  room.savedText = text;
  sendToWorld(room, { type: 'save', world });
}

// ---------- друзья ----------
// Телефон держит отдельное соединение и присылает свой ключ и список друзей.
const MAX_FRIENDS = 30;
const presence = new Map(); // соединение -> { pid, nick, friends, sent }

function readPresence(message, entry) {
  const pid = pidOf(message.key);
  if (!pid || !Array.isArray(message.friends)) return false;
  entry.pid = pid;
  entry.nick = cleanNick(message.nick);
  entry.friends = new Set(message.friends.slice(0, MAX_FRIENDS).filter(goodPid));
  return true;
}

// Кто из друзей в игре. Важно: про человека рассказываем, только если вы
// добавили друг друга. Иначе за игроком мог бы следить кто угодно.
function tellFriends() {
  const whereIs = new Map(); // pid -> код комнаты
  for (const room of rooms.values()) {
    for (const p of room.players.values()) if (p.pid) whereIs.set(p.pid, room.code);
  }
  for (const [socket, me] of presence) {
    const list = [...me.friends].map((id) => {
      const friend = [...presence.values()].find((other) => other.pid === id && other.friends.has(me.pid));
      return friend ? { id, online: true, nick: friend.nick, room: whereIs.get(id) || '' } : { id, online: false };
    });
    const text = JSON.stringify(list);
    if (text === me.sent) continue; // ничего не изменилось
    me.sent = text;
    send(socket, { type: 'friends', list });
  }
}
setInterval(tellFriends, 2000);

// отправить всем в комнате, кроме автора сообщения
function sendToOthers(room, author, message) {
  for (const socket of room.players.keys()) {
    if (socket !== author) send(socket, message);
  }
}

// Никогда не верим присланному на слово: проверяем и берём только нужные поля.
function cleanState(s) {
  if (!s || !['knight', 'archer', 'mage'].includes(s.c)) return null;
  if (![s.x, s.y, s.z, s.r].every(Number.isFinite)) return null;
  const number = (v, min, max, other) => (Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : other);
  const worn = Array.isArray(s.o) ? s.o : [];
  return {
    c: s.c, x: s.x, y: s.y, z: s.z, r: s.r,
    d: s.d ? 1 : 0, // упал
    p: s.p ? 1 : 0, // на паузе
    o: [itemName(worn[0]), itemName(worn[1]), itemName(worn[2])], // шлем, доспех, щит
    h: itemName(s.h),  // что в руке
    e: s.e ? 1 : 0,    // ест
    v: s.v ? 1 : 0,    // носит сумку хранилища
    j: s.j ? 1 : 0,    // в прыжке
    n: Math.floor(number(s.n, 0, 1e9, 0)), // номер взмаха
    m: [0, 1, 2].includes(s.m) ? s.m : 0,  // вид удара
    q: s.q ? 1 : 0,                        // удар с разворота
    s: number(s.s, 0.3, 3, 1),             // скорость удара
    u: Math.round(number(s.u, 0, 100, 100)), // здоровье в процентах
  };
}

// название вещи из игры: только маленькие латинские буквы и цифры
function itemName(id) {
  return typeof id === 'string' && /^[a-z0-9]{1,12}$/.test(id) ? id : '';
}

// ---------- 3. Общий мир: гоблины и кабаны ----------
// Кто за что отвечает:
//   СЕРВЕР решает, сколько у гоблина здоровья, умер ли он и когда вернётся.
//          Поэтому у всех игроков это всегда одинаково.
//   ХОЗЯИН (ближайший к гоблину игрок) считает в своём телефоне, куда гоблин идёт
//          и кого бьёт, и присылает его положение. Остальные повторяют.
const OWN_RANGE = 28;    // дальше этого никто гоблином не управляет
const CALM_RANGE = 40;   // если рядом никого нет, раненый гоблин лечится
const SAFE_RESPAWN = 14; // не возрождаем гоблина под ногами у игрока

// Описание мира присылает первый вошедший в комнату (обычно её создатель).
// left: сколько секунд каждому гоблину ещё лежать в его игре. Благодаря этому
// нельзя "оживить" убитых, просто создав новую комнату.
const cleanLeft = (left, max) => (Number.isFinite(left) && left > 0 ? Math.min(left, max) : 0);

function createEnemies(list, left) {
  const now = Date.now();
  const enemies = list.map(([homeX, homeZ, max, respawnSec]) => ({
    homeX, homeZ, x: homeX, z: homeZ,
    max, hp: max, respawnSec,
    deadUntil: 0,       // 0 значит жив, иначе время, когда можно вернуться
    owner: 0,           // номер игрока-хозяина, 0 значит никто
    hurters: new Set(), // кто бил: все они получат награду
  }));
  enemies.forEach((enemy, i) => {
    const seconds = cleanLeft(Array.isArray(left) ? left[i] : 0, enemy.respawnSec);
    if (seconds) {
      enemy.hp = 0;
      enemy.deadUntil = now + seconds * 1000;
    }
  });
  return enemies;
}

function goodList(list) {
  return Array.isArray(list) && list.length > 0 && list.length <= 64 &&
    list.every((e) => Array.isArray(e) && e.length === 4 && e.every(Number.isFinite) && e[2] > 0 && e[3] > 0);
}

// Найти гоблина по номеру из сообщения. Номер обязан быть целым числом:
// без этой проверки "номер" вроде "__proto__" уронил бы весь сервер.
const findEnemy = (room, i) => (Number.isInteger(i) ? room.enemies[i] : undefined);

// Урон должен быть обычным положительным числом. Слишком большой не выбрасываем,
// а обрезаем: у прокачанного героя спецудар бьёт очень сильно.
const MAX_DAMAGE = 1000;
const cleanDamage = (d) => (Number.isFinite(d) && d > 0 ? Math.min(d, MAX_DAMAGE) : 0);

// отправить всем в комнате, кто уже получил общий мир
function sendToWorld(room, message) {
  for (const [socket, p] of room.players) if (p.joined) send(socket, message);
}

const secondsLeft = (enemy) => (enemy.deadUntil ? Math.max(1, Math.ceil((enemy.deadUntil - Date.now()) / 1000)) : 0);
const distance = (state, x, z) => Math.hypot(state.x - x, state.z - z);

function handleHit(room, player, message) {
  const enemy = findEnemy(room, message.i);
  if (!enemy || enemy.deadUntil) return; // уже мёртв: второй раз не умрёт
  const damage = cleanDamage(message.d);
  if (!damage) return;
  enemy.hp -= damage;
  enemy.hurters.add(player.id);
  if (enemy.hp > 0.01) {
    sendToWorld(room, { type: 'hp', i: message.i, hp: enemy.hp, f: !!message.f, by: player.id });
    return;
  }
  // умер: объявляем всем сразу
  enemy.deadUntil = Date.now() + enemy.respawnSec * 1000;
  enemy.owner = 0;
  sendToWorld(room, { type: 'die', i: message.i, left: enemy.respawnSec, by: [...enemy.hurters] });
  enemy.hurters.clear();
}

function respawn(room, index) {
  const enemy = room.enemies[index];
  enemy.deadUntil = 0;
  enemy.hp = enemy.max;
  enemy.x = enemy.homeX;
  enemy.z = enemy.homeZ;
  enemy.hurters.clear();
  sendToWorld(room, { type: 'respawn', i: index });
}

// для одной комнаты: возрождаем, лечим и назначаем хозяев
function tickEnemies(room) {
  const now = Date.now();
  const here = [...room.players.values()].filter((p) => p.joined && p.state);
  // управлять может только тот, кто не на паузе и недавно присылал своё положение
  // (свёрнутая игра ничего не присылает)
  const active = here.filter((p) => !p.state.p && now - p.seen < 1000);
  const changes = [];

  room.enemies.forEach((enemy, index) => {
    if (enemy.deadUntil) {
      const someoneClose = here.some((p) => distance(p.state, enemy.homeX, enemy.homeZ) <= SAFE_RESPAWN);
      if (now >= enemy.deadUntil && !someoneClose) respawn(room, index);
      return;
    }
    if (enemy.hp < enemy.max && !here.some((p) => distance(p.state, enemy.x, enemy.z) < CALM_RANGE)) {
      enemy.hp = enemy.max;
      enemy.hurters.clear();
      enemy.x = enemy.homeX;
      enemy.z = enemy.homeZ;
      sendToWorld(room, { type: 'hp', i: index, hp: enemy.hp, f: false, by: 0 });
    }
    let best = null;
    let bestDistance = OWN_RANGE;
    for (const p of active) {
      // нынешнему хозяину даём фору в 4 метра, чтобы гоблин не метался между двумя игроками
      const d = distance(p.state, enemy.x, enemy.z) - (p.id === enemy.owner ? 4 : 0);
      if (d < bestDistance) { best = p; bestDistance = d; }
    }
    const owner = best ? best.id : 0;
    if (owner !== enemy.owner) {
      enemy.owner = owner;
      changes.push([index, owner]);
    }
  });

  if (changes.length) sendToWorld(room, { type: 'owner', o: changes });
}

// ---------- 4. Общий босс ----------
// Всё как с гоблинами: сервер считает здоровье, кристаллы и щит,
// а один из игроков в пещере (хозяин) водит босса и начинает его атаки.
// Удар по кругу каждый телефон проверяет сам для своего героя,
// поэтому он достаёт всех, кто не успел отбежать.

// Каждый лишний игрок в пещере делает босса крепче: урон по нему делится
// на 1.6 вдвоём и на 2.2 втроём. Поставь 0, если хочешь без усиления.
const BOSS_EXTRA_PER_PLAYER = 0.6;

function createBoss(info, left) {
  if (!Array.isArray(info) || info.length !== 7 || !info.every(Number.isFinite) || !info.slice(2).every((v) => v > 0)) return null;
  const [caveX, caveZ, radius, max, respawnSec, gemMax, downSec] = info;
  const fresh = { caveX, caveZ, radius, max, respawnSec, gemMax, downSec, deadUntil: 0, owner: 0 };
  restoreBoss(fresh);
  const seconds = cleanLeft(left, respawnSec);
  if (seconds) {
    fresh.hp = 0;
    fresh.deadUntil = Date.now() + seconds * 1000;
  }
  return fresh;
}

// босс как новый: полное здоровье и все кристаллы
function restoreBoss(b) {
  b.hp = b.max;
  b.gems = [b.gemMax, b.gemMax, b.gemMax, b.gemMax];
  b.downUntil = 0;     // пока щит снят: время, когда он вернётся
  b.engaged = false;   // начался ли бой
  b.hurters = new Set();
}

// кто сейчас в пещере живым (игрок на паузе тоже считается: он никуда не ушёл)
function inCave(room) {
  const now = Date.now();
  const boss = room.boss;
  return [...room.players.values()].filter((p) => p.joined && p.state && !p.state.d && now - p.seen < 5000 &&
    distance(p.state, boss.caveX, boss.caveZ) < boss.radius);
}

function bossMessage(room, event, extra) {
  const boss = room.boss;
  return {
    type: 'boss', ev: event, hp: boss.hp, gems: boss.gems, owner: boss.owner,
    down: boss.downUntil ? Math.max(0, (boss.downUntil - Date.now()) / 1000) : 0,
    left: secondsLeft(boss),
    solo: boss.solo || 0, // кто запер дверь и бьётся один
    ...extra,
  };
}

function handleBossHit(room, player, message) {
  const boss = room.boss;
  if (!boss || boss.deadUntil) return;
  if (boss.solo && boss.solo !== player.id) return; // идёт бой один на один
  const damage = cleanDamage(message.d);
  if (!damage) return;

  if (message.g === -1) {                      // удар по самому боссу
    if (boss.gems.some((hp) => hp > 0)) return; // щит цел: урона нет
    const extra = Math.max(0, inCave(room).length - 1);
    boss.hp -= damage / (1 + BOSS_EXTRA_PER_PLAYER * extra);
  } else {                                     // удар по кристаллу номер g
    if (!Number.isInteger(message.g) || !(boss.gems[message.g] > 0)) return;
    boss.gems[message.g] = Math.max(0, boss.gems[message.g] - damage);
    if (boss.gems[message.g] < 0.01) boss.gems[message.g] = 0;
    if (boss.gems.every((hp) => hp === 0)) boss.downUntil = Date.now() + boss.downSec * 1000;
  }
  boss.engaged = true;
  boss.hurters.add(player.id);

  if (boss.hp > 0.01) {
    sendToWorld(room, bossMessage(room, 'state', { hitter: player.id }));
    return;
  }
  const winners = [...boss.hurters];
  boss.hp = 0;
  boss.owner = 0;
  boss.downUntil = 0;
  boss.hurters.clear();
  boss.engaged = false;
  boss.deadUntil = Date.now() + boss.respawnSec * 1000;
  boss.solo = 0; // бой окончен: дверь снова открыта всем
  sendToWorld(room, bossMessage(room, 'die', { by: winners }));
}

function tickBoss(room) {
  const boss = room.boss;
  if (!boss) return;
  const now = Date.now();
  const here = inCave(room);

  if (boss.deadUntil) {
    if (now >= boss.deadUntil && !here.length) {
      boss.deadUntil = 0;
      restoreBoss(boss);
      sendToWorld(room, bossMessage(room, 'reset'));
    }
    return;
  }
  // все ушли из пещеры или погибли: бой начинается заново
  if (!here.length && boss.engaged) {
    restoreBoss(boss);
    boss.owner = 0;
    sendToWorld(room, bossMessage(room, 'reset'));
    return;
  }
  if (boss.downUntil && now >= boss.downUntil) { // щит возвращается
    boss.downUntil = 0;
    boss.gems.fill(boss.gemMax);
    sendToWorld(room, bossMessage(room, 'state'));
  }
  // хозяин: пока прежний в пещере и играет, не меняем
  const active = here.filter((p) => !p.state.p && now - p.seen < 1000);
  const keep = active.find((p) => p.id === boss.owner);
  const owner = keep ? keep.id : active.length ? active[0].id : 0;
  if (owner !== boss.owner) {
    boss.owner = owner;
    if (owner) boss.engaged = true;
    sendToWorld(room, bossMessage(room, 'owner'));
  }
}

// ---------- дверь логова ----------
// За дверью: круг чуть больше арены (дверь стоит в 14 шагах от центра пещеры)
const DOOR_EXTRA = 3;
const SOLO_WALK_IN = 30 * 1000;  // сколько ждём, пока соло-игрок дойдёт до арены
const SOLO_LEFT = 3 * 1000;      // вышел с арены: через столько дверь отпирается
const CALL_PAUSE = 15 * 1000;    // не чаще одного зова за это время

const behindDoor = (boss, p) => p.joined && p.state && !p.state.d &&
  distance(p.state, boss.caveX, boss.caveZ) < boss.radius + DOOR_EXTRA;

function setSolo(room, id) {
  const boss = room.boss;
  if ((boss.solo || 0) === id) return;
  boss.solo = id;
  boss.soloSince = Date.now();
  boss.soloEntered = false;
  boss.soloOut = 0;
  sendToWorld(room, bossMessage(room, 'state'));
}

function handleLair(room, socket, player, message) {
  const boss = room.boss;
  const mode = message.mode;
  if (!boss || !player.state || (mode !== 'solo' && mode !== 'multi')) return;
  const answer = (extra) => send(socket, { type: 'lair', mode, ...extra });
  // кто-то другой уже заперся
  if (boss.solo && boss.solo !== player.id) return answer({ ok: false, why: 'solo', by: boss.solo });

  if (mode === 'solo') {
    const inside = [...room.players.values()].find((p) => p !== player && behindDoor(boss, p));
    if (inside) return answer({ ok: false, why: 'inside', by: inside.id });
    if (!boss.deadUntil) setSolo(room, player.id);
    return answer({ ok: true });
  }

  // мультиплеер: отпираем свою дверь и зовём остальных
  setSolo(room, 0);
  const now = Date.now();
  if (now - (player.calledAt || 0) < CALL_PAUSE) return answer({ ok: true, sent: -1 });
  let sent = 0;
  for (const [other, p] of room.players) {
    if (other === socket || !p.joined || !p.state) continue;
    send(other, { type: 'called', from: player.id });
    sent++;
  }
  if (sent) player.calledAt = now;
  answer({ ok: true, sent });
}

// отпираем дверь, если соло-игрок ушёл, упал, пропал или так и не вошёл
function tickSolo(room) {
  const boss = room.boss;
  if (!boss || !boss.solo) return;
  const now = Date.now();
  const p = [...room.players.values()].find((q) => q.id === boss.solo);
  if (!p || !p.state || p.state.d || now - p.seen > 20000) return setSolo(room, 0);
  if (distance(p.state, boss.caveX, boss.caveZ) < boss.radius) {
    boss.soloEntered = true;
    boss.soloOut = 0;
  } else if (boss.soloEntered) {
    if (!boss.soloOut) boss.soloOut = now;
    else if (now - boss.soloOut > SOLO_LEFT) setSolo(room, 0);
  } else if (now - boss.soloSince > SOLO_WALK_IN) {
    setSolo(room, 0);
  }
}

// ---------- 5. Выброшенные вещи и монеты ----------
// Вещь на земле одна на всю комнату и хранится здесь. Кто первым попросил,
// тот и получил: поэтому двое не могут подобрать одно и то же.
const DROP_LIFE = 5 * 60 * 1000; // как в игре: пять минут
const MAX_DROPS = 80;            // вещей на земле в одной комнате
const PICK_RANGE = 6;            // дальше этого поднять нельзя
const MAX_GIFT = 1000000;

// что рассказать о вещи игрокам
const publicDrop = (d) => ({
  k: d.k, id: d.id, n: d.n, pl: d.pl, x: d.x, z: d.z, owner: d.owner,
  left: Math.max(1, Math.ceil((d.until - Date.now()) / 1000)),
});

// убрать вещь у всех. by: кто подобрал (0, если она просто исчезла)
function removeDrop(room, drop, by) {
  room.drops.delete(drop.k);
  sendToWorld(room, { type: 'gone', k: drop.k, by, d: publicDrop(drop) });
}

function handleDrop(room, player, message) {
  const { id, n, pl, x, z, from } = message;
  if (!itemName(id) || !Number.isInteger(n) || n < 1 || n > 999) return;
  if (![x, z].every(Number.isFinite)) return;
  // слишком много вещей: пропадает самая старая
  if (room.drops.size >= MAX_DROPS) removeDrop(room, room.drops.values().next().value, 0);
  const drop = {
    k: room.nextDrop++, id, n, x, z,
    pl: Number.isInteger(pl) ? Math.min(10, Math.max(0, pl)) : 0, // уровень заточки
    owner: player.id,
    until: Date.now() + DROP_LIFE,
  };
  room.drops.set(drop.k, drop);
  const start = Array.isArray(from) && from.length === 2 && from.every(Number.isFinite) ? from : [x, z];
  sendToWorld(room, { type: 'drop', d: publicDrop(drop), from: start });
}

function handleTake(room, player, message) {
  const drop = room.drops.get(message.k);
  if (!drop || !player.state || distance(player.state, drop.x, drop.z) > PICK_RANGE) return;
  removeDrop(room, drop, player.id);
}

// монеты другу. Отвечаем отправителю, дошли ли: если нет, игра вернёт их ему
function handleGift(room, socket, player, message) {
  if (!Number.isInteger(message.n) || message.n < 1 || message.n > MAX_GIFT) return;
  let delivered = false;
  for (const [other, p] of room.players) {
    // друг должен быть в игре прямо сейчас: свёрнутая игра ничего не присылает
    if (p.id !== message.to || other === socket || !p.joined || !p.state) continue;
    if (Date.now() - p.seen > 3000 || other.readyState !== other.OPEN) continue;
    send(other, { type: 'gift', from: player.id, n: message.n });
    delivered = true;
  }
  send(socket, { type: 'gifted', t: message.t, ok: delivered });
}

function tickDrops(room) {
  const now = Date.now();
  for (const drop of room.drops.values()) if (now >= drop.until) removeDrop(room, drop, 0);
}

// хаб: убираем протухшие объявления
function tickHub(room) {
  let changed = false;
  for (const [id, ad] of room.ads) {
    if (Date.now() - ad.t > HUB_AD_TTL) { room.ads.delete(id); changed = true; }
  }
  if (changed) sendAds(room);
}

const adList = (room) => [...room.ads.values()].map((a) => ({ id: a.id, nick: a.nick, c: a.c, g: a.g, l: a.l }));
function sendAds(room) {
  const message = { type: 'hads', ads: adList(room) };
  for (const socket of room.players.keys()) send(socket, message);
}

// текст реплики: без управляющих символов, до 120 знаков
function cleanChat(text) {
  if (typeof text !== 'string') return '';
  return [...text.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, ' ').replace(/\s+/g, ' ').trim()].slice(0, 120).join('');
}

// сообщения хаба; true, если сообщение было про хаб
function hubMessage(room, socket, player, message) {
  const now = Date.now();
  if (message.type === 'chat') {
    const text = cleanChat(message.t);
    if (!text || now - (player.lastChat || 0) < 1200) return true;
    if (nickIsBad(text)) { send(socket, { type: 'hnote', k: 'bad' }); return true; }
    player.lastChat = now;
    const line = { id: player.id, nick: player.nick, t: text };
    room.history.push(line);
    if (room.history.length > HUB_HISTORY) room.history.shift();
    for (const other of room.players.keys()) send(other, { type: 'hchat', ...line });
    return true;
  }
  if (message.type === 'lfg') { // повесить или снять объявление
    if (!message.on) { if (room.ads.delete(player.id)) sendAds(room); return true; }
    const g = Number.isInteger(message.g) && message.g >= 0 && message.g < HUB_GOALS ? message.g : 0;
    const l = Number.isFinite(message.l) ? Math.max(1, Math.min(99, Math.round(message.l))) : 1;
    const c = player.state ? player.state.c : (['knight', 'archer', 'mage'].includes(message.c) ? message.c : 'knight');
    room.ads.set(player.id, { id: player.id, nick: player.nick, c, g, l, t: now });
    sendAds(room);
    return true;
  }
  if (message.type === 'ask') { // "возьми меня к себе"
    if (now - (player.lastAsk || 0) < 3000 || !room.ads.has(message.to) || message.to === player.id) return true;
    player.lastAsk = now;
    for (const [other, p] of room.players) {
      if (p.id === message.to) send(other, { type: 'hask', from: player.id, nick: player.nick });
    }
    return true;
  }
  if (message.type === 'reply') { // хозяин объявления отвечает
    if (!room.ads.has(player.id)) return true;
    let asker = null;
    for (const [other, p] of room.players) if (p.id === message.to) asker = other;
    if (!asker) return true;
    if (!message.ok) { send(asker, { type: 'hnote', k: 'no', nick: player.nick }); return true; }
    const party = createRoom(newCode());
    if (!party) { send(socket, { type: 'hnote', k: 'busy' }); return true; }
    room.ads.delete(player.id);
    const asked = room.players.get(asker);
    if (asked) room.ads.delete(asked.id);
    sendAds(room);
    send(socket, { type: 'party', code: party.code });
    send(asker, { type: 'party', code: party.code });
    return true;
  }
  return false;
}

// 5 раз в секунду обходим все комнаты; давно пустые удаляем
setInterval(() => {
  for (const room of rooms.values()) {
    if (!room.players.size) {
      if (Date.now() - room.emptySince > EMPTY_ROOM_TTL) {
        rooms.delete(room.code);
        console.log(`Комната ${room.code} удалена: долго пустовала`);
        continue;
      }
    }
    if (room.hub) { tickHub(room); continue; }
    tickEnemies(room);
    tickBoss(room);
    tickDrops(room);
    tickSolo(room);
    shareSave(room);
  }
}, 200);

// ---------- API админки ----------
const failedLogins = new Map(); // ip -> { n, until }
const sha = (text) => crypto.createHash('sha256').update(String(text)).digest();
function passwordOk(pass) {
  return !!ADMIN_PASSWORD && crypto.timingSafeEqual(sha(pass), sha(ADMIN_PASSWORD));
}
function reply(response, code, data) {
  response.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(data));
}
function onlineCount() {
  let n = 0;
  for (const room of rooms.values()) n += room.players.size;
  return n;
}
function findPlayer(code, id) {
  const room = rooms.get(code);
  if (!room) return null;
  for (const [socket, player] of room.players) if (player.id === id) return { room, socket, player };
  return null;
}
let announceNumber = 0;
function kickSocket(socket, reason) {
  send(socket, { type: reason === 'ban' ? 'banned' : 'kicked', reason });
  setTimeout(() => socket.close(), 200);
}
function adminState() {
  const now = Date.now();
  return {
    now,
    uptime: Math.round((now - stats.start) / 1000),
    online: onlineCount(),
    friendSockets: presence.size,
    totalJoins: stats.joins,
    peak: stats.peak,
    hours: [...stats.hours.entries()].sort((a, b) => a[0] - b[0]).map(([h, v]) => ({ h: h * 3600000, joins: v.joins, peak: v.peak })),
    rooms: [...rooms.values()].map((room) => ({
      code: room.code,
      idleSec: room.players.size ? 0 : Math.round((now - room.emptySince) / 1000),
      players: [...room.players.values()].map((p) => ({
        id: p.id, nick: p.nick, pid: p.pid, ip: p.ip, cls: p.state ? p.state.c : '', sinceSec: Math.round((now - p.since) / 1000),
      })),
    })),
    bans: {
      pids: [...bans.pids.entries()].map(([value, v]) => ({ value, ...v })),
      ips: [...bans.ips.entries()].map(([value, v]) => ({ value, ...v })),
    },
    badWords,
    log: adminLog.slice(0, 60),
  };
}
function runAdmin(body) {
  const action = body.action;
  if (action === 'state') return adminState();
  if (action === 'kick') {
    const found = findPlayer(body.code, body.id);
    if (!found) return { error: 'Игрок уже вышел' };
    kickSocket(found.socket, 'kick');
    logEvent(`Админ выкинул ${found.player.nick} (${found.room.code})`);
    return { ok: true };
  }
  if (action === 'ban') {
    const found = findPlayer(body.code, body.id);
    if (!found) return { error: 'Игрок уже вышел' };
    const info = { reason: String(body.reason || '').slice(0, 60), nick: found.player.nick, time: Date.now() };
    const what = body.by === 'ip' ? 'ip' : body.by === 'both' ? 'both' : 'pid';
    if ((what === 'pid' || what === 'both') && found.player.pid) bans.pids.set(found.player.pid, info);
    if ((what === 'ip' || what === 'both') && found.player.ip && found.player.ip !== '?') bans.ips.set(found.player.ip, info);
    kickSocket(found.socket, 'ban');
    logEvent(`Админ забанил ${found.player.nick} (${what})`);
    return { ok: true };
  }
  if (action === 'unban') {
    const list = body.kind === 'ip' ? bans.ips : bans.pids;
    const done = list.delete(String(body.value));
    logEvent(`Админ снял бан: ${String(body.value).slice(0, 40)}`);
    return { ok: done };
  }
  if (action === 'close') {
    const room = rooms.get(body.code);
    if (!room) return { error: 'Комнаты нет' };
    for (const socket of room.players.keys()) kickSocket(socket, 'closed');
    logEvent(`Админ закрыл комнату ${room.code}`);
    return { ok: true };
  }
  if (action === 'announce') {
    const text = String(body.text || '').replace(/[\p{C}]/gu, '').trim().slice(0, 120);
    if (!text) return { error: 'Пустое сообщение' };
    announceNumber++;
    for (const socket of wss.clients) send(socket, { type: 'announce', n: announceNumber, text });
    logEvent(`Объявление: ${text}`);
    return { ok: true };
  }
  if (action === 'addword' || action === 'delword') {
    const word = String(body.word || '').toLowerCase().replace(/[^a-zа-яё]/g, '').slice(0, 20);
    if (word.length < 3) return { error: 'Слово слишком короткое' };
    const index = badWords.indexOf(word);
    if (action === 'addword' && index < 0) badWords.push(word);
    if (action === 'delword' && index >= 0) badWords.splice(index, 1);
    return { ok: true };
  }
  return { error: 'Неизвестное действие' };
}
function handleAdmin(request, response) {
  const ip = ipOf(request);
  const lock = failedLogins.get(ip);
  if (lock && lock.until > Date.now()) return reply(response, 429, { error: 'Слишком много попыток. Подожди несколько минут.' });
  let raw = '';
  request.on('data', (chunk) => {
    raw += chunk;
    if (raw.length > 2000) request.destroy();
  });
  request.on('end', () => {
    let body;
    try { body = JSON.parse(raw); } catch { return reply(response, 400, { error: 'Плохой запрос' }); }
    if (!ADMIN_PASSWORD) return reply(response, 503, { error: 'Админка выключена: задай ADMIN_PASSWORD в Render' });
    if (!body || !passwordOk(body.pass)) {
      const entry = failedLogins.get(ip) || { n: 0, until: 0 };
      entry.n++;
      if (entry.n >= 5) { entry.until = Date.now() + 10 * 60 * 1000; entry.n = 0; logEvent(`Неверный пароль админки, адрес ${ip}`); }
      failedLogins.set(ip, entry);
      return reply(response, 401, { error: 'Неверный пароль' });
    }
    failedLogins.delete(ip);
    reply(response, 200, runAdmin(body));
  });
}

// эта функция запускается каждый раз, когда кто-то подключается
wss.on('connection', (socket, request) => {
  socket.ip = ipOf(request);
  if (bans.ips.has(socket.ip)) { // адрес забанен: сообщаем и отключаем
    send(socket, { type: 'banned', reason: 'ban' });
    setTimeout(() => socket.close(), 200);
    return;
  }
  let room = null;   // пока игрок не назвал комнату, он никуда не входит
  let player = null;
  let friendly = null; // это соединение только для друзей, не для комнаты

  // игрок входит в комнату
  function enter(found, message) {
    room = found;
    player = { id: room.nextId++, pid: pidOf(message.key), nick: cleanNick(message.nick), state: null, joined: false, seen: 0, ip: socket.ip, since: Date.now() };
    stats.joins++;
    hourBucket().joins++;
    // новичку сообщаем код, его номер и кто уже в комнате
    const used = new Set([...room.players.values()].map((p) => p.slot));
    player.slot = 0; while (used.has(player.slot)) player.slot++;
    player.house = null;
    const alreadyHere = [...room.players.values()]
      .map((p) => ({ id: p.id, pid: p.pid, nick: p.nick, s: p.state, slot: p.slot, h: p.house }));
    room.players.set(socket, player);
    send(socket, { type: 'welcome', code: room.code, id: player.id, pid: player.pid, slot: player.slot, players: alreadyHere, hub: room.hub ? 1 : 0 });
    if (room.hub) send(socket, { type: 'hubinfo', chat: room.history, ads: adList(room) });
    sendToOthers(room, socket, { type: 'joined', id: player.id, pid: player.pid, nick: player.nick, slot: player.slot });
    const online = onlineCount();
    if (online > stats.peak) stats.peak = online;
    if (online > hourBucket().peak) hourBucket().peak = online;
    logEvent(`Вошёл ${player.nick} в комнату ${room.code}`);
    console.log(`Комната ${room.code}: вошёл игрок ${player.id}. В комнате: ${room.players.size}`);
  }

  // пришло сообщение от этого игрока
  socket.on('message', (text) => {
    let message;
    try { message = JSON.parse(text); } catch { return; } // мусор пропускаем
    if (!message) return;

    if (!room) {
      if (message.type === 'presence' ) { // "кто из моих друзей в игре?"
        const entry = friendly || { pid: '', nick: '', friends: new Set(), sent: '' };
        if (!readPresence(message, entry)) return;
        friendly = entry;
        presence.set(socket, entry);
        tellFriends();
        return;
      }
      if (friendly || (message.type !== 'create' && message.type !== 'join')) return;
      const wantedPid = pidOf(message.key);
      if (wantedPid && bans.pids.has(wantedPid)) { // забаненный телефон в комнаты не входит
        send(socket, { type: 'banned', reason: 'ban' });
        setTimeout(() => socket.close(), 200);
        return;
      }
      const result = findRoom(message);
      if (result.room) enter(result.room, message);
      else send(socket, { type: 'refused', reason: result.reason });
      return;
    }

    if (message.type === 'state') {        // где игрок
      const state = cleanState(message.s);
      if (!state) return;
      player.state = state;
      player.seen = Date.now();
      sendToOthers(room, socket, { type: 'state', id: player.id, s: state });

    } else if (message.type === 'profile') { // сменил ник
      player.nick = cleanNick(message.nick);
      sendToOthers(room, socket, { type: 'who', id: player.id, nick: player.nick });

    } else if (message.type === 'befriend') { // сказать игроку, что его добавили в друзья
      for (const [other, p] of room.players) {
        if (p.id === message.to && other !== socket) send(other, { type: 'befriend', id: player.id });
      }

    } else if (message.type === 'fx') {      // стрела, заклинание или взрыв: только показать
      const f = message.f;
      if (!Array.isArray(f) || f.length !== 9 || !f.every(Number.isFinite) || ![0, 1, 2].includes(f[0])) return;
      sendToOthers(room, socket, { type: 'fx', f });

    } else if (message.type === 'hello') { // игрок готов получить общий мир
      if (!goodList(message.list)) return;
      const alone = ![...room.players.values()].some((p) => p !== player && p.joined);
      // новый мир, если его ещё нет или игра обновилась и гоблинов стало другое число
      if (!room.enemies.length || (alone && room.enemies.length !== message.list.length)) {
        const merged = mergeLeft(room, message.list.length, message.left, message.bossLeft);
        room.enemies = createEnemies(message.list, merged.left);
      }
      if (!room.boss || alone) {
        // босса пересоздаём, только если изменились его числа в игре
        const { bossLeft } = mergeLeft(room, 0, [], message.bossLeft);
        const fresh = createBoss(message.boss, bossLeft);
        const same = room.boss && fresh && room.boss.max === fresh.max && room.boss.radius === fresh.radius;
        if (fresh && !same) room.boss = fresh;
      }
      player.joined = true;
      send(socket, {
        type: 'world',
        e: room.enemies.map((e) => [e.hp, secondsLeft(e), e.owner]),
        boss: room.boss ? bossMessage(room, 'state') : null,
        drops: [...room.drops.values()].map(publicDrop),
      });
      room.restored = null; // сохранение применено
      send(socket, { type: 'save', world: worldSnapshot(room) });

    } else if (message.type === 'house') { // дом игрока: открыт ли и какая мебель
      const f = Array.isArray(message.f) ? message.f.slice(0, 60) : [];
      const ok = f.filter((r) => Array.isArray(r) && (r.length === 4 || r.length === 5) && Number.isInteger(r[0]) && r[0] >= 0 && r[0] < 40
        && Number.isFinite(r[1]) && Number.isFinite(r[2]) && Number.isFinite(r[3]) && Math.abs(r[1]) < 20 && Math.abs(r[2]) < 20)
        .map((r) => [r[0], Math.round(r[1] * 2) / 2, Math.round(r[2] * 2) / 2, ((Math.round(r[3]) % 4) + 4) % 4, Number.isInteger(r[4]) && r[4] >= 0 && r[4] < 1000 ? r[4] : 0]);
      const w = {};
      if (message.w && typeof message.w === 'object') {
        for (const key of Object.keys(message.w).slice(0, 12)) {
          const arr = message.w[key];
          if (Array.isArray(arr)) w[key.slice(0, 6)] = arr.slice(0, 3).filter((v) => typeof v === 'string' && /^[a-z0-9]{1,14}$/.test(v));
        }
      }
      player.house = { o: message.open ? 1 : 0, f: ok, w };
      sendToOthers(room, socket, { type: 'hhouse', id: player.id, h: player.house });

    } else if (room.hub && hubMessage(room, socket, player, message)) {
      return;

    } else if (!player.joined) {
      return;

    } else if (message.type === 'hit') {   // игрок ударил гоблина
      handleHit(room, player, message);

    } else if (message.type === 'own') {   // хозяин прислал положения своих гоблинов
      if (!Array.isArray(message.e) || message.e.length > 64) return;
      const accepted = [];
      for (const item of message.e) {
        if (!Array.isArray(item) || item.length !== 5 || !item.every(Number.isFinite)) continue;
        const enemy = findEnemy(room, item[0]);
        if (!enemy || enemy.owner !== player.id) continue; // не хозяин: не верим
        enemy.x = item[1];
        enemy.z = item[2];
        accepted.push(item);
      }
      if (!accepted.length) return;
      for (const [other, p] of room.players) if (other !== socket && p.joined) send(other, { type: 'pos', e: accepted });

    } else if (message.type === 'bhit') {  // игрок ударил босса или кристалл
      handleBossHit(room, player, message);

    } else if (message.type === 'bpose') { // хозяин прислал, что делает босс
      const b = message.b;
      const boss = room.boss;
      if (!boss || boss.deadUntil || boss.owner !== player.id) return;
      if (!Array.isArray(b) || b.length !== 11 || !b.every(Number.isFinite)) return;
      if (![0, 1, 2, 3].includes(b[3]) || ![0, 1, 2].includes(b[4])) return;
      for (const [other, p] of room.players) if (other !== socket && p.joined) send(other, { type: 'bpose', b });

    } else if (message.type === 'drop') {  // игрок выбросил вещь
      handleDrop(room, player, message);

    } else if (message.type === 'take') {  // игрок хочет поднять вещь
      handleTake(room, player, message);

    } else if (message.type === 'lair') {  // игрок у двери выбрал: соло или звать друзей
      handleLair(room, socket, player, message);

    } else if (message.type === 'quick') { // быстрое сообщение: только номер из списка, не чаще раза в секунду
      const now = Date.now();
      if (!Number.isInteger(message.k) || message.k < 0 || message.k > 7 || now - (player.lastQuick || 0) < 900) return;
      player.lastQuick = now;
      sendToOthers(room, socket, { type: 'quick', id: player.id, k: message.k });

    } else if (message.type === 'gift') {  // игрок передаёт монеты
      handleGift(room, socket, player, message);

    } else if (message.type === 'wake') {  // нужен гоблин для сюжетного задания
      const enemy = findEnemy(room, message.i);
      if (enemy && enemy.deadUntil) respawn(room, message.i);
    }
  });

  // игрок закрыл игру или пропала связь
  socket.on('close', () => {
    presence.delete(socket);
    if (!room) return;
    room.players.delete(socket);
    if (!room.players.size) room.emptySince = Date.now();
    if (room.hub && room.ads.delete(player.id)) sendAds(room);
    logEvent(`Вышел ${player.nick} из комнаты ${room.code}`);
    sendToOthers(room, socket, { type: 'leave', id: player.id });
    console.log(`Комната ${room.code}: вышел игрок ${player.id}. В комнате: ${room.players.size}`);
  });
  socket.on('error', () => {}); // ошибка одного соединения не должна ронять сервер

  // отметка "живой" для проверки ниже
  socket.alive = true;
  socket.on('pong', () => { socket.alive = true; });
});

// Если телефон просто пропал из сети, событие close может не прийти.
// Поэтому раз в 10 секунд "пингуем" всех и отключаем тех, кто не ответил.
setInterval(() => {
  for (const socket of wss.clients) {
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
