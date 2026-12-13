import { copyText, h, mount, clear, get, post, put, del, qs, scoped, can, state, navigate, pageHead, field, check, chip, empty, fail, toast, modal, confirmDialog, promptDialog, loading, bytes, dateTime, debounce, spinner, meter } from '../core.js';

import { diskLabel, loadPlaces, absoluteOf, placeFromParams, placeQuery, placeScope, placeTitle, samePlace, resolveAddress } from '../places.js';
import { pickPath } from '../picker.js';
import { showContextMenu } from '../context-menu.js';
import { describeChanges, diffLines, hunks } from '../diff.js';
import { explainUnsupportedImage, openImageViewer } from '../image-viewer.js';
import { imageKind } from '../image-types.js';

const ARCHIVE = /\.(zip|tar|tgz|tar\.gz|tar\.xz|tar\.bz2|tar\.zst|7z|rar)$/i;
// «Не учитывать файл»: к имени добавляется .disabled — программа (например, сервер Minecraft с плагином) такой файл не загружает
const DISABLED = /\.disabled$/i;
const isIgnored = entry => entry.kind === 'file' && DISABLED.test(entry.name);
const icon = kind => (kind === 'dir' ? '📁' : kind === 'link' ? '🔗' : kind === 'file' ? '📄' : '▫');

/** Страница «Файлы»: все места — папка серверов, папки приложений, диски. */
export async function filesView(el) {
  const params = new URLSearchParams(location.search);
  return mountFileManager(el, { place: placeFromParams(params), path: params.get('path') || '', urlFor: (place, path) => `/files${qs({ ...placeQuery(place), path: path || undefined })}` });
}

/**
 * Файловый менеджер — общий для страницы «Файлы» и вкладки «Файлы» внутри приложения.
 *   options.place    — где открыть: { kind: 'servers' | 'app' | 'disk', id };  options.path — папка внутри места;
 *   options.urlFor() — адрес страницы для истории браузера: по нему работают «Назад»/«Вперёд» и боковые кнопки мыши;
 *   options.embedded — внутри приложения: без заголовка страницы и списка мест, место закреплено за приложением.
 */
