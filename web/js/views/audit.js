import { h, mount, get, qs, state, pageHead, chip, empty, loading, dateTime, debounce } from '../core.js';

export async function auditView(el) {
  const f = { user: h('input', { type: 'text', placeholder: 'Пользователь' }), action: h('input', { type: 'text', placeholder: 'Действие, например app_start' }), q: h('input', { type: 'search', placeholder: 'Поиск по описанию' }) };
  let offset = 0; const limit = 50;
  const box = h('div', null, loading());
  const draw = async () => {
    try {
      const r = await get(`/api/audit${qs({ user: f.user.value.trim(), action: f.action.value.trim(), q: f.q.value.trim(), limit, offset })}`);
      mount(box, r.rows.length ? h('div', { class: 'card table-wrap' }, h('table', { class: 'table' }, h('thead', null, h('tr', null, h('th', null, 'Время'), h('th', null, 'Кто'), h('th', null, 'Действие'), h('th', null, 'Подробности'), h('th', null, 'Откуда'))),
        h('tbody', null, r.rows.map(row => h('tr', null, h('td', { class: 'nowrap small muted' }, dateTime(row.created_at)), h('td', null, row.username ?? h('span', { class: 'faint' }, 'панель')), h('td', null, chip(row.action)), h('td', { class: 'muted' }, row.details), h('td', { class: 'small faint' }, row.ip ?? '')))))) : h('div', { class: 'empty' }, 'Записей нет'),
        h('div', { class: 'row between', style: { marginTop: '10px' } }, h('span', { class: 'muted small' }, `Всего: ${r.total}`), h('div', { class: 'row tight' },
          h('button', { class: 'btn small', type: 'button', disabled: offset === 0, onclick: () => { offset = Math.max(0, offset - limit); draw(); } }, '← Новее'), h('button', { class: 'btn small', type: 'button', disabled: offset + limit >= r.total, onclick: () => { offset += limit; draw(); } }, 'Старее →'))));
    } catch (error) { mount(box, h('div', { class: 'notice bad' }, error.message)); }
  };
  const apply = debounce(() => { offset = 0; draw(); }, 300);
  Object.values(f).forEach(input => input.addEventListener('input', apply));
  el.append(pageHead('Журнал действий'), state.node !== 'local' ? h('div', { class: 'notice info' }, 'Показан журнал выбранного сервера. Действия через главную панель записаны там от имени «пользователь@главная-панель».') : null,
    h('div', { class: 'row', style: { marginBottom: '12px' } }, f.user, f.action, f.q), box);
  await draw();
}
