// Чтение архивов TAR (и сжатых вариантов) — без внешних программ.
//
// Поддержаны форматы ustar, GNU (длинные имена «L»/«K», размеры в двоичном виде) и pax (расширенные заголовки «x»/«g»:
// длинные имена, имена в Юникоде, размеры свыше 8 ГБ). Читается потоком: архив любого размера не загружается в память целиком.
// Парсер ничего не пишет на диск — это делает tar-extract.ts по тем же правилам безопасности, что и для ZIP.
// Любое несоответствие формату (неверная контрольная сумма, обрыв, слишком длинное имя) — ZipError с понятным текстом.

import { ZipError } from './zip-reader.ts';

export interface TarEntry {
  name: string;
  size: number;
  kind: 'file' | 'dir' | 'symlink' | 'hardlink' | 'other';
  mode: number;
  mtime: Date;
  linkName: string;
}

const BLOCK = 512;
const MAX_NAME = 4096;
const MAX_EXTENDED_HEADER = 1024 * 1024;

const cString = (buffer: Buffer): string => {
  const end = buffer.indexOf(0);
  return buffer.subarray(0, end < 0 ? buffer.length : end).toString('utf8');
};

/** Число в заголовке: восьмеричная строка или (для огромных значений) двоичное big-endian со старшим битом. */
export function parseTarNumber(field: Buffer): number {
  if (field[0] & 0x80) {
    let value = BigInt(field[0] & 0x7f);
    for (let index = 1; index < field.length; index++) value = (value << 8n) | BigInt(field[index]);
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new ZipError('Недопустимый размер в архиве (слишком большое число)');
    return Number(value);
  }
  const text = field.toString('latin1').replace(/\0.*$/s, '').trim();
  if (text === '') return 0;
  if (!/^[0-7]+$/.test(text)) throw new ZipError('Повреждённый заголовок архива (число не в восьмеричной записи)');
  return parseInt(text, 8);
}

function parsePax(data: Buffer): Record<string, string> {
  const result: Record<string, string> = {};
  let position = 0;
  while (position < data.length) {
    const space = data.indexOf(0x20, position);
    if (space < 0) break;
    const length = Number(data.subarray(position, space).toString('latin1'));
    if (!Number.isInteger(length) || length <= space - position + 1 || position + length > data.length) throw new ZipError('Повреждённый расширенный заголовок архива');
    const record = data.subarray(space + 1, position + length - 1).toString('utf8'); // без завершающего «\n»
    const equals = record.indexOf('=');
    if (equals > 0) result[record.slice(0, equals)] = record.slice(equals + 1);
    position += length;
  }
  return result;
}

export class TarParser {
  private iterator: AsyncIterator<Buffer | string>;
  private buffer: Buffer = Buffer.alloc(0);
  private ended = false;
  private remaining = 0;
  private padding = 0;
  private globalPax: Record<string, string> = {};

  constructor(source: AsyncIterable<Buffer | string>) { this.iterator = source[Symbol.asyncIterator](); }

  private async fill(count: number): Promise<boolean> {
    const parts: Buffer[] = [];
    let have = this.buffer.length;
    while (have < count && !this.ended) {
      const { value, done } = await this.iterator.next();
      if (done) { this.ended = true; break; }
      const chunk = typeof value === 'string' ? Buffer.from(value) : value;
      parts.push(chunk);
      have += chunk.length;
    }
    if (parts.length) this.buffer = Buffer.concat([this.buffer, ...parts]);
    return this.buffer.length >= count;
  }

  private async take(count: number): Promise<Buffer> {
    if (!(await this.fill(count))) throw new ZipError('Архив обрезан или повреждён (неожиданный конец файла)');
    const out = this.buffer.subarray(0, count);
    this.buffer = this.buffer.subarray(count);
    return out;
  }

  private async readSmall(size: number): Promise<Buffer> {
    if (size > MAX_EXTENDED_HEADER) throw new ZipError('Недопустимо большой служебный заголовок в архиве');
    const data = Buffer.from(await this.take(size));
    const pad = (BLOCK - (size % BLOCK)) % BLOCK;
    if (pad) await this.take(pad);
    return data;
  }

