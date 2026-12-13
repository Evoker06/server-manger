import { h, mount, clear, get, post, put, del, qs, scoped, waitJob, confirmLeave, can, state, link, navigate, pageHead, field, check, chip, empty, fail, toast, modal, confirmDialog, promptDialog, loading, duration, bytes, dateTime, stripAnsi, meter, debounce, dirtyBadge } from '../core.js';
import { APP_TYPES, statusChip, typeTitle } from './apps.js';
import { playersTab } from './minecraft.js';
import { createLaunchBuilder } from '../launch-builder.js';
import { mountFileManager } from './files.js';

export async function appDetailView(el, { id }) {
  const appId = Number(id);
  let app = await get(`/api/apps/${appId}`);
  let tab = new URLSearchParams(location.search).get('tab') || 'console';
  const cleanups = [];
  const head = h('div'), tabsBar = h('div', { class: 'tabs' }), body = h('div');
  const hasPlayers = () => app.type === 'minecraft' && state.extensions.some(item => item.name === 'minecraft' && item.enabled) && can('minecraft.view');
  const tabsDef = () => [['console', 'Консоль', can('logs.view')], ['files', 'Файлы', can('files.view')], ['settings', 'Настройки', true], ['profiles', 'Профили запуска', true], ['backups', 'Копии', can('backups.view')], ['players', 'Игроки', hasPlayers()]].filter(item => item[2]);

  const reload = async () => { app = await get(`/api/apps/${appId}`); drawHead(); };
  // Опрос состояния раз в 4 секунды. Перед удалением приложения его приостанавливают: иначе запрос мог попасть между удалением и уходом со страницы и получить (законный) 404
  let timer = null;
  const resumePolling = () => { if (!timer) timer = setInterval(() => { reload().catch(() => {}); }, 4000); };
  const pausePolling = () => { clearInterval(timer); timer = null; };
  const act = (action, label) => async () => {
    // у найденного после перезапуска панели процесса нет консоли — команду stop ему не отправить
    if (app.adopted && (action === 'stop' || action === 'restart') && !(await confirmDialog({
      title: action === 'stop' ? 'Остановить без консоли?' : 'Перезапустить без консоли?',
      message: 'Приложение запущено до перезапуска панели. Панель попробует завершить его мягко (сигнал или Ctrl+C), а если за минуту не получится — принудительно, и несохранённые данные могут пропасть.',
      confirmText: action === 'stop' ? 'Остановить' : 'Перезапустить',
    }))) return;
    try { await post(`/api/apps/${appId}/${action}`); toast(label, 'ok'); setTimeout(reload, 400); } catch (error) { fail(error); }
  };

  function drawHead() {
    mount(head,
      h('div', { class: 'page-head' }, link('/apps', '←', { class: 'btn ghost icon', title: 'К списку' }), h('h1', null, app.name), statusChip(app), chip(typeTitle(app.type)), app.running ? h('span', { class: 'muted small' }, `работает ${duration(app.uptimeMs)}`) : null,
        h('div', { class: 'grow' }),
        can('apps.control') && !app.running ? h('button', { class: 'btn primary', type: 'button', onclick: act('start', 'Запускается…') }, '▶ Запустить') : null,
        can('apps.restart') ? h('button', { class: 'btn', type: 'button', onclick: act('restart', 'Перезапускается…') }, '↻ Перезапустить') : null,
        can('apps.control') && app.running ? h('button', { class: 'btn', type: 'button', onclick: act('stop', 'Останавливается…') }, '■ Остановить') : null,
        can('apps.control') && app.running ? h('button', { class: 'btn danger', type: 'button', onclick: async () => { if (await confirmDialog({ title: 'Принудительно завершить?', message: 'Процесс будет убит без сохранения данных. Используйте, только если обычная остановка не помогает.', confirmText: 'Завершить', danger: true })) act('kill', 'Завершено')(); } }, '✕ Убить') : null),
      app.adopted ? h('div', { class: 'notice info' }, 'Приложение уже работало, когда запустилась панель, поэтому команды из консоли ему недоступны. Нажмите «Перезапустить», чтобы консоль снова заработала.') : null,
      app.working_dir_state === 'missing' ? h('div', { class: 'notice warn' }, 'Рабочая папка приложения не найдена. Укажите новую папку во вкладке «Настройки» или восстановите её из копии.') : null);
  }

  function drawTabs() {
    mount(tabsBar, tabsDef().map(([key, title]) => h('button', { type: 'button', class: key === tab ? 'active' : '', onclick: async () => { if (!(await confirmLeave())) return; state.dirty = null; tab = key; history.replaceState(null, '', `/apps/${appId}?tab=${key}`); drawTabs(); drawTab(); } }, title)));
  }
  let generation = 0;
  function drawTab() {
    const mine = ++generation;
    const isCurrent = () => mine === generation;
    cleanups.splice(0).forEach(fn => { try { fn(); } catch { /* уборка */ } });
    const views = { console: consoleTab, files: filesTab, settings: settingsTab, profiles: profilesTab, backups: backupsTab, players: playersTab };
    const render = views[tab] || consoleTab;
    const container = h('div', null, loading());
    mount(body, container);
    // Если вкладку уже переключили, а она ещё загружается, то всё, что она открыла, закрывается сразу
    const onCleanup = fn => { if (isCurrent()) cleanups.push(fn); else fn(); };
    Promise.resolve(render({ app: () => app, appId, reload, pausePolling, resumePolling, onCleanup, isCurrent, container })).catch(error => { if (isCurrent()) mount(container, h('div', { class: 'notice bad' }, error.message)); });
  }

  if (!tabsDef().some(item => item[0] === tab)) tab = tabsDef()[0]?.[0] || 'settings';
  el.append(head, tabsBar, body);
  drawHead(); drawTabs(); drawTab();
  resumePolling();
  return () => { generation++; pausePolling(); cleanups.splice(0).forEach(fn => fn()); };
}

