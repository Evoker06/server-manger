// Потоковая запись ZIP-архивов (формат PKWARE APPNOTE 6.3.x).
//
// Зачем свой писатель: резервные копии и скачивание папок должны работать без внешних библиотек, а архив писаться «на лету»,
// не копируя данные в память и не создавая временных файлов. Что поддерживается:
//   - режим «без сжатия» (store) и сжатие deflate; имена файлов в UTF-8 (кириллица открывается в Проводнике, 7-Zip, unzip);
//   - файлы и архивы больше 4 ГБ (Zip64) и больше 65535 записей;
//   - права доступа Unix (исполняемый start.sh остаётся исполняемым после восстановления);
//   - обратное давление: если получатель (сеть, диск) принимает медленно, чтение файлов приостанавливается;
//   - отмена через AbortSignal; файлы, которые не удаётся открыть (заняты другим процессом), пропускаются и перечисляются.
// Размер и CRC файла заранее неизвестны (файл может меняться во время чтения), поэтому они записываются ПОСЛЕ данных
// в «дескрипторе данных» (бит 3 общих флагов) — так архив строится за один проход.

import fs from 'node:fs';
import { once } from 'node:events';
import { pipeline } from 'node:stream/promises';
import { Transform, type Writable } from 'node:stream';
import zlib from 'node:zlib';

const SIG_LOCAL = 0x04034b50;
const SIG_DESCRIPTOR = 0x08074b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_EOCD = 0x06054b50;
const SIG_EOCD64 = 0x06064b50;
const SIG_LOCATOR64 = 0x07064b50;
const FLAG_DESCRIPTOR = 0x0008;
const FLAG_UTF8 = 0x0800;
const U32_MAX = 0xffffffff;
const U16_MAX = 0xffff;
const VERSION_MADE_BY = (3 << 8) | 45; // «Unix», спецификация 4.5 (Zip64)

export interface ZipWriterOptions {
  /** 0 — без сжатия (быстро, подходит для игровых и медиафайлов), 1–9 — deflate. */
  level?: number;
  /** Только для тестов: принудительно писать структуры Zip64, чтобы проверить их без файлов на гигабайты. */
  forceZip64?: boolean;
  signal?: AbortSignal;
  /** Сколько байт данных (до сжатия) прочитано — для индикатора прогресса. */
  onProgress?: (bytes: number) => void;
  /** Файл пропущен (не открылся, не обычный файл). */
  onSkip?: (name: string, reason: string) => void;
}

interface CentralEntry {
  name: Buffer;
  method: number;
  flags: number;
  time: number;
  date: number;
  crc: number;
  compressed: number;
  size: number;
  offset: number;
  sizes64: boolean;
  externalAttrs: number;
}

function dosDateTime(date: Date): { time: number; date: number } {
  const year = Math.min(2107, Math.max(1980, date.getFullYear()));
  return {
    time: (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1),
    date: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
  };
}

/** Имя записи в архиве: только «/», без начального «/», без нулевых байтов. Папки заканчиваются на «/». */
export function normalizeEntryName(name: string, isDirectory: boolean): string {
  let clean = name.replace(/\\/g, '/').replace(/^\/+/, '');
  if (clean.includes('\0')) throw new Error('Недопустимое имя в архиве');
  if (isDirectory && !clean.endsWith('/')) clean += '/';
  if (Buffer.byteLength(clean) > U16_MAX) throw new Error('Слишком длинное имя в архиве');
  return clean;
}

export class ZipWriter {
  private output: Writable;
  private opts: ZipWriterOptions;
  private offset = 0;
  private entries: CentralEntry[] = [];
  private progressBytes = 0;

  constructor(output: Writable, options: ZipWriterOptions = {}) {
    this.output = output;
    this.opts = options;
  }

  get entryCount(): number { return this.entries.length; }

  private async write(buffer: Buffer): Promise<void> {
    this.opts.signal?.throwIfAborted();
    this.offset += buffer.length;
    if (!this.output.write(buffer)) await once(this.output, 'drain'); // получатель не успевает — ждём
  }

