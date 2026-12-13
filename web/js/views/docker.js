import { h, mount, get, post, can, pageHead, chip, empty, fail, toast, modal, confirmDialog, loading } from '../core.js';

export async function dockerView(el) {
  el.append(pageHead('Docker'));
  const box = h('div', null, loading());
  el.append(box);
  let stopped = false, timer;
  const draw = async () => {
    let status, list = [];
    try { status = await get('/api/docker'); if (status.available) list = await get('/api/docker/containers'); } catch (error) { mount(box, h('div', { class: 'notice bad' }, error.message)); return; }
    if (stopped) return;
    if (!status.available) { mount(box, h('div', { class: 'notice warn' }, h('strong', null, 'Docker недоступен. '), status.error || '')); return; }
    const run = (c, action, label) => async () => { try { await post(`/api/docker/containers/${encodeURIComponent(c.name)}/${action}`); toast(`${c.name}: ${label}`, 'ok'); setTimeout(draw, 600); } catch (e) { fail(e); } };
    mount(box, h('div', { class: 'muted small', style: { marginBottom: '10px' } }, `Docker ${status.version}. Панель умеет запускать, останавливать и перезапускать контейнеры и показывать их журнал. Создание и удаление контейнеров делайте командой docker — это намеренно вынесено из панели.`),
      list.length ? h('div', { class: 'card table-wrap' }, h('table', { class: 'table' }, h('thead', null, h('tr', null, h('th', null, 'Контейнер'), h('th', null, 'Образ'), h('th', null, 'Состояние'), h('th', null, 'Нагрузка'), h('th', null, 'Порты'), h('th', { class: 'right' }, ''))),
        h('tbody', null, list.map(c => h('tr', null, h('td', null, h('strong', null, c.name), h('div', { class: 'small faint mono' }, c.id)), h('td', { class: 'small' }, c.image), h('td', null, chip(c.state === 'running' ? 'работает' : c.state, c.state === 'running' ? 'ok' : ''), h('div', { class: 'small muted' }, c.status)),
          h('td', { class: 'small muted' }, c.cpu ? `${c.cpu} · ${c.memory}` : '—'), h('td', { class: 'small muted' }, c.ports || '—'),
          h('td', { class: 'right nowrap' }, h('div', { class: 'row tight', style: { justifyContent: 'flex-end' } },
            c.state !== 'running' ? h('button', { class: 'btn small', type: 'button', onclick: run(c, 'start', 'запущен') }, '▶') : h('button', { class: 'btn small', type: 'button', onclick: run(c, 'restart', 'перезапущен') }, '↻'),
            c.state === 'running' ? h('button', { class: 'btn small danger', type: 'button', onclick: run(c, 'stop', 'остановлен') }, '■') : null,
            h('button', { class: 'btn small', type: 'button', onclick: () => logs(c) }, 'Журнал')))))))) : empty('Контейнеров нет'));
  };
  async function logs(c) {
    const pre = h('div', { class: 'console' }, 'Загрузка…');
    modal({ title: `Журнал: ${c.name}`, size: 'xwide', content: pre, buttons: [{ text: 'Закрыть', value: true }] });
    try { const { text } = await get(`/api/docker/containers/${encodeURIComponent(c.name)}/logs?tail=500`); pre.textContent = text || '(пусто)'; pre.scrollTop = pre.scrollHeight; } catch (e) { pre.textContent = e.message; }
  }
  await draw();
  timer = setInterval(draw, 6000);
  return () => { stopped = true; clearInterval(timer); };
}
