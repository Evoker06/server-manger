// Окно выбора папки или файла на любом доступном диске: расположение проекта, исполняемого файла, папка назначения при переносе.
import { h, mount, get, qs, can, fail, modal, chip, bytes, loading, empty } from './core.js';
import { diskLabel, loadPlaces, absoluteOf, placeFromParams, placeQuery, placeTitle, resolveAddress, samePlace } from './places.js';

/**
 * mode: 'folder' — выбрать папку; 'file' — файл; 'both' — и то и другое.
 * start — абсолютный путь, с которого начать (необязательно). Возвращает { absolute, place, path, kind } или undefined.
 */
export async function pickPath({ title = 'Выбор расположения', mode = 'folder', start = '', confirmText = 'Выбрать' } = {}) {
  let context;
  try { context = await loadPlaces(); } catch (error) { fail(error); return undefined; }
  let place = { kind: 'servers' }, rel = '', listing = null, picked = null;
  const startAt = start ? resolveAddress(context, start) : null;
  if (startAt) { place = startAt.place; rel = startAt.path; }

  const placeSelect = h('select', { onchange: () => { const [kind, id] = placeSelect.value.split('|'); place = { kind, id: kind === 'app' ? Number(id) : id || undefined }; if (kind === 'servers') delete place.id; rel = ''; picked = null; load(); } });
  const fill = () => {
    placeSelect.replaceChildren(h('option', { value: 'servers' }, 'Общая папка серверов'),
      ...context.apps.map(a => h('option', { value: `app|${a.id}` }, `Папка приложения: ${a.name}`)),
      ...context.info.disks.map(d => h('option', { value: `disk|${d.id}` }, `Диск ${d.id}${diskLabel(d) ? ` (${diskLabel(d)})` : ''} — свободно ${bytes(d.freeBytes)}`)));
    placeSelect.value = place.kind === 'servers' ? 'servers' : `${place.kind}|${place.id}`;
  };
  const addressInput = h('input', { type: 'text', placeholder: 'Введите путь и нажмите Enter, например E:\\Games\\Server', onkeydown: event => {
    if (event.key !== 'Enter') return;
    const target = resolveAddress(context, addressInput.value);
    if (!target) return fail(new Error('Этот путь недоступен: он не лежит ни на одном из доступных мест'));
    place = target.place; rel = target.path; picked = null; fill(); load();
  } });
  const crumbs = h('div', { class: 'crumbs' }), list = h('div'), chosen = h('div', { class: 'small muted' });
  let confirmButton;

  async function load() {
    mount(list, loading());
    try { listing = await get(`/api/files${qs({ ...placeQuery(place), path: rel || undefined, limit: 2000 })}`); rel = listing.path; } catch (error) { mount(list, h('div', { class: 'notice bad' }, error.message)); return; }
    draw();
  }
  function draw() {
    addressInput.value = absoluteOf(context, place, rel);
    const parts = rel.split('/').filter(Boolean);
    mount(crumbs, h('button', { type: 'button', onclick: () => { rel = ''; picked = null; load(); } }, placeTitle(context, place)), parts.map((part, i) => [h('span', { class: 'muted' }, '/'), h('button', { type: 'button', onclick: () => { rel = parts.slice(0, i + 1).join('/'); picked = null; load(); } }, part)]));
    const showFiles = mode !== 'folder';
    const items = listing.entries.filter(e => e.kind === 'dir' || (showFiles && e.kind === 'file')).sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name, 'ru', { numeric: true }) : a.kind === 'dir' ? -1 : 1));
    mount(list, h('div', { class: 'card table-wrap', style: { maxHeight: '340px', overflow: 'auto' } }, h('table', { class: 'table' }, h('tbody', null,
      listing.parent !== null ? h('tr', { class: 'click', onclick: () => { rel = listing.parent; picked = null; load(); } }, h('td', null, '⬑ ..')) : null,
      items.map(entry => h('tr', { class: `click ${picked === entry.name ? 'picked' : ''}`, onclick: () => { if (entry.kind === 'dir') { rel = rel ? `${rel}/${entry.name}` : entry.name; picked = null; load(); } else { picked = entry.name; update(); draw(); } } },
        h('td', null, `${entry.kind === 'dir' ? '📁' : '📄'} ${entry.name}`), h('td', { class: 'muted small right' }, entry.kind === 'file' ? bytes(entry.size) : '')))),
    ), !items.length ? empty(showFiles ? 'Здесь нет папок и файлов' : 'Подпапок нет — можно выбрать эту папку') : null));
    update();
  }
  function update() {
    const current = absoluteOf(context, place, rel);
    chosen.textContent = picked ? `Файл: ${absoluteOf(context, place, rel ? `${rel}/${picked}` : picked)}` : `Папка: ${current}`;
    if (confirmButton) confirmButton.disabled = mode === 'file' && !picked;
  }

  fill();
  const pending = modal({
    title, size: 'wide',
    content: h('div', null, h('div', { class: 'field' }, h('label', null, 'Место'), placeSelect), h('div', { class: 'field' }, h('label', null, 'Путь'), addressInput),
      !context.info.disksAllowed ? h('div', { class: 'notice info small' }, 'Диски компьютера недоступны: нет права «Доступ к дискам компьютера». Можно выбрать общую папку серверов или папку приложения.') : null, crumbs, list, chosen),
    buttons: [{ text: 'Отмена', value: undefined },
      { text: confirmText, kind: 'primary', keepOpen: true, onClick: close => {
        const kind = picked ? 'file' : 'dir';
        const relative = picked ? (rel ? `${rel}/${picked}` : picked) : rel;
        close({ absolute: absoluteOf(context, place, relative), place, path: relative, kind });
        return false;
      } }],
  });
  confirmButton = [...document.querySelectorAll('.modal-foot .btn.primary')].pop();
  load();
  const result = await pending;
  return result && typeof result === 'object' ? result : undefined;
}
