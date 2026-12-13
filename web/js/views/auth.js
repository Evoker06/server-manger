import { h, post, state, fail, toast, field, pageHead, navigate, link } from '../core.js';
import { boot } from '../main.js';

/**
 * Поля входа всегда пустые: браузер не должен подставлять сохранённые логин и пароль.
 * Для этого у полей отключено автозаполнение (у пароля — «new-password», его Chrome не заполняет), они доступны для ввода только после первого щелчка,
 * а если браузер всё же что-то подставил, не тронутое пользователем значение стирается.
 */
function blankField(input) {
  input.setAttribute('readonly', '');
  const unlock = () => input.removeAttribute('readonly');
  input.addEventListener('focus', unlock);
  input.addEventListener('pointerdown', unlock);
  let touched = false;
  // «Тронуто» — только если человек сам нажал клавишу или вставил текст (автозаполнение браузера этого не делает)
  for (const type of ['keydown', 'paste', 'compositionstart']) input.addEventListener(type, () => { touched = true; });
  const wipe = () => { if (!touched && input.value) input.value = ''; };
  for (const delay of [0, 150, 500, 1200]) setTimeout(wipe, delay);
  return input;
}

export function loginView(onDone) {
  const user = blankField(h('input', { type: 'text', name: 'sm-login', autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false', required: true, autofocus: true }));
  const pass = blankField(h('input', { type: 'password', name: 'sm-secret', autocomplete: 'new-password', required: true }));
  const error = h('div', { class: 'notice bad hidden' });
  const button = h('button', { class: 'btn primary', type: 'submit', style: { width: '100%', justifyContent: 'center' } }, 'Войти');
  const form = h('form', { onsubmit: async event => {
    event.preventDefault();
    button.disabled = true; error.classList.add('hidden');
    try { await post('/api/auth/login', { username: user.value.trim(), password: pass.value }, { keepOnUnauthorized: true }); await onDone(); } catch (e) { error.textContent = e.message; error.classList.remove('hidden'); button.disabled = false; pass.select(); }
  } }, field('Логин', user), field('Пароль', pass), error, button);
  return h('div', { class: 'auth' }, h('div', { class: 'card' }, h('h1', null, 'Server Manager'), h('p', { class: 'muted' }, 'Войдите, чтобы управлять серверами'), form));
}

function passwordForm({ forced, onDone }) {
  const current = h('input', { type: 'password', autocomplete: 'current-password', required: true });
  const next = h('input', { type: 'password', autocomplete: 'new-password', required: true });
  const again = h('input', { type: 'password', autocomplete: 'new-password', required: true });
  const error = h('div', { class: 'notice bad hidden' });
  const form = h('form', { onsubmit: async event => {
    event.preventDefault();
    error.classList.add('hidden');
    if (next.value !== again.value) { error.textContent = 'Новые пароли не совпадают'; error.classList.remove('hidden'); return; }
    try { await post('/api/auth/password', { currentPassword: current.value, newPassword: next.value }); toast('Пароль изменён', 'ok'); await onDone(); } catch (e) { error.textContent = e.message; error.classList.remove('hidden'); }
  } }, field('Текущий пароль', current), field('Новый пароль', next, 'Не короче 10 символов, не совпадает с логином'), field('Повторите новый пароль', again), error,
  h('button', { class: 'btn primary', type: 'submit' }, forced ? 'Сохранить и продолжить' : 'Изменить пароль'));
  return form;
}

export function changePasswordForced(onDone) {
  return h('div', { class: 'auth' }, h('div', { class: 'card' }, h('h1', null, 'Смените пароль'), h('p', { class: 'muted' }, 'Для безопасности временный пароль нужно заменить на свой, прежде чем продолжить.'), passwordForm({ forced: true, onDone })));
}

/** Смена своего логина: нужен текущий пароль. После смены панель перечитывает данные пользователя, и новое имя появляется в верхней панели. */
function usernameForm() {
  const name = h('input', { type: 'text', name: 'sm-new-login', autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false', required: true, value: state.user.username, 'data-key': 'new-username' });
  const password = h('input', { type: 'password', name: 'sm-confirm-secret', autocomplete: 'new-password', required: true });
  const error = h('div', { class: 'notice bad hidden' });
  return h('form', { onsubmit: async event => {
    event.preventDefault();
    error.classList.add('hidden');
    const username = name.value.trim();
    if (username === state.user.username) { error.textContent = 'Это уже ваш логин — впишите новый'; error.classList.remove('hidden'); return; }
    try {
      await post('/api/auth/username', { username, currentPassword: password.value });
      toast('Логин изменён', 'ok');
      password.value = '';
      await boot();
    } catch (e) { error.textContent = e.message; error.classList.remove('hidden'); }
  } }, field('Новый логин', name, 'От 2 до 64 символов: буквы, цифры, точка, дефис и подчёркивание; начинается с буквы или цифры'), field('Текущий пароль', password, 'Нужен, чтобы подтвердить, что это вы'), error,
  h('button', { class: 'btn primary', type: 'submit' }, 'Сменить логин'));
}

export async function profileView(el) {
  const roleTitle = state.catalog?.roles?.[state.user.role]?.title ?? state.user.role;
  el.append(pageHead('Профиль'),
    h('div', { class: 'card' }, h('dl', { class: 'kv' }, h('dt', null, 'Логин'), h('dd', null, state.user.username), h('dt', null, 'Роль'), h('dd', null, roleTitle),
      h('dt', null, 'Права'), h('dd', { class: 'small muted' }, `${state.user.permissions.size} — подробности в разделе «Пользователи»`))),
    h('div', { class: 'card' }, h('h2', null, 'Смена логина'), usernameForm()),
    h('div', { class: 'card' }, h('h2', null, 'Смена пароля'), passwordForm({ forced: false, onDone: async () => navigate('/') })));
}