  /** Следующая запись или null в конце архива. Данные предыдущей записи, если их не прочитали, пропускаются. */
  async next(): Promise<TarEntry | null> {
    await this.skipData();
    let longName: string | undefined;
    let longLink: string | undefined;
    let pax: Record<string, string> = {};
    for (;;) {
      if (!(await this.fill(BLOCK))) {
        if (this.buffer.length === 0) return null; // архив без завершающих нулевых блоков — допустимо
        throw new ZipError('Архив обрезан или повреждён (неполный заголовок)');
      }
      const header = await this.take(BLOCK);
      if (header.every(byte => byte === 0)) return null;

      let sum = 0;
      for (let index = 0; index < BLOCK; index++) sum += index >= 148 && index < 156 ? 0x20 : header[index];
      if (sum !== parseTarNumber(header.subarray(148, 156))) throw new ZipError('Это не TAR-архив или он повреждён (неверная контрольная сумма заголовка)');

      const typeflag = header[156] === 0 ? '0' : String.fromCharCode(header[156]);
      let size = parseTarNumber(header.subarray(124, 136));

      if (typeflag === 'x' || typeflag === 'g') {
        const fields = parsePax(await this.readSmall(size));
        if (typeflag === 'g') Object.assign(this.globalPax, fields); else pax = { ...pax, ...fields };
        continue;
      }
      if (typeflag === 'L' || typeflag === 'K') {
        const text = cString(await this.readSmall(size));
        if (typeflag === 'L') longName = text; else longLink = text;
        continue;
      }

      const merged = { ...this.globalPax, ...pax };
      let name = merged.path ?? longName;
      if (name === undefined) {
        name = cString(header.subarray(0, 100));
        const isPosix = header.subarray(257, 262).toString('latin1') === 'ustar' && header[262] === 0;
        const prefix = isPosix ? cString(header.subarray(345, 500)) : '';
        if (prefix) name = `${prefix}/${name}`;
      }
      if (merged.size !== undefined) { size = Number(merged.size); if (!Number.isSafeInteger(size) || size < 0) throw new ZipError('Недопустимый размер в расширенном заголовке архива'); }
      if (name.length > MAX_NAME) throw new ZipError('Слишком длинное имя файла в архиве');

      let kind: TarEntry['kind'];
      if (typeflag === '0' || typeflag === '7') kind = name.endsWith('/') ? 'dir' : 'file';
      else if (typeflag === '5') kind = 'dir';
      else if (typeflag === '2') kind = 'symlink';
      else if (typeflag === '1') kind = 'hardlink';
      else kind = 'other'; // устройства, каналы и прочее
      // У ссылок и папок данных нет; у остальных (включая неизвестные типы) данные идут следом и их надо пропустить
      const dataSize = kind === 'dir' || kind === 'symlink' || kind === 'hardlink' ? 0 : size;
      this.remaining = dataSize;
      this.padding = (BLOCK - (dataSize % BLOCK)) % BLOCK;
      const mtimeSeconds = merged.mtime !== undefined ? Number(merged.mtime) : parseTarNumber(header.subarray(136, 148));
      return {
        name, size: dataSize, kind, mode: parseTarNumber(header.subarray(100, 108)) & 0o7777,
        mtime: new Date((Number.isFinite(mtimeSeconds) ? mtimeSeconds : 0) * 1000), linkName: merged.linkpath ?? longLink ?? cString(header.subarray(157, 257)),
      };
    }
  }

  /** Передаёт содержимое текущей записи по частям. Вызывающий код ждёт обработки каждой части — память не растёт. */
  async readData(consume: (chunk: Buffer) => Promise<void> | void): Promise<void> {
    while (this.remaining > 0) {
      if (!(await this.fill(1))) throw new ZipError('Архив обрезан или повреждён (неожиданный конец данных файла)');
      const length = Math.min(this.remaining, this.buffer.length);
      const chunk = this.buffer.subarray(0, length);
      this.buffer = this.buffer.subarray(length);
      this.remaining -= length;
      await consume(chunk);
    }
    await this.skipData();
  }

  async skipData(): Promise<void> {
    while (this.remaining > 0) {
      if (!(await this.fill(1))) throw new ZipError('Архив обрезан или повреждён (неожиданный конец данных файла)');
      const length = Math.min(this.remaining, this.buffer.length);
      this.buffer = this.buffer.subarray(length);
      this.remaining -= length;
    }
    if (this.padding > 0) { await this.take(this.padding); this.padding = 0; }
  }
}
