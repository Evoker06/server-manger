// Конструктор запуска: выбор пресета (Minecraft, Node.js, Python, .NET, EXE/скрипт, своя команда), поля пресета,
// определение зависимостей и итоговая команда. Используется на странице «Новое приложение» и во вкладке «Настройки».
//
// Форма рисуется по описанию, которое присылает сервер (GET /api/launch/presets): поля, подсказки, значения по умолчанию.
// Команду из полей собирает СЕРВЕР (POST /api/launch/preview) — интерфейс только показывает результат. Так на экране и в базе
// всегда одна и та же команда, а правила (флаги Aikar, имена Windows/Linux, кавычки) живут в одном месте.

import { pickPath } from './picker.js';
import { h, mount, get, post, check, field, chip, copyText, debounce, fail } from './core.js';

const memoryTitle = mb => mb % 1024 === 0 ? `${mb / 1024} ГБ` : mb >= 1024 ? `${(mb / 1024).toFixed(1)} ГБ` : `${mb} МБ`;
const QUICK_MEMORY_GB = [1, 2, 4, 6, 8, 12, 16, 24];
const STATUS_ICON = { ok: '✓', warn: '⚠', missing: '✕', info: 'ℹ' };
const TYPE_TITLES = { auto: 'определить само', minecraft: 'Minecraft-сервер', node: 'Node.js', python: 'Python', java: 'Java', dotnet: '.NET', executable: 'программа', script: 'скрипт', docker: 'Docker' };
let counter = 0;

