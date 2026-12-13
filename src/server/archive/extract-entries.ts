// Безопасная распаковка записей ZIP в папку. Общая основа для восстановления резервных копий и распаковки архивов из файлового менеджера.
//
// Правила (любое нарушение останавливает распаковку с ZipError):
//  - имена проходят sanitizeEntryName: абсолютные пути, «..», буквы дисков, нулевые байты отвергаются;
//  - вызывающий код через resolve() сам решает, КУДА попадает запись, и проверяет это своим охранником путей;
//  - записи-ссылки не создаются (пропускаются и перечисляются);
//  - общий объём распаковки ограничен «бюджетом» (защита от «архивной бомбы»), он проверяется и по заявленным размерам, и по фактическим;
//  - файл пишется во временный файл рядом и переименовывается только после проверки CRC: повреждённый файл не появляется под настоящим именем.

import fs from 'node:fs';
import path from 'node:path';
import { openZipEntry, sanitizeEntryName, ZipError, type ZipEntry } from './zip-reader.ts';

export interface ExtractOptions {
  file: string;
  entries: ZipEntry[];
  /** Относительный (уже очищенный) путь записи → абсолютный путь назначения. Здесь вызывающий код применяет свои проверки. */
  resolve: (relative: string) => string;
  budgetBytes: number;
  signal?: AbortSignal;
  onFile?: (files: number, bytes: number) => void | Promise<void>;
}

export interface ExtractResult { files: number; bytes: number; skipped: string[] }

export async function extractEntries(options: ExtractOptions): Promise<ExtractResult> {
  const skipped: string[] = [];
  let files = 0;
  let bytes = 0;
  let budget = options.budgetBytes;
  for (const entry of options.entries) {
    options.signal?.throwIfAborted();
    if (entry.isSymlink) { skipped.push(`${entry.name} (ссылка)`); continue; }
    const destination = options.resolve(sanitizeEntryName(entry.name));

    if (entry.isDirectory) { await fs.promises.mkdir(destination, { recursive: true }); continue; }
    if (entry.size > budget) throw new ZipError('Распаковка превышает допустимый объём (защита от «архивной бомбы»)');
    await fs.promises.mkdir(path.dirname(destination), { recursive: true });
    const temporary = path.join(path.dirname(destination), `.sm-extract-${Math.random().toString(16).slice(2, 10)}.part`);
    try {
      const output = fs.createWriteStream(temporary, { mode: 0o600 });
      let written = 0;
      await new Promise<void>((resolve, reject) => {
        const input = openZipEntry(options.file, entry, budget);
        input.on('data', (chunk: Buffer) => { written += chunk.length; });
        input.once('error', error => { output.destroy(); reject(error); });
        output.once('error', reject);
        output.once('close', resolve);
        input.pipe(output);
      });
      budget -= written;
      bytes += written;
      await fs.promises.rename(temporary, destination);
      if (entry.mode !== null && process.platform !== 'win32') await fs.promises.chmod(destination, entry.mode & 0o777).catch(() => {});
      await fs.promises.utimes(destination, entry.mtime, entry.mtime).catch(() => {});
      files++;
      await options.onFile?.(files, bytes);
    } catch (error) {
      await fs.promises.rm(temporary, { force: true }).catch(() => {});
      throw error;
    }
  }
  return { files, bytes, skipped };
}
