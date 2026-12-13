// Лог-файлы приложений: запись пачками, ротация по размеру, чтение «хвоста».
//
// Запись идёт не на каждый кусок вывода, а раз в 250 мс: консоль Minecraft может выдавать тысячи строк в секунду,
// и запись каждой отдельным вызовом сильно нагружала бы диск. Незавершённая строка (без перевода строки в конце)
// ждёт продолжения, чтобы в файле не было «разорванных» строк.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export type LogStream = 'stdout' | 'stderr' | 'system';

const FLUSH_DELAY_MS = 250;
const HISTORY_BYTES = 256 * 1024;
const HISTORY_EVENTS = 2000;
const LINE = /^\[([^\]]+)\] \[(stdout|stderr|system)\] (.*)$/;

export interface ConsoleEvent { seq: number; stream: LogStream; data: string; time: number }
/** cursor — «докуда прочитано»; reset = true — прежнее содержимое окна надо заменить присланным. */
export interface ConsoleHistory { events: ConsoleEvent[]; cursor: string; reset: boolean }
interface Buffered { events: ConsoleEvent[]; size: number; next: number }

export class LogStore {
  private dir: string;
  private maxBytes: number;
  private queue = new Map<number, string>();
  private partial = new Map<string, string>();
  private sizes = new Map<number, number>();
  private timer: NodeJS.Timeout | null = null;
  private onError: ((error: Error) => void) | undefined;
  private lastErrorAt = 0;
  // История консоли: хранится отдельно от процессов, поэтому не пропадает после остановки, перезапуска и переключения вкладок
  private buffers = new Map<number, Buffered>();
  private generations = new Map<number, number>();
  private epoch = crypto.randomBytes(4).toString('hex');

  /** onError вызывается, если лог записать не удалось (диск переполнен, папку удалили…). Не чаще раза в минуту. */
  constructor(dir: string, maxBytes: number, onError?: (error: Error) => void) {
    this.dir = dir;
    this.maxBytes = maxBytes;
    this.onError = onError;
    fs.mkdirSync(dir, { recursive: true });
  }

