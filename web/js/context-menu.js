// Контекстное меню по правой кнопке мыши (ПКМ). Одно открытое меню на странице.
//   showContextMenu(event, [{ label, icon, onClick, danger, disabled }, { separator: true }, …])
// Закрывается: щелчком вне меню, клавишей Esc, прокруткой, изменением размера окна, выбором пункта.
// Управление с клавиатуры: ↑ ↓ — переход по пунктам, Enter — выбрать. Меню не выходит за края окна.

import { h } from './core.js';

let current = null;

export function closeContextMenu() {
  if (!current) return;
  const { el, cleanup } = current;
  current = null;
  cleanup();
  el.remove();
}

export function showContextMenu(event, items) {
  event.preventDefault();
  event.stopPropagation();
  closeContextMenu();
  const entries = items.filter(Boolean);
  // Разделители не нужны в начале, в конце и по два подряд
  const clean = entries.filter((item, index) => !(item.separator && (index === 0 || index === entries.length - 1 || entries[index - 1].separator)));
  if (!clean.some(item => !item.separator)) return;

  const buttons = [];
  const el = h('div', { class: 'ctx-menu', role: 'menu', tabindex: '-1' }, clean.map(item => {
    if (item.separator) return h('div', { class: 'ctx-sep', role: 'separator' });
    const button = h('button', {
      type: 'button', role: 'menuitem', class: `ctx-item${item.danger ? ' danger' : ''}`, disabled: !!item.disabled,
      onclick: () => { closeContextMenu(); if (item.onClick) item.onClick(); },
    }, h('span', { class: 'ctx-ico', 'aria-hidden': 'true' }, item.icon || ''), h('span', { class: 'ctx-label' }, item.label), item.hint ? h('span', { class: 'ctx-hint' }, item.hint) : null);
    if (!item.disabled) buttons.push(button);
    return button;
  }));
  document.body.append(el);

  // Позиция: у курсора, но внутри окна
  const margin = 6;
  const left = Math.max(margin, Math.min(event.clientX, window.innerWidth - el.offsetWidth - margin));
  const top = Math.max(margin, Math.min(event.clientY, window.innerHeight - el.offsetHeight - margin));
  el.style.left = `${left}px`;
  el.style.top = `${top}px`;

  const onDown = e => { if (!el.contains(e.target)) closeContextMenu(); };
  const onKey = e => {
    if (e.key === 'Escape') { e.preventDefault(); closeContextMenu(); return; }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    const index = buttons.indexOf(document.activeElement);
    const next = e.key === 'ArrowDown' ? (index + 1) % buttons.length : (index <= 0 ? buttons.length - 1 : index - 1);
    buttons[next]?.focus();
  };
  const close = () => closeContextMenu();
  document.addEventListener('mousedown', onDown, true);
  document.addEventListener('keydown', onKey, true);
  window.addEventListener('scroll', close, true);
  window.addEventListener('resize', close);
  window.addEventListener('blur', close);
  current = { el, cleanup: () => { document.removeEventListener('mousedown', onDown, true); document.removeEventListener('keydown', onKey, true); window.removeEventListener('scroll', close, true); window.removeEventListener('resize', close); window.removeEventListener('blur', close); } };
  buttons[0]?.focus();
}
