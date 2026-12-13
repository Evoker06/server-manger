// Чтение ZIP-архивов: оглавление (в том числе Zip64) и потоковое чтение отдельных записей с проверкой.
//
// Безопасность — главное требование, потому что архивы приходят «снаружи» (скачанные игровые сборки, чужие резервные копии):
//  - содержимое записи читается потоком и ПРОВЕРЯЕТСЯ: CRC32 и размер. Заявленный в архиве размер — только обещание, а настоящий
//    поток считается байт за байтом: если распаковка превысила обещанное, чтение прерывается («архивная бомба» не успевает вырасти);
//  - имена записей проходят sanitizeEntryName: абсолютные пути, «..», буквы дисков и нулевые байты отвергаются;
//  - зашифрованные записи и неизвестные методы сжатия не поддерживаются и отвергаются явно;
//  - ссылки внутри архива распознаются (isSymlink), чтобы вызывающий код мог их НЕ создавать.

import fs from 'node:fs';
import { once } from 'node:events';
import { PassThrough, Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import zlib from 'node:zlib';

export class ZipError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ZipError';
  }
}

export interface ZipEntry {
  name: string;
  isDirectory: boolean;
  isSymlink: boolean;
  method: number;
  encrypted: boolean;
  compressedSize: number;
  size: number;
  crc: number;
  offset: number;
  /** Права Unix (например, 0o755), если архив создан в Unix-подобной системе. */
  mode: number | null;
  mtime: Date;
}

export interface DirectoryLimits {
  maxEntries?: number;
  maxDirectoryBytes?: number;
}

const SIG_CENTRAL = 0x02014b50;
const SIG_LOCAL = 0x04034b50;
const SIG_EOCD = 0x06054b50;
const SIG_EOCD64 = 0x06064b50;
const SIG_LOCATOR64 = 0x07064b50;
const U32_MAX = 0xffffffff;
const U16_MAX = 0xffff;

async function readAt(handle: fs.promises.FileHandle, position: number, length: number): Promise<Buffer> {
  const buffer = Buffer.alloc(length);
  let done = 0;
  while (done < length) {
    const { bytesRead } = await handle.read(buffer, done, length - done, position + done);
    if (bytesRead === 0) throw new ZipError('Архив обрезан или повреждён (неожиданный конец файла)');
    done += bytesRead;
  }
  return buffer;
}

function safeNumber(value: bigint, what: string): number {
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new ZipError(`Архив повреждён: недопустимое значение (${what})`);
  return Number(value);
}

function decodeName(raw: Buffer, utf8Flag: boolean): string {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(raw); } catch { /* не UTF-8 */ }
  if (utf8Flag) throw new ZipError('Архив повреждён: некорректное имя файла');
  // Старые архивы Windows (Проводник, WinRAR без UTF-8) хранят русские имена в кодировке консоли — CP866
  try { return new TextDecoder('ibm866').decode(raw); } catch { return raw.toString('latin1'); }
}

function dosToDate(date: number, time: number): Date {
  return new Date(1980 + (date >> 9), Math.max(0, ((date >> 5) & 15) - 1), Math.max(1, date & 31), time >> 11, (time >> 5) & 63, (time & 31) * 2);
}