/* ---------- консоль ---------- */

const commandHistory = new Map(); // «стрелка вверх» помнит команды и после переключения вкладок

async function consoleTab({ app, appId, onCleanup, container }) {
  const box = h('div', { class: 'console', tabindex: '0' });
  let stickToBottom = true, lines = 0;
  box.addEventListener('scroll', () => { stickToBottom = box.scrollTop + box.clientHeight >= box.scrollHeight - 30; });
  const write = (text, kind = '', follow = true) => {
    const clean = stripAnsi(String(text));
    const span = h('span', { class: kind }, clean);
    box.append(span);
    lines += (clean.match(/\n/g) || []).length;
    if (!follow) return; // при загрузке истории прокручиваем один раз в конце
    while (lines > 4000 && box.firstChild) { lines -= ((box.firstChild.textContent || '').match(/\n/g) || []).length; box.removeChild(box.firstChild); }
    if (stickToBottom) box.scrollTop = box.scrollHeight;
  };
  const kindOf = stream => (stream === 'stderr' ? 'err' : stream === 'system' ? 'sys' : '');
  const showHistory = events => {
    clear(box); lines = 0; stickToBottom = true;
    for (const event of events) write(event.data, kindOf(event.stream), false);
    if (!events.length && !app().running) write('Журнал пуст. Запустите приложение.\n', 'sys');
    box.scrollTop = box.scrollHeight;
  };
  const status = h('span', { class: 'small muted' });
  const input = h('input', { type: 'text', placeholder: can('apps.console') ? 'Команда для приложения — Enter, чтобы отправить' : 'Консоль доступна только для чтения', disabled: !can('apps.console'), autocomplete: 'off' });
  const history = commandHistory.get(appId) ?? [];
  commandHistory.set(appId, history);
  let cursor = history.length;
  const send = async () => {
    const command = input.value;
    if (!command.trim()) return;
    try { await post(`/api/apps/${appId}/command`, { command }); history.push(command); cursor = history.length; input.value = ''; } catch (error) { fail(error); }
  };
  input.addEventListener('keydown', event => {
    if (event.key === 'Enter') send();
    else if (event.key === 'ArrowUp' && history.length) { cursor = Math.max(0, cursor - 1); input.value = history[cursor]; event.preventDefault(); }
    else if (event.key === 'ArrowDown') { cursor = Math.min(history.length, cursor + 1); input.value = history[cursor] ?? ''; event.preventDefault(); }
  });
  mount(container, h('div', { class: 'row between', style: { marginBottom: '8px' } }, status, h('div', { class: 'row tight' },
    h('button', { class: 'btn small', type: 'button', onclick: () => { clear(box); lines = 0; } }, 'Очистить окно'),
    can('logs.clear') ? h('button', { class: 'btn small danger', type: 'button', onclick: async () => { if (await confirmDialog({ title: 'Очистить журнал?', message: 'Сохранённый журнал приложения будет удалён.', confirmText: 'Очистить', danger: true })) { try { await del(`/api/apps/${appId}/log`); clear(box); toast('Журнал очищен', 'ok'); } catch (e) { fail(e); } } } }, 'Удалить журнал') : null)),
    box, h('div', { class: 'console-input' }, input, h('button', { class: 'btn primary', type: 'button', disabled: !can('apps.console'), onclick: send }, 'Отправить')));

  if (state.node === 'local') {
    let ws, stopped = false, retry = 1000;
    const connect = async () => {
      if (stopped) return;
      try {
        const { ticket } = await post('/api/auth/ws-ticket');
        if (stopped) return; // вкладку уже переключили — иначе соединение осталось бы открытым навсегда, и после десяти таких консоль переставала подключаться
        ws = new WebSocket(`${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}/ws?ticket=${encodeURIComponent(ticket)}`);
        ws.onopen = () => { status.textContent = '● в сети'; retry = 1000; ws.send(JSON.stringify({ type: 'subscribe', app: appId })); };
        ws.onmessage = message => {
          let data; try { data = JSON.parse(message.data); } catch { return; }
          if (data.type === 'history' && data.app === appId) showHistory(data.events);
          else if (data.type === 'output' && data.app === appId) write(data.data, kindOf(data.stream));
          else if (data.type === 'error') write(`[${data.message}]\n`, 'sys');
        };
        ws.onclose = () => { status.textContent = '○ нет связи, переподключение…'; if (!stopped) setTimeout(connect, retry = Math.min(retry * 2, 15000)); };
      } catch { status.textContent = '○ нет связи'; if (!stopped) setTimeout(connect, retry = Math.min(retry * 2, 15000)); }
    };
    connect();
    onCleanup(() => { stopped = true; try { ws && ws.close(); } catch { /* закрыт */ } });
  } else {
    // Консоль удалённого сервера обновляется опросом раз в секунду (WebSocket через главную панель не передаётся)
    status.textContent = '● обновление раз в секунду';
    let after = '', seen = 0, stopped = false, first = true;
    const poll = async () => {
      if (stopped) return;
      try {
        const reply = await get(`/api/apps/${appId}/output${qs({ after: after || '0' })}`);
        if (stopped) return;
        if (Array.isArray(reply)) { // агент прежней версии присылает весь список целиком
          if (first || reply.length < seen) showHistory(reply); else for (const event of reply.slice(seen)) write(event.data, kindOf(event.stream));
          seen = reply.length;
        } else {
          if (reply.reset) showHistory(reply.events); else for (const event of reply.events) write(event.data, kindOf(event.stream));
          after = reply.cursor;
        }
        first = false;
      } catch { /* повторим */ }
      if (!stopped) setTimeout(poll, 1000);
    };
    poll();
    onCleanup(() => { stopped = true; });
  }
}