/** Путь относительно рабочей папки, если файл лежит внутри неё (так хранится в команде: «paper.jar», а не «E:\Servers\paper.jar»). */
export function relativeTo(dir, absolute) {
  const windows = /^[A-Za-z]:/.test(dir) || dir.includes('\\');
  const sep = windows ? '\\' : '/';
  const norm = value => (windows ? value.replace(/\//g, '\\') : value).replace(/[\\/]+$/, '');
  const base = norm(dir), full = norm(absolute);
  const same = (a, b) => windows ? a.toLowerCase() === b.toLowerCase() : a === b;
  if (base && full.length > base.length && same(full.slice(0, base.length), base) && full[base.length] === sep) return full.slice(base.length + 1);
  return absolute;
}

function describeRuntime(runtime) {
  const names = { java: 'Java', node: 'Node.js', python: 'Python' };
  return `${names[runtime.kind] ?? runtime.kind} ${runtime.version} — ${runtime.source} (${runtime.path})`;
}

/**
 * options:
 *   getWorkingDir() — текущая рабочая папка (поле формы-хозяина);
 *   getPort()       — текущий порт приложения (число или пусто);
 *   initial         — { preset, params, stop } для открытия существующей настройки;
 *   portInput       — поле «Порт» страницы-хозяина (порт — свойство приложения): конструктор ставит его в сетку параметров рядом с остальными;
 *   onChange()      — вызывается при любом изменении полей и после каждой проверки.
 * Возвращает { el, cards, value(), check(), applyScan(scan), applyLaunch(config), chooseCandidate(c), refresh(), snapshot() }.
 *   el    — готовая раскладка: «Пресет», рядом «Параметры» и «Зависимости», ниже «Итоговая команда»;
 *   cards — те же четыре карточки по отдельности, если страница хочет разложить их сама (тогда el добавлять не нужно).
 */
export async function createLaunchBuilder(options) {
  const meta = await get('/api/launch/presets');
  const presets = meta.presets, system = meta.system;
  let runtimes = meta.runtimes;
  const listId = `launch-files-${++counter}`;
  const stores = {};              // значения полей каждого пресета: при возврате на пресет введённое не пропадает
  let presetId = 'minecraft';
  let params = {};
  let stopOverride = null;        // null — стандартная команда остановки пресета
  let files = null;               // файлы рабочей папки по видам (из просмотра папки)
  let last = null;                // последний ответ «что получится»
  let token = 0;
  let pending = Promise.resolve();

  const spec = () => presets.find(item => item.id === presetId);
  const defaults = preset => Object.fromEntries(preset.fields.map(item => [item.key, item.key === 'memoryMb' ? Math.min(system.defaultMemoryMb, 4096) : item.default ?? (item.kind === 'check' ? false : item.kind === 'memory' ? 4096 : '')]));

  const presetsBox = h('div', { class: 'preset-grid', role: 'group', 'aria-label': 'Пресет' });
  const descBox = h('div', { class: 'preset-desc' });
  const fieldsTitle = h('h2');
  const fieldsBox = h('div', { class: 'launch-grid' });
  const datalist = h('datalist', { id: listId });

  // Блоки «Зависимости» и «Итоговая команда» собираются один раз и дальше только обновляются: иначе поле «Команда остановки»
  // теряло бы фокус во время набора, а список зависимостей мигал бы при каждой проверке.
  const depSummary = h('span'), depSpinner = h('span', { class: 'spinner hidden', role: 'status', 'aria-label': 'Проверка' }), depList = h('div');
  const depsBox = h('div', null,
    h('div', { class: 'row between' }, h('div', { class: 'row tight' }, h('h2', { class: 'tight-h' }, 'Зависимости'), depSummary, depSpinner), h('button', { class: 'btn small', type: 'button', onclick: () => refresh() }, '↻ Проверить заново')),
    depList);
  const copyButton = h('button', { class: 'btn small', type: 'button', onclick: () => copyText(last.command) }, 'Скопировать');
  const cmdPre = h('pre', { class: 'command-preview', 'data-role': 'command' }), cmdEmpty = h('div', { class: 'muted small' }, 'Команда появится, когда будут заполнены обязательные поля.');
  const noticeBox = h('div'), metaLine = h('div', { class: 'small muted meta-line' });
  const stopInput = h('input', { type: 'text', placeholder: 'signal  или  stdin:stop', autocomplete: 'off', 'data-key': 'stop',
    oninput: () => { stopOverride = stopInput.value === last?.stopCommand ? null : stopInput.value; if (options.onChange) options.onChange(); } });
  const commandBox = h('div', null,
    h('div', { class: 'row between' }, h('h2', { class: 'tight-h' }, 'Итоговая команда'), copyButton), cmdPre, cmdEmpty, noticeBox, metaLine,
    field('Команда остановки', stopInput, '«signal» — мягкий сигнал, «stdin:stop» — написать stop в консоль приложения'));
  const cards = {
    preset: h('div', { class: 'card' }, h('h2', null, 'Пресет'), presetsBox, descBox),
    params: h('div', { class: 'card' }, fieldsTitle, fieldsBox, datalist),
    deps: h('div', { class: 'card' }, depsBox),
    command: h('div', { class: 'card' }, commandBox),
  };
  const root = h('div', { class: 'stack launch-builder' }, cards.preset, h('div', { class: 'launch-split' }, cards.params, cards.deps), cards.command);
  // Поле «Порт» принадлежит приложению, а не пресету; здесь оно только показывается рядом с параметрами запуска (у каждого пресета — после своего поля)
  const portWrap = options.portInput ? (() => { const wrap = field('Порт', options.portInput, 'Необязательно. Панель проверит, свободен ли порт.'); wrap.classList.add('launch-field'); wrap.dataset.key = 'port-field'; return wrap; })() : null;

  /* ---------- пресеты ---------- */

  function drawPresets() {
    mount(presetsBox, presets.map(item => h('button', {
      type: 'button', class: `preset-btn${item.id === presetId ? ' active' : ''}`, 'aria-pressed': item.id === presetId ? 'true' : 'false', 'data-preset': item.id,
      onclick: () => selectPreset(item.id),
    }, h('span', { class: 'preset-ico', 'aria-hidden': 'true' }, item.icon), h('span', { class: 'preset-name' }, item.title))));
    mount(descBox, spec().description);
  }

  function selectPreset(id, given) {
    stores[presetId] = params;
    presetId = id;
    params = { ...defaults(spec()), ...(stores[id] ?? {}), ...(given ?? {}) };
    stores[id] = params;
    stopOverride = null;
    drawPresets(); drawFields(); schedule(0);
  }

  /* ---------- поля ---------- */

  const changed = () => { updateVisibility(); schedule(); if (options.onChange) options.onChange(); };
  const setParam = (key, value) => { params[key] = value; changed(); };

  function fileSuggestions(accept) { return (files && accept && files[accept]) || []; }

  function renderFile(item) {
    const input = h('input', { type: 'text', value: params[item.key] ?? '', placeholder: item.placeholder, list: listId, autocomplete: 'off', spellcheck: 'false', 'data-key': item.key,
      oninput: () => setParam(item.key, input.value),
      onfocus: () => { datalist.replaceChildren(...fileSuggestions(item.accept).map(name => h('option', { value: name }))); } });
    const names = fileSuggestions(item.accept);
    const pick = async () => {
      const dir = options.getWorkingDir().trim();
      const picked = await pickPath({ title: item.label, mode: 'file', start: dir, confirmText: 'Выбрать' });
      if (!picked) return;
      input.value = dir ? relativeTo(dir, picked.absolute) : picked.absolute;
      setParam(item.key, input.value);
    };
    return [h('div', { class: 'row tight no-wrap' }, h('div', { class: 'grow-input' }, input), h('button', { class: 'btn', type: 'button', title: 'Выбрать файл', onclick: pick }, '📂')),
      names.length ? h('div', { class: 'file-chips', 'aria-label': 'Найдено в папке' }, h('span', { class: 'muted small' }, 'Найдено в папке:'), names.slice(0, 8).map(name => h('button', { type: 'button', class: 'btn small', onclick: () => { input.value = name; setParam(item.key, name); } }, name))) : null];
  }

  function renderMemory(item) {
    const total = Math.max(system.totalMemoryMb, 1024);
    const max = Math.max(512, Math.floor(total / 512) * 512, Number(params[item.key]) || 0);
    const title = h('strong');
    const slider = h('input', { type: 'range', min: 512, max, step: 512, value: params[item.key], 'aria-label': item.label, 'data-key': item.key, oninput: () => set(Number(slider.value)) });
    const quick = QUICK_MEMORY_GB.filter(gb => gb * 1024 <= max).map(gb => h('button', { type: 'button', class: 'btn small mem-quick', 'data-gb': gb, onclick: () => set(gb * 1024) }, `${gb} ГБ`));
    function paint() { title.textContent = `${item.label}: ${memoryTitle(params[item.key])}`; slider.value = params[item.key]; quick.forEach(btn => btn.classList.toggle('primary', Number(btn.dataset.gb) * 1024 === params[item.key])); }
    function set(value) { params[item.key] = value; paint(); changed(); }
    paint();
    const companions = spec().fields.filter(other => other.group === 'memory').map(other => { const box = check(other.label, !!params[other.key], on => setParam(other.key, on)); box.input.dataset.key = other.key; return box; });
    return h('div', { class: 'mem-box' }, h('div', { class: 'row between' }, title, h('span', { class: 'muted small' }, `ОЗУ компьютера: ${(system.totalMemoryMb / 1024).toFixed(1)} ГБ`)), slider, h('div', { class: 'row tight' }, quick), ...companions);
  }

  function renderRuntime(item) {
    const list = runtimes.filter(runtime => runtime.kind === item.runtime);
    const select = h('select', { 'data-key': item.key, onchange: () => setParam(item.key, select.value) },
      h('option', { value: '' }, 'Подобрать автоматически (рекомендуется)'),
      list.map(runtime => h('option', { value: runtime.binDir }, describeRuntime(runtime))),
      params[item.key] && !list.some(runtime => runtime.binDir === params[item.key]) ? h('option', { value: params[item.key] }, `Указано вручную: ${params[item.key]}`) : null);
    select.value = params[item.key] ?? '';
    return select;
  }

  function renderField(item) {
    let control;
    if (item.kind === 'file') control = renderFile(item);
    else if (item.kind === 'memory') control = renderMemory(item);
    else if (item.kind === 'runtime') control = renderRuntime(item);
    else if (item.kind === 'select') {
      const select = h('select', { 'data-key': item.key, onchange: () => setParam(item.key, select.value) }, item.options.map(option => h('option', { value: option.value }, option.label)));
      select.value = params[item.key];
      control = select;
    } else if (item.kind === 'check') {
      const el = check(item.label, !!params[item.key], on => setParam(item.key, on));
      el.input.dataset.key = item.key;
      return h('div', { class: `launch-field launch-check${item.wide ? ' span2' : ''}`, 'data-key': item.key }, el);
    } else {
      const input = h('input', { type: 'text', value: params[item.key] ?? '', placeholder: item.placeholder, autocomplete: 'off', spellcheck: 'false', 'data-key': item.key, oninput: () => setParam(item.key, input.value) });
      control = input;
    }
    const wrap = field(item.kind === 'memory' ? '' : item.label, control, item.hint);
    wrap.classList.add('launch-field');
    if (item.wide) wrap.classList.add('span2');
    wrap.dataset.key = item.key;
    if (item.kind === 'memory') wrap.firstChild.remove();
    return wrap;
  }

  function drawFields() {
    const preset = spec();
    mount(fieldsTitle, `${preset.icon} Параметры запуска`);
    mount(fieldsBox, preset.fields.filter(item => item.group !== 'memory').flatMap(item => (portWrap && item.key === preset.portAfter ? [renderField(item), portWrap] : [renderField(item)])));
    updateVisibility();
  }

  function updateVisibility() {
    for (const item of spec().fields) {
      if (!item.showIf) continue;
      const wrap = fieldsBox.querySelector(`[data-key="${item.key}"].launch-field`);
      if (wrap) wrap.classList.toggle('hidden', params[item.showIf.key] !== item.showIf.equals);
    }
  }

  /* ---------- проверка и итог ---------- */

  async function runPreview(forceRefresh = false) {
    const mine = ++token;
    depSpinner.classList.remove('hidden');
    let result;
    try {
      const port = Number(options.getPort ? options.getPort() : '') || null;
      result = await post('/api/launch/preview', { launch: { preset: presetId, params }, workingDir: options.getWorkingDir().trim(), port, refresh: forceRefresh });
    } catch (error) {
      result = { command: '', stopCommand: spec().stopCommand, type: spec().type, runtimePath: '', problems: [error.message], warnings: [], dependencies: [] };
    }
    if (mine !== token) return;
    last = result;
    if (stopOverride === last.stopCommand) stopOverride = null; // совпало со стандартной — значит «по умолчанию»
    depSpinner.classList.add('hidden');
    drawDeps();
    drawCommand();
    if (options.onChange) options.onChange();
  }
  const later = debounce(() => { pending = runPreview(); }, 300);
  const schedule = delay => { if (delay === 0) pending = runPreview(); else later(); };

  function drawDeps() {
    const items = last.dependencies;
    const missing = items.filter(item => item.status === 'missing').length, warn = items.filter(item => item.status === 'warn').length;
    mount(depSummary, missing ? chip(`не хватает: ${missing}`, 'bad') : warn ? chip(`есть замечания: ${warn}`, 'warn') : items.length ? chip('всё в порядке', 'ok') : null);
    mount(depList, items.length ? h('ul', { class: 'dep-list' }, items.map(item => h('li', { class: `dep ${item.status}`, 'data-dep': item.id },
      h('span', { class: 'dep-ico', 'aria-hidden': 'true' }, STATUS_ICON[item.status]),
      h('div', null, h('div', null, h('strong', null, item.title)), h('div', { class: 'small dep-detail' }, item.detail),
        item.fix ? h('div', { class: 'small dep-fix' }, h('span', { class: 'muted' }, 'Что делать: '), item.fix) : null)))) : h('div', { class: 'muted small' }, 'Заполните поля — панель проверит, что нужно для запуска.'));
  }

  function drawCommand() {
    cmdPre.textContent = last.command;
    cmdPre.classList.toggle('hidden', !last.command);
    cmdEmpty.classList.toggle('hidden', !!last.command);
    copyButton.disabled = !last.command;
    mount(noticeBox, last.problems.map(text => h('div', { class: 'notice bad small', role: 'alert' }, text)), last.warnings.map(text => h('div', { class: 'notice warn small' }, text)));
    mount(metaLine, `Тип: ${TYPE_TITLES[last.type] ?? last.type}`, last.runtimePath ? ` · среда в PATH: ${last.runtimePath}` : '');
    if (document.activeElement !== stopInput) stopInput.value = stopOverride ?? last.stopCommand;
  }

  async function refresh() {
    try { runtimes = (await get('/api/launch/presets?refresh=1')).runtimes; } catch (error) { fail(error); }
    drawFields();
    await runPreview(true);
  }

  /* ---------- управление снаружи ---------- */

  /** Применить настройку целиком (например, сохранённую у приложения). */
  function applyLaunch(config, stop) {
    stopOverride = stop ?? null;
    if (config && presets.some(item => item.id === config.preset)) {
      stores[config.preset] = undefined;
      presetId = config.preset; params = { ...defaults(spec()), ...config.params }; stores[presetId] = params;
    }
    drawPresets(); drawFields(); schedule(0);
  }

  /** Результат просмотра папки: подсказки файлов и готовый вариант запуска. */
  function applyScan(scan, { choose = true } = {}) {
    files = scan ? scan.fileSets : null;
    if (scan && choose) {
      const best = scan.candidates.find(item => item.launch);
      if (best) { presetId = best.launch.preset; stores[presetId] = undefined; params = { ...defaults(spec()), ...best.launch.params }; stores[presetId] = params; stopOverride = null; }
    }
    drawPresets(); drawFields(); schedule(0);
  }

  function chooseCandidate(candidate) {
    if (!candidate || !candidate.launch) return;
    applyLaunch(candidate.launch, null);
  }

  if (options.initial) { applyLaunch({ preset: options.initial.preset, params: options.initial.params }, options.initial.stop); }
  else { params = defaults(spec()); stores[presetId] = params; drawPresets(); drawFields(); schedule(0); }

  return {
    el: root, cards,
    refresh: () => schedule(0),
    chooseCandidate, applyScan, applyLaunch,
    /** Свежая проверка прямо сейчас (перед сохранением): гарантирует, что value() соответствует тому, что на экране. */
    async check() { later.cancel?.(); await runPreview(); return this.value(); },
    /** Всё, что нужно отправить при сохранении приложения. */
    value() {
      return { launch: { preset: presetId, params: { ...params } }, runtime_path: last ? last.runtimePath : '', stop_command: stopOverride ?? (last ? last.stopCommand : spec().stopCommand), problems: last ? last.problems : ['Идёт проверка…'], dependencies: last ? last.dependencies : [], command: last ? last.command : '' };
    },
    snapshot: () => JSON.stringify([presetId, params, stopOverride]),
  };
}
