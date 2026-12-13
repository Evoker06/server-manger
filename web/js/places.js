// «Места» файлового менеджера: общая папка серверов, папки приложений и диски компьютера.
// Общие функции для страницы «Файлы» и окна выбора пути (picker.js): разбор и сборка абсолютных путей, переход по введённому адресу.

import { get, can } from './core.js';

export async function loadPlaces() {
  const [info, apps] = await Promise.all([get('/api/files/places'), can('apps.view') ? get('/api/apps').catch(() => []) : []]);
  return { info, apps };
}

/** Метка диска, если она несёт больше, чем сама буква или путь (в Windows «C:» для «C:\\» — не информация). */
export const diskLabel = d => (d.label && d.label.replace(/[\\/]+$/, '') !== d.id.replace(/[\\/]+$/, '') ? d.label : '');

export const isWindowsPath = value => /^[A-Za-z]:/.test(value) || value.startsWith('\\\\');
const unify = text => text.replace(/\\/g, '/').replace(/\/+$/, '');

/** Абсолютный путь места + относительный путь внутри него, с разделителями той системы, где работает сервер. */
export function absoluteOf(context, place, rel = '') {
  const base = place.kind === 'disk' ? place.id : place.kind === 'app' ? (context.apps.find(a => a.id === place.id)?.working_dir ?? '') : context.info.serversRoot;
  if (!base) return '';
  const windows = isWindowsPath(base) || context.info.platform === 'win32';
  const sep = windows ? '\\' : '/';
  const parts = String(rel).split('/').filter(Boolean);
  const head = base.replace(/[\\/]+$/, '') + (parts.length || /[\\/]$/.test(base) ? sep : '');
  return (parts.length ? head + parts.join(sep) : base);
}

export function placeTitle(context, place) {
  if (place.kind === 'disk') { const d = context.info.disks.find(x => x.id === place.id); return `Диск ${place.id}${d && diskLabel(d) ? ` (${diskLabel(d)})` : ''}`; }
  if (place.kind === 'app') return `Папка приложения «${context.apps.find(a => a.id === place.id)?.name ?? `№${place.id}`}»`;
  return 'Общая папка серверов';
}

export const placeQuery = place => (place.kind === 'disk' ? { disk: place.id } : place.kind === 'app' ? { app: place.id } : {});
export const placeScope = place => (place.kind === 'disk' ? { scope: { disk: place.id } } : place.kind === 'app' ? { scope: { app: place.id } } : {});
export const samePlace = (a, b) => a.kind === b.kind && a.id === b.id;
export const placeFromParams = params => (params.get('disk') ? { kind: 'disk', id: params.get('disk') } : params.get('app') ? { kind: 'app', id: Number(params.get('app')) } : { kind: 'servers' });

/** Введённый абсолютный путь → место и путь внутри него. Предпочтение: диск → папка приложения → общая папка. */
export function resolveAddress(context, text) {
  const wanted = String(text).trim().replace(/^"(.*)"$/, '$1');
  if (!wanted) return null;
  const windows = context.info.platform === 'win32';
  const norm = value => (windows ? unify(value).toLowerCase() : unify(value));
  const target = norm(wanted);
  const under = (base, value) => { const b = norm(base); return b === '' ? value.startsWith('/') : value === b || value.startsWith(b + '/'); };
  const rest = (base) => unify(wanted).slice(unify(base).length).replace(/^\/+/, '');
  const candidates = [];
  for (const disk of context.info.disks) if (under(disk.id, target)) candidates.push({ place: { kind: 'disk', id: disk.id }, base: disk.id, rank: 1 });
  for (const app of context.apps) if (app.working_dir && under(app.working_dir, target)) candidates.push({ place: { kind: 'app', id: app.id }, base: app.working_dir, rank: 2 });
  if (under(context.info.serversRoot, target)) candidates.push({ place: { kind: 'servers' }, base: context.info.serversRoot, rank: 3 });
  if (!candidates.length) return null;
  candidates.sort((a, b) => a.rank - b.rank || unify(b.base).length - unify(a.base).length);
  const best = candidates[0];
  return { place: best.place, path: rest(best.base) };
}