/* ---------- файлы приложения ---------- */

/** Файлы рабочей папки приложения: просмотр, правка, загрузка, контекстное меню (ПКМ), просмотр картинок — тот же менеджер, что в разделе «Файлы». */
async function filesTab({ app, appId, container }) {
  clear(container);
  if (app().working_dir_state === 'missing') { mount(container, h('div', { class: 'notice warn' }, 'Рабочая папка приложения не найдена. Укажите новую папку во вкладке «Настройки» или восстановите её из копии.')); return; }
  const params = new URLSearchParams(location.search);
  await mountFileManager(container, { embedded: true, place: { kind: 'app', id: appId }, path: params.get('path') || '', urlFor: (_place, path) => `/apps/${appId}${qs({ tab: 'files', path: path || undefined })}` });
}

/* ---------- настройки ---------- */

/** Настройка запуска для формы: сохранённая у приложения или, для приложений из прежних версий, «Своя команда» с их текущей командой (ничего не меняется, пока человек сам не выберет другой пресет). */
function initialLaunch(a) {
  if (a.launch) return { preset: a.launch.preset, params: a.launch.params, stop: a.stop_command };
  return { preset: 'custom', params: { command: a.command, type: APP_TYPES.some(item => item[0] === a.type) ? a.type : 'auto', runtimePath: a.runtime_path }, stop: a.stop_command };
}

