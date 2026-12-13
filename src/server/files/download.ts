// Скачивание файлов потоком.
//  - Файл никогда не читается в память целиком: данные идут из файла в сеть кусками по 1 МБ, а pipeline сам приостанавливает
//    чтение, если клиент принимает медленно (обратное давление). Поэтому гигабайтные файлы не нагружают память панели.
//  - Поддерживается докачка: заголовки Range / If-Range, ETag, Last-Modified.
//  - Если файл изменился во время передачи, соединение обрывается — клиент не примет повреждённый файл за целый.
//  - Файл отдаётся как вложение (attachment) с nosniff: загруженный на сервер HTML-файл браузер не будет открывать
//    и исполнять на адресе панели (иначе его скрипт получил бы доступ к сеансу пользователя).
//    Единственное исключение — предпросмотр картинок (options.inline): тип берётся из белого списка по расширению, а у SVG,
//    который может содержать скрипты, добавляется политика CSP, запрещающая всё исполняемое.

import fs from 'node:fs';
import path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { pipeline } from 'node:stream/promises';
import { UserError } from '../common/errors.ts';

const READ_BUFFER_BYTES = 1024 * 1024;

/** Разбор заголовка Range. null — не указан или не поддерживается (отдаём файл целиком); 'invalid' — запрос неверный. */
export function parseRange(header: string | undefined, size: number): { start: number; end: number } | 'invalid' | null {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(String(header).trim()); // несколько диапазонов («bytes=0-1,5-9») не поддерживаем
  if (!match) return null;
  const [, startText, endText] = match;
  if (startText === '' && endText === '') return 'invalid';
  let start: number;
  let end: number;
  if (startText === '') { // «последние N байт»
    const suffix = Number(endText);
    if (suffix === 0) return 'invalid';
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(startText);
    end = endText === '' ? size - 1 : Math.min(Number(endText), size - 1);
  }
  if (start >= size || start > end) return 'invalid';
  return { start, end };
}

/** Имя файла для заголовка Content-Disposition (с кириллицей по RFC 5987). */
export function contentDisposition(fileName: string): string {
  const asciiFallback = fileName.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  const encoded = encodeURIComponent(fileName).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
}

/** ETag меняется при любом изменении размера или времени файла. */
export const etagOf = (stats: fs.Stats): string => `"${stats.size.toString(16)}-${Math.floor(stats.mtimeMs).toString(16)}"`;

const CLIENT_GONE = new Set(['ERR_STREAM_PREMATURE_CLOSE', 'ECONNRESET', 'EPIPE']);

export async function sendFile(req: IncomingMessage, res: ServerResponse, filePath: string, options: { downloadName?: string; inline?: { contentType: string } } = {}): Promise<void> {
  const stats = await fs.promises.stat(filePath);
  if (!stats.isFile()) throw new UserError('Это не файл', 400, 'not_a_file');
  const size = stats.size;
  const etag = etagOf(stats);
  const lastModified = stats.mtime.toUTCString();

  const headers: Record<string, string> = {
    'content-type': options.inline?.contentType ?? 'application/octet-stream',
    'content-disposition': options.inline ? contentDisposition(options.downloadName ?? path.basename(filePath)).replace(/^attachment/, 'inline') : contentDisposition(options.downloadName ?? path.basename(filePath)),
    'accept-ranges': 'bytes',
    etag,
    'last-modified': lastModified,
    'cache-control': 'private, no-cache',
    'x-content-type-options': 'nosniff',
  };
  if (options.inline?.contentType === 'image/svg+xml') headers['content-security-policy'] = "default-src 'none'; style-src 'unsafe-inline'; sandbox";

  // If-Range: докачка допустима, только если файл не менялся; иначе отдаём новый файл целиком
  let range: ReturnType<typeof parseRange> = null;
  const ifRange = req.headers['if-range'];
  if (!ifRange || ifRange === etag || ifRange === lastModified) range = parseRange(req.headers.range, size);

  if (range === 'invalid') {
    res.writeHead(416, { 'content-range': `bytes */${size}`, 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: { code: 'range_not_satisfiable', message: 'Запрошенная часть файла выходит за его размер', details: {} } }));
    return;
  }

  const start = range ? range.start : 0;
  const end = range ? range.end : size - 1;
  const length = size === 0 ? 0 : end - start + 1;
  if (range) headers['content-range'] = `bytes ${start}-${end}/${size}`;
  headers['content-length'] = String(length);
  res.writeHead(range ? 206 : 200, headers);

  if (req.method === 'HEAD' || length === 0) { res.end(); return; }

  let sent = 0;
  const source = fs.createReadStream(filePath, { start, end, highWaterMark: READ_BUFFER_BYTES });
  source.on('data', chunk => { sent += chunk.length; });
  try {
    await pipeline(source, res);
  } catch (error) {
    // Клиент закрыл соединение или отменил скачивание — это не ошибка сервера
    if (!CLIENT_GONE.has((error as NodeJS.ErrnoException).code ?? '')) throw error;
    return;
  }
  if (sent !== length) res.destroy(); // файл изменился во время передачи — обрываем, чтобы клиент не принял его за целый
}
