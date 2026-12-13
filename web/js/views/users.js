import { h, mount, get, post, put, del, state, can, pageHead, field, check, chip, empty, fail, toast, modal, confirmDialog, copyText, loading, dateTime } from '../core.js';

export async function usersView(el) {
  el.append(pageHead('Пользователи', h('button', { class: 'btn primary', type: 'button', onclick: () => editDialog(null) }, '＋ Новый пользователь')));
  const box = h('div', null, loading()), loginsBox = h('div');
  el.append(box, loginsBox);
  const draw = async () => {
    let users;
    try { users = await get('/api/users'); } catch (error) { mount(box, h('div', { class: 'notice bad' }, error.message)); return; }
    mount(box, h('div', { class: 'card table-wrap' }, h('table', { class: 'table' }, h('thead', null, h('tr', null, h('th', null, 'Логин'), h('th', null, 'Роль'), h('th', null, 'Прав'), h('th', null, 'Сеансов'), h('th', null, 'Последний вход'), h('th', { class: 'right' }, ''))),
      h('tbody', null, users.map(u => h('tr', null, h('td', null, h('strong', null, u.username), ' ', u.mustChangePassword ? h('div', { class: 'small warn' }, 'должен сменить пароль') : null, u.id === state.user.id ? chip('это вы', 'accent') : null),
        h('td', null, chip(u.roleTitle, u.role === 'admin' ? 'accent' : '')), h('td', { class: 'muted' }, `${u.permissions.length}${u.grant.length || u.revoke.length ? ' (индивидуально)' : ''}`), h('td', null, u.sessions), h('td', { class: 'small muted' }, u.lastLogin ? dateTime(u.lastLogin) : '—'),
        h('td', { class: 'right nowrap' }, u.id === state.user.id ? h('span', { class: 'faint small' }, 'профиль — вверху') : h('div', { class: 'row tight', style: { justifyContent: 'flex-end' } }, h('button', { class: 'btn small', type: 'button', onclick: () => editDialog(u) }, 'Изменить'),
          h('button', { class: 'btn small', type: 'button', onclick: async () => { try { const r = await post(`/api/users/${u.id}/logout`); toast(`Закрыто сеансов: ${r.closed}`, 'ok'); draw(); } catch (e) { fail(e); } } }, 'Выгнать'),
          h('button', { class: 'btn small danger', type: 'button', onclick: async () => { if (await confirmDialog({ title: 'Удалить пользователя?', message: u.username, confirmText: 'Удалить', danger: true })) { try { await del(`/api/users/${u.id}`); draw(); } catch (e) { fail(e); } } } }, 'Удалить')))))))));
    const logins = await get('/api/users/logins?limit=15').catch(() => []);
    mount(loginsBox, h('div', { class: 'card' }, h('h2', null, 'Последние входы'), h('div', { class: 'table-wrap' }, h('table', { class: 'table' }, h('tbody', null, logins.map(l => h('tr', null, h('td', { class: 'small muted nowrap' }, dateTime(l.time)), h('td', null, l.username), h('td', null, l.success ? chip('успешно', 'ok') : chip('неудача', 'bad')), h('td', { class: 'small faint' }, l.ip ?? ''))))))));
  };

  async function editDialog(user) {
    const catalog = state.catalog;
    const nodes = state.nodes;
    const username = h('input', { type: 'text', value: user?.username ?? '', disabled: !!user, autocomplete: 'off' }), password = h('input', { type: 'text', autocomplete: 'off', placeholder: user ? 'Оставьте пустым, чтобы не менять' : 'Пусто — создать случайный временный пароль' });
    const role = h('select', { value: user?.role ?? 'viewer', disabled: !can('users.permissions') }, Object.entries(catalog.roles).map(([id, r]) => h('option', { value: id }, r.title)));
    const grant = new Set(user?.grant ?? []), revoke = new Set(user?.revoke ?? []);
    const userNodes = new Set((user?.nodes ?? []).map(String));
    const matrix = h('div');
    const effective = id => { const base = new Set(catalog.roles[role.value].permissions); return (base.has(id) && !revoke.has(id)) || grant.has(id); };
    const drawMatrix = () => mount(matrix, catalog.groups.map(group => h('div', { class: 'perm-group' }, h('h3', null, group.title), group.items.map(item => {
      const input = h('input', { type: 'checkbox', checked: effective(item.id), disabled: !can('users.permissions'), onchange: () => {
        const base = new Set(catalog.roles[role.value].permissions).has(item.id);
        if (input.checked) { revoke.delete(item.id); if (!base) grant.add(item.id); else grant.delete(item.id); } else { grant.delete(item.id); if (base) revoke.add(item.id); }
        drawMatrix();
      } });
      const diff = grant.has(item.id) ? 'выдано отдельно' : revoke.has(item.id) ? 'отнято отдельно' : '';
      return h('label', { class: 'perm-item' }, input, h('span', null, item.title, item.danger ? h('span', { class: 'warn' }, ' ⚠') : null), h('span', { class: 'state' }, diff));
    }))));
    role.addEventListener('change', () => { grant.clear(); revoke.clear(); drawMatrix(); });
    drawMatrix();
    const nodeBox = nodes.length ? field('Доступ к серверам', h('div', { class: 'stack' }, nodes.map(n => check(n.name, userNodes.has(String(n.id)), on => { if (on) userNodes.add(String(n.id)); else userNodes.delete(String(n.id)); }))), 'Администратор видит все серверы. Остальным — только отмеченные.') : null;
    let must = user ? user.mustChangePassword : true;
    await modal({ title: user ? `Пользователь ${user.username}` : 'Новый пользователь', size: 'wide', content: h('div', null,
      user ? null : field('Логин', username), field(user ? 'Новый пароль' : 'Пароль', password, 'Не короче 10 символов. Если оставить пустым при создании — панель создаст случайный пароль и покажет его один раз.'),
      check('Потребовать смену пароля при входе', must, v => { must = v; }), h('div', { style: { height: '10px' } }), field('Роль', role, can('users.permissions') ? 'Роль задаёт набор прав; ниже его можно уточнить' : 'Менять роли и права может только обладатель права «Создание и изменение прав пользователей»'),
      nodeBox, h('h3', null, 'Права'), h('div', { class: 'small muted', style: { marginBottom: '8px' } }, 'Выдать можно только то, что есть у вас самих. Некоторые права включают другие (например, «Изменение приложений» включает «Просмотр»).'), matrix),
      buttons: [{ text: 'Отмена', value: false }, { text: 'Сохранить', kind: 'primary', onClick: async () => {
        const body = { };
        if (password.value) body.password = password.value;
        if (can('users.permissions')) { body.role = role.value; body.grant = [...grant]; body.revoke = [...revoke]; if (nodes.length) body.nodes = [...userNodes].map(Number); }
        body.mustChangePassword = must;
        if (user) { if (!password.value) delete body.password; const r = await put(`/api/users/${user.id}`, body); toast('Сохранено', 'ok'); if (r.temporaryPassword) await showPassword(r.temporaryPassword); }
        else { body.username = username.value.trim(); const r = await post('/api/users', body); toast('Пользователь создан', 'ok'); if (r.temporaryPassword) await showPassword(r.temporaryPassword); }
        draw();
      } }, user ? { text: 'Сбросить пароль', onClick: async () => { if (!(await confirmDialog({ title: 'Сбросить пароль?', message: 'Будет создан новый временный пароль, все входы пользователя закроются.', confirmText: 'Сбросить', danger: true }))) return false; const r = await put(`/api/users/${user.id}`, { generatePassword: true }); await showPassword(r.temporaryPassword); draw(); }, keepOpen: true } : null].filter(Boolean) });
  }
  async function showPassword(text) {
    await modal({ title: 'Временный пароль', content: h('div', { style: { textAlign: 'center' } }, h('div', { class: 'mono', style: { fontSize: '24px', margin: '12px 0', wordBreak: 'break-all' } }, text), h('div', { class: 'muted small' }, 'Показывается один раз — передайте его пользователю. При первом входе он должен будет сменить пароль.')),
      buttons: [{ text: 'Скопировать', keepOpen: true, onClick: () => { copyText(text); return false; } }, { text: 'Готово', kind: 'primary', value: true }] });
  }
  await draw();
}