async function settingsTab({ app, appId, reload, pausePolling, resumePolling, isCurrent, container }) {
  const a = app();
  const editable = can('apps.edit');
  const deleteButton = can('apps.delete') ? h('button', { class: 'btn danger', type: 'button', onclick: async () => {
    if (!(await confirmDialog({ title: `Удалить «${a.name}»?`, message: 'Приложение исчезнет из панели. Файлы в его папке НЕ удаляются.', confirmText: 'Удалить', danger: true }))) return;
    pausePolling();
    try { await del(`/api/apps/${appId}`); state.dirty = null; toast('Приложение удалено', 'ok'); navigate('/apps'); } catch (e) { resumePolling(); fail(e); }
  } }, 'Удалить приложение') : null;

  if (!editable) { // без права менять приложения конструктор не нужен (и недоступен): показываем настройки как справку
    mount(container, h('div', { class: 'card' }, h('dl', { class: 'kv' },
      h('dt', null, 'Название'), h('dd', null, a.name), h('dt', null, 'Тип'), h('dd', null, typeTitle(a.type)), h('dt', null, 'Рабочая папка'), h('dd', { class: 'mono' }, a.working_dir),
      h('dt', null, 'Команда запуска'), h('dd', { class: 'mono' }, a.command), h('dt', null, 'Команда остановки'), h('dd', { class: 'mono' }, a.stop_command || 'signal'), h('dt', null, 'Порт'), h('dd', null, a.port ?? '—')),
      h('div', { class: 'muted small', style: { marginTop: '10px' } }, 'Нет права менять приложения.'), deleteButton ? h('div', { class: 'divider' }) : null, deleteButton));
    return;
  }

  const others = (await get('/api/apps')).filter(item => item.id !== appId);
  const f = {
    name: h('input', { type: 'text', value: a.name, 'data-key': 'name' }), dir: h('input', { type: 'text', value: a.working_dir, 'data-key': 'dir' }), port: h('input', { type: 'number', value: a.port ?? '', 'data-key': 'port' }),
    restartDelay: h('input', { type: 'number', value: a.restart_delay }), maxRestarts: h('input', { type: 'number', value: a.max_restarts }), readyDelay: h('input', { type: 'number', value: a.ready_delay }),
    env: h('textarea', { rows: 5, placeholder: 'ИМЯ=значение, по одной на строке' }, Object.entries(a.env || {}).map(([k, v]) => `${k}=${v}`).join('\n')),
    autoStart: check('Запускать при старте панели', a.auto_start), autoRestart: check('Перезапускать при падении', a.auto_restart),
  };
  const deps = new Set(a.depends_on);
  const depBox = others.length ? h('div', { class: 'stack' }, others.map(o => check(o.name, deps.has(o.id), on => { if (on) deps.add(o.id); else deps.delete(o.id); mark(); }))) : h('div', { class: 'muted small' }, 'Других приложений нет');
  let builder, initial = '';
  const snapshot = () => JSON.stringify([f.name.value, f.dir.value, f.port.value, f.restartDelay.value, f.maxRestarts.value, f.readyDelay.value, f.env.value, f.autoStart.input.checked, f.autoRestart.input.checked, [...deps].sort(), builder ? builder.snapshot() : '']);
  const badge = dirtyBadge();
  const isDirty = () => snapshot() !== initial;
  // Пока форма заполняется (сравнивать ещё не с чем), изменения не отслеживаются: иначе подпись «есть изменения»
  // появлялась на только что открытой странице. После ухода со вкладки форма тоже ничего не сообщает.
  let ready = false;
  const mark = () => { if (!ready || !isCurrent()) return; state.dirty = isDirty; badge.update(isDirty()); };
  for (const control of Object.values(f)) (control.input || control).addEventListener('input', mark);
  for (const control of [f.autoStart, f.autoRestart]) control.input.addEventListener('change', mark);

  const refreshLater = debounce(() => builder.refresh(), 400);
  builder = await createLaunchBuilder({ getWorkingDir: () => f.dir.value, getPort: () => f.port.value, initial: initialLaunch(a), portInput: f.port, onChange: mark });
  f.port.addEventListener('input', refreshLater);
  f.dir.addEventListener('input', refreshLater);
  // Подсказки файлов в полях конструктора берутся из папки приложения (если есть право просматривать папки при создании приложений)
  const scanFolder = async () => {
    if (!can('apps.create') || !f.dir.value.trim()) return;
    try { builder.applyScan(await post('/api/launch/scan', { path: f.dir.value.trim() }), { choose: false }); } catch { /* папки нет — подсказок не будет */ }
  };
  f.dir.addEventListener('change', scanFolder);
  await builder.check();
  if (!isCurrent()) return;
  initial = snapshot();
  ready = true;
  scanFolder();

  const general = h('div', { class: 'card' },
    a.running ? h('div', { class: 'notice info' }, 'Приложение работает: часть настроек применится после перезапуска.') : null,
    h('div', { class: 'name-dir' }, field('Название', f.name), field('Рабочая папка', f.dir)));
  // Слева — числа перезапуска, справа — что запускать до этого приложения и флажки; ниже — переменные окружения на всю ширину
  const workCard = h('div', { class: 'card' }, h('h2', null, 'Работа приложения'),
    h('div', { class: 'restart-grid' },
      h('div', null, field('Пауза перед перезапуском, с', f.restartDelay), field('Макс. перезапусков', f.maxRestarts), field('Пауза после запуска, с', f.readyDelay, 'Столько ждут зависящие от него приложения')),
      h('div', { class: 'stack' }, field('Запускать только после', depBox), f.autoStart, f.autoRestart)),
    field('Переменные окружения', f.env, 'Значения видны только тем, кто может менять приложение'));
  const saveButton = h('button', { class: 'btn primary', type: 'button', 'data-role': 'save', onclick: async () => {
    const env = {};
    for (const line of f.env.value.split('\n')) { if (!line.trim()) continue; const i = line.indexOf('='); if (i < 1) return toast(`Переменная записана неверно: «${line}». Нужен вид ИМЯ=значение`, 'bad'); env[line.slice(0, i).trim()] = line.slice(i + 1); }
    const value = await builder.check();
    if (value.problems.length) return toast(value.problems[0], 'bad');
    const payload = { name: f.name.value.trim(), working_dir: f.dir.value.trim(), launch: value.launch, stop_command: value.stop_command, runtime_path: value.runtime_path, env, restart_delay: Number(f.restartDelay.value), max_restarts: Number(f.maxRestarts.value), ready_delay: Number(f.readyDelay.value), auto_start: f.autoStart.input.checked, auto_restart: f.autoRestart.input.checked, depends_on: [...deps] };
    payload.port = f.port.value === '' ? null : Number(f.port.value);
    try { await put(`/api/apps/${appId}`, payload); state.dirty = null; toast('Настройки сохранены', 'ok'); await reload(); initial = snapshot(); badge.update(false); } catch (e) { fail(e); }
  } }, 'Сохранить');
  mount(container, h('div', { class: 'stack' }, general, builder.cards.preset, h('div', { class: 'launch-split' }, builder.cards.params, builder.cards.deps), workCard, builder.cards.command,
    h('div', { class: 'sticky-actions' }, saveButton, badge.el, h('div', { class: 'grow' }), deleteButton)));
}

