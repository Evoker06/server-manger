// Ядро интерфейса: создание элементов, запросы к панели, окна, уведомления, форматирование, маршрутизация.
// Безопасность: текст всегда вставляется как текст (никакого innerHTML), поэтому имя приложения или файла не может выполнить код.
// Политика безопасности браузера запрещает встроенные скрипты и атрибут style — стили задаются классами и через el.style.

/* ---------- элементы ---------- */

export function h(tag, props, ...children) {
  const el = document.createElement(tag);
  let pendingValue;
  for (const [key, value] of Object.entries(props || {})) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'class') el.className = value;
    else if (key === 'style' && typeof value === 'object') Object.assign(el.style, value);
    else if (key.startsWith('on') && typeof value === 'function') el.addEventListener(key.slice(2).toLowerCase(), value);
    else if (key === 'value') pendingValue = value;
    else if (key === 'checked' || key === 'disabled' || key === 'selected' || key === 'readOnly' || key === 'multiple') el[key] = !!value;
    else el.setAttribute(key, value === true ? '' : String(value));
  }
  append(el, children);
  if (pendingValue !== undefined) el.value = pendingValue; // значение select ставится после появления option
  return el;
}

export function append(el, children) {
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    el.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return el;
}

export function clear(el) { while (el.firstChild) el.removeChild(el.firstChild); return el; }
export function mount(el, ...children) { clear(el); append(el, children); return el; }

const SVG_NS = 'http://www.w3.org/2000/svg';
export function svg(tag, attrs, ...children) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [key, value] of Object.entries(attrs || {})) el.setAttribute(key, String(value));
  for (const child of children.flat()) if (child) el.append(child);
  return el;
}

/* ---------- состояние ---------- */

export const state = {
  user: null,            // { id, username, role, permissions: Set, mustChangePassword }
  catalog: null,         // каталог прав
  node: 'local',         // выбранный сервер: 'local' или номер
  nodes: [],
  extensions: [],
  dirty: null,           // функция проверки «есть несохранённые изменения» (для редакторов)
};
export const can = permission => !!state.user && state.user.permissions.has(permission);

/* ---------- запросы ---------- */

export class ApiError extends Error {
  constructor(status, code, message, details) { super(message); this.status = status; this.code = code; this.details = details; }
}

const LOCAL_ONLY = ['/api/auth', '/api/users', '/api/permissions', '/api/settings', '/api/nodes', '/api/agent', '/api/panel-backups', '/api/system/restart', '/api/health'];
export function scoped(path) {
  if (state.node === 'local' || LOCAL_ONLY.some(prefix => path === prefix || path.startsWith(prefix + '/') || path.startsWith(prefix + '?'))) return path;
  return `/api/nodes/${state.node}${path}`;
}

let onUnauthorized = () => {};
export function setUnauthorizedHandler(fn) { onUnauthorized = fn; }

