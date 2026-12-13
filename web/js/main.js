// Точка входа: проверка входа, каркас страницы (меню, верхняя панель, выбор сервера), регистрация разделов.
import { h, svg, mount, state, can, get, post, link, navigate, route, setOutlet, renderRoute, setUnauthorizedHandler, toast, fail, chip, spinner, modal, field, currentPath } from './core.js';
import { loginView, changePasswordForced, profileView } from './views/auth.js';
import { dashboardView } from './views/dashboard.js';
import { appsView } from './views/apps.js';
import { appDetailView } from './views/app-detail.js';
import { appNewView } from './views/app-new.js';
import { filesView } from './views/files.js';
import { backupsView } from './views/backups.js';
import { tasksView } from './views/tasks.js';
import { systemView } from './views/system.js';
import { dockerView } from './views/docker.js';
import { serversView } from './views/servers.js';
import { usersView } from './views/users.js';
import { auditView } from './views/audit.js';
import { settingsView } from './views/settings.js';

const root = document.getElementById('app');

route('/', dashboardView);
route('/apps', appsView);
route('/apps/new', appNewView); // раньше «/apps/:id»: иначе «new» приняли бы за номер приложения
route('/apps/:id', appDetailView);
route('/files', filesView);
route('/backups', backupsView);
route('/tasks', tasksView);
route('/system', systemView);
route('/docker', dockerView);
route('/servers', serversView);
route('/users', usersView);
route('/audit', auditView);
route('/settings', settingsView);
route('/profile', profileView);

const NAV = [
  { path: '/', icon: '▦', title: 'Главная', permission: 'panel.view' },
  { path: '/apps', icon: '▶', title: 'Приложения', permission: 'apps.view' },
  { path: '/files', icon: '🗀', title: 'Файлы', permission: 'files.view' },
  { path: '/backups', icon: '⛁', title: 'Резервные копии', permission: 'backups.view' },
  { path: '/tasks', icon: '⏱', title: 'Задачи', permission: 'tasks.view' },
  { path: '/system', icon: '▤', title: 'Система', permission: 'system.view' },
  { path: '/docker', icon: '◫', title: 'Docker', permission: 'docker.manage' },
  { sep: true },
  { path: '/servers', icon: '⌁', title: 'Серверы', local: true },
  { path: '/users', icon: '☺', title: 'Пользователи', permission: 'users.manage', local: true },
  { path: '/audit', icon: '☰', title: 'Журнал', permission: 'audit.view' },
  { path: '/settings', icon: '⚙', title: 'Настройки', permission: 'settings.manage', local: true },
];

export function setTheme(theme) { document.documentElement.setAttribute('data-theme', theme); try { localStorage.setItem('sm-theme', theme); } catch { /* ничего */ } }

