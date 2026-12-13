// Журнал самой панели: файл с ротацией по размеру + вывод в консоль.
//
// panel.log → при достижении предела переименовывается в panel.log.1, прежний .1 становится .2 и так далее; лишние удаляются.
// Запись синхронная и по строке: журнал нужен именно тогда, когда процесс падает, и буфер, не успевший сброситься, был бы бесполезен.
// Ошибка записи журнала (диск переполнен) не должна ронять панель — она молча заменяется выводом в консоль.

import fs from 'node:fs';
import path from 'node:path';
import type { Logger } from '../http/http-utils.ts';

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 } as const;
export type LogLevel = keyof typeof LEVELS;

export interface PanelLoggerOptions {
  dir: string;
  level: LogLevel;
  maxFileBytes: number;
  keepFiles: number;
  /** Дублировать в консоль (по умолчанию да). */
  console?: Pick<Console, 'log' | 'warn' | 'error'> | null;
  level_?: never;
}

function formatMeta(meta: unknown): string {
  if (meta === undefined || meta === null || meta === '') return '';
  if (meta instanceof Error) return ' ' + (meta.stack ?? meta.message);
  try { return ' ' + (typeof meta === 'string' ? meta : JSON.stringify(meta)); } catch { return ' [не удалось записать подробности]'; }
}

export function createPanelLogger(options: PanelLoggerOptions): Logger & { file: string } {
  const file = path.join(options.dir, 'panel.log');
  fs.mkdirSync(options.dir, { recursive: true });
  const sink = options.console === undefined ? console : options.console;
  const threshold = LEVELS[options.level];

  const rotate = () => {
    for (let index = options.keepFiles - 1; index >= 1; index--) {
      const from = index === 1 ? file : `${file}.${index - 1}`;
      if (fs.existsSync(from)) fs.renameSync(from, `${file}.${index}`);
    }
    // keepFiles = 1 → хранится только текущий файл: после переполнения он просто очищается
    if (options.keepFiles === 1) fs.truncateSync(file, 0);
    for (const name of fs.readdirSync(options.dir)) {
      const match = /^panel\.log\.(\d+)$/.exec(name);
      if (match && Number(match[1]) >= options.keepFiles) fs.rmSync(path.join(options.dir, name), { force: true });
    }
  };

  const write = (level: LogLevel, message: string, meta?: unknown) => {
    if (LEVELS[level] < threshold) return;
    const line = `${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} ${message}${formatMeta(meta)}\n`;
    try {
      let size = 0;
      try { size = fs.statSync(file).size; } catch { /* файла ещё нет */ }
      if (size + line.length > options.maxFileBytes && size > 0) rotate();
      fs.appendFileSync(file, line, { mode: 0o600 });
    } catch (error) {
      sink?.error(`[журнал] не удалось записать в файл: ${(error as Error).message}`);
    }
    if (sink) (level === 'error' ? sink.error : level === 'warn' ? sink.warn : sink.log)(`[${level}] ${message}`, meta instanceof Error ? meta.message : meta ?? '');
  };

  return {
    file,
    info: (message, meta) => write('info', message, meta),
    warn: (message, meta) => write('warn', message, meta),
    error: (message, error) => write('error', message, error),
  };
}