export async function mountFileManager(el, options) {
  let place = options.place;
  let path = options.path;
  let shown = []; // строки таблицы в том порядке, как их видит человек (для просмотра соседних картинок)
  let listing = null, selected = new Set(), sort = { key: 'name', dir: 1 }, query = '';
  let context;
  try { context = await loadPlaces(); } catch (error) { el.append(...(options.embedded ? [] : [pageHead('Файлы')]), h('div', { class: 'notice bad' }, error.message)); return; }
  const apps = context.apps;
  const scopeBody = () => placeScope(place);
  const scopeQuery = () => placeQuery(place);
  const url = () => options.urlFor(place, path);

  const address = h('input', { type: 'text', class: 'mono', placeholder: 'Путь, например E:\\Games\\Server — Enter, чтобы перейти', 'aria-label': 'Текущий путь', onkeydown: event => { if (event.key === 'Enter') goAddress(address.value); } });
  const navBar = h('div', { class: 'row tight', style: { marginBottom: '10px' } },
    h('button', { class: 'btn small', type: 'button', title: 'Назад (история папок)', onclick: () => history.back() }, '← Назад'),
    h('button', { class: 'btn small', type: 'button', title: 'Вперёд', onclick: () => history.forward() }, 'Вперёд →'),
    h('button', { class: 'btn small', type: 'button', title: 'На уровень выше', onclick: () => { if (listing && listing.parent !== null) open(listing.parent); } }, '↑ Вверх'),
    h('div', { style: { flex: '1', minWidth: '220px' } }, address),
    h('button', { class: 'btn small', type: 'button', title: 'Обновить', onclick: () => load() }, '⟳'));
  const placesBox = h('aside', { class: 'places' });
  function drawPlaces() {
    if (options.embedded) return;
    const item = (p, title, sub, extra) => h('a', { href: '#', class: `place ${samePlace(p, place) ? 'active' : ''}`, title: sub, onclick: event => { event.preventDefault(); go(p, ''); }, oncontextmenu: event => placeMenu(event, p) }, h('div', { class: 'place-title' }, title), sub ? h('div', { class: 'small muted place-sub' }, sub) : null, extra || null);
    mount(placesBox,
      h('div', { class: 'place-head' }, 'Папки серверов'),
      item({ kind: 'servers' }, '📁 Общая папка серверов', context.info.serversRoot),
      apps.map(a => item({ kind: 'app', id: a.id }, `${a.running ? '🟢' : '⚪'} ${a.name}`, a.working_dir_state === 'missing' ? `${a.working_dir} (папка не найдена)` : a.working_dir)),
      h('div', { class: 'place-head' }, 'Диски'),
      context.info.disksAllowed
        ? (context.info.disks.length ? context.info.disks.map(d => item({ kind: 'disk', id: d.id }, `💽 ${d.id}${diskLabel(d) ? ` · ${diskLabel(d)}` : ''}${d.system ? ' (системный)' : ''}`, `свободно ${bytes(d.freeBytes)} из ${bytes(d.totalBytes)}`, meter(d.usedPercent))) : h('div', { class: 'small muted' }, 'Диски не обнаружены'))
        : h('div', { class: 'small muted' }, 'Диски компьютера открываются правом «Доступ к дискам компьютера» (по умолчанию его нет у оператора).'));
  }

  const toolbar = h('div', { class: 'row', style: { marginBottom: '10px' } });
  const crumbs = h('div', { class: 'crumbs' });
  const list = h('div'), jobs = h('div', { class: 'progress-list', style: { marginBottom: '10px' } });
  const fileInput = h('input', { type: 'file', multiple: true, class: 'hidden', onchange: () => { upload([...fileInput.files]); fileInput.value = ''; } });
  const search = h('input', { type: 'search', placeholder: 'Поиск по имени', style: { maxWidth: '240px' }, oninput: debounce(() => { query = search.value.trim(); load(); }, 300) });
  async function load() {
    try {
      listing = await get(`/api/files${qs({ ...scopeQuery(), path: path || undefined, q: query || undefined, limit: 2000 })}`);
      path = listing.path;
      history.replaceState(null, '', url());
    } catch (error) { mount(list, h('div', { class: 'notice bad' }, error.message)); drawCrumbs(); return; }
    selected = new Set([...selected].filter(name => listing.entries.some(e => e.name === name)));
    draw();
  }
  // Переход по папкам и местам добавляет запись в историю браузера: кнопки «Назад»/«Вперёд» (и боковые кнопки мыши) ходят по папкам
  const go = (nextPlace, sub) => { place = options.embedded ? place : nextPlace; path = sub; selected.clear(); query = ''; search.value = ''; history.pushState(null, '', url()); drawPlaces(); load(); };
  const open = sub => go(place, sub);
  const goAddress = text => { const target = resolveAddress(context, text); if (!target) return toast('Этот путь недоступен: он не лежит ни на одном из доступных мест', 'warn'); go(target.place, target.path); };
  const join = name => (path ? `${path}/${name}` : name);
  const chosen = () => listing.entries.filter(e => selected.has(e.name));

  function drawCrumbs() {
    const parts = (path || '').split('/').filter(Boolean);
    address.value = absoluteOf(context, place, path);
    mount(crumbs, h('button', { type: 'button', onclick: () => open('') }, `🏠 ${placeTitle(context, place)}`), parts.map((part, i) => [h('span', { class: 'muted' }, '/'), h('button', { type: 'button', onclick: () => open(parts.slice(0, i + 1).join('/')) }, part)]));
  }

  function draw() {
    drawCrumbs();
    const items = [...listing.entries].sort((a, b) => {
      if ((a.kind === 'dir') !== (b.kind === 'dir')) return a.kind === 'dir' ? -1 : 1;
      const k = sort.key; const cmp = k === 'size' ? a.size - b.size : k === 'mtime' ? a.mtimeMs - b.mtimeMs : a.name.localeCompare(b.name, 'ru', { numeric: true });
      return cmp * sort.dir;
    });
    shown = items;
    const one = selected.size === 1 ? chosen()[0] : null;
    const btn = (text, onClick, { kind = '', disabled = false } = {}) => h('button', { class: `btn small ${kind}`, type: 'button', disabled, onclick: onClick }, text);
    mount(toolbar,
      can('files.upload') ? btn('⬆ Загрузить', () => fileInput.click(), { kind: 'primary' }) : null,
      can('files.mkdir') ? btn('📁 Папка', () => create('mkdir', 'Новая папка')) : null, can('files.mkdir') ? btn('📄 Файл', () => create('create', 'Новый файл')) : null,
      can('files.rename') ? btn('Переименовать', () => rename(one), { disabled: !one }) : null,
      can('files.rename') ? btn('🚫 Не учитывать файл', () => setIgnored(chosen(), true), { disabled: !chosen().some(e => e.kind === 'file' && !isIgnored(e)) }) : null,
      can('files.rename') && chosen().some(isIgnored) ? btn('✓ Учитывать снова', () => setIgnored(chosen(), false)) : null,
      can('files.move_copy') ? btn('Копировать…', () => transfer('copy'), { disabled: !selected.size }) : null, can('files.move_copy') ? btn('Переместить…', () => transfer('move'), { disabled: !selected.size }) : null,
      can('files.download') ? btn('⬇ Скачать', downloadSelected, { disabled: !selected.size }) : null,
      can('files.extract') ? btn('Распаковать', () => extract(one), { disabled: !(one && one.kind === 'file' && ARCHIVE.test(one.name)) }) : null,
      can('apps.create') ? btn('🚀 Использовать проект', () => useProject(one), {}) : null,
      can('files.delete') ? btn('Удалить', remove, { kind: 'danger', disabled: !selected.size }) : null, h('div', { class: 'grow' }), search, fileInput);
    const th = (label, key) => h('th', { style: { cursor: 'pointer' }, onclick: () => { sort = { key, dir: sort.key === key ? -sort.dir : 1 }; draw(); } }, label, sort.key === key ? (sort.dir > 0 ? ' ▲' : ' ▼') : '');
    const all = h('input', { type: 'checkbox', checked: items.length && items.every(e => selected.has(e.name)), onchange: e => { selected = e.target.checked ? new Set(items.map(i => i.name)) : new Set(); draw(); } });
    mount(list, h('div', { class: 'card table-wrap', id: 'dropzone' }, h('table', { class: 'table' },
      h('thead', null, h('tr', null, h('th', { style: { width: '32px' } }, all), th('Имя', 'name'), th('Размер', 'size'), th('Изменён', 'mtime'))),
      h('tbody', null,
        listing.parent !== null && !query ? h('tr', { class: 'click', ondblclick: () => open(listing.parent), onclick: () => open(listing.parent) }, h('td'), h('td', { colspan: 3 }, '⬑ ..')) : null,
        items.map(entry => h('tr', { class: `click${selected.has(entry.name) ? ' selected' : ''}${isIgnored(entry) ? ' ignored' : ''}`, oncontextmenu: event => rowMenu(event, entry), ondblclick: () => openEntry(entry) },
          h('td', null, h('input', { type: 'checkbox', checked: selected.has(entry.name), onclick: e => e.stopPropagation(), onchange: e => { if (e.target.checked) selected.add(entry.name); else selected.delete(entry.name); draw(); } })),
          h('td', { onclick: () => openEntry(entry) }, `${icon(entry.kind)} `, h('span', { class: 'fname' }, entry.name), entry.kind === 'link' ? chip('ссылка') : null,
            isIgnored(entry) ? [' ', chip('не учитывается', 'warn'), can('files.rename') ? h('button', { class: 'btn small', type: 'button', style: { marginLeft: '8px' }, onclick: e => { e.stopPropagation(); setIgnored([entry], false); }, ondblclick: e => e.stopPropagation() }, 'Включить') : null] : null),
          h('td', { class: 'muted nowrap' }, entry.kind === 'file' ? bytes(entry.size) : ''), h('td', { class: 'muted small nowrap' }, dateTime(entry.mtimeMs)))))),
      !items.length ? empty(query ? 'Ничего не найдено' : 'Папка пуста — перетащите сюда файлы для загрузки') : null,
      listing.truncated ? h('div', { class: 'notice warn' }, `Показаны первые ${listing.entries.length} из ${listing.total}. Уточните поиск.`) : null));
  }

  /* ---- действия ---- */
  async function create(kind, title) {
    const name = await promptDialog({ title, label: 'Имя', confirmText: 'Создать' });
    if (!name) return;
    try { await post(`/api/files/${kind}`, { ...scopeBody(), path, name }); load(); } catch (error) { fail(error); }
  }
  async function rename(entry) {
    const name = await promptDialog({ title: 'Переименовать', label: 'Новое имя', value: entry.name, confirmText: 'Переименовать' });
    if (!name || name === entry.name) return;
    try { const r = await renameFile(entry.name, name); if (!r) return; if (r.warnings && r.warnings.length) toast(r.warnings.join(' '), 'warn'); load(); } catch (error) { fail(error); }
  }
  /** Переименование с подтверждением, если оно затрагивает запуск приложения. null — человек передумал. */
  async function renameFile(name, newName) {
    const body = { ...scopeBody(), path: join(name), newName };
    try { return await post('/api/files/rename', body); } catch (error) {
      if (error.code !== 'apps_use_directory') throw error;
      const impacts = error.details?.apps ?? [];
      const ok = await confirmDialog({ title: 'Это затронет запуск', message: `После этого приложение может перестать запускаться (${name}).`, details: impacts.map(i => i.appName), confirmText: 'Всё равно продолжить', danger: true });
      return ok ? post('/api/files/rename', { ...body, acknowledgedAppIds: impacts.map(i => i.appId) }) : null;
    }
  }
  /** Отключить файлы (ignore = true) или вернуть их в работу. */
  async function setIgnored(entries, ignore) {
    let done = 0;
    for (const entry of entries.filter(e => e.kind === 'file' && isIgnored(e) !== ignore)) {
      const newName = ignore ? `${entry.name}.disabled` : entry.name.replace(DISABLED, '');
      if (!newName) continue;
      try { if (await renameFile(entry.name, newName)) done++; } catch (error) { toast(`${entry.name}: ${error.message}`, 'bad'); }
    }
    if (done) toast(`${ignore ? 'Файл больше не учитывается' : 'Файл снова учитывается'}${done > 1 ? ` (${done})` : ''}. Работающему приложению нужен перезапуск.`, 'ok');
    selected.clear(); load();
  }
  async function remove() {
    const paths = chosen().map(e => join(e.name));
    let preview;
    try { preview = await post('/api/files/delete-preview', { ...scopeBody(), paths }); } catch (error) { return fail(error); }
    let afterDelete = 'keep_marked';
    const impactBox = preview.impacts.length ? h('div', { class: 'notice warn' }, h('strong', null, 'Это затронет приложения:'), h('ul', null, preview.impacts.map(i => h('li', null, `${i.appName}${i.running ? ' (работает)' : ''}: ${i.message}`))),
      !preview.blockedByRunning ? h('div', { class: 'stack' }, h('label', { class: 'check' }, h('input', { type: 'radio', name: 'after', checked: true, onchange: () => { afterDelete = 'keep_marked'; } }), 'Оставить приложения в панели с пометкой «нет папки»'),
        h('label', { class: 'check' }, h('input', { type: 'radio', name: 'after', onchange: () => { afterDelete = 'remove_apps'; } }), 'Удалить эти приложения из панели')) : h('div', null, 'Сначала остановите работающие приложения.')) : null;
    const ok = await modal({ title: 'Удалить безвозвратно?', content: h('div', null, h('p', null, paths.length === 1 ? paths[0] : `Выбрано объектов: ${paths.length}`), h('p', { class: 'small muted' }, 'Корзины нет: удалённое вернуть нельзя.'), impactBox),
      buttons: [{ text: 'Отмена', value: false }, { text: 'Удалить', kind: 'danger', value: true, disabled: preview.blockedByRunning }] });
    if (ok !== true) return;
    try {
      const r = await post('/api/files/delete', { ...scopeBody(), paths, acknowledgedAppIds: preview.impacts.map(i => i.appId), afterDelete });
      if (r.failed && r.failed.length) toast(`Не удалось удалить: ${r.failed.map(f => f.path || f).join(', ')}`, 'bad'); else toast('Удалено', 'ok');
      selected.clear(); load();
    } catch (error) { fail(error); }
  }
  function downloadSelected() { downloadItems(chosen()); }
  function downloadItems(items) {
    const a = h('a', { download: '' });
    if (items.length === 1 && items[0].kind === 'file') a.href = scoped(`/api/files/download${qs({ ...scopeQuery(), path: join(items[0].name) })}`);
    else { const q = new URLSearchParams(scopeQuery()); items.forEach(i => q.append('path', join(i.name))); a.href = scoped(`/api/files/archive?${q}`); }
    document.body.append(a); a.click(); a.remove();
  }
  async function transfer(mode) {
    const target = await pickPath({ title: mode === 'copy' ? 'Копировать в…' : 'Переместить в…', mode: 'folder', start: absoluteOf(context, place, path), confirmText: mode === 'copy' ? 'Копировать сюда' : 'Переместить сюда' });
    if (!target) return;
    try {
      const r = await post('/api/transfers', { mode, src: { ...scopeBody(), paths: chosen().map(e => join(e.name)) }, dst: { ...placeScope(target.place), path: target.path } });
      if (mode === 'move' && !samePlace(place, target.place)) toast('Перенос на другой диск: сначала копирование, оригинал удаляется только после успешной проверки копии', 'ok');
      trackJob(`/api/transfers/${r.job}`, mode === 'copy' ? 'Копирование' : 'Перемещение');
    } catch (error) { fail(error); }
  }
  async function extract(entry) {
    const mode = await modal({ title: 'Распаковать архив', content: h('p', null, entry.name), buttons: [{ text: 'Отмена', value: undefined }, { text: 'В новую папку', value: 'folder', kind: 'primary' }, { text: 'Сюда', value: 'here' }] });
    if (!mode) return;
    try { const r = await post('/api/files/extract', { ...scopeBody(), path: join(entry.name), mode }); trackJob(`/api/jobs/${r.job}`, `Распаковка «${entry.name}»`); } catch (error) { fail(error); }
  }
  function trackJob(url, title) {
    const label = h('div', null, title), bar = h('div', { class: 'bar' }, h('i')), note = h('div', { class: 'small muted' }, 'Идёт…');
    const card = h('div', { class: 'card' }, label, bar, note); jobs.append(card);
    const tick = async () => {
      try {
        const j = await get(url);
        note.textContent = j.status === 'running' ? `${j.phase || 'Идёт'}… файлов: ${j.files}` : j.message || j.status;
        if (j.status === 'running') return setTimeout(tick, 600);
        card.style.borderColor = j.status === 'done' ? 'var(--ok)' : 'var(--bad)';
        if (j.status === 'done') toast(`${title}: готово`, 'ok'); else toast(`${title}: ${j.message || 'ошибка'}`, 'bad');
        setTimeout(() => card.remove(), 6000); load();
      } catch (error) { note.textContent = error.message; }
    };
    tick();
  }

  /* ---- загрузка ---- */
  async function upload(files) {
    for (const file of files) await uploadOne(file);
    load();
  }
  async function uploadOne(file, overwrite = false) {
    const bar = h('i'); bar.style.width = '0%';
    const note = h('span', { class: 'small muted' }, 'Подготовка…');
    const cancel = new AbortController();
    const card = h('div', { class: 'card' }, h('div', { class: 'row between' }, h('span', null, file.name), h('button', { class: 'btn ghost small', type: 'button', onclick: () => cancel.abort() }, 'Отмена')), h('div', { class: 'bar' }, bar), note);
    jobs.append(card);
    try {
      let sha;
      if (window.crypto && crypto.subtle && file.size <= 64 * 1048576) { note.textContent = 'Считаем контрольную сумму…'; sha = [...new Uint8Array(await crypto.subtle.digest('SHA-256', await file.arrayBuffer()))].map(b => b.toString(16).padStart(2, '0')).join(''); }
      let session;
      try { session = await post('/api/uploads', { ...scopeBody(), path, name: file.name, size: file.size, overwrite, sha256: sha }); } catch (error) {
        if (error.status === 409 && !overwrite && await confirmDialog({ title: 'Файл уже есть', message: `Заменить «${file.name}»?`, confirmText: 'Заменить', danger: true })) { card.remove(); return uploadOne(file, true); }
        throw error;
      }
      const chunk = session.chunkSize || 8 * 1048576;
      let offset = 0;
      while (offset < file.size || (file.size === 0 && offset === 0)) {
        const part = file.slice(offset, offset + chunk);
        for (let attempt = 1; ; attempt++) {
          try { await putChunk(scoped(`/api/uploads/${session.id}/chunk?offset=${offset}`), part, loaded => { const done = offset + loaded; bar.style.width = `${file.size ? Math.min(100, done / file.size * 100) : 100}%`; note.textContent = `${bytes(done)} из ${bytes(file.size)}`; }, cancel.signal); break; }
          catch (error) { if (cancel.signal.aborted) throw error; if (attempt >= 3) throw error; await new Promise(r => setTimeout(r, 800 * attempt)); const status = await get(`/api/uploads/${session.id}`).catch(() => null); if (status && typeof status.received === 'number') offset = status.received; }
        }
        offset += part.size;
        if (file.size === 0) break;
      }
      await post(`/api/uploads/${session.id}/complete`, {});
      bar.style.width = '100%'; note.textContent = 'Готово'; toast(`Загружено: ${file.name}`, 'ok');
    } catch (error) {
      note.textContent = cancel.signal.aborted ? 'Отменено' : error.message; if (!cancel.signal.aborted) fail(error);
    }
    setTimeout(() => card.remove(), 4000);
  }
  function putChunk(url, blob, onProgress, signal) {
    return new Promise((resolve, reject) => {
      const x = new XMLHttpRequest();
      x.open('PUT', url); x.setRequestHeader('content-type', 'application/octet-stream');
      x.upload.onprogress = event => onProgress(event.loaded);
      x.onload = () => { if (x.status < 300) return resolve(); let message = `Ошибка ${x.status}`; try { message = JSON.parse(x.responseText).error.message; } catch { /* не JSON */ } reject(new Error(message)); };
      x.onerror = () => reject(new Error('Нет связи с панелью')); x.onabort = () => reject(new DOMException('Отменено', 'AbortError'));
      signal.addEventListener('abort', () => x.abort(), { once: true });
      x.send(blob);
    });
  }

  /* ---- открытие: папка, картинка или текст ---- */
  function openEntry(entry) {
    if (entry.kind === 'dir') return open(join(entry.name));
    if (entry.kind !== 'file') return undefined;
    const kind = imageKind(entry.name);
    if (kind === 'image') return viewImage(entry);
    if (kind === 'unsupported') return explainUnsupportedImage({ name: entry.name, onDownload: can('files.download') ? () => downloadItems([entry]) : undefined });
    return edit(entry);
  }

  /** Просмотр картинки; стрелками ← → листаются остальные картинки этой папки в порядке списка. */
  function viewImage(entry) {
    const images = shown.filter(item => item.kind === 'file' && imageKind(item.name) === 'image');
    return openImageViewer({
      items: images, index: Math.max(0, images.findIndex(item => item.name === entry.name)),
      urlFor: item => scoped(`/api/files/preview${qs({ ...scopeQuery(), path: join(item.name) })}`),
      onDownload: can('files.download') ? item => downloadItems([item]) : undefined,
    });
  }

  /** Открыть настройку нового приложения на этой папке или файле: путь подставится, проект определится сам. */
  function useProject(entry) {
    const target = absoluteOf(context, place, entry ? join(entry.name) : path);
    if (!target) { toast('Не удалось определить путь', 'warn'); return; }
    navigate(`/apps/new${qs({ path: target })}`);
  }

  /* ---- контекстное меню (правая кнопка мыши) ---- */
  function rowMenu(event, entry) {
    if (!selected.has(entry.name)) { selected = new Set([entry.name]); draw(); } // как в проводнике: ПКМ по невыделенному выделяет его
    const picked = chosen();
    if (picked.length > 1) {
      showContextMenu(event, [
        can('files.download') && { icon: '⬇', label: `Скачать (${picked.length})`, onClick: () => downloadItems(picked) },
        can('files.move_copy') && { icon: '⧉', label: 'Копировать…', onClick: () => transfer('copy') },
        can('files.move_copy') && { icon: '➜', label: 'Переместить…', onClick: () => transfer('move') },
        can('files.rename') && picked.some(e => e.kind === 'file' && !isIgnored(e)) && { icon: '🚫', label: 'Не учитывать файлы', onClick: () => setIgnored(picked, true) },
        can('files.rename') && picked.some(isIgnored) && { icon: '✓', label: 'Учитывать снова', onClick: () => setIgnored(picked, false) },
        { separator: true },
        can('files.delete') && { icon: '🗑', label: `Удалить (${picked.length})`, danger: true, onClick: remove },
      ]);
      return;
    }
    const isDir = entry.kind === 'dir', isFile = entry.kind === 'file';
    const kind = isFile ? imageKind(entry.name) : null;
    const absolute = absoluteOf(context, place, join(entry.name));
    showContextMenu(event, [
      { icon: isDir ? '📂' : kind === 'image' ? '🖼' : '📝', label: isDir ? 'Открыть' : kind === 'image' ? 'Просмотреть' : kind === 'unsupported' ? 'Сведения' : (can('files.edit') ? 'Открыть в редакторе' : 'Просмотреть'), onClick: () => openEntry(entry) },
      can('files.download') && (isDir || isFile) && { icon: '⬇', label: isDir ? 'Скачать папку (ZIP)' : 'Скачать', onClick: () => downloadItems([entry]) },
      isFile && ARCHIVE.test(entry.name) && can('files.extract') && { icon: '📦', label: 'Распаковать…', onClick: () => extract(entry) },
      { separator: true },
      can('apps.create') && (isDir || isFile) && { icon: '🚀', label: 'Использовать как проект', onClick: () => useProject(entry) },
      can('files.rename') && { icon: '✏', label: 'Переименовать', onClick: () => rename(entry) },
      can('files.rename') && isFile && !isIgnored(entry) && { icon: '🚫', label: 'Не учитывать файл', onClick: () => setIgnored([entry], true) },
      can('files.rename') && isIgnored(entry) && { icon: '✓', label: 'Учитывать снова', onClick: () => setIgnored([entry], false) },
      can('files.move_copy') && { icon: '⧉', label: 'Копировать…', onClick: () => transfer('copy') },
      can('files.move_copy') && { icon: '➜', label: 'Переместить…', onClick: () => transfer('move') },
      absolute && { icon: '🔗', label: 'Копировать путь', onClick: () => copyText(absolute) },
      { separator: true },
      can('files.delete') && { icon: '🗑', label: 'Удалить', danger: true, onClick: remove },
    ]);
  }
  /** Меню пустого места списка: действия над текущей папкой. */
  function blankMenu(event) {
    const here = absoluteOf(context, place, path);
    showContextMenu(event, [
      can('files.upload') && { icon: '⬆', label: 'Загрузить файлы…', onClick: () => fileInput.click() },
      can('files.mkdir') && { icon: '📁', label: 'Новая папка', onClick: () => create('mkdir', 'Новая папка') },
      can('files.mkdir') && { icon: '📄', label: 'Новый файл', onClick: () => create('create', 'Новый файл') },
      { separator: true },
      { icon: '⟳', label: 'Обновить', onClick: () => load() },
      can('apps.create') && { icon: '🚀', label: 'Использовать эту папку как проект', onClick: () => useProject(null) },
      here && { icon: '🔗', label: 'Копировать путь папки', onClick: () => copyText(here) },
    ]);
  }
  /** Меню «места» в списке слева (папка серверов, проект, диск). */
  function placeMenu(event, target) {
    const base = absoluteOf(context, target, '');
    showContextMenu(event, [
      { icon: '📂', label: 'Открыть', onClick: () => go(target, '') },
      target.kind === 'app' && can('apps.view') && { icon: '▶', label: 'Открыть приложение', onClick: () => navigate(`/apps/${target.id}`) },
      base && { icon: '🔗', label: 'Копировать путь', onClick: () => copyText(base) },
    ]);
  }

  /* ---- редактор ---- */
  // Поле редактора всегда хранит переводы строк «\n», а в файле Windows они «\r\n». Поэтому и сравнение, и сохранение идут с поправкой:
  // иначе любой файл Windows выглядел бы изменённым сразу после открытия, а при сохранении терял бы «\r\n».
  const unixLines = text => text.replace(/\r\n/g, '\n');

  /** Окно «Что изменено»: только изменённые места с тремя строками вокруг. */
  function showDiff(name, before, after) {
    const result = diffLines(before, after);
    const lines = hunks(result.ops, 3);
    const LIMIT = 600;
    const rows = lines.slice(0, LIMIT).map(op => (op.t === '…'
      ? h('div', { class: 'diff-gap' }, '⋯')
      : h('div', { class: `diff-line ${op.t === '+' ? 'add' : op.t === '-' ? 'del' : 'ctx'}` }, h('span', { class: 'diff-no' }, op.a ?? ''), h('span', { class: 'diff-no' }, op.b ?? ''), h('span', { class: 'diff-sign' }, op.t === '=' ? ' ' : op.t), h('span', { class: 'diff-text' }, op.text || ' '))));
    return modal({
      title: `Что изменено — ${name}`, size: 'xwide',
      content: h('div', null, h('div', { class: 'small muted', style: { marginBottom: '8px' } }, describeChanges(result) || 'Отличаются только пробелы или переводы строк'), h('div', { class: 'diff-view' }, rows, lines.length > LIMIT ? h('div', { class: 'diff-gap' }, `… и ещё ${lines.length - LIMIT} строк`) : null)),
      buttons: [{ text: 'Закрыть', kind: 'primary', value: true }],
    });
  }

  async function edit(entry) {
    let doc;
    try { doc = await get(`/api/files/content${qs({ ...scopeQuery(), path: join(entry.name) })}`); } catch (error) { if (can('files.download')) { toast(`${error.message}`, 'warn'); } else fail(error); return; }
    const writable = can('files.edit');
    const hasCrlf = doc.content.includes('\r\n');
    const pureCrlf = hasCrlf && !/(^|[^\r])\n/.test(doc.content); // все строки Windows → при сохранении вернём \r\n
    const toDisk = text => (pureCrlf ? text.replace(/\n/g, '\r\n') : text);
    let saved = unixLines(doc.content), etag = doc.etag;
    const area = h('textarea', { class: 'editor', spellcheck: 'false', readOnly: !writable }, saved);
    const info = h('span', { class: 'small muted' }, `${bytes(doc.size)} · ${pureCrlf ? 'Windows (CRLF)' : hasCrlf ? 'смешанные переводы строк — при сохранении станут Unix (LF)' : 'Unix (LF)'}`);
    // Отчёт об изменениях виден, только пока файл открыт и в нём есть несохранённые правки; иначе ничего не пишется
    const summary = h('span', { class: 'small' });
    const report = h('div', { class: 'edit-report hidden', role: 'status' }, h('span', { class: 'dirty-badge' }, '● Есть несохранённые изменения'), summary,
      h('button', { class: 'btn small', type: 'button', onclick: () => showDiff(entry.name, saved, area.value) }, 'Что изменено'));
    const changed = () => area.value !== saved;
    let sync = () => {};
    const refresh = () => {
      if (changed()) { const text = describeChanges(diffLines(saved, area.value)); summary.textContent = text ? ` — ${text}` : ' — отличаются только пробелы или переводы строк'; report.classList.remove('hidden'); } else report.classList.add('hidden');
      sync();
    };
    const refreshSoon = debounce(refresh, 150);
    area.addEventListener('input', () => { sync(); refreshSoon(); });
    state.dirty = changed;
    // Окно спрашивает ТОЛЬКО если есть несохранённые правки — при закрытии крестиком, клавишей Esc, щелчком вне окна и кнопкой «Закрыть»
    const guard = async () => !changed() || confirmDialog({ title: 'Есть несохранённые изменения', message: 'Закрыть файл без сохранения? Все правки будут потеряны.', confirmText: 'Закрыть без сохранения', cancelText: 'Продолжить редактирование', danger: true });
    const save = async () => {
      if (!changed()) return;
      const before = saved, text = area.value;
      const r = await put('/api/files/content', { ...scopeBody(), path: join(entry.name), content: toDisk(text), expectedEtag: etag, bom: doc.bom });
      etag = r.etag; saved = text;
      refreshSoon.cancel(); refresh();
      const what = describeChanges(diffLines(before, text));
      toast(what ? `Файл сохранён: ${what}` : 'Файл сохранён', 'ok');
      load();
    };
    area.addEventListener('keydown', event => { if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') { event.preventDefault(); if (writable) save().catch(fail); } });
    await modal({
      title: entry.name, size: 'xwide', content: h('div', null, area, h('div', { class: 'edit-foot' }, info, report)),
      beforeClose: guard, onOpen: api => { sync = api.sync; }, onClose: () => { state.dirty = null; },
      buttons: [{ text: 'Закрыть', onClick: async close => { if (await guard()) close(false); return false; } },
        writable ? { text: 'Сохранить', kind: 'primary', keepOpen: true, enabled: changed, onClick: async () => { await save(); return false; } } : null].filter(Boolean),
    });
  }

  // Перетаскивание файлов на страницу
  list.addEventListener('contextmenu', blankMenu); // строки таблицы показывают своё меню и не пускают событие сюда
  const dropTarget = list;
  dropTarget.addEventListener('dragover', event => { if (can('files.upload')) { event.preventDefault(); list.firstChild && list.firstChild.classList.add('drop'); } });
  dropTarget.addEventListener('dragleave', () => list.firstChild && list.firstChild.classList.remove('drop'));
  dropTarget.addEventListener('drop', event => { event.preventDefault(); list.firstChild && list.firstChild.classList.remove('drop'); if (can('files.upload') && event.dataTransfer.files.length) upload([...event.dataTransfer.files]); });

  const main = h('div', { class: 'files-main' }, toolbar, crumbs, jobs, list);
  if (options.embedded) el.append(navBar, h('div', { class: 'files-layout embedded' }, main));
  else el.append(pageHead('Файлы'), navBar, h('div', { class: 'files-layout' }, placesBox, main));
  drawPlaces();
  await load();
}