/** Значки без подписей: луна — тёмная тема, солнце — светлая. Рисуются как SVG, поэтому не зависят от шрифтов и эмодзи. */
const ICON_ATTRS = { viewBox: '0 0 24 24', width: 16, height: 16, fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' };
const moonIcon = () => svg('svg', ICON_ATTRS, svg('path', { d: 'M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z' }));
const sunIcon = () => svg('svg', ICON_ATTRS, svg('circle', { cx: 12, cy: 12, r: 4 }),
  ...[[12, 2, 12, 4], [12, 20, 12, 22], [4.93, 4.93, 6.34, 6.34], [17.66, 17.66, 19.07, 19.07], [2, 12, 4, 12], [20, 12, 22, 12], [4.93, 19.07, 6.34, 17.66], [17.66, 6.34, 19.07, 4.93]]
    .map(([x1, y1, x2, y2]) => svg('line', { x1, y1, x2, y2 })));

function themeSwitch() {
  const current = () => document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark';
  const buttons = {
    dark: h('button', { type: 'button', 'data-theme-choice': 'dark', title: 'Тёмная тема', 'aria-label': 'Тёмная тема', onclick: () => choose('dark') }, moonIcon()),
    light: h('button', { type: 'button', 'data-theme-choice': 'light', title: 'Светлая тема', 'aria-label': 'Светлая тема', onclick: () => choose('light') }, sunIcon()),
  };
  const paint = () => { for (const [name, button] of Object.entries(buttons)) { const on = name === current(); button.classList.toggle('active', on); button.setAttribute('aria-pressed', on ? 'true' : 'false'); } };
  const choose = theme => { setTheme(theme); paint(); };
  paint();
  return h('div', { class: 'theme-switch', role: 'group', 'aria-label': 'Тема оформления' }, buttons.dark, buttons.light);
}

async function loadUser() {
  const me = await get('/api/auth/me', { keepOnUnauthorized: true });
  state.user = { ...me, permissions: new Set(me.permissions) };
}

async function loadContext() {
  const [catalog, nodes] = await Promise.all([get('/api/permissions').catch(() => null), get('/api/nodes').catch(() => [])]);
  state.catalog = catalog; state.nodes = nodes;
  await loadExtensions();
}
export async function loadExtensions() { state.extensions = await get('/api/extensions').catch(() => []); }

function showLogin() {
  state.user = null;
  mount(root, loginView(async () => { await boot(); }));
}

function layout() {
  const nav = h('nav', { class: 'nav' });
  const sidebar = h('aside', { class: 'sidebar' },
    h('div', { class: 'brand' }, h('div', { class: 'brand-logo' }, '▤'), h('div', null, 'Server Manager')),
    h('div', { id: 'node-picker', class: 'node-picker' }), nav);
  const content = h('main', { class: 'content', id: 'content' });
  const nodeSelect = h('select', { id: 'node-select', 'aria-label': 'Сервер', onchange: async event => {
    state.node = event.target.value === 'local' ? 'local' : Number(event.target.value);
    await loadExtensions();
    drawNav();
    if (!NAV.find(item => item.path === location.pathname)?.local && location.pathname !== '/') navigate('/');
    else renderRoute();
  } });
  const topbar = h('div', { class: 'topbar' },
    h('button', { class: 'btn ghost icon burger', type: 'button', 'aria-label': 'Меню', onclick: () => sidebar.classList.toggle('open') }, '☰'),
    h('div', { class: 'grow' }),
    themeSwitch(),
    h('div', { class: 'row tight' }, link('/profile', state.user.username, { class: 'btn ghost small' }),
      h('button', { class: 'btn ghost small', type: 'button', onclick: async () => { try { await post('/api/auth/logout'); } catch { /* уже вышли */ } showLogin(); } }, 'Выйти')));

  function drawNav() {
    const remote = state.node !== 'local';
    mount(nav, NAV.filter(item => item.sep || !item.permission || can(item.permission)).map(item => item.sep ? h('div', { class: 'nav-sep' }) : h('a', {
      href: item.path, class: location.pathname === item.path || (item.path !== '/' && location.pathname.startsWith(item.path + '/')) ? 'active' : '',
      onclick: event => { event.preventDefault(); sidebar.classList.remove('open'); navigate(item.path); },
    }, h('span', { class: 'ico' }, item.icon), item.title)));
    const picker = document.getElementById('node-picker');
    if (picker) {
      const visible = state.nodes;
      mount(picker, visible.length ? [h('label', { class: 'node-picker-label', for: 'node-select' }, 'Сервер:'), (() => {
        nodeSelect.replaceChildren(h('option', { value: 'local' }, 'Эта панель'), ...visible.map(node => h('option', { value: String(node.id) }, `${node.name}${node.status.state === 'connected' ? '' : ' (нет связи)'}`)));
        nodeSelect.value = String(state.node);
        return nodeSelect;
      })(), remote ? chip('удалённый', 'accent') : null] : []);
    }
  }
  document.addEventListener('sm-route', drawNav);
  drawNav();
  setOutlet(content);
  mount(root, h('div', { class: 'shell' }, sidebar, h('div', { class: 'main' }, topbar, content)));
  get('/api/health', { raw: false }).then(() => {}).catch(() => {});
}

export async function boot() {
  mount(root, h('div', { class: 'auth' }, spinner()));
  try { await loadUser(); } catch { showLogin(); return; }
  if (state.user.mustChangePassword) { mount(root, changePasswordForced(async () => { await boot(); })); return; }
  await loadContext();
  layout();
  await renderRoute();
}

setUnauthorizedHandler(() => { if (state.user) { toast('Вход завершён — войдите снова', 'warn'); showLogin(); } });
boot();
