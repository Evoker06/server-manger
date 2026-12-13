// Раздача веб-интерфейса из папки web/. Все файлы — готовые к работе (никакой сборки), поэтому панель можно просто запустить.
//
//  - защита от выхода за пределы папки: путь нормализуется и проверяется, файлы с точкой в начале имени не отдаются;
//  - адреса без расширения (например, /apps/3) отдают index.html — переходы по разделам обрабатывает сам интерфейс;
//  - «no-cache» + ETag: браузер всегда проверяет обновление, но не скачивает файл заново, если он не менялся
//    (после обновления панели пользователь не застревает на старой версии интерфейса).

import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json; charset=utf-8', '.webmanifest': 'application/manifest+json', '.txt': 'text/plain; charset=utf-8', '.woff2': 'font/woff2',
};

export interface StaticResult { handled: boolean }

export function serveStatic(root: string, req: IncomingMessage, res: ServerResponse, pathname: string): boolean {
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;
  let relative: string;
  try { relative = decodeURIComponent(pathname); } catch { return false; }
  if (relative.includes('\0')) return false;
  const segments = relative.split('/').filter(Boolean);
  if (segments.some(segment => segment === '..' || segment.startsWith('.') || segment.includes('\\'))) return false;
  let target = path.join(root, ...segments);
  const hasExtension = path.extname(segments[segments.length - 1] ?? '') !== '';
  let stats: fs.Stats | null = null;
  try { stats = fs.statSync(target); } catch { /* нет такого файла */ }
  if (!stats || stats.isDirectory()) {
    if (hasExtension) return false; // запрошен несуществующий файл — честный 404, а не страница
    target = path.join(root, 'index.html'); // переход по разделу интерфейса
    try { stats = fs.statSync(target); } catch { return false; }
  }
  if (!stats.isFile()) return false;
  const resolved = path.resolve(target);
  if (resolved !== path.resolve(root) && !resolved.startsWith(path.resolve(root) + path.sep)) return false;

  const etag = `"${stats.size.toString(16)}-${Math.floor(stats.mtimeMs).toString(16)}"`;
  res.setHeader('ETag', etag);
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Content-Type', TYPES[path.extname(target).toLowerCase()] ?? 'application/octet-stream');
  if (req.headers['if-none-match'] === etag) { res.statusCode = 304; res.end(); return true; }
  res.statusCode = 200;
  res.setHeader('Content-Length', stats.size);
  if (req.method === 'HEAD') { res.end(); return true; }
  fs.createReadStream(target).on('error', () => res.destroy()).pipe(res);
  return true;
}
