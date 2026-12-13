// Безопасная распаковка TAR в папку: те же правила, что в extract-entries.ts для ZIP.
//
//  - имена проходят sanitizeEntryName (абсолютные пути, «..», буквы дисков, нулевые байты — отказ всему архиву);
//  - ссылки (символические и жёсткие), устройства и каналы НЕ создаются — пропускаются и перечисляются;
//    поэтому записать файл «через ссылку» за пределы папки невозможно в принципе;
//  - объём ограничен бюджетом по заявленным и по фактическим размерам;
//  - файл пишется во временный файл рядом и переименовывается только после полной записи.

import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { TarParser, type TarEntry } from './tar-reader.ts';
import { sanitizeEntryName, ZipError } from './zip-reader.ts';

export interface ListedEntry { name: string; size: number; isDirectory: boolean }
export type OpenStream = () => Readable;

/** Имя без служебной «./» в начале; null — запись означает саму корневую папку архива. */
export function cleanTarName(name: string): string | null {
  const unified = name.replace(/\\/g, '/');
  if (unified === '.' || unified === './') return null;
  return sanitizeEntryName(unified.replace(/^(\.\/)+/, ''));
}

/** Первый проход: перечисляет записи и проверяет лимиты, не читая содержимое файлов на диск. */
export async function listTar(open: OpenStream, limits: { maxEntries: number; maxBytes: number; signal?: AbortSignal }): Promise<{ entries: ListedEntry[]; links: number }> {
  const stream = open();
  const parser = new TarParser(stream as AsyncIterable<Buffer>);
  const entries: ListedEntry[] = [];
  let total = 0;
  let links = 0;
  try {
    for (let entry = await parser.next(); entry; entry = await parser.next()) {
      limits.signal?.throwIfAborted();
      if (entry.kind === 'symlink' || entry.kind === 'hardlink' || entry.kind === 'other') { links++; continue; }
      const name = cleanTarName(entry.name);
      if (name === null) continue;
      entries.push({ name, size: entry.size, isDirectory: entry.kind === 'dir' });
      if (entries.length > limits.maxEntries) throw new ZipError(`В архиве больше ${limits.maxEntries} файлов`);
      total += entry.size;
      if (total > limits.maxBytes) throw new ZipError('Распаковка превышает допустимый объём (защита от «архивной бомбы»)');
    }
  } finally { stream.destroy(); }
  return { entries, links };
}

export interface TarExtractOptions {
  open: OpenStream;
  resolve: (relative: string) => string;
  budgetBytes: number;
  signal?: AbortSignal;
  onFile?: (files: number, bytes: number) => void | Promise<void>;
}

export async function extractTar(options: TarExtractOptions): Promise<{ files: number; bytes: number; skipped: string[] }> {
  const stream = options.open();
  const parser = new TarParser(stream as AsyncIterable<Buffer>);
  const skipped: string[] = [];
  let files = 0, bytes = 0, budget = options.budgetBytes;
  try {
    for (let entry: TarEntry | null = await parser.next(); entry; entry = await parser.next()) {
      options.signal?.throwIfAborted();
      if (entry.kind === 'symlink' || entry.kind === 'hardlink') { skipped.push(`${entry.name} (ссылка)`); continue; }
      if (entry.kind === 'other') { skipped.push(`${entry.name} (особый файл)`); continue; }
      const relative = cleanTarName(entry.name);
      if (relative === null) continue;
      const destination = options.resolve(relative);
      if (entry.kind === 'dir') { await fs.promises.mkdir(destination, { recursive: true }); continue; }
      if (entry.size > budget) throw new ZipError('Распаковка превышает допустимый объём (защита от «архивной бомбы»)');
      await fs.promises.mkdir(path.dirname(destination), { recursive: true });
      const temporary = path.join(path.dirname(destination), `.sm-extract-${Math.random().toString(16).slice(2, 10)}.part`);
      const handle = await fs.promises.open(temporary, 'w', 0o600);
      try {
        let written = 0;
        await parser.readData(async chunk => {
          written += chunk.length;
          if (written > budget) throw new ZipError('Распаковка превышает допустимый объём (защита от «архивной бомбы»)');
          options.signal?.throwIfAborted();
          await handle.write(chunk);
        });
        await handle.close();
        budget -= written; bytes += written;
        await fs.promises.rename(temporary, destination);
        if (process.platform !== 'win32') await fs.promises.chmod(destination, entry.mode & 0o777).catch(() => {});
        await fs.promises.utimes(destination, entry.mtime, entry.mtime).catch(() => {});
        files++;
        await options.onFile?.(files, bytes);
      } catch (error) {
        await handle.close().catch(() => {});
        await fs.promises.rm(temporary, { force: true }).catch(() => {});
        throw error;
      }
    }
  } finally { stream.destroy(); }
  return { files, bytes, skipped };
}