export async function readZipDirectory(file: string, limits: DirectoryLimits = {}): Promise<ZipEntry[]> {
  const maxEntries = limits.maxEntries ?? 1_000_000;
  const maxDirectoryBytes = limits.maxDirectoryBytes ?? 1024 * 1024 * 1024;
  const handle = await fs.promises.open(file, 'r');
  try {
    const fileSize = (await handle.stat()).size;
    if (fileSize < 22) throw new ZipError('Это не ZIP-архив (файл слишком короткий)');

    // Конец оглавления ищем с хвоста: после него может идти комментарий длиной до 65535 байт
    const tailLength = Math.min(fileSize, 22 + U16_MAX);
    const tail = await readAt(handle, fileSize - tailLength, tailLength);
    let eocd = -1;
    for (let i = tail.length - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === SIG_EOCD && i + 22 + tail.readUInt16LE(i + 20) === tail.length) { eocd = i; break; }
    }
    if (eocd < 0) throw new ZipError('Это не ZIP-архив или он повреждён (не найден конец оглавления)');

    let count = tail.readUInt16LE(eocd + 10);
    let directorySize = tail.readUInt32LE(eocd + 12);
    let directoryOffset = tail.readUInt32LE(eocd + 16);
    if (count === U16_MAX || directorySize === U32_MAX || directoryOffset === U32_MAX) {
      const locatorAt = eocd - 20;
      if (locatorAt < 0 || tail.readUInt32LE(locatorAt) !== SIG_LOCATOR64) throw new ZipError('Архив повреждён: нет записи Zip64');
      const recordOffset = safeNumber(tail.readBigUInt64LE(locatorAt + 8), 'Zip64');
      const record = await readAt(handle, recordOffset, 56);
      if (record.readUInt32LE(0) !== SIG_EOCD64) throw new ZipError('Архив повреждён: неверная запись Zip64');
      count = safeNumber(record.readBigUInt64LE(32), 'число записей');
      directorySize = safeNumber(record.readBigUInt64LE(40), 'размер оглавления');
      directoryOffset = safeNumber(record.readBigUInt64LE(48), 'смещение оглавления');
    }
    if (count > maxEntries) throw new ZipError(`В архиве слишком много файлов (${count}, предел ${maxEntries})`);
    if (directorySize > maxDirectoryBytes || directoryOffset + directorySize > fileSize) throw new ZipError('Архив повреждён: оглавление выходит за пределы файла');

    const central = await readAt(handle, directoryOffset, directorySize);
    const entries: ZipEntry[] = [];
    let position = 0;
    for (let index = 0; index < count; index++) {
      if (position + 46 > central.length || central.readUInt32LE(position) !== SIG_CENTRAL) throw new ZipError('Архив повреждён: ошибка в оглавлении');
      const madeBy = central.readUInt16LE(position + 4);
      const flags = central.readUInt16LE(position + 8);
      const method = central.readUInt16LE(position + 10);
      const time = central.readUInt16LE(position + 12);
      const date = central.readUInt16LE(position + 14);
      const crc = central.readUInt32LE(position + 16);
      let compressedSize = central.readUInt32LE(position + 20);
      let size = central.readUInt32LE(position + 24);
      const nameLength = central.readUInt16LE(position + 28);
      const extraLength = central.readUInt16LE(position + 30);
      const commentLength = central.readUInt16LE(position + 32);
      const externalAttrs = central.readUInt32LE(position + 38);
      let offset = central.readUInt32LE(position + 42);
      const next = position + 46 + nameLength + extraLength + commentLength;
      if (next > central.length) throw new ZipError('Архив повреждён: запись выходит за оглавление');

      // Блок Zip64 содержит только те поля, которые в основной записи равны 0xFFFFFFFF, строго в порядке: размер, сжатый размер, смещение
      let extraAt = position + 46 + nameLength;
      const extraEnd = extraAt + extraLength;
      while (extraAt + 4 <= extraEnd) {
        const id = central.readUInt16LE(extraAt);
        const length = central.readUInt16LE(extraAt + 2);
        if (id === 1) {
          let cursor = extraAt + 4;
          const take = () => { const v = safeNumber(central.readBigUInt64LE(cursor), 'Zip64'); cursor += 8; return v; };
          if (size === U32_MAX) size = take();
          if (compressedSize === U32_MAX) compressedSize = take();
          if (offset === U32_MAX) offset = take();
        }
        extraAt += 4 + length;
      }

      const name = decodeName(central.subarray(position + 46, position + 46 + nameLength), (flags & 0x0800) !== 0);
      const fromUnix = (madeBy >> 8) === 3;
      const unixMode = fromUnix ? (externalAttrs >>> 16) : 0;
      entries.push({
        name, isDirectory: name.endsWith('/'), isSymlink: fromUnix && (unixMode & 0o170000) === 0o120000,
        method, encrypted: (flags & 1) !== 0, compressedSize, size, crc, offset, mode: fromUnix && unixMode ? unixMode & 0o7777 : null, mtime: dosToDate(date, time),
      });
      position = next;
    }
    return entries;
  } finally {
    await handle.close();
  }
}

/**
 * Читает запись потоком с проверкой CRC32 и размера. Ошибка проверки приходит как ошибка потока (ZipError).
 * limitBytes — дополнительный потолок для этой записи (оставшийся «бюджет» распаковки).
 */
