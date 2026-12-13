import { h, mount, get, post, del, scoped, can, state, link, pageHead, chip, empty, fail, toast, confirmDialog, loading, bytes, dateTime } from '../core.js';

export async function backupsView(el) {
  el.append(pageHead('Резервные копии'));
  const box = h('div', null, loading()), panelBox = h('div');
  el.append(box, panelBox);
  const draw = async () => {
    const [list, apps] = await Promise.all([get('/api/backups'), can('apps.view') ? get('/api/apps').catch(() => []) : []]);
    const name = id => apps.find(a => a.id === id)?.name ?? (id ? `приложение №${id}` : 'без приложения');
    const groups = new Map();
    for (const b of list) { const key = b.appId ?? 0; (groups.get(key) ?? groups.set(key, []).get(key)).push(b); }
    mount(box, groups.size ? [...groups].map(([id, items]) => h('div', { class: 'card' }, h('div', { class: 'row between' }, h('h2', null, id ? link(`/apps/${id}?tab=backups`, name(id)) : name(id)), h('span', { class: 'muted small' }, `${items.length} шт., ${bytes(items.reduce((s, b) => s + b.size, 0))}`)),
      h('div', { class: 'table-wrap' }, h('table', { class: 'table' }, h('tbody', null, items.map(b => h('tr', null, h('td', { class: 'mono small' }, b.name), h('td', null, b.tag ? chip(b.tag, b.tag === 'pre' ? 'warn' : 'accent') : ''), h('td', null, bytes(b.size)), h('td', { class: 'muted small' }, dateTime(b.modified)),
        h('td', { class: 'right nowrap' }, h('div', { class: 'row tight', style: { justifyContent: 'flex-end' } }, h('a', { class: 'btn small', href: scoped(`/api/backups/${encodeURIComponent(b.name)}/download`), download: '' }, 'Скачать'),
          can('backups.delete') ? h('button', { class: 'btn small danger', type: 'button', onclick: async () => { if (await confirmDialog({ title: 'Удалить копию?', message: b.name, confirmText: 'Удалить', danger: true })) { try { await del(`/api/backups/${encodeURIComponent(b.name)}`); draw(); } catch (e) { fail(e); } } } }, 'Удалить') : null))))))))) : empty('Копий пока нет. Создать копию можно на странице приложения, вкладка «Копии», или задачей по расписанию.'));
  };
  const drawPanel = async () => {
    if (!can('settings.manage') || state.node !== 'local') return;
    const list = await get('/api/panel-backups').catch(() => []);
    mount(panelBox, h('div', { class: 'card' }, h('div', { class: 'row between' }, h('div', null, h('h2', null, 'Копии самой панели'), h('div', { class: 'muted small' }, 'База (пользователи, права, приложения, задачи) и config.json. Хранятся в папке storage/panel-backups (параметр backups.directory). Восстановление — командой npm run restore-panel при остановленной панели.')),
      h('button', { class: 'btn', type: 'button', onclick: async () => { try { const r = await post('/api/panel-backups'); toast(`Создана копия ${r.name}`, 'ok'); drawPanel(); } catch (e) { fail(e); } } }, 'Создать сейчас')),
      list.length ? h('div', { class: 'table-wrap' }, h('table', { class: 'table' }, h('tbody', null, list.map(b => h('tr', null, h('td', { class: 'mono small' }, b.name), h('td', null, bytes(b.sizeBytes)), h('td', { class: 'muted small' }, dateTime(b.createdAt)))))) ) : h('div', { class: 'muted' }, 'Копий нет')));
  };
  await Promise.all([draw(), drawPanel()]);
}
