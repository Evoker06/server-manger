// Вкладка «Игроки» (расширение minecraft): белый список, операторы, баны, «полиция» (права CoreProtect), головы скинов.
import { h, mount, get, post, scoped, can, chip, empty, fail, toast, promptDialog } from '../core.js';

const NAME_RE = /^\.?[A-Za-z0-9_]{1,16}$/;

/** Причина бана — обычный текст: без подписи «Причина:», переносы строк внутри текста становятся пробелами (а сам текст переносится по ширине экрана стилем .ban-reason). */
const banReason = reason => String(reason ?? '').replace(/\s+/g, ' ').replace(/^(причина|reason)\s*[:：]\s*/i, '').trim();

/** Запасная «голова», если скин не загрузился: буква ника на цветном фоне (цвет зависит от ника). Причина — во всплывающей подсказке. */
function initialAvatar(name, reason) {
  const letter = (name.replace(/^[._]+/, '')[0] || '?').toUpperCase();
  let hash = 0;
  for (const char of name) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return h('div', { class: 'avatar avatar-fallback', title: reason || 'Скин не загрузился', style: { background: `hsl(${hash % 360} 32% 34%)` } }, letter);
}

function avatar(player) {
  // UUID передаётся серверу, если он известен: по нему скин ищется напрямую, без запроса «ник → UUID» у Mojang
  const src = scoped(`/api/ext/minecraft/head/32/${encodeURIComponent(player.name)}${player.uuid ? `?uuid=${encodeURIComponent(player.uuid)}` : ''}`);
  const img = h('img', { class: 'avatar', alt: '', src, loading: 'lazy' });
  img.addEventListener('error', () => {
    const box = initialAvatar(player.name);
    img.replaceWith(box);
    // Почему не загрузилось: сервер отвечает ошибкой с пояснением (например, «Не удалось получить скин: …») — показываем её в подсказке
    fetch(src, { credentials: 'same-origin' }).then(response => response.json()).then(body => { const message = body && body.error && body.error.message; if (message) box.title = `Скин не загрузился: ${message}`; }).catch(() => {});
  });
  return img;
}

