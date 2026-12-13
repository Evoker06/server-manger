import { h, get, can, state, link, pageHead, bytes, duration, dateTime, meter, percent, chip, empty, fail, loading, mount } from '../core.js';

export async function dashboardView(el) {
  el.append(pageHead('Главная'));
  const body = h('div', null, loading());
  el.append(body);
  let timer;
  const draw = async () => {
    let info;
    try { info = await get('/api/overview'); } catch (error) { mount(body, h('div', { class: 'notice bad' }, error.message)); return; }
    const cards = [];
    if (info.apps) cards.push(h('div', { class: 'card stat' }, h('div', { class: 'v' }, `${info.apps.running} / ${info.apps.total}`), h('div', { class: 'l' }, 'приложений работает'), info.apps.missingFolder ? h('div', { class: 'small warn' }, `${info.apps.missingFolder} без папки`) : null, link('/apps', 'Открыть', { class: 'small' })));
    cards.push(h('div', { class: 'card stat' }, h('div', { class: 'v' }, percent(info.cpu.usagePercent)), h('div', { class: 'l' }, 'процессор'), meter(info.cpu.usagePercent)));
    cards.push(h('div', { class: 'card stat' }, h('div', { class: 'v' }, percent(info.memory.usedPercent)), h('div', { class: 'l' }, `память (всего ${bytes(info.memory.totalBytes)})`), meter(info.memory.usedPercent)));
    if (info.tasks) cards.push(h('div', { class: 'card stat' }, h('div', { class: 'v' }, info.tasks.total), h('div', { class: 'l' }, 'задач по расписанию'), info.tasks.failing ? h('div', { class: 'small bad' }, `${info.tasks.failing} с ошибкой`) : h('div', { class: 'small ok' }, 'без ошибок'), link('/tasks', 'Открыть', { class: 'small' })));
    const sections = [h('div', { class: 'grid cols-4' }, cards)];
    if (info.disks && info.disks.length) sections.push(h('div', { class: 'card' }, h('h2', null, 'Диски'), h('div', { class: 'stack' }, info.disks.map(disk => h('div', null,
      h('div', { class: 'row between small' }, h('span', null, disk.mount, disk.label ? h('span', { class: 'muted' }, ` ${disk.label}`) : null), h('span', { class: 'muted' }, `свободно ${bytes(disk.freeBytes)} из ${bytes(disk.totalBytes)}`)), meter(disk.usedPercent))))));
    if (info.recent) sections.push(h('div', { class: 'card' }, h('div', { class: 'row between' }, h('h2', null, 'Последние действия'), can('audit.view') ? link('/audit', 'Весь журнал', { class: 'small' }) : null),
      info.recent.length ? h('div', { class: 'table-wrap' }, h('table', { class: 'table' }, h('tbody', null, info.recent.map(r => h('tr', null, h('td', { class: 'nowrap muted small' }, dateTime(r.created_at)), h('td', null, r.username ?? 'панель'), h('td', null, chip(r.action)), h('td', { class: 'muted' }, r.details)))))) : empty('Пока ничего')));
    sections.push(h('div', { class: 'muted small' }, `Работает ${duration(info.uptimeSeconds * 1000)}${state.node !== 'local' ? ' · данные удалённого сервера' : ''}`));
    mount(body, h('div', { class: 'stack' }, sections));
  };
  await draw();
  timer = setInterval(draw, 5000);
  return () => clearInterval(timer);
}
