// СЕТЬ НА СТОРОНЕ ИГРОКА (работает в браузере)
// Отправляет серверу, где стоим мы, и рисует фигурки остальных.
// Игра вызывает setupNet один раз и передаёт "game": то, что нам от неё нужно:
//   game.myState()            где мы и кто мы
//   game.makeAvatar(класс, имя)  создать фигурку другого игрока
//   game.say(текст, секунды)  показать сообщение на экране

window.setupNet = function (game) {
  const SEND_EVERY = 1 / 15; // 15 раз в секунду: достаточно плавно и почти не тратит трафик

  const others = new Map(); // номер игрока -> всё, что мы о нём знаем
  let socket = null;
  let sendTimer = 0;

  // маленькая строчка состояния сети под кнопкой меню
  const badge = document.createElement('div');
  badge.style.cssText = 'position:absolute;right:40px;top:90px;font-size:11px;color:#8fd8ff;text-shadow:0 1px 3px #000;pointer-events:none';
  document.getElementById('game').appendChild(badge);
  let online = false;
  function showBadge() {
    badge.textContent = online ? 'В сети: игроков ' + (others.size + 1) : 'Нет связи с сервером…';
  }
  showBadge();

  // ---------- соединение ----------
  function connect() {
    // тот же адрес, с которого открыта игра. Для https нужен wss (пригодится в шаге 4)
    const protocol = location.protocol === 'https:' ? 'wss://' : 'ws://';
    socket = new WebSocket(protocol + location.host);

    socket.onopen = () => { online = true; showBadge(); };

    socket.onmessage = (event) => {
      const message = JSON.parse(event.data);
      if (message.type === 'welcome') {
        for (const p of message.players) receive(p.id, p.s);
      } else if (message.type === 'state') {
        receive(message.id, message.s);
      } else if (message.type === 'leave') {
        remove(message.id);
        game.say('Игрок ' + message.id + ' вышел', 2);
      }
      showBadge();
    };

    // связь пропала: убираем чужие фигурки и через 2 секунды пробуем снова
    socket.onclose = () => {
      online = false;
      for (const id of [...others.keys()]) remove(id);
      showBadge();
      setTimeout(connect, 2000);
    };
  }

  // ---------- что делать с чужими данными ----------
  function receive(id, state) {
    let other = others.get(id);
    // новый игрок (или сменил класс): создаём фигурку сразу на его месте
    if (!other || other.kind !== state.c) {
      if (other) other.avatar.remove();
      else game.say('Игрок ' + id + ' в игре', 2);
      other = {
        kind: state.c,
        avatar: game.makeAvatar(state.c, 'Игрок ' + id),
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
      if (mine && socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({ type: 'state', s: mine }));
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
      other.avatar.set(now.x, now.y, now.z, now.r, other.phase, other.walk);
    }
  }

  // где остальные: игра рисует их голубыми точками на карте
  const players = () => [...others.entries()].map(([id, o]) => ({ id, kind: o.kind, x: o.now.x, y: o.now.y, z: o.now.z, walk: o.walk }));

  connect();
  return { update, players };
};