export function openZipEntry(file: string, entry: ZipEntry, limitBytes: number = Number.MAX_SAFE_INTEGER): Readable {
  const out = new PassThrough();
  const stop = new AbortController();
  out.once('close', () => stop.abort()); // потребитель закрыл поток раньше времени — прекращаем чтение файла
  void (async () => {
    if (entry.encrypted) throw new ZipError(`Запись «${entry.name}» зашифрована — такие архивы не поддерживаются`);
    if (entry.method !== 0 && entry.method !== 8) throw new ZipError(`Запись «${entry.name}» использует неподдерживаемый метод сжатия (${entry.method})`);
    if (entry.method === 0 && entry.compressedSize !== entry.size) throw new ZipError(`Запись «${entry.name}» повреждена: размеры не совпадают`);
    if (entry.size > limitBytes) throw new ZipError(`Запись «${entry.name}» больше допустимого размера распаковки`);

    const handle = await fs.promises.open(file, 'r');
    try {
      const fileSize = (await handle.stat()).size;
      const header = await readAt(handle, entry.offset, 30);
      if (header.readUInt32LE(0) !== SIG_LOCAL) throw new ZipError(`Запись «${entry.name}» повреждена: неверный заголовок`);
      // Длины имени и дополнительных данных берём из ЛОКАЛЬНОГО заголовка: они могут отличаться от записанных в оглавлении
      const start = entry.offset + 30 + header.readUInt16LE(26) + header.readUInt16LE(28);
      if (start + entry.compressedSize > fileSize) throw new ZipError(`Запись «${entry.name}» повреждена: данные выходят за пределы файла`);

      let size = 0;
      let crc = 0;
      const verifier = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          size += chunk.length;
          // Сравнение с ОБЕЩАННЫМ размером на лету: распаковка, которая вырастает сверх обещанного, обрывается сразу
          if (size > entry.size || size > limitBytes) return callback(new ZipError(`Запись «${entry.name}» распаковывается в больший объём, чем заявлено`));
          crc = zlib.crc32(chunk, crc);
          callback(null, chunk);
        },
        flush(callback) {
          if (size !== entry.size) return callback(new ZipError(`Запись «${entry.name}» повреждена: размер не совпадает`));
          if ((crc >>> 0) !== entry.crc) return callback(new ZipError(`Запись «${entry.name}» повреждена: контрольная сумма не совпадает`));
          callback();
        },
      });
      // Последняя ступень сама пишет в выходной поток с ожиданием «drain»: так ошибки всех ступеней доходят до catch ниже
      // (если бы выходной поток входил в pipeline, он уничтожался бы исходной ошибкой zlib, а не нашей понятной)
      const sink = async (source: AsyncIterable<Buffer>) => {
        for await (const chunk of source) if (!out.write(chunk)) await once(out, 'drain', { signal: stop.signal });
      };
      const raw = entry.compressedSize === 0 ? Readable.from([]) : handle.createReadStream({ start, end: start + entry.compressedSize - 1, autoClose: false });
      const stages: any[] = entry.method === 8 && entry.compressedSize > 0 ? [raw, zlib.createInflateRaw(), verifier, sink] : [raw, verifier, sink];
      await (pipeline as (...args: unknown[]) => Promise<void>)(stages, { signal: stop.signal });
      out.end();
    } finally {
      await handle.close().catch(() => {});
    }
  })().catch(error => {
    if (out.destroyed) return; // потребитель ушёл сам — это не ошибка
    // Любую ошибку (в том числе «битый поток deflate») превращаем в понятную ошибку архива
    out.destroy(error instanceof ZipError ? error : new ZipError(`Запись «${entry.name}» повреждена: ${(error as Error).message}`));
  });
  return out;
}

/**
 * Безопасное имя записи для распаковки: только относительный путь без «..». Возвращает путь с «/» без начального и конечного.
 * Бросает ZipError для абсолютных путей, выхода вверх, букв дисков и нулевых байтов.
 */
export function sanitizeEntryName(name: string): string {
  if (name.includes('\0')) throw new ZipError('Недопустимое имя в архиве (нулевой байт)');
  const unified = name.replace(/\\/g, '/');
  if (unified.startsWith('/') || /^[A-Za-z]:/.test(unified)) throw new ZipError(`Недопустимое имя в архиве (абсолютный путь): ${name}`);
  const parts = unified.split('/').filter(part => part !== '' && part !== '.');
  if (parts.includes('..')) throw new ZipError(`Недопустимое имя в архиве (выход за пределы папки): ${name}`);
  if (parts.length === 0) throw new ZipError('Пустое имя в архиве');
  return parts.join('/');
}
