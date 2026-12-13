// Фоновые задачи с прогрессом и отменой (резервные копии, а в дальнейшем и другие длинные операции).
//
// Зачем: операция на сотни гигабайт не должна зависеть от одного долгого HTTP-запроса (прокси и браузеры обрывают их, а повтор
// начинал бы всё сначала). Запрос только ставит задачу и сразу возвращает её номер; ход работы виден по опросу, отмена — отдельным запросом.
// Задачи видит и отменяет только создатель: чужая задача выглядит как несуществующая.

import crypto from 'node:crypto';
import { UserError } from './errors.ts';

export interface JobSnapshot {
  id: string;
  kind: string;
  name: string;
  status: 'running' | 'done' | 'error' | 'cancelled';
  phase: string;
  bytes: number;
  files: number;
  message: string;
  result: unknown;
  startedAt: number;
  finishedAt: number | null;
}

export interface JobControl {
  signal: AbortSignal;
  setPhase(phase: string): void;
  setBytes(bytes: number): void;
  setFiles(files: number): void;
}

interface Entry { snapshot: JobSnapshot; owner: number; abort: AbortController }

export class BackgroundJobs {
  private entries = new Map<string, Entry>();
  private keepFinishedMs: number;
  private maxRunning: number;

  constructor(options: { keepFinishedMs?: number; maxRunning?: number } = {}) {
    this.keepFinishedMs = options.keepFinishedMs ?? 30 * 60_000;
    this.maxRunning = options.maxRunning ?? 4;
  }

  /** work возвращает { message?, result? }; исключение превращается в статус «ошибка», отмена — в «отменено». */
  start(owner: number, kind: string, name: string, work: (control: JobControl) => Promise<{ message?: string; result?: unknown } | void>): string {
    if ([...this.entries.values()].filter(entry => entry.snapshot.status === 'running').length >= this.maxRunning) {
      throw new UserError('Уже выполняется несколько долгих операций — дождитесь завершения', 429, 'too_many_jobs');
    }
    const entry: Entry = {
      owner, abort: new AbortController(),
      snapshot: { id: crypto.randomBytes(8).toString('hex'), kind, name, status: 'running', phase: 'start', bytes: 0, files: 0, message: '', result: null, startedAt: Date.now(), finishedAt: null },
    };
    this.entries.set(entry.snapshot.id, entry);
    const control: JobControl = {
      signal: entry.abort.signal,
      setPhase: phase => { entry.snapshot.phase = phase; },
      setBytes: bytes => { entry.snapshot.bytes = bytes; },
      setFiles: files => { entry.snapshot.files = files; },
    };
    void work(control).then(outcome => {
      entry.snapshot.message = outcome?.message ?? '';
      entry.snapshot.result = outcome?.result ?? null;
      entry.snapshot.status = 'done';
    }, error => {
      const cancelled = entry.abort.signal.aborted;
      entry.snapshot.message = cancelled ? 'Отменено' : error instanceof UserError ? error.message : `Ошибка: ${(error as Error).message}`;
      entry.snapshot.status = cancelled ? 'cancelled' : 'error';
    }).finally(() => {
      entry.snapshot.finishedAt = Date.now();
      entry.snapshot.phase = entry.snapshot.status;
      setTimeout(() => this.entries.delete(entry.snapshot.id), this.keepFinishedMs).unref();
    });
    return entry.snapshot.id;
  }

  private find(owner: number, id: unknown): Entry {
    const entry = typeof id === 'string' ? this.entries.get(id) : undefined;
    if (!entry || entry.owner !== owner) throw new UserError('Операция не найдена', 404, 'not_found');
    return entry;
  }

  get(owner: number, id: unknown): JobSnapshot { return { ...this.find(owner, id).snapshot }; }
  list(owner: number): JobSnapshot[] { return [...this.entries.values()].filter(e => e.owner === owner).map(e => ({ ...e.snapshot })); }
  cancel(owner: number, id: unknown): void { this.find(owner, id).abort.abort(); }
  cancelAll(): void { for (const entry of this.entries.values()) if (entry.snapshot.status === 'running') entry.abort.abort(); }
}