export async function api(method, path, body, options = {}) {
  const init = { method, credentials: 'same-origin', headers: {}, signal: options.signal };
  if (body !== undefined) {
    if (body instanceof Blob || body instanceof ArrayBuffer || ArrayBuffer.isView(body)) { init.headers['content-type'] = 'application/octet-stream'; init.body = body; }
    else { init.headers['content-type'] = 'application/json'; init.body = JSON.stringify(body); }
  }
  let response;
  try { response = await fetch(options.raw ? path : scoped(path), init); } catch (error) {
    if (error.name === 'AbortError') throw error;
    throw new ApiError(0, 'network', 'Нет связи с панелью. Проверьте, что она запущена и доступна.');
  }
  const text = await response.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { /* не JSON */ }
  if (!response.ok) {
    const error = data && data.error ? data.error : {};
    if (response.status === 401 && !options.keepOnUnauthorized) onUnauthorized();
    throw new ApiError(response.status, error.code || 'error', error.message || `Ошибка ${response.status}`, error.details);
  }
  return data;
}
export const get = (path, options) => api('GET', path, undefined, options);
export const post = (path, body, options) => api('POST', path, body ?? {}, options);
export const put = (path, body, options) => api('PUT', path, body ?? {}, options);
export const del = (path, body, options) => api('DELETE', path, body, options);
export const qs = params => { const q = new URLSearchParams(); for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') q.set(k, v); const s = q.toString(); return s ? '?' + s : ''; };

/* ---------- уведомления и окна ---------- */

let toastBox;
export function toast(message, kind = '') {
  if (!toastBox) { toastBox = h('div', { class: 'toasts' }); document.body.append(toastBox); }
  const el = h('div', { class: `toast ${kind}`, role: 'status' }, message);
  toastBox.append(el);
  setTimeout(() => el.remove(), kind === 'bad' ? 9000 : 4500);
}
export const fail = error => { if (error && error.name === 'AbortError') return; toast(error && error.message ? error.message : String(error), 'bad'); };

/**
 * Универсальное окно. content — содержимое или функция close → содержимое; buttons — массив { text, kind, value, keepOpen, enabled, onClick(close) → false, чтобы не закрывать }.
 *   beforeClose() → true/false — вызывается, когда окно закрывают «снаружи»: клавишей Esc, щелчком вне окна, крестиком. Нужна редакторам:
 *                   если есть несохранённые изменения, спросить, а не потерять их молча. Кнопки окна проверяют то же самое сами.
 *   enabled()     — у кнопки: когда вернёт false, кнопка недоступна; пересчитывается после каждого нажатия и по api.sync().
 *   onOpen(api)   — api = { close, sync, box }.
 */
export function modal({ title, content, buttons = [], size = '', onClose, beforeClose, onOpen }) {
  return new Promise(resolve => {
    const overlay = h('div', { class: 'overlay' });
    let closed = false;
    const close = value => { if (closed) return; closed = true; overlay.remove(); document.removeEventListener('keydown', onKey); if (onClose) onClose(); resolve(value); };
    // «Снаружи» окно закрывается только после проверки beforeClose (если она есть)
    const tryClose = async () => { if (closed) return; if (beforeClose && !(await beforeClose())) return; close(undefined); };
    // Esc относится только к верхнему окну: иначе окно подтверждения поверх редактора закрыло бы заодно и сам редактор
    const onKey = event => { if (event.key === 'Escape' && overlay === [...document.querySelectorAll('.overlay')].pop()) tryClose(); };
    document.addEventListener('keydown', onKey);
    const body = h('div', { class: 'modal-body' }, typeof content === 'function' ? content(close) : content);
    const sync = () => buttons.forEach((button, index) => { if (button.enabled) foot.children[index].disabled = !button.enabled(); });
    const foot = h('div', { class: 'modal-foot' }, buttons.map(button => h('button', {
      class: `btn ${button.kind || ''}`, type: 'button', disabled: button.disabled || (button.enabled ? !button.enabled() : false),
      onclick: async event => {
        const target = event.currentTarget;
        target.disabled = true;
        try { const result = button.onClick ? await button.onClick(close) : undefined; if (result !== false && !button.keepOpen) close(button.value ?? true); } catch (error) { fail(error); }
        target.disabled = !!button.disabled;
        sync();
      },
    }, button.text)));
    const box = h('div', { class: `modal ${size}`, role: 'dialog', 'aria-modal': 'true' },
      h('div', { class: 'modal-head' }, h('h2', null, title), h('button', { class: 'btn ghost icon', type: 'button', 'aria-label': 'Закрыть', onclick: () => tryClose() }, '✕')),
      body, buttons.length ? foot : null);
    overlay.append(box);
    overlay.addEventListener('mousedown', event => { if (event.target === overlay) tryClose(); });
    document.body.append(overlay);
    const first = box.querySelector('input:not([type=checkbox]), textarea, select');
    if (first) first.focus();
    if (onOpen) onOpen({ close, sync, box });
  });
}

/**
 * Подпись «Есть несохранённые изменения»: показывается только когда изменения есть, иначе пустая (ничего не пишется).
 * Использование: const badge = dirtyBadge(); … badge.update(true/false) при каждом изменении.
 */
export function dirtyBadge() {
  const el = h('span', { class: 'dirty-badge hidden', role: 'status' }, '● Есть несохранённые изменения');
  return { el, update: dirty => el.classList.toggle('hidden', !dirty) };
}

export async function confirmDialog({ title, message, details, confirmText = 'Подтвердить', danger = false, cancelText = 'Отмена' }) {
  const result = await modal({
    title, content: h('div', null, h('p', null, message), details && details.length ? h('ul', null, details.map(item => h('li', null, item))) : null),
    buttons: [{ text: cancelText, value: false }, { text: confirmText, kind: danger ? 'danger' : 'primary', value: true }],
  });
  return result === true;
}

export async function promptDialog({ title, label, value = '', hint, placeholder, confirmText = 'Готово', type = 'text', validate }) {
  const input = h('input', { type, value, placeholder, autocomplete: 'off' });
  const error = h('div', { class: 'small bad' });
  const result = await modal({
    title,
    content: close => { input.addEventListener('keydown', event => { if (event.key === 'Enter') { event.preventDefault(); document.querySelector('.modal-foot .btn.primary')?.click(); } }); return h('div', { class: 'field' }, h('label', null, label), input, hint ? h('div', { class: 'hint' }, hint) : null, error); },
    buttons: [{ text: 'Отмена', value: undefined }, { text: confirmText, kind: 'primary', onClick: () => { const problem = validate ? validate(input.value) : null; if (problem) { error.textContent = problem; return false; } return true; } }],
  });
  return result === true ? input.value : undefined;
}

/* ---------- форматирование ---------- */

export function bytes(n) {
  if (n === null || n === undefined || Number.isNaN(n)) return '—';
  const units = ['Б', 'КБ', 'МБ', 'ГБ', 'ТБ'];
  let value = Number(n), i = 0;
  while (value >= 1024 && i < units.length - 1) { value /= 1024; i++; }
  return `${value >= 100 || i === 0 ? Math.round(value) : value.toFixed(1)} ${units[i]}`;
}
export function duration(ms) {
  const s = Math.floor(ms / 1000);
  const d = Math.floor(s / 86400), hr = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  if (d) return `${d} д ${hr} ч`;
  if (hr) return `${hr} ч ${m} мин`;
  if (m) return `${m} мин ${s % 60} с`;
  return `${s} с`;
}
export function dateTime(value) {
  if (!value) return '—';
  const date = typeof value === 'number' || /^\d+$/.test(String(value)) ? new Date(Number(value)) : new Date(String(value).includes('T') || String(value).endsWith('Z') ? value : String(value).replace(' ', 'T') + 'Z');
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' });
}
export const percent = n => `${Math.round(n * 10) / 10}%`;
export function meter(value) {
  const bar = h('i', { class: value >= 90 ? 'bad' : value >= 75 ? 'warn' : '' });
  bar.style.width = `${Math.max(0, Math.min(100, value))}%`;
  return h('div', { class: 'bar' }, bar);
}

/* ---------- маршрутизация ---------- */

const routes = [];
export function route(pattern, view) {
  const names = [];
  const regex = new RegExp('^' + pattern.replace(/:([a-z]+)/gi, (_, name) => { names.push(name); return '([^/]+)'; }) + '/?$');
  routes.push({ regex, names, view });
}
export function currentPath() { return location.pathname + location.search; }
/** Если есть несохранённые изменения — спрашивает, можно ли уйти (единым окном, а не системным confirm). */
export async function confirmLeave() {
  if (!(state.dirty && state.dirty())) return true;
  const ok = await confirmDialog({ title: 'Есть несохранённые изменения', message: 'Уйти без сохранения? Изменения будут потеряны.', confirmText: 'Уйти', cancelText: 'Остаться', danger: true });
  if (ok) state.dirty = null;
  return ok;
}
export async function navigate(path, { replace = false } = {}) {
  if (!(await confirmLeave())) return;
  state.dirty = null;
  if (replace) history.replaceState(null, '', path); else history.pushState(null, '', path);
  renderRoute();
}
export function link(path, text, props = {}) {
  return h('a', { href: path, ...props, onclick: event => { if (event.ctrlKey || event.metaKey || event.shiftKey || event.button) return; event.preventDefault(); navigate(path); } }, text);
}

let outlet = null, currentCleanup = null, renderToken = 0;
export function setOutlet(el) { outlet = el; }
export async function renderRoute() {
  if (!outlet) return;
  const token = ++renderToken;
  if (currentCleanup) { try { currentCleanup(); } catch { /* уборка не должна мешать */ } currentCleanup = null; }
  const path = location.pathname;
  for (const item of routes) {
    const match = item.regex.exec(path);
    if (!match) continue;
    const params = Object.fromEntries(item.names.map((name, i) => [name, decodeURIComponent(match[i + 1])]));
    const container = h('div', { class: 'view' });
    mount(outlet, container);
    try {
      const cleanup = await item.view(container, params);
      if (token !== renderToken) { if (typeof cleanup === 'function') cleanup(); return; }
      if (typeof cleanup === 'function') currentCleanup = cleanup;
    } catch (error) {
      if (token === renderToken) mount(container, h('div', { class: 'notice bad' }, error.message || String(error)));
    }
    lastPath = location.pathname + location.search;
    document.dispatchEvent(new CustomEvent('sm-route'));
    return;
  }
  mount(outlet, h('div', { class: 'empty' }, h('h2', null, 'Страница не найдена'), link('/', 'На главную')));
}
let lastPath = location.pathname + location.search;
window.addEventListener('popstate', async () => {
  const target = location.pathname + location.search;
  if (state.dirty && state.dirty()) {
    history.pushState(null, '', lastPath); // кнопка «Назад» уже сменила адрес — возвращаем, пока человек решает
    if (await confirmLeave()) { history.pushState(null, '', target); renderRoute(); }
    return;
  }
  state.dirty = null;
  renderRoute();
});
window.addEventListener('beforeunload', event => { if (state.dirty && state.dirty()) { event.preventDefault(); event.returnValue = ''; } });

/** Ждёт завершения фоновой задачи (копия, распаковка…). Возвращает итог или бросает ошибку с понятным текстом. */
export async function waitJob(jobId, url = `/api/jobs/${jobId}`, onTick) {
  for (;;) {
    const job = await get(url);
    if (onTick) onTick(job);
    if (job.status === 'done') return job;
    if (job.status === 'error' || job.status === 'cancelled') throw new Error(job.message || 'Операция не выполнена');
    await new Promise(resolve => setTimeout(resolve, 400));
  }
}

/* ---------- мелочи ---------- */

export const pageHead = (title, ...actions) => h('div', { class: 'page-head' }, h('h1', null, title), h('div', { class: 'grow' }), ...actions);
export const field = (label, control, hint) => h('div', { class: 'field' }, h('label', null, label), control, hint ? h('div', { class: 'hint' }, hint) : null);
export function check(label, checked, onchange, hint) {
  const input = h('input', { type: 'checkbox', checked, onchange: onchange ? () => onchange(input.checked) : undefined });
  const el = h('label', { class: 'check' }, input, h('span', null, label, hint ? h('div', { class: 'hint small faint' }, hint) : null));
  el.input = input;
  return el;
}
export const chip = (text, kind = '') => h('span', { class: `chip ${kind}` }, text);
export const spinner = () => h('span', { class: 'spinner' });
export function empty(text, action) { return h('div', { class: 'empty' }, h('div', null, text), action || null); }
export function loading() { return h('div', { class: 'empty' }, spinner()); }
export function debounce(fn, ms) { let t; const run = (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); }; run.cancel = () => clearTimeout(t); return run; }
export function stripAnsi(text) { return text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, ''); }
export async function copyText(text) {
  try { await navigator.clipboard.writeText(text); toast('Скопировано', 'ok'); return; } catch { /* по http:// с другого компьютера браузер не даёт буфер обмена напрямую */ }
  const area = h('textarea', { style: { position: 'fixed', opacity: '0' } });
  area.value = text;
  (document.querySelector('.overlay:last-of-type') || document.body).append(area);
  area.select();
  const copied = document.execCommand('copy');
  area.remove();
  toast(copied ? 'Скопировано' : 'Не удалось скопировать — выделите текст вручную', copied ? 'ok' : 'warn');
}
export function download(url) { const a = h('a', { href: url, download: '' }); document.body.append(a); a.click(); a.remove(); }
