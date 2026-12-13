// Просмотр картинок из файлового менеджера. Показывает то, что умеет показывать браузер: JPG, PNG, APNG, GIF, WebP, AVIF, BMP, ICO, SVG.
// Форматы, которые браузер не открывает (TIFF, HEIC, RAW, PSD и т. п.), получают понятное сообщение и кнопку «Скачать».
// Список поддерживаемых форматов совпадает с белым списком сервера (src/server/files/image-types.ts) — проверяется тестом.

import { h, modal, bytes } from './core.js';
import { extensionOf, imageKind, IMAGE_EXTENSIONS, UNSUPPORTED_IMAGE_EXTENSIONS } from './image-types.js';

export { IMAGE_EXTENSIONS, UNSUPPORTED_IMAGE_EXTENSIONS, extensionOf, imageKind };

/**
 * items — картинки папки по порядку списка ({ name, size }); index — какую открыть; urlFor(item) — адрес предпросмотра;
 * onDownload(item) — скачать (или undefined, если нет права).
 * Стрелки ← → на клавиатуре — предыдущая и следующая картинка, щелчок по картинке — «по размеру окна» / «в натуральную величину».
 */
export function openImageViewer({ items, index, urlFor, onDownload }) {
  let current = Math.max(0, Math.min(index, items.length - 1));
  const img = h('img', { class: 'img-view', alt: '', decoding: 'async' });
  const stage = h('div', { class: 'img-stage' }, img);
  const meta = h('div', { class: 'img-meta small muted' });
  const failure = h('div', { class: 'notice bad hidden', role: 'alert' });
  let box, sync;
  const onKey = event => {
    if (event.target && /^(input|textarea|select)$/i.test(event.target.tagName)) return;
    if (event.key === 'ArrowLeft') { event.preventDefault(); step(-1); } else if (event.key === 'ArrowRight') { event.preventDefault(); step(1); }
  };

  function show() {
    const item = items[current];
    stage.classList.remove('actual');
    failure.classList.add('hidden');
    img.classList.remove('hidden');
    meta.textContent = `${current + 1} из ${items.length} · ${bytes(item.size)} · загрузка…`;
    if (box) box.querySelector('.modal-head h2').textContent = item.name;
    img.alt = item.name;
    img.onload = () => { meta.textContent = `${current + 1} из ${items.length} · ${img.naturalWidth} × ${img.naturalHeight} px · ${bytes(item.size)}`; };
    img.onerror = () => { img.classList.add('hidden'); failure.textContent = 'Не удалось показать картинку: файл повреждён или браузер не поддерживает этот вариант формата. Её можно скачать.'; failure.classList.remove('hidden'); meta.textContent = `${current + 1} из ${items.length} · ${bytes(item.size)}`; };
    img.src = urlFor(item);
    if (sync) sync();
  }
  function step(delta) { if (items.length < 2) return; current = (current + delta + items.length) % items.length; show(); }
  img.addEventListener('click', () => stage.classList.toggle('actual'));

  return modal({
    title: items[current].name, size: 'xwide',
    content: h('div', null, stage, failure, meta),
    onOpen: api => { box = api.box; sync = api.sync; document.addEventListener('keydown', onKey); show(); },
    onClose: () => { document.removeEventListener('keydown', onKey); img.removeAttribute('src'); },
    buttons: [
      { text: '← Назад', keepOpen: true, enabled: () => items.length > 1, onClick: () => { step(-1); return false; } },
      { text: 'Вперёд →', keepOpen: true, enabled: () => items.length > 1, onClick: () => { step(1); return false; } },
      onDownload ? { text: '⬇ Скачать', keepOpen: true, onClick: () => { onDownload(items[current]); return false; } } : null,
      { text: 'Закрыть', kind: 'primary', value: true },
    ].filter(Boolean),
  });
}

/** Для картинок, которые браузер показать не может. */
export function explainUnsupportedImage({ name, onDownload }) {
  return modal({
    title: name,
    content: h('div', null, h('p', null, `Формат «.${extensionOf(name)}» браузер показать не может (так устроены браузеры, а не панель).`), h('p', { class: 'small muted' }, 'Скачайте файл и откройте его в программе для просмотра изображений.')),
    buttons: [onDownload ? { text: '⬇ Скачать', kind: 'primary', keepOpen: true, onClick: () => { onDownload(); return false; } } : null, { text: 'Закрыть', value: true }].filter(Boolean),
  });
}