/* ---------- профили запуска ---------- */

/** Настройка конструктора для профиля: сохранённая или (у старых профилей, созданных до конструктора) «своя команда». */
function profileLaunch(p) {
  if (p.launch) return { preset: p.launch.preset, params: p.launch.params, stop: p.stop_command || undefined };
  return { preset: 'custom', params: { command: p.command, type: 'auto', runtimePath: p.runtime_path }, stop: p.stop_command || undefined };
}

const envToText = env => Object.entries(env ?? {}).map(([k, v]) => `${k}=${v}`).join('\n');
function textToEnv(text) {
  const env = {};
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    const i = line.indexOf('=');
    if (i < 1) throw new Error(`Переменная записана неверно: «${line}». Нужен вид ИМЯ=значение`);
    env[line.slice(0, i).trim()] = line.slice(i + 1);
  }
  return env;
}

async function profilesTab({ app, appId, reload, container, isCurrent }) {
  const edit = can('apps.edit');
  const draw = async () => {
    state.dirty = null;
    const list = await get(`/api/apps/${appId}/profiles`);
    if (!isCurrent()) return;
    mount(container, h('div', { class: 'row between', style: { marginBottom: '12px' } }, h('div', { class: 'muted' }, 'Несколько вариантов запуска одного приложения: например, «Java 17» и «Java 25». Настройки профиля такие же, как у самого приложения. Применить профиль можно, пока приложение остановлено.'),
      edit ? h('button', { class: 'btn primary', type: 'button', onclick: () => editProfile(null) }, '＋ Новый профиль') : null),
      list.length ? h('div', { class: 'stack' }, list.map(p => h('div', { class: 'card' }, h('div', { class: 'row between' }, h('div', null, h('strong', null, p.name), p.note ? h('div', { class: 'muted small' }, p.note) : null), h('div', { class: 'row tight' },
        edit ? h('button', { class: 'btn small primary', type: 'button', onclick: async () => { try { await post(`/api/apps/${appId}/profiles/${p.id}/apply`); toast('Профиль применён', 'ok'); await reload(); } catch (e) { fail(e); } } }, 'Применить') : null,
        edit ? h('button', { class: 'btn small', type: 'button', onclick: () => editProfile(p) }, 'Изменить') : null,
        edit ? h('button', { class: 'btn small danger', type: 'button', onclick: async () => { if (await confirmDialog({ title: 'Удалить профиль?', message: p.name, confirmText: 'Удалить', danger: true })) { try { await del(`/api/apps/${appId}/profiles/${p.id}`); draw(); } catch (e) { fail(e); } } } }, 'Удалить') : null)),
        h('div', { class: 'mono small muted', style: { marginTop: '6px' } }, p.command), p.envKeys.length ? h('div', { class: 'small faint' }, `Переменные: ${p.envKeys.join(', ')}`) : null))) : empty('Профилей нет'));
  };

  /** Редактор профиля: те же интерактивные поля, что и во вкладке «Настройки» (пресет, параметры, зависимости, итоговая команда). */
  async function editProfile(p) {
    const a = app();
    const name = h('input', { type: 'text', value: p?.name ?? '', maxlength: 100, autocomplete: 'off', 'data-key': 'profile-name' });
    const note = h('input', { type: 'text', value: p?.note ?? '', maxlength: 500, autocomplete: 'off' });
    const env = h('textarea', { rows: 4, spellcheck: 'false', placeholder: 'ИМЯ=значение, по одной на строке' }, envToText(p ? p.env : a.env));
    const badge = dirtyBadge();
    let builder, initial = '', ready = false;
    const snapshot = () => JSON.stringify([name.value, note.value, env.value, builder ? builder.snapshot() : '']);
    const isDirty = () => snapshot() !== initial;
    const mark = () => { if (!ready || !isCurrent()) return; state.dirty = isDirty; badge.update(isDirty()); };
    for (const input of [name, note, env]) input.addEventListener('input', mark);

    mount(container, loading());
    // Новый профиль начинается с текущих настроек приложения — их остаётся только поправить
    builder = await createLaunchBuilder({ getWorkingDir: () => a.working_dir, getPort: () => a.port ?? '', initial: p ? profileLaunch(p) : initialLaunch(a), onChange: mark });
    await builder.check();
    if (!isCurrent()) return;
    initial = snapshot(); ready = true;
    // Подсказки файлов — из папки приложения (как во вкладке «Настройки»)
    if (can('apps.create') && a.working_dir) post('/api/launch/scan', { path: a.working_dir }).then(scan => { if (isCurrent()) builder.applyScan(scan, { choose: false }); }).catch(() => {});

    const leave = async () => { if (!(await confirmLeave())) return; state.dirty = null; await draw(); };
    const save = async () => {
      let envObj;
      try { envObj = textToEnv(env.value); } catch (error) { return toast(error.message, 'bad'); }
      if (!name.value.trim()) return toast('Укажите название профиля', 'bad');
      const value = await builder.check();
      if (value.problems.length) return toast(value.problems[0], 'bad');
      const body = { name: name.value.trim(), note: note.value.trim(), launch: value.launch, stop_command: value.stop_command, runtime_path: value.runtime_path, env: envObj };
      try {
        if (p) await put(`/api/apps/${appId}/profiles/${p.id}`, body); else await post(`/api/apps/${appId}/profiles`, body);
        toast('Профиль сохранён', 'ok');
        state.dirty = null;
        await draw();
      } catch (error) { fail(error); }
    };
    mount(container, h('div', { class: 'stack' },
      h('div', { class: 'row between' }, h('h2', { class: 'tight-h' }, p ? `Профиль «${p.name}»` : 'Новый профиль'), h('button', { class: 'btn ghost small', type: 'button', onclick: leave }, '← К списку профилей')),
      h('div', { class: 'card' }, h('div', { class: 'name-dir' }, field('Название', name), field('Заметка', note, 'Необязательно: чем этот вариант отличается'))),
      builder.cards.preset, h('div', { class: 'launch-split' }, builder.cards.params, builder.cards.deps),
      h('div', { class: 'card' }, h('h2', null, 'Переменные окружения'), field('', env, 'Значения видны только тем, кто может менять приложение')),
      builder.cards.command,
      h('div', { class: 'sticky-actions' }, h('button', { class: 'btn primary', type: 'button', 'data-role': 'save-profile', onclick: save }, 'Сохранить профиль'), h('button', { class: 'btn', type: 'button', onclick: leave }, 'Отмена'), badge.el)));
  }
  await draw();
}