export async function playersTab({ appId, container, onCleanup }) {
  const base = `/api/ext/minecraft/apps/${appId}`;
  let data = null;
  const manage = can('minecraft.manage'), policeRight = can('minecraft.police');

  async function load() {
    try { data = await get(`${base}/players`); } catch (error) { mount(container, h('div', { class: 'notice bad' }, error.message)); data = null; return; }
    render();
  }

  /** После действия игрок, убранный из белого списка, сразу исчезает (если он не оператор и не забанен), а потом список перечитывается с сервера. */
  function afterAction(action, name) {
    if (action === 'whitelist-remove' && data) {
      const player = data.players.find(item => item.name.toLowerCase() === name.toLowerCase());
      if (player && !player.op && !player.banned) data.players = data.players.filter(item => item !== player);
      else if (player) player.whitelisted = false;
      render();
    }
    setTimeout(load, action === 'whitelist-remove' ? 900 : 700);
  }

  const run = (action, name, extra = {}) => async () => {
    try { const r = await post(`${base}/players/${action}`, { name, ...extra }); toast(r.message, 'ok'); afterAction(action, name); } catch (e) { fail(e); }
  };
  const addPrompt = async (action, title) => {
    const name = await promptDialog({ title, label: 'Ник игрока', hint: 'До 16 символов: латинские буквы, цифры и «_»', confirmText: 'Добавить', validate: v => NAME_RE.test(v.trim()) ? null : 'Недопустимый ник' });
    if (name) run(action, name.trim())();
  };

  /** Кнопка меняет подпись по состоянию: «Выдать полицию» → после выдачи «Забрать полицию» (и обратно). Пока идёт запрос — «…». */
  const policeButton = player => {
    const button = h('button', { class: 'btn small', type: 'button', 'data-role': 'police', disabled: !data.running, title: data.running ? '' : 'Права LuckPerms выдаются командами — запустите сервер' }, player.police === true ? 'Забрать полицию' : 'Выдать полицию');
    button.addEventListener('click', async () => {
      const grant = player.police !== true;
      button.disabled = true; button.textContent = '…';
      try {
        const r = await post(`${base}/police`, { name: player.name, grant });
        toast(r.message, r.confirmed === false ? 'warn' : 'ok');
        player.police = r.police; player.policeSource = 'panel';
        render();
        setTimeout(load, 2500);
      } catch (e) { fail(e); render(); }
    });
    return button;
  };
  const checkButton = player => {
    const button = h('button', { class: 'btn small ghost', type: 'button', 'data-role': 'police-check', title: 'Спросить у LuckPerms, есть ли у игрока права CoreProtect' }, 'Проверить права');
    button.addEventListener('click', async () => {
      button.disabled = true; button.textContent = '…';
      try { const r = await post(`${base}/police/check`, { name: player.name }); toast(r.message, 'ok'); player.police = r.police; player.policeSource = 'panel'; render(); } catch (e) { fail(e); render(); }
    });
    return button;
  };

  function render() {
    if (!data) return;
    const policeAvailable = data.features.luckperms && data.features.coreprotect;
    mount(container,
      h('div', { class: `notice ${data.running ? 'ok' : 'info'}` }, data.running ? 'Сервер запущен: действия выполняются командами в его консоль.' : 'Сервер остановлен: изменения записываются прямо в файлы и применятся при запуске.'),
      !policeAvailable ? h('div', { class: 'notice warn' }, `${!data.features.luckperms ? 'Плагин LuckPerms не найден. ' : ''}${!data.features.coreprotect ? 'Плагин CoreProtect не найден. ' : ''}Выдача прав «полиции» недоступна, остальное работает.`) : null,
      manage ? h('div', { class: 'row', style: { marginBottom: '12px' } }, h('button', { class: 'btn', type: 'button', onclick: () => addPrompt('whitelist-add', 'В белый список') }, '＋ В белый список'), h('button', { class: 'btn', type: 'button', onclick: () => addPrompt('op', 'Сделать оператором') }, '＋ Оператор'), h('button', { class: 'btn', type: 'button', onclick: () => addPrompt('ban', 'Забанить игрока') }, '＋ Бан')) : null,
      data.players.length ? h('div', { class: 'card table-wrap' }, h('table', { class: 'table' }, h('thead', null, h('tr', null, h('th', null, ''), h('th', null, 'Игрок'), h('th', null, 'Статус'), h('th', { class: 'right' }, ''))),
        h('tbody', null, data.players.map(p => h('tr', { 'data-player': p.name },
          h('td', null, avatar(p)),
          h('td', null, h('strong', null, p.name), p.uuid ? h('div', { class: 'small faint mono' }, p.uuid) : null),
          h('td', null,
            // Статус: Администратор (оператор) / Полиция (права CoreProtect) / Игрок; рядом — белый список и бан
            h('div', { class: 'pill-list' }, p.op ? chip('Администратор', 'accent') : null, p.police === true ? chip('Полиция', 'ok') : null, !p.op && p.police !== true ? chip('Игрок') : null, p.whitelisted ? chip('в белом списке', 'ok') : null, p.banned ? chip('забанен', 'bad') : null),
            p.op ? h('div', { class: 'small muted' }, `оператор, уровень ${p.op.level}`) : null,
            p.banned && banReason(p.banned.reason) ? h('div', { class: 'ban-reason' }, banReason(p.banned.reason)) : null,
            policeAvailable && p.police === null ? h('div', { class: 'small muted' }, 'права CoreProtect: не проверены') : null),
          h('td', { class: 'right' }, manage || (policeRight && policeAvailable) ? h('div', { class: 'row tight', style: { justifyContent: 'flex-end' } },
            manage ? (p.whitelisted ? h('button', { class: 'btn small', type: 'button', onclick: run('whitelist-remove', p.name) }, 'Из белого списка') : h('button', { class: 'btn small', type: 'button', onclick: run('whitelist-add', p.name) }, 'В белый список')) : null,
            manage && p.op ? h('button', { class: 'btn small', type: 'button', onclick: run('deop', p.name) }, 'Снять оператора') : null,
            manage ? (p.banned ? h('button', { class: 'btn small', type: 'button', onclick: run('pardon', p.name) }, 'Разбанить') : h('button', { class: 'btn small danger', type: 'button', onclick: async () => { const reason = await promptDialog({ title: `Забанить ${p.name}`, label: 'Причина (необязательно)', confirmText: 'Забанить' }); if (reason !== undefined) run('ban', p.name, { reason })(); } }, 'Бан')) : null,
            policeRight && policeAvailable ? policeButton(p) : null,
            policeRight && policeAvailable && p.police === null && data.running ? checkButton(p) : null) : null)))))) : empty('Игроков пока нет: добавьте ник в белый список'));
  }

  await load();
  const timer = setInterval(() => { if (!document.hidden) load(); }, 15000);
  onCleanup(() => clearInterval(timer));
}
