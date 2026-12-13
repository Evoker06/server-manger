import { h, mount, get, post, put, del, qs, can, link, pageHead, field, check, chip, empty, fail, toast, modal, confirmDialog, loading, dateTime, debounce } from '../core.js';

const ACTIONS = { start: 'Запустить', stop: 'Остановить', restart: 'Перезапустить', command: 'Команда в консоль', backup: 'Резервная копия' };
const PRESETS = [['Каждый час', '0 * * * *'], ['Каждые 15 мин', '*/15 * * * *'], ['Каждый день в 04:00', '0 4 * * *'], ['По воскресеньям в 05:00', '0 5 * * 0'], ['1-го числа в 03:00', '0 3 1 * *']];

export async function tasksView(el) {
  el.append(pageHead('Задачи по расписанию', can('tasks.manage') ? h('button', { class: 'btn primary', type: 'button', onclick: () => editDialog(null) }, '＋ Новая задача') : null),
    h('div', { class: 'notice info' }, 'Время — местное время компьютера, на котором работает панель. Если панель была выключена в назначенное время, пропущенный запуск задним числом не выполняется.'));
  const box = h('div', null, loading());
  el.append(box);
  let apps = [];
  const draw = async () => {
    let tasks;
    try { [tasks, apps] = await Promise.all([get('/api/tasks'), get('/api/apps').catch(() => [])]); } catch (error) { mount(box, h('div', { class: 'notice bad' }, error.message)); return; }
    mount(box, tasks.length ? h('div', { class: 'card table-wrap' }, h('table', { class: 'table' }, h('thead', null, h('tr', null, h('th', null, 'Задача'), h('th', null, 'Расписание'), h('th', null, 'Следующий запуск'), h('th', null, 'Последний результат'), h('th', { class: 'right' }, ''))),
      h('tbody', null, tasks.map(t => h('tr', null,
        h('td', null, h('strong', null, t.name), h('div', { class: 'small muted' }, `${ACTIONS[t.action] ?? t.action} · ${t.app_name ?? 'приложение удалено'}`), t.enabled ? null : chip('выключена')),
        h('td', { class: 'mono' }, t.cron), h('td', { class: 'small' }, t.enabled && t.next_run ? dateTime(t.next_run) : '—'),
        h('td', null, t.last_status ? [chip(t.last_status === 'ok' ? 'успешно' : t.last_status === 'skipped' ? 'пропущено' : 'ошибка', t.last_status === 'ok' ? 'ok' : t.last_status === 'skipped' ? 'warn' : 'bad'), h('div', { class: 'small muted' }, dateTime(t.last_run)), h('div', { class: 'small muted' }, t.last_message)] : h('span', { class: 'faint' }, 'ещё не запускалась')),
        h('td', { class: 'right nowrap' }, can('tasks.manage') ? h('div', { class: 'row tight', style: { justifyContent: 'flex-end' } },
          h('button', { class: 'btn small', type: 'button', onclick: async () => { try { const r = await post(`/api/tasks/${t.id}/run`); toast(`${t.name}: ${r.message}`, r.status === 'ok' ? 'ok' : 'bad'); draw(); } catch (e) { fail(e); } } }, '▶ Сейчас'),
          h('button', { class: 'btn small', type: 'button', onclick: () => editDialog(t) }, 'Изменить'),
          h('button', { class: 'btn small danger', type: 'button', onclick: async () => { if (await confirmDialog({ title: 'Удалить задачу?', message: t.name, confirmText: 'Удалить', danger: true })) { try { await del(`/api/tasks/${t.id}`); draw(); } catch (e) { fail(e); } } } }, 'Удалить')) : null)))))) : empty('Задач пока нет. Например: «каждую ночь в 04:00 делать копию мира».'));
  };
  async function editDialog(task) {
    const f = {
      name: h('input', { type: 'text', value: task?.name ?? '' }), app: h('select', { value: String(task?.app_id ?? apps[0]?.id ?? '') }, apps.map(a => h('option', { value: String(a.id) }, a.name))),
      action: h('select', { value: task?.action ?? 'backup' }, Object.entries(ACTIONS).map(([v, t]) => h('option', { value: v }, t))), cron: h('input', { type: 'text', value: task?.cron ?? '0 4 * * *', class: 'mono' }),
      payload: h('input', { type: 'text', value: task?.payload ?? '', placeholder: 'say Перезапуск через 5 минут' }), keep: h('input', { type: 'number', min: 0, max: 1000, value: task?.keep ?? 7 }), enabled: check('Задача включена', task ? task.enabled : true),
    };
    const preview = h('div', { class: 'small muted' }), extra = h('div');
    const showExtra = () => mount(extra, f.action.value === 'command' ? field('Команда', f.payload) : f.action.value === 'backup' ? field('Хранить последних копий (0 — все)', f.keep, 'Старые копии «по расписанию» удаляются автоматически, ручные не трогаются') : null);
    const showPreview = debounce(async () => { try { const r = await get(`/api/tasks/preview${qs({ cron: f.cron.value })}`); mount(preview, h('span', { class: 'ok' }, 'Ближайшие запуски: '), r.next.slice(0, 3).map(d => dateTime(d)).join(' · ')); } catch (e) { mount(preview, h('span', { class: 'bad' }, e.message)); } }, 300);
    f.action.addEventListener('change', showExtra); f.cron.addEventListener('input', showPreview); showExtra(); showPreview();
    if (!apps.length) return toast('Сначала добавьте приложение', 'warn');
    await modal({ title: task ? 'Изменить задачу' : 'Новая задача', size: 'wide', content: h('div', null, field('Название', f.name), h('div', { class: 'grid cols-2' }, field('Приложение', f.app), field('Действие', f.action)),
      field('Расписание (cron)', h('div', null, f.cron, h('div', { class: 'pill-list', style: { marginTop: '6px' } }, PRESETS.map(([t, v]) => h('button', { class: 'btn small', type: 'button', onclick: () => { f.cron.value = v; showPreview(); } }, t)))), 'Пять полей: минута час день месяц день-недели'), preview, extra, h('div', { style: { marginTop: '10px' } }, f.enabled)),
      buttons: [{ text: 'Отмена', value: false }, { text: 'Сохранить', kind: 'primary', onClick: async () => {
        const body = { name: f.name.value.trim(), app_id: Number(f.app.value), action: f.action.value, cron: f.cron.value, enabled: f.enabled.input.checked, payload: f.payload.value, keep: Number(f.keep.value) };
        if (task) await put(`/api/tasks/${task.id}`, body); else await post('/api/tasks', body);
        toast('Задача сохранена', 'ok'); draw();
      } }] });
  }
  await draw();
}