  async addDirectory(name: string, mtime: Date = new Date()): Promise<void> {
    const entryName = Buffer.from(normalizeEntryName(name, true), 'utf8');
    const stamp = dosDateTime(mtime);
    const offset = this.offset;
    const header = Buffer.alloc(30);
    header.writeUInt32LE(SIG_LOCAL, 0);
    // Версия для распаковки в локальном заголовке совпадает с версией в оглавлении (оно требует 4.5 при Zip64): так принято у остальных писателей.
    header.writeUInt16LE(this.opts.forceZip64 || offset >= U32_MAX ? 45 : 10, 4);
    header.writeUInt16LE(FLAG_UTF8, 6);
    header.writeUInt16LE(0, 8);                  // без сжатия
    header.writeUInt16LE(stamp.time, 10);
    header.writeUInt16LE(stamp.date, 12);
    header.writeUInt16LE(entryName.length, 26);
    await this.write(Buffer.concat([header, entryName]));
    this.entries.push({ name: entryName, method: 0, flags: FLAG_UTF8, time: stamp.time, date: stamp.date, crc: 0, compressed: 0, size: 0, offset, sizes64: false, externalAttrs: ((0o040755 << 16) | 0x10) >>> 0 });
  }

  /** Добавляет файл. false — файл пропущен (не открывается или это не обычный файл); архив при этом остаётся корректным. */
  async addFile(name: string, absolutePath: string, mtime?: Date): Promise<boolean> {
    const entryName = Buffer.from(normalizeEntryName(name, false), 'utf8');
    let handle: fs.promises.FileHandle;
    let stats: fs.Stats;
    try {
      handle = await fs.promises.open(absolutePath, 'r');
      stats = await handle.stat();
    } catch (error) {
      this.opts.onSkip?.(name, (error as NodeJS.ErrnoException).code ?? String(error));
      return false;
    }
    if (!stats.isFile()) { await handle.close(); this.opts.onSkip?.(name, 'не обычный файл'); return false; }

    try {
      const force = !!this.opts.forceZip64;
      const sizes64 = force || stats.size >= U32_MAX;
      const level = this.opts.level ?? 0;
      // Пустой файл всегда без сжатия: «пустой» deflate-поток без единого блока — некорректные данные (unzip выдаёт ошибку)
      const method = level === 0 || stats.size === 0 ? 0 : 8;
      const stamp = dosDateTime(mtime ?? stats.mtime);
      const offset = this.offset;

      const header = Buffer.alloc(30);
      header.writeUInt32LE(SIG_LOCAL, 0);
      header.writeUInt16LE(sizes64 || offset >= U32_MAX ? 45 : method === 8 ? 20 : 10, 4); // то же правило, что в оглавлении (см. addDirectory)
      header.writeUInt16LE(FLAG_DESCRIPTOR | FLAG_UTF8, 6);
      header.writeUInt16LE(method, 8);
      header.writeUInt16LE(stamp.time, 10);
      header.writeUInt16LE(stamp.date, 12);
      // CRC и размеры в локальном заголовке — нули: настоящие значения придут в дескрипторе после данных
      header.writeUInt16LE(entryName.length, 26);
      const extra = sizes64 ? Buffer.alloc(20) : Buffer.alloc(0);
      if (sizes64) { extra.writeUInt16LE(1, 0); extra.writeUInt16LE(16, 2); } // блок Zip64 (размеры пока нули)
      header.writeUInt16LE(extra.length, 28);
      await this.write(Buffer.concat([header, entryName, extra]));

      // Читаем ровно stats.size байт: если файл растёт во время чтения, лишнее в архив не попадёт
      let crc = 0;
      let size = 0;
      let compressed = 0;
      const hasher = new Transform({
        transform: (chunk: Buffer, _encoding, callback) => {
          crc = zlib.crc32(chunk, crc);
          size += chunk.length;
          this.progressBytes += chunk.length;
          this.opts.onProgress?.(this.progressBytes);
          callback(null, chunk);
        },
      });
      const sink = async (source: AsyncIterable<Buffer>) => { for await (const chunk of source) { compressed += chunk.length; await this.write(chunk); } };
      const source = handle.createReadStream({ start: 0, end: Math.max(0, stats.size - 1), autoClose: false, highWaterMark: 1024 * 1024 });
      if (stats.size === 0) { /* пустой файл: данных нет */ }
      const stages: any[] = stats.size === 0 ? [] : [source, hasher, ...(method === 8 ? [zlib.createDeflateRaw({ level })] : []), sink];
      if (stats.size > 0) await (pipeline as (...args: unknown[]) => Promise<void>)(stages, { signal: this.opts.signal });

      // Дескриптор данных: CRC и размеры (8 байт каждый для Zip64)
      const descriptor = sizes64 ? Buffer.alloc(24) : Buffer.alloc(16);
      descriptor.writeUInt32LE(SIG_DESCRIPTOR, 0);
      descriptor.writeUInt32LE(crc >>> 0, 4);
      if (sizes64) { descriptor.writeBigUInt64LE(BigInt(compressed), 8); descriptor.writeBigUInt64LE(BigInt(size), 16); }
      else { descriptor.writeUInt32LE(compressed, 8); descriptor.writeUInt32LE(size, 12); }
      await this.write(descriptor);

      const mode = (stats.mode & 0o7777) | 0o100000; // обычный файл + права доступа
      this.entries.push({ name: entryName, method, flags: FLAG_DESCRIPTOR | FLAG_UTF8, time: stamp.time, date: stamp.date, crc: crc >>> 0, compressed, size, offset, sizes64, externalAttrs: ((mode << 16) >>> 0) });
      return true;
    } finally {
      await handle.close().catch(() => {});
    }
  }