  /**
   * Запись лога никогда не должна ронять панель: она выполняется из таймера, а необработанная ошибка в таймере
   * завершила бы процесс. Папка пропала — создаём заново и повторяем один раз; не получилось — сообщаем и идём дальше.
   */
  private append(file: string, text: string): boolean {
    try {
      fs.appendFileSync(file, text, 'utf8');
      return true;
    } catch (error) {
      try {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          fs.mkdirSync(this.dir, { recursive: true });
          fs.appendFileSync(file, text, 'utf8');
          return true;
        }
      } catch (retryError) { error = retryError; }
      const now = Date.now();
      if (this.onError && now - this.lastErrorAt > 60_000) { this.lastErrorAt = now; this.onError(error as Error); }
      return false;
    }
  }

  file(appId: number): string {
    return path.join(this.dir, `app-${appId}.log`);
  }

  write(appId: number, stream: LogStream, text: string, now: Date = new Date()): void {
    const stamp = now.toISOString();
    const buffered = this.buffers.get(appId);
    if (buffered) this.remember(buffered, stream, text, now.getTime());
    // Системное сообщение — граница: дописываем то, что накопилось в stdout/stderr без перевода строки
    if (stream === 'system') {
      for (const other of ['stdout', 'stderr'] as const) {
        const key = `${appId}:${other}`;
        const rest = this.partial.get(key);
        if (rest) { this.partial.set(key, ''); this.enqueue(appId, `[${stamp}] [${other}] ${rest}\n`); }
      }
    }
    const key = `${appId}:${stream}`;
    const parts = ((this.partial.get(key) ?? '') + text).split(/\r?\n/);
    this.partial.set(key, parts.pop() ?? '');
    if (parts.length) this.enqueue(appId, parts.map(line => `[${stamp}] [${stream}] ${line}`).join('\n') + '\n');
  }

  private remember(buffer: Buffered, stream: LogStream, data: string, time: number): void {
    buffer.events.push({ seq: buffer.next++, stream, data, time });
    buffer.size += data.length;
    while (buffer.events.length > 1 && (buffer.size > HISTORY_BYTES || buffer.events.length > HISTORY_EVENTS)) buffer.size -= buffer.events.shift()!.data.length;
  }

  /** При первом обращении история читается из файла журнала — так она переживает и перезапуск самой панели. */
  private load(appId: number): Buffered {
    let buffer = this.buffers.get(appId);
    if (buffer) return buffer;
    const text = this.tail(appId, HISTORY_BYTES); // заодно записывает накопленное на диск
    buffer = { events: [], size: 0, next: 1 };
    let chunk: { stream: LogStream; data: string; time: number; lines: number } | null = null;
    const done = () => { if (chunk) this.remember(buffer!, chunk.stream, chunk.data, chunk.time); chunk = null; };
    for (const line of text.split('\n')) {
      if (!line) continue;
      const match = LINE.exec(line);
      const stream = (match?.[2] ?? chunk?.stream ?? 'stdout') as LogStream;
      if (!chunk || chunk.stream !== stream || chunk.lines >= 20) { done(); chunk = { stream, data: '', time: Date.parse(match?.[1] ?? '') || 0, lines: 0 }; }
      chunk.data += (match ? match[3] : line) + '\n';
      chunk.lines++;
    }
    done();
    for (const stream of ['stdout', 'stderr', 'system'] as const) {
      const rest = this.partial.get(`${appId}:${stream}`);
      if (rest) this.remember(buffer, stream, rest, Date.now());
    }
    this.buffers.set(appId, buffer);
    return buffer;
  }

  /** История консоли целиком или только то, что появилось после cursor. */
  recent(appId: number, cursor?: string): ConsoleHistory {
    const buffer = this.load(appId);
    const prefix = `${this.epoch}.${this.generations.get(appId) ?? 0}.`;
    const after = cursor?.startsWith(prefix) ? Number(cursor.slice(prefix.length)) : NaN;
    const reset = !Number.isInteger(after);
    return { events: reset ? [...buffer.events] : buffer.events.filter(event => event.seq > after), cursor: prefix + (buffer.next - 1), reset };
  }

  private enqueue(appId: number, text: string): void {
    this.queue.set(appId, (this.queue.get(appId) ?? '') + text);
    if (!this.timer) {
      this.timer = setTimeout(() => this.flush(), FLUSH_DELAY_MS);
      this.timer.unref();
    }
  }

  /** Записывает накопленное на диск. Без аргумента — для всех приложений. */
  flush(appId?: number): void {
    if (appId === undefined) {
      if (this.timer) { clearTimeout(this.timer); this.timer = null; }
      for (const id of [...this.queue.keys()]) this.flush(id);
      return;
    }
    const text = this.queue.get(appId);
    if (!text) return;
    this.queue.delete(appId);
    const file = this.file(appId);
    let size = this.sizes.get(appId);
    if (size === undefined) { try { size = fs.statSync(file).size; } catch { size = 0; } }
    if (size > this.maxBytes) {
      // Ротация: текущий файл становится «.1» (предыдущий «.1» заменяется) — журнал не растёт бесконечно
      try { fs.renameSync(file, file + '.1'); } catch { /* файл мог быть удалён — не страшно */ }
      size = 0;
    }
    if (this.append(file, text)) this.sizes.set(appId, size + Buffer.byteLength(text));
  }

  /** Последние maxBytes байт лога без загрузки всего файла в память. */
  tail(appId: number, maxBytes: number): string {
    this.flush(appId);
    const file = this.file(appId);
    if (!fs.existsSync(file)) return '';
    const stats = fs.statSync(file);
    const length = Math.min(stats.size, maxBytes);
    const fd = fs.openSync(file, 'r');
    try {
      const buffer = Buffer.alloc(length);
      fs.readSync(fd, buffer, 0, length, stats.size - length);
      let text = buffer.toString('utf8');
      if (stats.size > length) { const newline = text.indexOf('\n'); text = newline >= 0 ? text.slice(newline + 1) : text; } // первая строка обрезана — убираем
      return text;
    } finally {
      fs.closeSync(fd);
    }
  }

  clear(appId: number): void {
    for (const stream of ['stdout', 'stderr', 'system']) this.partial.delete(`${appId}:${stream}`);
    this.queue.delete(appId);
    this.sizes.delete(appId);
    this.buffers.delete(appId);
    this.generations.set(appId, (this.generations.get(appId) ?? 0) + 1);
    for (const file of [this.file(appId), this.file(appId) + '.1']) fs.rmSync(file, { force: true, maxRetries: 5, retryDelay: 50 });
  }

  close(): void {
    this.flush();
  }
}
