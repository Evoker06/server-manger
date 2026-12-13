// Какие файлы считаются картинками. Чистый модуль (без обращений к странице): его используют просмотрщик и файловый менеджер,
// а тест сверяет список с белым списком сервера (src/server/files/image-types.ts).

/** Форматы, которые браузер показывает сам. */
export const IMAGE_EXTENSIONS = new Set(['jpg', 'jpeg', 'jpe', 'jfif', 'pjpeg', 'pjp', 'png', 'apng', 'gif', 'webp', 'avif', 'bmp', 'dib', 'ico', 'cur', 'svg', 'svgz']);
/** Картинки, которые браузер открыть не может: для них показывается пояснение и кнопка «Скачать». */
export const UNSUPPORTED_IMAGE_EXTENSIONS = new Set(['tif', 'tiff', 'heic', 'heif', 'jxl', 'jp2', 'j2k', 'psd', 'tga', 'dds', 'exr', 'hdr', 'pcx', 'xcf', 'raw', 'cr2', 'cr3', 'nef', 'arw', 'dng', 'orf', 'rw2', 'raf', 'pef', 'srw']);

export const extensionOf = name => /\.([A-Za-z0-9]+)$/.exec(name)?.[1]?.toLowerCase() ?? '';
/** 'image' — браузер покажет; 'unsupported' — это картинка, но браузер её не откроет; null — не картинка. */
export function imageKind(name) {
  const extension = extensionOf(name);
  return IMAGE_EXTENSIONS.has(extension) ? 'image' : UNSUPPORTED_IMAGE_EXTENSIONS.has(extension) ? 'unsupported' : null;
}
