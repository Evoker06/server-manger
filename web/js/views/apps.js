import { confirmDialog, copyText, h, mount, get, post, can, navigate, pageHead, chip, empty, fail, toast, loading, duration } from '../core.js';
import { showContextMenu } from '../context-menu.js';

export const APP_TYPES = [['auto', 'Определить само'], ['minecraft', 'Minecraft-сервер'], ['node', 'Node.js'], ['python', 'Python'], ['java', 'Java'], ['dotnet', '.NET'], ['executable', 'Программа'], ['script', 'Скрипт'], ['docker', 'Docker']];
export const typeTitle = type => (APP_TYPES.find(item => item[0] === type) || [type, type])[1];

export function statusChip(app) {
  if (app.working_dir_state === 'missing') return chip('нет папки', 'warn');
  return app.running ? chip(app.adopted ? 'работает (без консоли)' : 'работает', 'ok') : chip('остановлено');
}

export async function appsView(el) {
  const actions = can('apps.create') ? [h('button', { class: 'btn primary', type: 'button', onclick: () => navigate('/apps/new') }, '＋ Добавить приложение')] : [];
  el.append(pageHead('Приложения', ...actions));
  const box = h('div', null, loading());
  el.append(box);
  let stopped = false, timer, last = '';
  const draw = async () => {
    let apps, usage = {};
    try { [apps, usage] = await Promise.all([get('/api/apps'), get('/api/system/apps').catch(() => ({}))]); } catch (error) { mount(box, h('div', { class: 'notice bad' }, error.message)); return; }
    if (stopped) return;
    const signature = JSON.stringify([apps, usage]);
    if (signature === last) return;
    last = signature;
    if (!apps.length) { mount(box, empty('Приложений пока нет', can('apps.create') ? h('button', { class: 'btn primary', type: 'button', onclick: () => navigate('/apps/new') }, 'Добавить первое') : null)); return; }
    const act = (app, action, label) => async () => {
      if (app.adopted && !(await confirmDialog({ title: `${app.name}: консоль недоступна`, message: 'Приложение запущено до перезапуска панели. Панель попробует завершить его мягко, а если за минуту не получится — принудительно.', confirmText: 'Продолжить' }))) return;
      try { await post(`/api/apps/${app.id}/${action}`); toast(`${app.name}: ${label}`, 'ok'); last = ''; draw(); } catch (error) { fail(error); }
    };
    mount(box, h('div', { class: 'card table-wrap' }, h('table', { class: 'table' },
      h('thead', null, h('tr', null, h('th', null, 'Название'), h('th', null, 'Тип'), h('th', null, 'Состояние'), h('th', null, 'Нагрузка'), h('th', null, 'Порт'), h('th', { class: 'right' }, 'Действия'))),
      h('tbody', null, apps.map(app => {
        const u = usage[app.id];
        // ПКМ по проекту: открыть, файлы, управление, настройки, путь папки
        const menu = event => showContextMenu(event, [
          { icon: '📋', label: 'Открыть', onClick: () => navigate(`/apps/${app.id}`) },
          can('files.view') && { icon: '🗀', label: 'Файлы проекта', onClick: () => navigate(`/apps/${app.id}?tab=files`) },
          { icon: '⚙', label: 'Настройки', onClick: () => navigate(`/apps/${app.id}?tab=settings`) },
          { separator: true },
          !app.running && can('apps.control') && { icon: '▶', label: 'Запустить', onClick: act(app, 'start', 'запускается') },
          app.running && can('apps.restart') && { icon: '↻', label: 'Перезапустить', onClick: act(app, 'restart', 'перезапускается') },
          app.running && can('apps.control') && { icon: '■', label: 'Остановить', danger: true, onClick: act(app, 'stop', 'останавливается') },
          { separator: true },
          app.working_dir && { icon: '🔗', label: 'Копировать путь папки', onClick: () => copyText(app.working_dir) },
        ]);
        return h('tr', { class: 'click', oncontextmenu: menu, onclick: () => navigate(`/apps/${app.id}`) },
          h('td', null, h('strong', null, app.name), app.depends_on.length ? h('div', { class: 'small muted' }, `зависит от: ${app.depends_on.map(id => apps.find(a => a.id === id)?.name ?? `№${id}`).join(', ')}`) : null),
          h('td', { class: 'muted' }, typeTitle(app.type)), h('td', null, statusChip(app), app.running ? h('div', { class: 'small muted' }, duration(app.uptimeMs)) : null),
          h('td', { class: 'small muted' }, u ? `${u.cpuPercent === null ? '…' : u.cpuPercent + '%'} · ${Math.round(u.memoryBytes / 1048576)} МБ` : '—'),
          h('td', { class: 'muted' }, app.port ?? '—'),
          h('td', { class: 'right nowrap', onclick: e => e.stopPropagation() }, h('div', { class: 'row tight', style: { justifyContent: 'flex-end' } },
            !app.running && can('apps.control') ? h('button', { class: 'btn small', type: 'button', onclick: act(app, 'start', 'запускается') }, '▶ Запустить') : null,
            app.running && can('apps.restart') ? h('button', { class: 'btn small', type: 'button', onclick: act(app, 'restart', 'перезапускается') }, '↻') : null,
            app.running && can('apps.control') ? h('button', { class: 'btn small danger', type: 'button', onclick: act(app, 'stop', 'останавливается') }, '■ Стоп') : null)));
      })))));
  };
  await draw();
  timer = setInterval(draw, 3000);
  return () => { stopped = true; clearInterval(timer); };
}
