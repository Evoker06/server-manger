// Скачивание папки (или нескольких элементов) ZIP-архивом «на лету».
//  - Архив строится прямо во время передачи: ни память, ни диск панели не расходуются на копию данных, даже если папка весит гигабайты.
//  - Без сжатия по умолчанию: игровые и медиафайлы почти не сжимаются, а процессор не должен тормозить передачу.
//  - Символьные ссылки, служебные файлы панели и её временные файлы в архив не попадают.
//  - Если клиент закрыл соединение, чтение файлов прекращается сразу.

import fs from 'node:fs';
import path from 'node:path';
import type { ServerResponse } from 'node:http';
import { ZipWriter } from '../archive/zip-writer.ts';
import { contentDisposition } from './download.ts';

export interface ArchiveRoot { absolute: string; name: string; isDirectory: boolean }

export interface ArchivePlan {
  /** Имя файла архива для скачивания. */
  name: string;
  roots: ArchiveRoot[];
  /** true — элемент в архив не включается (служебный файл панели, временный файл). */
  skip: (absolute: string, name: string) => boolean;
}

const YIELD_EVERY = 200;

export async function sendZip(res: ServerResponse, plan: ArchivePlan, options: { level?: number } = {}): Promise<{ entries: number; skipped: string[] }> {
  const stop = new AbortController();
  res.once('close', () => { if (!res.writableFinished) stop.abort(); });
  res.writeHead(200, {
    'content-type': 'application/zip', 'content-disposition': contentDisposition(plan.name), 'cache-control': 'private, no-cache', 'x-content-type-options': 'nosniff',
  });

  const skipped: string[] = [];
  const zip = new ZipWriter(res, { level: options.level ?? 0, signal: stop.signal, onSkip: (name, reason) => skipped.push(`${name} (${reason})`) });
  let seen = 0;
  const walk = async (dir: string, prefix: string): Promise<void> => {
    let entries: fs.Dirent[];
    try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { skipped.push(`${prefix} (папка недоступна)`); return; }
    entries.sort((a, b) => (a.name < b.name ? -1 : 1));
    for (const entry of entries) {
      if (++seen % YIELD_EVERY === 0) await new Promise<void>(resolve => setImmediate(resolve));
      stop.signal.throwIfAborted();
      const full = path.join(dir, entry.name);
      const name = `${prefix}/${entry.name}`;
      if (plan.skip(full, entry.name)) continue;
      if (entry.isSymbolicLink()) { skipped.push(`${name} (ссылка)`); continue; }
      if (entry.isDirectory()) { await zip.addDirectory(name); await walk(full, name); }
      else if (entry.isFile()) await zip.addFile(name, full);
    }
  };
  try {
    for (const root of plan.roots) {
      if (root.isDirectory) { await zip.addDirectory(root.name); await walk(root.absolute, root.name); }
      else await zip.addFile(root.name, root.absolute);
    }
    const result = await zip.finish();
    return { entries: result.entries, skipped };
  } catch (error) {
    // Ответ уже начат: корректно завершить его нельзя — обрываем соединение, чтобы клиент не принял неполный архив за целый
    res.destroy();
    if ((error as Error).name === 'AbortError') return { entries: zip.entryCount, skipped };
    throw error;
  }
}
