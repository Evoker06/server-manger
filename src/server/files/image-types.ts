// Картинки, которые браузер умеет показывать сам. Файлы других форматов (TIFF, HEIC, RAW и т. п.) браузер показать не может —
// для них редактор предлагает скачать файл.

const IMAGE_TYPES: Record<string, string> = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', jpe: 'image/jpeg', jfif: 'image/jpeg', pjpeg: 'image/jpeg', pjp: 'image/jpeg',
  png: 'image/png', apng: 'image/apng', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif',
  bmp: 'image/bmp', dib: 'image/bmp', ico: 'image/x-icon', cur: 'image/x-icon', svg: 'image/svg+xml', svgz: 'image/svg+xml',
};

/** MIME-тип картинки по имени файла; undefined — это не картинка из поддерживаемых. */
export function imageTypeOf(fileName: string): string | undefined {
  const extension = /\.([A-Za-z0-9]+)$/.exec(fileName)?.[1]?.toLowerCase();
  return extension ? IMAGE_TYPES[extension] : undefined;
}