/* ---------- резервные копии ---------- */

async function backupsTab({ appId, container }) {
  const draw = async () => {
    const list = await get(`/api/backups${qs({ app: appId })}`);
    mount(container, h('div', { class: 'row between', style: { marginBottom: '12px' } }, h('div', { class: 'muted' }, 'Копия — ZIP-архив рабочей папки приложения.'),
      can('backups.create') ? h('button', { class: 'btn primary', type: 'button', onclick: async () => { try { toast('Создаём копию…'); const r = await post(`/api/apps/${appId}/backup`); const job = await waitJob(r.job); toast(job.message || 'Копия создана', 'ok'); draw(); } catch (e) { fail(e); } } }, '＋ Создать копию') : null),
      list.length ? h('div', { class: 'card table-wrap' }, h('table', { class: 'table' }, h('thead', null, h('tr', null, h('th', null, 'Копия'), h('th', null, 'Метка'), h('th', null, 'Размер'), h('th', null, 'Создана'), h('th', { class: 'right' }, 'Действия'))),
        h('tbody', null, list.map(b => h('tr', null, h('td', { class: 'mono small' }, b.name), h('td', null, b.tag ? chip(b.tag, b.tag === 'pre' ? 'warn' : 'accent') : ''), h('td', null, bytes(b.size)), h('td', { class: 'muted small' }, dateTime(b.modified)),
          h('td', { class: 'right nowrap' }, h('div', { class: 'row tight', style: { justifyContent: 'flex-end' } },
            can('backups.view') ? h('a', { class: 'btn small', href: scoped(`/api/backups/${encodeURIComponent(b.name)}/download`), download: '' }, 'Скачать') : null,
            can('backups.restore') ? h('button', { class: 'btn small', type: 'button', onclick: async () => { if (await confirmDialog({ title: 'Восстановить из копии?', message: 'Текущее содержимое папки приложения будет заменено. Перед этим панель автоматически сделает страховочную копию (метка «pre»).', confirmText: 'Восстановить', danger: true })) { try { toast('Восстанавливаем…'); const r = await post(`/api/apps/${appId}/restore`, { name: b.name }); await waitJob(r.job); toast('Восстановлено', 'ok'); draw(); } catch (e) { fail(e); } } } }, 'Восстановить') : null,
            can('backups.delete') ? h('button', { class: 'btn small danger', type: 'button', onclick: async () => { if (await confirmDialog({ title: 'Удалить копию?', message: b.name, confirmText: 'Удалить', danger: true })) { try { await del(`/api/backups/${encodeURIComponent(b.name)}`); draw(); } catch (e) { fail(e); } } } }, 'Удалить') : null))))))) : empty('Копий пока нет'));
  };
  await draw();
}