  /** Записывает оглавление архива и закрывает его. Возвращает число записей и размер архива. */
  async finish(): Promise<{ entries: number; bytes: number }> {
    const force = !!this.opts.forceZip64;
    const centralStart = this.offset;
    for (const entry of this.entries) {
      const offset64 = force || entry.offset >= U32_MAX;
      const extraParts: Buffer[] = [];
      if (entry.sizes64 || offset64) {
        const fields: bigint[] = [];
        if (entry.sizes64) fields.push(BigInt(entry.size), BigInt(entry.compressed));
        if (offset64) fields.push(BigInt(entry.offset));
        const block = Buffer.alloc(4 + fields.length * 8);
        block.writeUInt16LE(1, 0);
        block.writeUInt16LE(fields.length * 8, 2);
        fields.forEach((value, index) => block.writeBigUInt64LE(value, 4 + index * 8));
        extraParts.push(block);
      }
      const extra = Buffer.concat(extraParts);
      const header = Buffer.alloc(46);
      header.writeUInt32LE(SIG_CENTRAL, 0);
      header.writeUInt16LE(VERSION_MADE_BY, 4);
      header.writeUInt16LE(entry.sizes64 || offset64 ? 45 : entry.method === 8 ? 20 : 10, 6);
      header.writeUInt16LE(entry.flags, 8);
      header.writeUInt16LE(entry.method, 10);
      header.writeUInt16LE(entry.time, 12);
      header.writeUInt16LE(entry.date, 14);
      header.writeUInt32LE(entry.crc, 16);
      header.writeUInt32LE(entry.sizes64 ? U32_MAX : entry.compressed, 20);
      header.writeUInt32LE(entry.sizes64 ? U32_MAX : entry.size, 24);
      header.writeUInt16LE(entry.name.length, 28);
      header.writeUInt16LE(extra.length, 30);
      header.writeUInt32LE(entry.externalAttrs, 38);
      header.writeUInt32LE(offset64 ? U32_MAX : entry.offset, 42);
      await this.write(Buffer.concat([header, entry.name, extra]));
    }
    const centralSize = this.offset - centralStart;
    const count = this.entries.length;

    if (force || count >= U16_MAX || centralStart >= U32_MAX || centralSize >= U32_MAX) {
      const eocd64Offset = this.offset;
      const record = Buffer.alloc(56);
      record.writeUInt32LE(SIG_EOCD64, 0);
      record.writeBigUInt64LE(44n, 4);
      record.writeUInt16LE(VERSION_MADE_BY, 12);
      record.writeUInt16LE(45, 14);
      record.writeBigUInt64LE(BigInt(count), 24);
      record.writeBigUInt64LE(BigInt(count), 32);
      record.writeBigUInt64LE(BigInt(centralSize), 40);
      record.writeBigUInt64LE(BigInt(centralStart), 48);
      const locator = Buffer.alloc(20);
      locator.writeUInt32LE(SIG_LOCATOR64, 0);
      locator.writeBigUInt64LE(BigInt(eocd64Offset), 8);
      locator.writeUInt32LE(1, 16);
      await this.write(Buffer.concat([record, locator]));
    }
    const eocd = Buffer.alloc(22);
    const big = force || count >= U16_MAX || centralStart >= U32_MAX || centralSize >= U32_MAX;
    eocd.writeUInt32LE(SIG_EOCD, 0);
    eocd.writeUInt16LE(big ? U16_MAX : count, 8);
    eocd.writeUInt16LE(big ? U16_MAX : count, 10);
    eocd.writeUInt32LE(big ? U32_MAX : centralSize, 12);
    eocd.writeUInt32LE(big ? U32_MAX : centralStart, 16);
    await this.write(eocd);
    await new Promise<void>((resolve, reject) => { this.output.end((error?: Error | null) => (error ? reject(error) : resolve())); });
    return { entries: count, bytes: this.offset };
  }
}
