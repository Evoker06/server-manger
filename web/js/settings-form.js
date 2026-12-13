// Поля настроек панели (config.json), общие для страницы «Настройки» и для карточки «Эта панель как агент» на странице «Серверы».
// Форма строится по описанию схемы, которое присылает сервер (GET /api/settings), поэтому оба места всегда показывают одни и те же параметры
// и одинаково их сохраняют: ошибка в любом параметре отклоняет всё изменение целиком, перезапуск предлагается только когда он действительно нужен.

import { h, mount, put, check, chip, toast, confirmDialog, post } from './core.js';

/**
 * data — ответ GET /api/settings; onChange(dirty) — вызывается при каждом изменении (true — есть несохранённые правки).
 * Возвращает { original, isDirty(), section(name) → блоки полей раздела, setField, save() }.
 */
export function createSettingsForm(data, { onChange } = {}) {
  const original = JSON.parse(JSON.stringify(data.values));
  const edits = {}; // раздел → имя → новое значение
  const isDirty = () => Object.values(edits).some(section => Object.keys(section).length);
  const mark = (section, name, value) => {
    if (JSON.stringify(value) === JSON.stringify(original[section][name])) delete edits[section]?.[name]; else (edits[section] ??= {})[name] = value;
    if (onChange) onChange(isDirty());
  };

  // Секреты не держатся в полях пароля: браузер подставлял в них сохранённый пароль входа (а в соседнее поле — логин),
  // и панель считала это изменением настроек. Поле ввода появляется только по кнопке.
  function secretControl(section, name, current) {
    const box = h('div', { class: 'row tight' });
    const show = () => mount(box, h('span', { class: 'mono muted' }, current || 'не задано'), h('button', { class: 'btn small', type: 'button', onclick: edit }, current ? 'Изменить' : 'Задать'));
    function edit() {
      const input = h('input', { type: 'text', class: 'secret-input grow-input', autocomplete: 'off', spellcheck: 'false', placeholder: 'Новое значение', oninput: () => mark(section, name, input.value || current) });
      mount(box, input,
        h('button', { class: 'btn small', type: 'button', onclick: () => { mark(section, name, current); show(); } }, 'Отмена'),
        current ? h('button', { class: 'btn small danger', type: 'button', onclick: () => { mark(section, name, ''); mount(box, h('span', { class: 'warn' }, 'будет удалено после сохранения'), h('button', { class: 'btn small', type: 'button', onclick: () => { mark(section, name, current); show(); } }, 'Отмена')); } }, 'Очистить') : null);
      input.focus();
    }
    show();
    return box;
  }

  const control = (section, name, spec) => {
    const current = original[section][name];
    if (spec.kind === 'boolean') return check('Включено', current, v => mark(section, name, v));
    // Колесо мыши над числовым полем незаметно меняло значение — теперь прокрутка просто снимает фокус
    if (spec.kind === 'integer') return h('input', { type: 'number', value: current, min: spec.min, max: spec.max, onwheel: e => e.target.blur(), oninput: e => mark(section, name, e.target.value === '' ? current : Number(e.target.value)) });
    if (spec.kind === 'choice') return h('select', { value: current, onchange: e => mark(section, name, e.target.value) }, spec.choices.map(c => h('option', { value: c }, c)));
    if (spec.kind === 'list') return h('textarea', { rows: 2, placeholder: 'по одному значению на строке', oninput: e => mark(section, name, e.target.value.split('\n').map(s => s.trim()).filter(Boolean)) }, (current || []).join('\n'));
    if (spec.secret) return secretControl(section, name, current);
    return h('input', { type: 'text', value: current, autocomplete: 'off', oninput: e => mark(section, name, e.target.value) });
  };

  /** Блоки полей одного раздела схемы (names — только перечисленные параметры). */
  const section = (sectionName, names) => Object.entries(data.schema[sectionName].fields).filter(([name]) => !names || names.includes(name)).map(([name, f]) => h('div', { class: 'field', 'data-setting': `${sectionName}.${name}` },
    h('label', null, h('span', { class: 'mono' }, `${sectionName}.${name}`), ' ', f.live ? chip('сразу', 'ok') : chip('после перезапуска'), f.secret ? chip('секрет', 'warn') : null),
    control(sectionName, name, f), h('div', { class: 'hint' }, f.description)));

  const setField = (sectionName, name, value) => mark(sectionName, name, value);

  /** Сохраняет правки. Бросает ошибку, если сервер отклонил изменения (формы при этом остаются как были). После успеха предлагает перезапуск и обновляет страницу. */
  async function save() {
    const r = await put('/api/settings', edits);
    for (const key of Object.keys(edits)) delete edits[key];
    Object.assign(original, JSON.parse(JSON.stringify(r.values)));
    if (onChange) onChange(false);
    toast(r.applied.length || r.restartRequired.length ? 'Настройки сохранены' : 'Изменений нет', 'ok');
    if (r.restartRequired.length) {
      const restart = data.supervised ? await confirmDialog({ title: 'Нужен перезапуск', message: `Для применения нужен перезапуск панели: ${r.restartRequired.join(', ')}. Перезапустить сейчас?`, confirmText: 'Перезапустить' }) : (toast(`Применится после перезапуска панели: ${r.restartRequired.join(', ')}`, 'warn'), false);
      if (restart) { await post('/api/system/restart'); toast('Панель перезапускается…'); setTimeout(() => location.reload(), 4000); return; }
    }
    location.reload();
  }

  return { original, edits, isDirty, section, setField, save };
}