// СЕТЬ НА СТОРОНЕ ИГРОКА (работает в браузере)
// Отправляет серверу, где стоим мы, рисует фигурки остальных и держит общих гоблинов и босса.
// Ещё здесь экран комнат (создать мир или войти по коду из 4 букв),
// ник, список друзей и сохранения миров. Всё это хранится в памяти телефона.
// Игра вызывает setupNet один раз и передаёт "game": то, что нам от неё нужно:
//   game.myState()            где мы и кто мы
//   game.makeAvatar(класс, имя)  создать фигурку другого игрока
//   game.say(текст, секунды)  показать сообщение на экране
//   game.enemies              что можно делать с гоблинами (умер, вернулся, ранен)
//   game.drops                что делать с общими вещами на земле
//   game.fx(данные)           показать стрелу, заклинание или взрыв друга
//   game.bank                 получить монеты или вернуть непринятые
//   game.lair                 зов на помощь и ответ сервера у двери логова
//   game.play()               начать игру (как кнопка "Начать игру")

window.setupNet = function (game) {
  const SEND_EVERY = 1 / 15; // 15 раз в секунду: достаточно плавно и почти не тратит трафик

  const others = new Map(); // номер игрока -> всё, что мы о нём знаем
  let socket = null;
  let sendTimer = 0;

  // общий мир
  const enemies = game.enemies;
  const owners = [];       // для каждого гоблина: номер игрока-хозяина
  const remotePose = [];   // положение гоблина, присланное его хозяином
  let myId = 0;
  let mySlotN = 0;
  let inWorld = false;     // true, когда сервер прислал состояние мира
  let bossShared = false;  // сервер ведёт общего босса
  let bossOwner = 0;       // кто сейчас водит босса
  let bossSolo = 0;        // кто заперся с боссом один на один
  let bossRemote = null;   // что делает босс по словам хозяина

  // комната
  const LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ'; // такие же, как на сервере
  const MAX_PLAYERS = 4;
  let request = null;  // что просим у сервера; null значит играем одни
  let roomCode = '';   // код комнаты, в которую нас впустили
  let retryTimer = 0;
  let online = false;
  let hubOn = false;
  let hubBack = '';          // комната, в которой мы были до хаба
  let partyJoin = false;
  let hubAds = [];
  let hubMine = -1;          // моя цель в объявлении, -1 если не объявлено
  let hubPick = 0;
  const hubLog = [];
  let myPid = '';           // мой короткий номер, его видят друзья
  const people = new Map(); // кто в комнате: номер -> { pid, nick }

  // ---------- память телефона ----------
  const MAX_FRIENDS = 30;
  const MAX_WORLDS = 5; // сколько сохранений миров помним

  function readStored(name) {
    try { return JSON.parse(localStorage.getItem(name)); } catch { return null; }
  }
  function writeStored(name, value) {
    try { localStorage.setItem(name, JSON.stringify(value)); } catch { /* память недоступна */ }
  }

  const goodCode = (code) => typeof code === 'string' && code.length === 4 && [...code].every((c) => LETTERS.includes(c));
  const cleanNick = (nick) => [...String(nick || '').replace(/\s+/g, ' ').trim()].slice(0, 12).join('').trim();

  // секретный ключ телефона: по нему сервер узнаёт нас
  const newKey = () => [...crypto.getRandomValues(new Uint8Array(16))].map((v) => v.toString(16).padStart(2, '0')).join('');

  // профиль: ключ, ник, друзья и код "моего мира". Всё проверяем: память могла испортиться
  function cleanProfile(data) {
    const p = data && typeof data === 'object' ? data : {};
    return {
      key: /^[0-9a-f]{32}$/.test(p.key) ? p.key : newKey(),
      nick: cleanNick(p.nick) || 'Игрок' + (100 + Math.floor(Math.random() * 900)),
      friends: (Array.isArray(p.friends) ? p.friends : [])
        .filter((f) => f && /^[0-9a-f]{12}$/.test(f.id))
        .slice(0, MAX_FRIENDS)
        .map((f) => ({ id: f.id, nick: cleanNick(f.nick) || 'Игрок' })),
      myWorld: goodCode(p.myWorld) ? p.myWorld : '',
    };
  }
  let profile = cleanProfile(readStored('knight-profile'));
  const saveProfile = () => writeStored('knight-profile', profile);
  saveProfile();

  const isFriend = (pid) => profile.friends.some((f) => f.id === pid);

  // сохранения миров: код комнаты -> кто убит и до какого времени
  function loadWorld(code) {
    const all = readStored('knight-worlds');
    return (all && all[code]) || null;
  }
  function storeWorld(code, world) {
    const all = readStored('knight-worlds') || {};
    all[code] = { ...world, at: Date.now() };
    // оставляем только самые свежие
    const fresh = Object.entries(all).sort((a, b) => b[1].at - a[1].at).slice(0, MAX_WORLDS);
    writeStored('knight-worlds', Object.fromEntries(fresh));
  }

  // был ли у нас этот мир: тогда после перезапуска сервера его можно восстановить
  const knowWorld = (code) => code === profile.myWorld || !!loadWorld(code);

  const FRIEND_ICON = '<svg class="li" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><circle cx="9" cy="8.5" r="3"/><path d="M3.5 19c.5-3.2 2.8-5 5.5-5s5 1.8 5.5 5M18 8v6M15 11h6"/></svg>';
  // маленькая строчка состояния сети под кнопкой меню
  const badge = document.createElement('div');
  badge.style.cssText = 'position:absolute;right:40px;top:90px;font-size:11px;color:#8fd8ff;text-shadow:0 1px 3px #000;pointer-events:none';
  document.getElementById('game').appendChild(badge);
  function showBadge() {
    if (hubOn) badge.textContent = 'Хаб' + (online ? ' · здесь ' + (others.size + 1) : ' · нет связи…');
    else if (!roomCode) badge.textContent = '';
    else badge.textContent = 'Комната ' + roomCode + (online ? ' · игроков ' + (others.size + 1) : ' · нет связи…');
    menuButton.innerHTML = FRIEND_ICON;
    menuButton.title = roomCode ? 'Комната ' + roomCode : 'Играть с другом';
  }

  // ---------- соединение ----------
  function connect() {
    // тот же адрес, с которого открыта игра. Для https нужен wss
    const protocol = location.protocol === 'https:' ? 'wss://' : 'ws://';
    const mySocket = new WebSocket(protocol + location.host);
    socket = mySocket;

    // сначала говорим, в какую комнату хотим и кто мы
    mySocket.onopen = () => mySocket.send(JSON.stringify({
      ...request,
      key: profile.key,
      nick: profile.nick,
      world: request.restore ? loadWorld(request.code) : null,
    }));

    mySocket.onmessage = (event) => {
      if (mySocket !== socket) return; // опоздавшее сообщение из старой комнаты
      const message = JSON.parse(event.data);
      if (message.type === 'refused') {
        refused(message.reason);
        return;
      }
      if (message.type === 'announce') { showAnnounce(message); return; }
      if (message.type === 'kicked' || message.type === 'banned') {
        // не пытаемся входить снова: иначе игрок будет стучаться каждые две секунды
        leave();
        screenHome(message.type === 'banned' ? 'Доступ к игре закрыт администратором.'
          : message.reason === 'closed' ? 'Комнату закрыл администратор.' : 'Администратор отключил тебя от комнаты.');
        return;
      }
      if (message.type === 'welcome') {
        myId = message.id;
        mySlotN = message.slot || 0;
        if (game.houseHello) setTimeout(game.houseHello, 300);
        myPid = message.pid;
        online = true;
        people.clear();
        for (const p of message.players) meet(p);
        if (message.hub) {
          // хаб: врагов и общего мира нет, просто видим друг друга
          for (const p of message.players) if (p.s) receive(p.id, p.s);
        } else {
          entered(message.code);
          for (const p of message.players) if (p.s) receive(p.id, p.s);
          const { left, bossLeft } = enemies.cooldowns();
          mySocket.send(JSON.stringify({ type: 'hello', list: enemies.list(), boss: enemies.bossInfo(), left, bossLeft }));
        }
      } else if (hubMessage(message)) {
        // сообщение хаба разобрано
      } else if (message.type === 'state') {
        receive(message.id, message.s);
      } else if (message.type === 'joined') {
        meet(message);
        refresh();
      } else if (message.type === 'hhouse') {   // друг обновил свой дом
        const who = people.get(message.id);
        if (who) { who.h = message.h; if (game.houseSeen) game.houseSeen(message.id); }
      } else if (message.type === 'who') {      // кто-то сменил ник
        rename(message.id, message.nick);
      } else if (message.type === 'befriend') { // нас добавили в друзья
        const who = people.get(message.id);
        if (who) {
          game.say(isFriend(who.pid) ? who.nick + ' добавил тебя в друзья'
            : who.nick + ' добавил тебя в друзья. Ответь: меню, комната, «Игроки»', 5);
        }
      } else if (message.type === 'quick') {    // быстрое сообщение друга
        if (game.quickIn) game.quickIn(nickOf(message.id), message.k);
      } else if (message.type === 'fx') {       // друг выстрелил или взорвал
        game.fx(message.f);
      } else if (message.type === 'called') {   // друг зовёт на босса
        game.lair.called(nickOf(message.from));
      } else if (message.type === 'lair') {     // ответ на наш выбор у двери
        game.lair.reply(message, message.by ? nickOf(message.by) : '');
      } else if (message.type === 'gift') {     // нам передали монеты
        game.bank.receive(message.n, nickOf(message.from));
      } else if (message.type === 'gifted') {   // дошли ли наши монеты
        const n = gifts.get(message.t);
        gifts.delete(message.t);
        if (n && !message.ok) game.bank.refund(n);
      } else if (message.type === 'save') {     // свежее сохранение мира
        storeWorld(roomCode, message.world);
      } else if (message.type === 'leave') {
        game.say(nickOf(message.id) + ' вышел', 2);
        if (game.houseGone) game.houseGone(message.id);
        { const o = others.get(message.id); if (o && game.tpFx) game.tpFx(o.now.x, o.now.z, o.now.y || 0); }
        remove(message.id);
        people.delete(message.id);
        refresh();
      } else {
        world(message);
      }
      showBadge();
    };

    // связь пропала: убираем чужие фигурки и через 2 секунды пробуем снова
    mySocket.onclose = () => {
      if (mySocket !== socket) return; // мы сами закрыли это соединение
      dropWorld();
      if (request) retryTimer = setTimeout(connect, 2000);
    };
  }

  // забыть всё про общий мир: гоблины и босс снова свои, как в одиночной игре
  function dropWorld() {
    const wasShared = inWorld;
    online = false;
    inWorld = false;
    if (bossShared) enemies.bossOffline();
    if (wasShared) enemies.offline();
    bossShared = false;
    bossSolo = 0;
    bossOwner = 0;
    bossRemote = null;
    owners.length = 0;
    remotePose.length = 0;
    for (const id of [...others.keys()]) remove(id);
    game.drops.clear(); // общие вещи остались на сервере
    gifts.clear();
    people.clear();
    showBadge();
    refresh();
  }

  // сервер впустил нас в комнату
  function entered(code) {
    const first = roomCode !== code;
    roomCode = code;
    // только что созданный мир становится "моим": его код постоянный
    if (request.type === 'create') {
      profile.myWorld = code;
      saveProfile();
    }
    // если связь пропадёт, будем проситься обратно в эту же комнату
    request = { type: 'join', code, restore: true };
    remember(code);
    if (first && !lobby.hidden) screenRoom();
    if (partyJoin) { partyJoin = false; game.say('Вы в комнате ' + code + '. Вперёд, команда!', 4); }
  }

  // объявление от администратора: показываем один раз, даже если оно пришло по двум соединениям
  let lastAnnounce = 0;
  function showAnnounce(message) {
    if (!Number.isInteger(message.n) || message.n <= lastAnnounce || typeof message.text !== 'string') return;
    lastAnnounce = message.n;
    game.say('Объявление: ' + message.text.slice(0, 120), 8);
  }

  // сервер не впустил
  function refused(reason) {
    if (hubOn) {
      game.say(reason === 'full' ? 'В хабе сейчас очень людно, попробуй позже' : 'Хаб сейчас недоступен', 3);
      game.hubGone();
      leave();
      return;
    }
    // уже были в комнате (например, она пока занята нашим же "зависшим" соединением):
    // не сдаёмся, а пробуем ещё раз
    if (roomCode) {
      socket.close();
      return;
    }
    leave();
    const text = {
      noroom: 'Комнаты с таким кодом нет. Проверь буквы.',
      full: 'В комнате уже ' + MAX_PLAYERS + ' игрока, мест нет.',
      busy: 'На сервере слишком много комнат. Попробуй позже.',
    }[reason] || 'Не получилось войти.';
    screenHome(text);
  }

  // начать вход: { type: 'create' } или { type: 'join', code, restore }
  function join(wanted) {
    leave();
    request = wanted;
    screenWait();
    connect();
  }

  // выйти из комнаты и играть одному
  function leave() {
    if (hubOn) { hubOn = false; hubHide(); game.hubGone(); }
    clearTimeout(retryTimer);
    request = null;
    roomCode = '';
    const old = socket;
    socket = null;
    if (old) old.close();
    dropWorld();
    remember('');
  }

  // Запоминаем комнату: в адресе страницы и в памяти телефона.
  // Тогда после обновления страницы мы вернёмся в неё сами.
  function remember(code) {
    try {
      if (code) localStorage.setItem('knight-room', code);
      else localStorage.removeItem('knight-room');
    } catch { /* память недоступна: не страшно */ }
    history.replaceState(null, '', code ? '?room=' + code : location.pathname);
  }

  // ---------- экран комнат ----------

  // ---------- кто в комнате ----------
  function meet(p) {
    people.set(p.id, { pid: p.pid, nick: p.nick, slot: p.slot || 0, h: p.h || null });
    // друг мог сменить ник: запоминаем новый
    const friend = profile.friends.find((f) => f.id === p.pid);
    if (friend && friend.nick !== p.nick) {
      friend.nick = p.nick;
      saveProfile();
    }
  }
  const nickOf = (id) => (people.has(id) ? people.get(id).nick : 'Игрок ' + id);

  function rename(id, nick) {
    const who = people.get(id);
    if (!who) return;
    meet({ id, pid: who.pid, nick });
    const other = others.get(id);
    if (other) {                 // перерисовываем табличку над головой
      other.avatar.remove();
      other.avatar = game.makeAvatar(other.kind, nick);
    }
    refresh();
  }

  // ---------- друзья ----------
  // Отдельное маленькое соединение: по нему сервер сообщает, кто из друзей в игре.
  // Открываем его, только если друзья есть.
  let friendSocket = null;
  let friendTimer = 0;
  let friendStatus = new Map(); // pid -> { online, room }

  function syncFriends() {
    clearTimeout(friendTimer);
    if (!profile.friends.length) {
      const old = friendSocket;
      friendSocket = null;
      if (old) old.close();
      friendStatus = new Map();
      return;
    }
    const hello = () => friendSocket.send(JSON.stringify({
      type: 'presence', key: profile.key, nick: profile.nick, friends: profile.friends.map((f) => f.id),
    }));
    if (friendSocket) {
      if (friendSocket.readyState === WebSocket.OPEN) hello();
      return; // если ещё подключается, отправим в onopen
    }
    const protocol = location.protocol === 'https:' ? 'wss://' : 'ws://';
    const mine = new WebSocket(protocol + location.host);
    friendSocket = mine;
    mine.onopen = () => { if (mine === friendSocket) hello(); };
    mine.onmessage = (event) => {
      if (mine !== friendSocket) return;
      const message = JSON.parse(event.data);
      if (message.type === 'announce') { showAnnounce(message); return; }
      if (message.type !== 'friends') return;
      const next = new Map();
      for (const item of message.list) {
        next.set(item.id, item);
        const friend = profile.friends.find((f) => f.id === item.id);
        if (!friend || !item.online) continue;
        friend.nick = item.nick;
        const before = friendStatus.get(item.id);
        if (before && !before.online) game.say(item.nick + ' теперь в игре', 3);
      }
      friendStatus = next;
      saveProfile();
      refresh();
    };
    mine.onclose = () => {
      if (mine !== friendSocket) return;
      friendSocket = null;
      friendStatus = new Map();
      refresh();
      friendTimer = setTimeout(syncFriends, 5000);
    };
  }

  const friendsOnline = () => profile.friends.filter((f) => friendStatus.get(f.id)?.online).length;

  function addFriend(id) {
    const who = people.get(id);
    if (!who || !who.pid) return;
    if (!isFriend(who.pid)) {
      if (profile.friends.length >= MAX_FRIENDS) {
        game.say('Список друзей полон: ' + MAX_FRIENDS, 3);
        return;
      }
      profile.friends.push({ id: who.pid, nick: who.nick });
      saveProfile();
      syncFriends();
    }
    if (connected()) socket.send(JSON.stringify({ type: 'befriend', to: id }));
  }

  function removeFriend(pid) {
    profile.friends = profile.friends.filter((f) => f.id !== pid);
    saveProfile();
    syncFriends();
  }

  function changeNick() {
    // обычное окошко телефона: в нём работает любая клавиатура
    const answer = window.prompt('Твой ник (до 12 знаков):', profile.nick);
    const nick = cleanNick(answer);
    if (!nick) return;
    profile.nick = nick;
    saveProfile();
    if (connected() && roomCode) socket.send(JSON.stringify({ type: 'profile', nick }));
    syncFriends();
  }

  const style = document.createElement('style');
  style.textContent = `
#lobby{position:absolute;inset:0;z-index:7;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:9px;padding:8px;background:rgba(7,4,20,.96);text-align:center}
#lobby h2{margin:0;font-size:21px;color:var(--gold)}
#lobby p{margin:0;font-size:13px;color:#cfc6ee;max-width:420px}
#lobby .act{min-width:230px;min-height:42px;font-size:16px}
#lobby .row{display:flex;gap:10px}#lobby .row .act{min-width:150px}
#lobby .cells{display:flex;gap:8px}
#lobby .cells b{width:44px;height:48px;line-height:48px;font-size:28px;border:2px solid var(--gold);border-radius:6px;color:#fff;background:#150f30}
#lobby .keys{display:grid;grid-template-columns:repeat(8,48px);gap:5px}
#lobby .keys button{height:40px;font-size:18px;font-weight:bold;color:#fff;background:#2a2154;border:1px solid #6f60b0;border-radius:5px;padding:0}
#lobby .big{font-size:46px;letter-spacing:10px;font-weight:bold;color:#fff;user-select:text;-webkit-user-select:text}
#lobby .link{font-size:11px;user-select:text;-webkit-user-select:text;word-break:break-all}
#lobby .row{align-items:center;justify-content:center}
#lobby .act.slim,#lobby .row .act.slim{min-width:0;min-height:34px;font-size:13px;padding:4px 12px;flex:none}
#lobby .person{display:flex;align-items:center;gap:8px;width:min(460px,100%)}
#lobby .person div{flex:1;min-width:0;text-align:left;line-height:1.25}
#lobby .person b{display:block;color:#fff;font-size:15px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#lobby .person small{font-size:11px;color:#a99fd0}#lobby .person small.on{color:#8dff9a}
#main .act{min-height:40px}`;
  document.head.appendChild(style);

  const lobby = document.createElement('div');
  lobby.id = 'lobby';
  lobby.hidden = true;
  document.getElementById('game').appendChild(lobby);

  // кнопка в главном меню, сразу под "Начать игру"
  const menuButton = document.createElement('button');
  menuButton.className = 'ibtn big';menuButton.title = 'Играть с другом';
  menuButton.id = 'friends';
  document.getElementById('play').after(menuButton);
  menuButton.addEventListener('click', () => {
    if (roomCode) screenRoom();
    else if (request) screenWait();
    else screenHome('');
  });

  // маленькие помощники, чтобы собирать экраны
  function element(tag, text, className) {
    const node = document.createElement(tag);
    if (text) node.textContent = text;
    if (className) node.className = className;
    return node;
  }
  function button(text, id, onClick) {
    const node = element('button', text, 'act');
    node.id = id;
    node.addEventListener('click', onClick);
    return node;
  }
  function row(...nodes) {
    const node = element('div', '', 'row');
    node.append(...nodes);
    return node;
  }
  // redraw: как перерисовать открытый экран, когда что-то изменилось
  let redraw = null;
  function show(...nodes) {
    redraw = null;
    lobby.replaceChildren(...nodes);
    lobby.hidden = false;
  }
  const hide = () => { redraw = null; lobby.hidden = true; };
  const refresh = () => { if (redraw && !lobby.hidden) redraw(); };
  function slim(text, id, onClick) {
    const node = button(text, id, onClick);
    node.classList.add('slim');
    return node;
  }
  // строка списка: имя, подпись и кнопки
  function person(nick, note, isOnline, ...buttons) {
    const node = element('div', '', 'person');
    const text = element('div');
    text.append(element('b', nick), element('small', note, isOnline ? 'on' : ''));
    node.append(text, ...buttons);
    return node;
  }

  function screenHome(error) {
    const note = element('p', error || 'Один создаёт мир и говорит другу код. Друг вводит код и заходит.');
    if (error) note.style.color = '#ff9a8a';

    // "Мой мир" с постоянным кодом и кнопка начать новый (спрашиваем дважды)
    let worlds;
    if (profile.myWorld) {
      const mine = profile.myWorld;
      let armed = false;
      const fresh = button('Новый мир', 'lcreate', () => {
        if (!armed) {
          armed = true;
          fresh.textContent = 'Точно новый код?';
        } else join({ type: 'create' });
      });
      worlds = row(button('Мой мир ' + mine, 'lmine', () => join({ type: 'join', code: mine, restore: true })), fresh);
    } else {
      worlds = button('Создать мир', 'lcreate', () => join({ type: 'create' }));
    }

    const count = friendsOnline();
    show(
      element('h2', 'Играть с другом'),
      row(
        element('p', 'Твой ник: ' + profile.nick),
        slim('Изменить', 'lnick', () => { changeNick(); screenHome(''); }),
      ),
      note,
      worlds,
      button('Ввести код', 'lenter', () => screenCode('')),
      row(
        button(count ? 'Друзья · в игре ' + count : 'Друзья', 'lfriends', () => screenFriends(0, () => screenHome(''))),
        button('Назад', 'lback', hide),
      ),
    );
    // не перерисовываем, пока висит сообщение об ошибке или вопрос "точно?"
    redraw = () => {
      const node = lobby.querySelector('#lfriends');
      const now = friendsOnline();
      if (node) node.textContent = now ? 'Друзья · в игре ' + now : 'Друзья';
    };
  }

  // кто сейчас в комнате: отсюда добавляют в друзья
  function screenPeople() {
    const rows = [...people].map(([id, who]) => {
      if (who.pid && who.pid === myPid) return person(who.nick, 'это твой телефон', false);
      if (isFriend(who.pid)) return person(who.nick, 'уже в твоих друзьях', true);
      return person(who.nick, 'в комнате', false, slim('В друзья', 'ladd' + id, () => {
        addFriend(id);
        screenPeople();
      }));
    });
    show(
      element('h2', 'В комнате ' + roomCode),
      ...(rows.length ? rows : [element('p', 'Пока ты здесь один. Позови друга по коду.')]),
      element('p', 'Чтобы видеть, кто в игре, добавьте друг друга оба.'),
      button('Назад', 'lback', screenRoom),
    );
    redraw = screenPeople;
  }

  // список друзей по 4 на странице (прокрутка в повёрнутом экране не работает)
  function screenFriends(page, back, armed) {
    const PER_PAGE = 4;
    const sorted = [...profile.friends].sort((a, b) => !!friendStatus.get(b.id)?.online - !!friendStatus.get(a.id)?.online);
    const pages = Math.max(1, Math.ceil(sorted.length / PER_PAGE));
    page = Math.min(Math.max(0, page), pages - 1);

    const rows = sorted.slice(page * PER_PAGE, (page + 1) * PER_PAGE).map((friend) => {
      const status = friendStatus.get(friend.id);
      const isOnline = !!status?.online;
      let note = 'не в игре или ещё не добавил тебя';
      if (isOnline) {
        note = !status.room ? 'в игре, не в комнате'
          : status.room === roomCode ? 'в твоей комнате' : 'в комнате ' + status.room;
      }
      const buttons = [];
      if (isOnline && status.room && status.room !== roomCode) {
        buttons.push(slim('Зайти', 'lgo' + friend.id, () => join({ type: 'join', code: status.room, restore: false })));
      }
      buttons.push(slim(armed === friend.id ? 'Точно?' : 'Удалить', 'ldel' + friend.id, () => {
        if (armed !== friend.id) screenFriends(page, back, friend.id);
        else {
          removeFriend(friend.id);
          screenFriends(page, back);
        }
      }));
      return person(friend.nick, note, isOnline, ...buttons);
    });

    const bottom = [button('Назад', 'lback', back)];
    if (pages > 1) {
      bottom.unshift(slim('‹', 'lprev', () => screenFriends(page - 1, back)), element('p', page + 1 + ' / ' + pages));
      bottom.splice(2, 0, slim('›', 'lnext', () => screenFriends(page + 1, back)));
    }
    show(
      element('h2', 'Друзья'),
      ...(rows.length ? rows : [element('p', 'Пока никого. Зайдите в одну комнату, нажмите «Игроки» и «В друзья» (оба).')]),
      row(...bottom),
    );
    redraw = () => screenFriends(page, back, armed);
  }

  // своя клавиатура: телефонная закрывала бы половину повёрнутого экрана
  function screenCode(typed) {
    const cells = element('div', '', 'cells');
    for (let i = 0; i < 4; i++) cells.append(element('b', typed[i] || ''));
    const keys = element('div', '', 'keys');
    for (const letter of LETTERS) {
      const key = element('button', letter);
      key.addEventListener('click', () => {
        const code = typed + letter;
        if (code.length < 4) screenCode(code);
        else join({ type: 'join', code, restore: knowWorld(code) }); // четвёртая буква: сразу входим
      });
      keys.append(key);
    }
    show(
      element('h2', 'Введи код друга'),
      cells,
      keys,
      row(
        button('Стереть', 'lerase', () => screenCode(typed.slice(0, -1))),
        button('Назад', 'lback', () => screenHome('')),
      ),
    );
  }

  function screenWait() {
    show(
      element('h2', 'Подключаюсь…'),
      element('p', 'Если бесплатный сервер спал, он просыпается около минуты.'),
      button('Отмена', 'lcancel', () => { leave(); screenHome(''); }),
    );
  }

  function screenRoom() {
    const address = location.origin + location.pathname + '?room=' + roomCode;
    const copy = button('Скопировать ссылку', 'lcopy', () => {
      const done = () => { copy.textContent = 'Ссылка скопирована'; };
      // если копировать нельзя (например, нет https), показываем ссылку текстом
      const manual = () => { copy.replaceWith(element('p', address, 'link')); };
      if (navigator.clipboard) navigator.clipboard.writeText(address).then(done, manual);
      else manual();
    });
    show(
      element('h2', 'Код комнаты'),
      element('div', roomCode, 'big'),
      element('p', 'Скажи другу эти 4 буквы или отправь ссылку. Мест в комнате: ' + MAX_PLAYERS + '.'),
      button('Играть', 'lplay', () => { hide(); game.play(); }),
      row(
        copy,
        button('Выйти из комнаты', 'lleave', () => { leave(); screenHome(''); }),
      ),
      row(
        slim('Игроки', 'lpeople', screenPeople),
        slim('Друзья', 'lfriends', () => screenFriends(0, screenRoom)),
        slim('Назад', 'lback', hide),
      ),
    );
  }

  // ---------- сообщения об общем мире ----------
  function world(message) {
    if (message.type === 'world') {        // всё состояние мира при входе
      message.e.forEach(([hp, left, owner], i) => {
        owners[i] = owner;
        enemies.sync(i, hp, left);
      });
      inWorld = true;
      game.drops.clear();
      for (const d of message.drops || []) game.drops.add(d); // вещи, что уже лежат
      if (message.boss) {
        bossShared = true;
        bossOwner = message.boss.owner;
        bossSolo = message.boss.solo || 0;
        enemies.bossState(message.boss, true, false);
      }
    } else if (!inWorld) {
      return;
    } else if (message.type === 'drop') {  // кто-то выбросил вещь (может, и мы)
      const mine = message.d.owner === myId;
      if (game.drops.add(message.d, message.from) && !mine) {
        game.say(nickOf(message.d.owner) + ' выбросил: ' + game.drops.name(message.d.id), 2);
      }
    } else if (message.type === 'gone') {  // вещь подобрали или она пропала
      game.drops.remove(message.k);
      if (message.by === myId) game.drops.gain(message.d);
      else if (message.by && message.d.owner === myId) {
        game.say(nickOf(message.by) + ' подобрал: ' + game.drops.name(message.d.id), 2.5);
      }
    } else if (message.type === 'hp') {    // кто-то ранил гоблина
      // свой удар мы уже показали, поэтому вздрагиваем только от чужого
      enemies.setHp(message.i, message.hp, message.f && message.by !== myId);
    } else if (message.type === 'die') {   // гоблин умер у всех сразу
      remotePose[message.i] = null;
      enemies.kill(message.i, message.left, message.by.includes(myId));
    } else if (message.type === 'respawn') {
      remotePose[message.i] = null;
      enemies.respawn(message.i);
    } else if (message.type === 'owner') { // сменились хозяева
      for (const [i, owner] of message.o) {
        owners[i] = owner;
        remotePose[i] = null;
      }
    } else if (message.type === 'boss') {  // всё важное о боссе
      if (message.owner !== bossOwner || message.ev === 'reset') bossRemote = null;
      bossOwner = message.owner;
      bossSolo = message.solo || 0;
      if (message.ev === 'die') enemies.bossDie(message.left, message.by.includes(myId));
      else {
        if (message.ev === 'reset') enemies.bossReset();
        enemies.bossState(message, message.ev === 'reset', message.hitter !== myId);
      }
    } else if (message.type === 'bpose') { // что босс делает прямо сейчас
      const [x, z, r, m, v, t, tx, tz, fx, fz, n] = message.b;
      bossRemote = { x, z, r, m, v, t, tx, tz, fx, fz, n, time: performance.now() };
    } else if (message.type === 'pos') {   // положения чужих гоблинов
      const time = performance.now();
      for (const [i, x, z, r, w] of message.e) remotePose[i] = { x, z, r, w, time };
    }
  }

  const connected = () => !!socket && socket.readyState === WebSocket.OPEN;
  const ready = () => inWorld && connected();

  // ---------- что игра спрашивает про гоблинов ----------
  // ударили гоблина: true значит "здоровье посчитает сервер"
  function hit(i, damage, flinch) {
    if (!ready()) return false;
    socket.send(JSON.stringify({ type: 'hit', i, d: damage, f: flinch ? 1 : 0 }));
    return true;
  }

  // если гоблином управляет другой, вернуть его положение; иначе null (считаем сами)
  function remote(i) {
    const pose = remotePose[i];
    if (!inWorld || !owners[i] || owners[i] === myId || !pose) return null;
    return performance.now() - pose.time < 1000 ? pose : null;
  }

  const bossOnline = () => ready() && bossShared;

  // ударили босса (gem = -1) или кристалл (gem = 0..3)
  function hitBoss(gem, damage) {
    if (!bossOnline()) return false;
    socket.send(JSON.stringify({ type: 'bhit', g: gem, d: damage }));
    return true;
  }

  // undefined: общего босса нет; 'mine': водим мы; объект: повторяем за другом; null: ждём
  function boss() {
    if (!inWorld || !bossShared) return undefined;
    if (bossOwner === myId) return 'mine';
    if (!bossOwner || !bossRemote || performance.now() - bossRemote.time > 1000) return null;
    return bossRemote;
  }

  function wake(i) {
    if (ready()) socket.send(JSON.stringify({ type: 'wake', i }));
  }

  // ---------- вещи, монеты и эффекты ----------
  // выбросить вещь для всех; false значит "комнаты нет, брось только у себя"
  function drop(id, n, pl, x, z, fromX, fromZ) {
    if (!ready()) return false;
    socket.send(JSON.stringify({ type: 'drop', id, n, pl, x, z, from: [fromX, fromZ] }));
    return true;
  }
  function take(k) {
    if (ready()) socket.send(JSON.stringify({ type: 'take', k }));
  }
  function fx(f) {
    if (ready() && others.size) socket.send(JSON.stringify({ type: 'fx', f: f.map((v) => Math.round(v * 100) / 100) }));
  }
  function quick(k) {
    if (ready()) socket.send(JSON.stringify({ type: 'quick', k }));
  }
  const gifts = new Map(); // монеты в пути: номер передачи -> сколько
  let giftNumber = 0;
  function gift(to, n) {
    if (!ready()) return false;
    const t = ++giftNumber;
    gifts.set(t, n);
    socket.send(JSON.stringify({ type: 'gift', to, n, t }));
    return true;
  }
  // кому можно передать монеты: кто сейчас в комнате и уже в игре
  const mates = () => (ready() ? [...others.keys()].map((id) => ({ id, nick: nickOf(id) })) : []);

  // ---------- дверь логова ----------
  function lair(mode) {
    if (!ready() || !bossShared) return false;
    socket.send(JSON.stringify({ type: 'lair', mode }));
    return true;
  }
  const lairSolo = () => (inWorld && bossSolo ? { mine: bossSolo === myId, nick: nickOf(bossSolo) } : null);

  // ---------- что делать с чужими данными ----------
  function receive(id, state) {
    let other = others.get(id);
    // новый игрок (или сменил класс): создаём фигурку сразу на его месте
    if (!other || other.kind !== state.c) {
      if (other) other.avatar.remove();
      else { game.say(nickOf(id) + ' в игре', 2); if (game.tpFx && state.x != null) game.tpFx(state.x, state.z, state.y || 0); }
      other = {
        kind: state.c,
        avatar: game.makeAvatar(state.c, nickOf(id)),
        now: { ...state }, // где фигурка нарисована сейчас
        phase: 0,          // фаза шага для анимации ног
        walk: 0,
      };
      others.set(id, other);
    }
    other.target = state; // куда фигурка должна прийти
  }

  function remove(id) {
    const other = others.get(id);
    if (other) other.avatar.remove();
    others.delete(id);
  }

  // ---------- каждый кадр игры ----------
  function update(dt) {
    // 1) отправляем своё положение, но не каждый кадр
    sendTimer += dt;
    if (sendTimer >= SEND_EVERY) {
      sendTimer = 0;
      const mine = game.myState();
      if (mine && online && connected()) {
        socket.send(JSON.stringify({ type: 'state', s: mine }));
      }
      // и положения тех гоблинов, у которых хозяин мы
      if (mine && !mine.p && ready()) {
        const list = [];
        owners.forEach((owner, i) => {
          const pose = owner === myId && enemies.pose(i);
          if (pose) list.push(pose);
        });
        if (list.length) socket.send(JSON.stringify({ type: 'own', e: list }));
        // и босса, если водим его мы
        const pose = bossShared && bossOwner === myId && enemies.bossPose();
        if (pose) socket.send(JSON.stringify({ type: 'bpose', b: pose }));
      }
    }

    // 2) плавно двигаем чужие фигурки
    // Данные приходят 15 раз в секунду, а кадров около 60. Если просто переставлять
    // фигурку, она будет дёргаться. Поэтому каждый кадр проходим часть пути к цели.
    const part = 1 - Math.exp(-dt * 14);
    for (const other of others.values()) {
      const now = other.now;
      const goal = other.target;
      const beforeX = now.x;
      const beforeZ = now.z;

      if (Math.hypot(goal.x - now.x, goal.z - now.z) > 8) {
        // очень далеко (возродился или телепорт): переносим сразу
        Object.assign(now, goal);
      } else {
        now.x += (goal.x - now.x) * part;
        now.y += (goal.y - now.y) * part;
        now.z += (goal.z - now.z) * part;
        // угол поворачиваем по короткой стороне, а не через весь круг
        const turn = Math.atan2(Math.sin(goal.r - now.r), Math.cos(goal.r - now.r));
        now.r += turn * part;
      }

      // скорость мы не пересылаем: считаем сами по тому, насколько фигурка сдвинулась
      const step = Math.hypot(now.x - beforeX, now.z - beforeZ);
      const speed = step < 8 && dt > 0 ? step / dt : 0;
      other.walk += (Math.min(1, speed / 4) - other.walk) * Math.min(1, dt * 10);
      if (step < 8) other.phase += step * 2.4;
      other.avatar.set(now.x, now.y, now.z, now.r, other.phase, other.walk, goal, dt);
    }
  }

  // где остальные: игра рисует их голубыми точками на карте
  const players = () => [...others.entries()].map(([id, o]) => ({ id, kind: o.kind, x: o.now.x, y: o.now.y, z: o.now.z, walk: o.walk, d: o.target.d, p: o.target.p, u: o.target.u }));

  showBadge();
  // открыли ссылку друга или обновили страницу: сразу входим в комнату
  const fromAddress = (new URLSearchParams(location.search).get('room') || '').toUpperCase();
  if (goodCode(fromAddress)) {
    let last = '';
    try { last = localStorage.getItem('knight-room'); } catch { /* память недоступна */ }
    join({ type: 'join', code: fromAddress, restore: last === fromAddress || knowWorld(fromAddress) });
  }
  syncFriends();

  // ник и друзья для кода сохранения (чтобы перенести на другой телефон)
  const exportProfile = () => profile;
  const importProfile = (data) => {
    profile = cleanProfile(data);
    saveProfile();
  };

  // ---------- общий хаб ----------
  // Постоянная комната на 30 человек: чат и доска "ищу команду".
  // Из неё можно уйти в обычную комнату на 4 места вместе с теми, кто согласился.
  const GOALS = ['Босс гоблинов', 'Логово и подземелье', 'Исследовать мир', 'Рыбалка и отдых'];
  const CLASSES = { knight: 'Рыцарь', archer: 'Лучник', mage: 'Маг' };

  const css = document.createElement('style');
  css.textContent = `
  #hubui{position:absolute;inset:0;z-index:2;pointer-events:none}
  #hubbtns{position:absolute;left:50%;bottom:12px;transform:translateX(-50%);display:flex;flex-direction:row;gap:12px;pointer-events:auto}
  #hubbtns button{width:42px;height:42px;padding:9px;border-radius:50%;background:var(--glass,rgba(20,14,40,.7));border:1.5px solid rgba(232,194,122,.6);color:var(--lg,#e8c27a);display:flex;align-items:center;justify-content:center}
  #hublog{position:absolute;left:max(62px,calc(env(safe-area-inset-left,0px) + 56px));top:78px;width:min(320px,52vw);display:flex;flex-direction:column;gap:2px;font-size:12px;line-height:1.3;text-shadow:0 1px 3px #000,0 0 6px #000}
  #hublog div{color:#f4ead2;overflow-wrap:anywhere;transition:opacity .6s}#hublog b{color:#e8c27a}#hublog div.old{opacity:.35}
  #hubpanel{position:absolute;z-index:3;left:50%;top:50%;transform:translate(-50%,-50%);width:min(480px,94%);max-height:90%;overflow:auto;box-sizing:border-box;background:rgba(16,10,32,.97);border:2px solid var(--gold,#e0a24a);border-radius:8px;padding:12px 14px;display:flex;flex-direction:column;gap:8px;color:var(--ink,#f4ead2)}
  #hubpanel>b{text-align:center;font-size:16px;color:var(--gold,#e0a24a)}
  #hubads{display:flex;flex-direction:column;gap:6px;max-height:34vh;overflow:auto}
  .hadrow{display:flex;align-items:center;gap:8px;background:#ffffff0d;border-radius:6px;padding:5px 8px}.hadrow>div{flex:1;min-width:0}.hadrow small{display:block;font-size:11px;color:#b9a8d8}
  #hubgoals{display:grid;grid-template-columns:1fr 1fr;gap:6px}#hubgoals .act.on{background:var(--gold,#e0a24a);color:#1c1030;font-weight:bold}
  #hubpanel .act{min-height:36px;font-size:13px}
  #hubtype{position:absolute;z-index:3;left:50%;top:64px;transform:translateX(-50%);width:min(460px,94%);box-sizing:border-box;display:flex;gap:6px;background:rgba(16,10,32,.95);border:2px solid var(--gold,#e0a24a);border-radius:8px;padding:6px}
  #hubtype input{flex:1;min-width:0;font:16px Georgia,serif;padding:6px 8px;border-radius:5px;border:1px solid #6d6480;background:#0d0818;color:#f4ead2}
  #hubask{position:absolute;z-index:3;left:50%;top:70px;transform:translateX(-50%);max-width:min(380px,92%);box-sizing:border-box;background:rgba(40,24,64,.96);border:2px solid #7fd8ff;border-radius:12px;padding:8px 12px;display:flex;flex-direction:column;gap:6px;align-items:center;text-align:center;font-size:13px;pointer-events:auto}
  #hubask .grow{display:flex;gap:8px}#hubask .act{min-height:34px;padding:3px 14px}
  `;
  document.head.appendChild(css);
  const SVG = (d) => '<svg class="li" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">' + d + '</svg>';
  const HUB_ICON = SVG('<circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17M12 3.5c3 3 3 14 0 17M12 3.5c-3 3-3 14 0 17"/>');
  const CHAT_ICON = SVG('<path d="M4 5h16v11H10l-4.5 3.5V16H4z"/><path d="M8 9.5h8M8 12.5h5"/>');
  const BOARD_ICON = SVG('<path d="M5 4h14v13H5z"/><path d="M8 8h8M8 11h8M8 14h5M9 17v3M15 17v3"/>');
  const EXIT_ICON = SVG('<path d="M10 4H5v16h5"/><path d="M9 12h11M16 8l4 4-4 4"/>');

  const hubUi = element('div');
  hubUi.id = 'hubui';
  hubUi.hidden = true;
  const hubLogEl = element('div');
  hubLogEl.id = 'hublog';
  const hubBtns = element('div');
  hubBtns.id = 'hubbtns';
  const mkBtn = (icon, title, id, fn) => {
    const b = element('button');
    b.innerHTML = icon; b.title = title; b.id = id;
    b.addEventListener('click', fn);
    return b;
  };
  hubBtns.append(
    mkBtn(CHAT_ICON, 'Написать', 'hubchatbtn', () => hubType(true)),
    mkBtn(BOARD_ICON, 'Доска «ищу команду»', 'hubboardbtn', () => hubBoard(true)),
    mkBtn(EXIT_ICON, 'Выйти из хаба', 'hubexitbtn', () => game.hubGo(false)));
  hubUi.append(hubBtns, hubLogEl);
  document.getElementById('game').appendChild(hubUi);

  // поле ввода
  const typeBar = element('div');
  typeBar.id = 'hubtype';
  typeBar.hidden = true;
  const typeIn = element('input');
  typeIn.maxLength = 120;
  typeIn.placeholder = 'Сообщение';
  typeIn.autocomplete = 'off';
  const typeSend = button('Отправить', 'hubsend', () => sendChat());
  const typeClose = button('✕', 'htclose', () => hubType(false));
  typeBar.append(typeIn, typeSend, typeClose);
  document.getElementById('game').appendChild(typeBar);
  typeIn.addEventListener('keydown', (e) => {
    e.stopPropagation(); // буквы не должны управлять игрой
    if (e.key === 'Enter') sendChat();
    else if (e.key === 'Escape') hubType(false);
  });
  function sendChat() {
    const t = typeIn.value.trim();
    if (t && connected()) socket.send(JSON.stringify({ type: 'chat', t }));
    typeIn.value = '';
    hubType(false);
  }
  function hubType(on) {
    typeBar.hidden = !on;
    if (on) { hubBoard(false); typeIn.focus(); } else typeIn.blur();
  }

  // доска объявлений
  const panel = element('div');
  panel.id = 'hubpanel';
  panel.hidden = true;
  document.getElementById('game').appendChild(panel);
  function hubBoard(on) {
    panel.hidden = !on;
    if (on) { hubType(false); drawBoard(); }
  }
  function drawBoard() {
    if (panel.hidden) return;
    const title = element('b', 'Доска «Ищу команду»');
    const list = element('div');
    list.id = 'hubads';
    if (!hubAds.length) list.append(element('small', 'Пока никто не ищет команду. Повесь объявление первым!'));
    for (const ad of hubAds) {
      const mine = ad.id === myId;
      const info = element('div');
      info.append(element('b', ad.nick + (mine ? ' (ты)' : '')),
        element('small', (CLASSES[ad.c] || '') + ', ур. ' + ad.l + ' · ' + (GOALS[ad.g] || '')));
      const r = element('div', '', 'hadrow');
      r.append(info);
      if (!mine) r.append(slim('Позвать', 'hubask' + ad.id, () => {
        socket.send(JSON.stringify({ type: 'ask', to: ad.id }));
        game.say('Запрос отправлен: ' + ad.nick, 2.5);
      }));
      list.append(r);
    }
    const goals = element('div');
    goals.id = 'hubgoals';
    GOALS.forEach((g, i) => {
      const b = element('button', g, 'act' + (hubPick === i ? ' on' : ''));
      b.addEventListener('click', () => { hubPick = i; if (hubMine >= 0) postAd(true); drawBoard(); });
      goals.append(b);
    });
    const post = hubMine >= 0
      ? button('Снять объявление', 'hubpost', () => postAd(false))
      : button('Повесить объявление', 'hubpost', () => postAd(true));
    const close = button('Закрыть', 'hpclose', () => hubBoard(false));
    panel.replaceChildren(title, list, element('small', 'Что ты хочешь делать?'), goals, post, close);
  }
  function postAd(on) {
    if (!connected()) return;
    hubMine = on ? hubPick : -1;
    socket.send(JSON.stringify({ type: 'lfg', on: on ? 1 : 0, g: hubPick, l: game.level ? game.level() : 1 }));
    drawBoard();
  }

  // кто-то просится в команду
  const askBox = element('div');
  askBox.id = 'hubask';
  askBox.hidden = true;
  document.getElementById('game').appendChild(askBox);
  let askTimer = 0;
  function showAsk(from, nick) {
    const text = element('span', nick + ' хочет в твою команду');
    const yes = button('Принять', 'hubyes', () => { socket.send(JSON.stringify({ type: 'reply', to: from, ok: 1 })); askBox.hidden = true; });
    const no = button('Отказать', 'hubno', () => { socket.send(JSON.stringify({ type: 'reply', to: from, ok: 0 })); askBox.hidden = true; });
    const g = element('div', '', 'grow');
    g.append(yes, no);
    askBox.replaceChildren(text, g);
    askBox.hidden = false;
    clearTimeout(askTimer);
    askTimer = setTimeout(() => { askBox.hidden = true; }, 25000);
  }

  // лента чата: последние реплики, старые тускнеют
  function drawLog() {
    hubLogEl.replaceChildren(...hubLog.slice(-6).map((l, i, a) => {
      const d = element('div', '', i < a.length - 3 ? 'old' : '');
      d.append(element('b', l.nick + ': '), document.createTextNode(l.t));
      return d;
    }));
  }
  function hubHide() {
    hubUi.hidden = true;
    typeBar.hidden = true;
    panel.hidden = true;
    askBox.hidden = true;
    typeIn.blur();
    hubAds = [];
    hubMine = -1;
    hubLog.length = 0;
  }
  // true, если сообщение было про хаб
  function hubMessage(m) {
    if (m.type === 'hubinfo') {
      hubLog.length = 0;
      hubLog.push(...m.chat.slice(-6));
      hubAds = m.ads;
      drawLog(); drawBoard();
    } else if (m.type === 'hchat') {
      hubLog.push({ nick: m.nick, t: m.t });
      if (hubLog.length > 40) hubLog.shift();
      drawLog();
    } else if (m.type === 'hads') {
      hubAds = m.ads;
      if (hubMine >= 0 && !hubAds.some((a) => a.id === myId)) hubMine = -1;
      drawBoard();
    } else if (m.type === 'hask') {
      showAsk(m.from, m.nick);
    } else if (m.type === 'hnote') {
      game.say(m.k === 'no' ? m.nick + ' пока не берёт в команду' : m.k === 'bad' ? 'Так писать нельзя' : 'Сейчас нельзя создать комнату', 3);
    } else if (m.type === 'party') {
      partyJoin = true;
      const code = m.code;
      game.hubGone();
      hubBack = '';
      join({ type: 'join', code, restore: false });
      hide();
    } else return false;
    return true;
  }

  // вход и выход (вызывает игра)
  function hubEnter() {
    hubBack = roomCode;
    leave();
    request = { type: 'join', hub: 1, code: 'HUBB' };
    hubOn = true;
    hubUi.hidden = false;
    drawLog();
    connect();
    showBadge();
  }
  function hubExit() {
    const back = hubBack;
    hubBack = '';
    leave();
    if (back) { join({ type: 'join', code: back, restore: true }); hide(); }
  }
  const hubIsOpen = () => !panel.hidden || !typeBar.hidden;

  // кнопка входа рядом с "Играть с другом"
  const hubButton = document.createElement('button');
  hubButton.className = 'ibtn big';
  hubButton.id = 'hubbtn';
  hubButton.title = 'Общий хаб';
  hubButton.innerHTML = HUB_ICON;
  menuButton.after(hubButton);
  hubButton.addEventListener('click', () => game.hubGo(true));
  addEventListener('keydown', (e) => {
    if (hubOn && e.key === 'Enter' && e.target.tagName !== 'INPUT' && !hubIsOpen()) { e.preventDefault(); hubType(true); }
  });


  function sendHouse(open, f, w) {
    if (socket && socket.readyState === 1) socket.send(JSON.stringify({ type: 'house', open: open ? 1 : 0, f, w }));
  }
  function houseList() {
    const out = [];
    for (const [id, p] of people) if (id !== myId && p.h && p.h.o) out.push({ id, nick: p.nick, slot: p.slot, f: p.h.f });
    return out;
  }
  function houseOf(id) { const p = people.get(id); return p && p.h ? { id, nick: p.nick, slot: p.slot, open: p.h.o, f: p.h.f, w: p.h.w } : null; }
  function bySlot(k) { for (const [id, p] of people) if (id !== myId && p.slot === k) return { id, nick: p.nick, h: p.h }; return null; }
  return { bySlot, myNick: () => profile.nick, sendHouse, houseList, houseOf, mySlot: () => mySlotN, myId: () => myId, exportProfile, importProfile, update, players, hit, remote, wake, hitBoss, boss, bossOnline, drop, take, fx, quick, code: () => roomCode, hubEnter, hubExit, hubBoard, hubIsOpen, inHub: () => hubOn, gift, mates, lair, lairSolo, nickOf, online: () => inWorld };
};
