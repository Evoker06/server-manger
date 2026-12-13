// Страница «Новое приложение»: 1) где лежит проект и как он называется, 2) пресет, 3) параметры запуска рядом с проверкой зависимостей,
// 4) автозапуск, 5) итоговая команда. Укажите папку или файл — панель сама определит проект, выберет пресет и заполнит поля;
// всё можно изменить вручную. Сюда же ведёт кнопка «🚀 Использовать проект» из «Файлов» (путь приходит в адресе: /apps/new?path=…).

import { pickPath } from '../picker.js';
import { createLaunchBuilder } from '../launch-builder.js';
import { h, mount, post, can, state, link, navigate, pageHead, field, check, fail, toast, confirmDialog, debounce, dirtyBadge } from '../core.js';

export async function appNewView(el) {
  el.append(pageHead('Новое приложение', link('/apps', '← К списку', { class: 'btn' })));
  if (!can('apps.create')) { el.append(h('div', { class: 'notice warn' }, 'У вас нет права создавать приложения.')); return; }

  let scan = null, workDir = '', nameTouched = false;
  const dirInput = h('input', { type: 'text', 'data-key': 'dir', autocomplete: 'off', spellcheck: 'false', placeholder: state.node === 'local' ? 'Например: D:\\Servers\\survival или /srv/survival' : 'Путь на выбранном сервере' });
  const nameInput = h('input', { type: 'text', 'data-key': 'name', autocomplete: 'off', placeholder: 'Например: Выживание' });
  const portInput = h('input', { type: 'number', min: 1, max: 65535, 'data-key': 'port', placeholder: 'Например: 25565' });
  const autoStart = check('Запускать при старте панели', false);
  const autoRestart = check('Перезапускать при падении', true);
  const scanBox = h('div'), scanError = h('div', { class: 'notice bad hidden', role: 'alert' });
  const badge = dirtyBadge();

  const refreshLater = debounce(() => builder.refresh(), 300);
  const builder = await createLaunchBuilder({ getWorkingDir: () => workDir || dirInput.value, getPort: () => portInput.value, portInput, onChange: () => badge.update(dirty()) });

  async function doScan() {
    scanError.classList.add('hidden');
    const path = dirInput.value.trim();
    if (!path) { scan = null; workDir = ''; drawScan(); return; }
    try { scan = await post('/api/launch/scan', { path }); } catch (error) { scan = null; workDir = ''; scanError.textContent = error.message; scanError.classList.remove('hidden'); drawScan(); builder.applyScan(null, { choose: false }); return; }
    workDir = scan.dir;
    if (!nameTouched) nameInput.value = scan.dir.split(/[\\/]/).filter(Boolean).pop() || '';
    builder.applyScan(scan);
    drawScan();
    badge.update(dirty());
  }

  async function browse() {
    const picked = await pickPath({ title: 'Где находится проект?', mode: 'both', start: dirInput.value.trim(), confirmText: 'Выбрать' });
    if (picked) { dirInput.value = picked.absolute; await doScan(); }
  }

  function drawScan() {
    if (!scan) { mount(scanBox); return; }
    const found = scan.candidates.filter(candidate => candidate.launch);
    mount(scanBox, h('div', { class: `notice ${scan.kind === 'unknown' ? 'warn' : 'info'}`, 'data-role': 'scan' },
      h('strong', null, scan.summary), h('div', { class: 'small mono' }, `Рабочая папка: ${scan.dir}`),
      found.length > 1 ? h('div', { class: 'scan-candidates' }, h('div', { class: 'small' }, 'Нашлось несколько способов запуска — выберите нужный:'), found.map((candidate, index) => h('label', { class: 'check' },
        h('input', { type: 'radio', name: 'candidate', checked: index === 0, onchange: () => builder.chooseCandidate(candidate) }), h('span', null, candidate.label)))) : null,
      scan.kind === 'unknown' ? h('div', { class: 'small' }, 'Выберите пресет «Своя команда» и впишите команду запуска.') : null));
  }

  dirInput.addEventListener('change', doScan);
  dirInput.addEventListener('keydown', event => { if (event.key === 'Enter') { event.preventDefault(); doScan(); } });
  dirInput.addEventListener('input', () => { scan = null; workDir = ''; });
  nameInput.addEventListener('input', () => { nameTouched = true; });
  portInput.addEventListener('input', refreshLater);

  async function create(button) {
    if (!dirInput.value.trim()) { toast('Укажите папку проекта или файл запуска', 'bad'); dirInput.focus(); return; }
    if (!scan) await doScan(); // указали путь, но не нажали «Найти»: определяем рабочую папку сами
    if (!scan) return;
    if (!nameInput.value.trim()) { toast('Укажите название приложения', 'bad'); nameInput.focus(); return; }
    button.disabled = true;
    try {
      const value = await builder.check();
      if (value.problems.length) { toast(value.problems[0], 'bad'); return; }
      const missing = value.dependencies.filter(item => item.status === 'missing');
      if (missing.length && !(await confirmDialog({ title: 'Не хватает зависимостей', message: 'Приложение можно создать, но запуститься оно сможет, только когда это будет исправлено:', details: missing.map(item => `${item.title}: ${item.detail}`), confirmText: 'Создать всё равно' }))) return;
      const payload = { name: nameInput.value.trim(), working_dir: scan.dir, launch: value.launch, stop_command: value.stop_command, runtime_path: value.runtime_path, auto_start: autoStart.input.checked, auto_restart: autoRestart.input.checked };
      if (portInput.value) payload.port = Number(portInput.value);
      const created = await post('/api/apps', payload);
      state.dirty = null;
      toast('Приложение создано', 'ok');
      navigate(`/apps/${created.id}`);
    } catch (error) { fail(error); } finally { button.disabled = false; }
  }

  const createButton = h('button', { class: 'btn primary', type: 'button', 'data-role': 'create', onclick: () => create(createButton) }, 'Создать приложение');
  el.append(h('div', { class: 'stack' },
    h('div', { class: 'card' }, h('h2', null, 'Проект'),
      field('Папка проекта или файл запуска', h('div', { class: 'row no-wrap' }, h('div', { class: 'grow-input' }, dirInput), h('button', { class: 'btn', type: 'button', onclick: browse }, '📂 Обзор…'), h('button', { class: 'btn', type: 'button', onclick: doScan }, 'Найти что здесь')),
        'Любой диск: C:\\Servers\\Minecraft, D:\\Projects\\Website\\server.js, E:\\Games\\DedicatedServer\\start.bat. Если указать файл, рабочей папкой станет папка, где он лежит.'),
      scanError, scanBox, field('Название', nameInput)),
    builder.cards.preset,
    h('div', { class: 'launch-split' }, builder.cards.params, builder.cards.deps),
    h('div', { class: 'card' }, h('h2', null, 'Работа приложения'), h('div', { class: 'stack' }, autoStart, autoRestart)),
    builder.cards.command,
    h('div', { class: 'sticky-actions' }, createButton, link('/apps', 'Отмена', { class: 'btn' }), badge.el)));

  const snapshot = () => JSON.stringify([dirInput.value, nameInput.value, portInput.value, autoStart.input.checked, autoRestart.input.checked, builder.snapshot()]);
  let initial = snapshot();
  const dirty = () => snapshot() !== initial;
  state.dirty = dirty;
  for (const control of [dirInput, nameInput, portInput]) control.addEventListener('input', () => badge.update(dirty()));
  for (const box of [autoStart, autoRestart]) box.input.addEventListener('change', () => badge.update(dirty()));

  // Пришли из «Файлов» по кнопке «Использовать проект»: путь уже известен — сразу определяем проект
  const given = new URLSearchParams(location.search).get('path');
  if (given) { dirInput.value = given; await doScan(); initial = snapshot(); badge.update(false); }
  return () => refreshLater.cancel();
}
