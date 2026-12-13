import { h, mount, get, post, put, del, can, state, pageHead, field, chip, empty, fail, toast, modal, confirmDialog, promptDialog, copyText, loading, duration, dateTime, dirtyBadge } from '../core.js';
import { boot } from '../main.js';
import { createSettingsForm } from '../settings-form.js';

const stateChip = s => ({ connected: chip('на связи', 'ok'), reconnecting: chip('переподключение', 'warn'), offline: chip('не отвечает', 'bad'), unknown: chip('проверяется') }[s] || chip(s));

export async function serversView(el) {
  el.append(pageHead('Серверы', can('settings.manage') ? h('button', { class: 'btn primary', type: 'button', onclick: () => addDialog() }, '＋ Подключить сервер') : null),
    h('div', { class: 'notice info' }, 'Сервер — это другой компьютер, на котором запущен агент Server Manager. После подключения в верхней панели появляется выбор сервера: приложения, файлы, копии и задачи показываются выбранного компьютера. Права пользователей те же, что и на этой панели.'));
  const box = h('div', null, loading()), agentBox = h('div');
  el.append(box, agentBox);
  let stopped = false, timer;
  const refreshNodes = async () => { state.nodes = await get('/api/nodes'); };
  const draw = async () => {
    try { await refreshNodes(); } catch (error) { mount(box, h('div', { class: 'notice bad' }, error.message)); return; }
    if (stopped) return;
    mount(box, state.nodes.length ? h('div', { class: 'card table-wrap' }, h('table', { class: 'table' }, h('thead', null, h('tr', null, h('th', null, 'Сервер'), h('th', null, 'Адрес'), h('th', null, 'Состояние'), h('th', null, 'Сведения'), h('th', { class: 'right' }, ''))),
      h('tbody', null, state.nodes.map(n => h('tr', null, h('td', null, h('strong', null, n.name)), h('td', { class: 'mono small' }, n.url), h('td', null, stateChip(n.status.state), n.status.error && n.status.state !== 'connected' ? h('div', { class: 'small muted' }, n.status.error) : null),
        h('td', { class: 'small muted' }, n.status.info ? `${n.status.info.hostname} · ${n.status.info.platform} · ${n.status.latencyMs} мс` : '—'),
        h('td', { class: 'right nowrap' }, can('settings.manage') ? h('div', { class: 'row tight', style: { justifyContent: 'flex-end' } },
          h('button', { class: 'btn small', type: 'button', onclick: async () => { try { await post(`/api/nodes/${n.id}/check`); draw(); } catch (e) { fail(e); } } }, 'Проверить'),
          h('button', { class: 'btn small', type: 'button', onclick: async () => { const name = await promptDialog({ title: 'Название сервера', label: 'Название', value: n.name }); if (name) { try { await put(`/api/nodes/${n.id}`, { name }); draw(); } catch (e) { fail(e); } } } }, 'Переименовать'),
          h('button', { class: 'btn small', type: 'button', onclick: () => detailsDialog(n) }, 'Сведения'),
          h('button', { class: 'btn small', type: 'button', onclick: () => repairDialog(n) }, 'Код заново'),
          h('button', { class: 'btn small danger', type: 'button', onclick: async () => { if (await confirmDialog({ title: 'Отключить сервер?', message: `«${n.name}» исчезнет из панели, агент забудет это подключение. Приложения на нём продолжат работать.`, confirmText: 'Отключить', danger: true })) { try { await del(`/api/nodes/${n.id}`); toast('Сервер отключён', 'ok'); if (state.node === n.id) state.node = 'local'; await refreshNodes(); await boot(); } catch (e) { fail(e); } } } }, 'Отключить')) : null)))))) : empty('Серверов пока нет — работает только эта панель.'));
  };
  // «http://192.168.1.20:3001#ABCD2345» — адрес и код одной строкой
  const parseConnection = text => /^\s*([^\s#]+)#([A-Za-z0-9-]{8,12})\s*$/.exec(text);
  /** Поля подключения, общие для нового сервера и для «Код заново». */
  function connectionForm(initialUrl = '') {
    const line = h('input', { type: 'text', class: 'mono', placeholder: 'http://192.168.1.20:3001#ABCD2345', autocomplete: 'off' });
    const url = h('input', { type: 'text', placeholder: 'http://192.168.1.20:3001', value: initialUrl });
    const code = h('input', { type: 'text', placeholder: 'ABCD2345', autocomplete: 'off', style: { textTransform: 'uppercase' } });
    const result = h('div');
    const probe = async () => {
      if (!url.value.trim()) return;
      mount(result, h('div', { class: 'small muted' }, 'Проверяю адрес…'));
      try {
        const r = await post('/api/nodes/probe', { url: url.value.trim() });
        mount(result, h('div', { class: 'notice info' }, `✓ Агент найден: «${r.name}» (${r.platform === 'win32' ? 'Windows' : r.platform}).`,
          r.codeActive ? ' Код на нём создан.' : ' Кода на нём сейчас нет — создайте новый на том компьютере.', r.paired ? ' Он уже подключён к какой-то панели: новое подключение её заменит.' : ''));
      } catch (error) { mount(result, h('div', { class: 'notice warn' }, error.message)); }
    };
    const apply = (input) => {
      const match = parseConnection(input.value);
      if (match) { url.value = match[1]; code.value = match[2]; probe(); }
    };
    line.addEventListener('input', () => apply(line));
    url.addEventListener('input', () => apply(url)); // строку подключения можно вставить и в поле адреса
    const content = h('div', null,
      field('Строка подключения', line, 'Скопируйте её на компьютере агента: «Серверы» → «Эта панель как агент». Адрес и код заполнятся сами.'),
      field('Адрес агента', url, 'Если строки нет — заполните адрес и код вручную. Для интернета используйте https:// или VPN: без шифрования данные видны в сети.'),
      field('Код подключения', code, 'Действует 30 минут и подходит один раз.'),
      h('button', { class: 'btn small', type: 'button', onclick: probe }, 'Проверить адрес'), result);
    return { content, url, code, line };
  }
  async function addDialog() {
    const discovered = await get('/api/nodes/discovered').catch(() => []);
    const form = connectionForm();
    const name = h('input', { type: 'text', placeholder: 'Необязательно — возьмётся у агента' });
    await modal({ title: 'Подключить сервер', content: h('div', null,
      discovered.length ? h('div', { class: 'notice info' }, h('div', { class: 'small' }, 'Найдены в сети:'), h('div', { class: 'pill-list' }, discovered.map(d => h('button', { class: 'btn small', type: 'button', onclick: () => { form.url.value = d.url; if (!name.value) name.value = d.name; } }, `${d.name} — ${d.url}`)))) : null,
      form.content, field('Название', name)),
      buttons: [{ text: 'Отмена', value: false }, { text: 'Подключить', kind: 'primary', onClick: async () => { const r = await post('/api/nodes', { url: form.url.value.trim(), code: form.code.value.trim(), name: name.value.trim() }); toast(`Сервер «${r.name}» подключён`, 'ok'); await refreshNodes(); await boot(); } }] });
  }
  async function repairDialog(node) {
    const form = connectionForm(node.url);
    await modal({ title: `Подключить заново: ${node.name}`, content: form.content,
      buttons: [{ text: 'Отмена', value: false }, { text: 'Подключить', kind: 'primary', onClick: async () => { await post(`/api/nodes/${node.id}/repair`, { code: form.code.value.trim(), url: form.url.value.trim() }); toast('Подключено заново', 'ok'); draw(); } }] });
  }
  function detailsDialog(n) {
    const i = n.status.info;
    const rows = [['Адрес', n.url], ['Идентификатор агента', n.agentId || '—'], ['Компьютер', i?.hostname], ['Название на агенте', i?.name], ['Система', i ? `${i.platform} ${i.arch}` : null],
      ['Компьютер включён', i ? duration(i.uptimeSeconds * 1000) : null], ['Задержка', n.status.latencyMs != null ? `${n.status.latencyMs} мс` : null], ['Последний ответ', dateTime(n.status.lastSeen)], ['Ошибка', n.status.state !== 'connected' ? n.status.error : null]];
    modal({ title: `Сведения: ${n.name}`, content: h('dl', { class: 'kv' }, rows.filter(([, value]) => value).flatMap(([label, value]) => [h('dt', null, label), h('dd', { class: 'mono small' }, String(value))])), buttons: [{ text: 'Закрыть', kind: 'primary', value: true }] });
  }

  /* ---------- эта панель как агент ---------- */
  // Настройки функции агента (раздел «Режим агента» из «Настроек» и адрес/порт, на которых слушает панель). Блок создаётся один раз и вставляется в карточку
  // при каждой её перерисовке: так введённые, но ещё не сохранённые значения не пропадают, когда карточка обновляется сама.
  let agentSettings = null;
  async function buildAgentSettings() {
    if (!can('settings.manage')) return null;
    let data; try { data = await get('/api/settings'); } catch { return null; }
    const badge = dirtyBadge();
    const saveButton = h('button', { class: 'btn primary', type: 'button', disabled: true, 'data-role': 'save-agent-settings', onclick: async () => {
      saveButton.disabled = true;
      try { await form.save(); } catch (error) { fail(error); saveButton.disabled = false; }
    } }, 'Сохранить настройки агента');
    const form = createSettingsForm(data, { onChange: dirty => { state.dirty = dirty ? form.isDirty : null; saveButton.disabled = !dirty; badge.update(dirty); } });
    return h('div', { class: 'agent-settings', style: { marginTop: '18px' } },
      h('h3', null, 'Настройки агента'),
      h('div', { class: 'small muted', style: { marginBottom: '10px' } }, 'Те же параметры есть в разделе «Настройки». Для изменений, помеченных «после перезапуска», панель предложит перезапуск.'),
      form.section('agent'),
      h('h3', { style: { marginTop: '14px' } }, 'Доступ к этой панели по сети'),
      form.section('server', ['host', 'port']),
      h('div', { class: 'row' }, saveButton, badge.el));
  }
  let chosenAddress = '', publicAddress = '', agentSignature = '', countdown = null;
  async function drawAgent() {
    if (!can('settings.manage')) return;
    let status; try { status = await get('/api/agent'); } catch { return; }
    if (stopped) return;
    // перерисовываем только при изменениях, чтобы не сбивать выбор адреса и выделенный текст
    const signature = JSON.stringify([status.enabled, status.paired, status.code, status.addresses, status.listensExternally, status.lockedUntil, status.lastRequest ? Math.floor(status.lastRequest.at / 30_000) : 0, publicAddress]);
    if (signature === agentSignature) return;
    if (agentSettings && agentSettings.contains(document.activeElement)) return; // человек сейчас вводит значение в настройках — перерисуем позже, чтобы не сбить ввод
    agentSignature = signature;
    clearInterval(countdown);
    const enable = async () => {
      if (!(await confirmDialog({ title: 'Включить режим агента?', message: 'Другая (главная) панель сможет подключиться к этой по коду. Панель станет доступна другим компьютерам сети; Windows может спросить разрешение брандмауэра — разрешите.', confirmText: 'Включить' }))) return;
      try { const r = await post('/api/agent/enable'); toast(r.restartRequired ? 'Включено. Перезапустите панель: Ctrl+C в её окне, затем npm start' : 'Режим агента включён', r.restartRequired ? 'warn' : 'ok'); agentSignature = ''; drawAgent(); } catch (e) { fail(e); }
    };
    if (!status.enabled) {
      mount(agentBox, h('div', { class: 'card' }, h('h2', null, 'Эта панель как агент'), h('div', { class: 'muted' }, 'Режим агента выключен. Включите его, чтобы этой панелью можно было управлять из другой (главной).'),
        h('div', { class: 'row', style: { marginTop: '12px' } }, h('button', { class: 'btn primary', type: 'button', onclick: enable }, 'Включить режим агента')), agentSettings));
      return;
    }
    const addresses = publicAddress ? [...status.addresses, publicAddress] : status.addresses;
    if (!addresses.includes(chosenAddress)) chosenAddress = addresses[0] || '';
    const connection = () => (status.code ? `${chosenAddress}#${status.code}` : '');
    const line = h('input', { type: 'text', class: 'mono grow-input', readonly: true, value: connection(), placeholder: 'сначала создайте код', onfocus: e => e.target.select() });
    const select = h('select', { onchange: e => { chosenAddress = e.target.value; line.value = connection(); } }, addresses.map(a => h('option', { value: a }, a === publicAddress ? `${a} — из интернета` : a)));
    select.value = chosenAddress;
    const left = h('span', { class: 'muted small' });
    const tick = () => { const ms = (status.codeExpiresAt || 0) - Date.now(); left.textContent = ms > 0 ? `действует ещё ${duration(ms)}` : ''; };
    tick(); countdown = setInterval(tick, 1000);
    const newCode = async () => { try { await post('/api/agent/code'); toast('Новый код создан, прежний больше не действует', 'ok'); drawAgent(); } catch (e) { fail(e); } };
    const findPublic = async () => {
      try {
        const { ip } = await get('/api/agent/public-ip');
        if (!ip) { toast('Не удалось узнать внешний IP (нет доступа в интернет)', 'warn'); return; }
        const url = new URL(status.addresses[0] || location.origin);
        url.hostname = ip.includes(':') ? `[${ip}]` : ip;
        publicAddress = chosenAddress = url.origin;
        toast('Внешний адрес добавлен в список. На роутере должен быть проброшен порт панели.', 'ok');
        agentSignature = ''; drawAgent();
      } catch (e) { fail(e); }
    };
    mount(agentBox, h('div', { class: 'card' }, h('h2', null, 'Эта панель как агент'),
      !status.listensExternally ? h('div', { class: 'notice warn' }, 'Панель слушает только этот компьютер, другая панель не подключится. Задайте в «Настройках» server.host = 0.0.0.0 и перезапустите панель.') : null,
      h('h3', null, 'Данные для подключения'),
      field('Адрес этого компьютера', select, 'Выберите адрес из той же сети, что и главная панель.'),
      h('div', { class: 'row', style: { marginBottom: '12px' } }, h('button', { class: 'btn small', type: 'button', onclick: findPublic }, 'Узнать внешний IP (для подключения из интернета)')),
      h('div', { class: 'small muted' }, 'Строка подключения — вставьте её на главной панели в «Подключить сервер»:'),
      h('div', { class: 'row tight' }, line, h('button', { class: 'btn primary', type: 'button', disabled: !status.code, onclick: () => copyText(line.value) }, 'Скопировать')),
      h('div', { class: 'row', style: { marginTop: '12px' } },
        status.code ? h('span', { class: 'mono', style: { fontSize: '28px', letterSpacing: '5px' } }, status.code) : h('span', { class: 'muted' }, 'Действующего кода нет'),
        status.code ? left : null,
        h('button', { class: 'btn', type: 'button', onclick: newCode }, status.code ? '↻ Новый код' : 'Создать код')),
      status.lockedUntil ? h('div', { class: 'notice bad', style: { marginTop: '10px' } }, `Приём кодов заблокирован до ${dateTime(status.lockedUntil)} после неверных попыток.`) : null,
      h('dl', { class: 'kv', style: { marginTop: '14px' } },
        h('dt', null, 'Состояние'), h('dd', null, status.paired ? chip('подключён к главной панели', 'ok') : chip('ждёт подключения', 'warn')),
        h('dt', null, 'Последний запрос главной'), h('dd', null, status.lastRequest ? `${dateTime(status.lastRequest.at)} с ${status.lastRequest.ip}` : 'ещё не было'),
        h('dt', null, 'Название'), h('dd', null, status.name), h('dt', null, 'Идентификатор'), h('dd', { class: 'mono small' }, status.id),
        h('dt', null, 'Режим'), h('dd', null, status.onlyMode ? 'только агент (без интерфейса и входа)' : 'агент и обычная панель')),
      agentSettings));
  }
  agentSettings = await buildAgentSettings();
  await Promise.all([draw(), drawAgent()]);
  timer = setInterval(() => { draw(); drawAgent(); }, 5000);
  return () => { stopped = true; clearInterval(timer); clearInterval(countdown); if (agentSettings) state.dirty = null; };
}
