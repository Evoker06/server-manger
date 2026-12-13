// Копирование и перемещение файлов и папок (в том числе между дисками) в фоне, с прогрессом и отменой.
//
// Надёжность (каждое правило — ответ на риск потери данных):
//  - файл копируется во ВРЕМЕННЫЙ файл рядом с целью и только после полной записи переименовывается: старая копия не портится;
//  - при перемещении оригинал удаляется ТОЛЬКО после проверки, что размер каждой копии совпал с исходным;
//  - при ошибке или отмене недокопированное удаляется, оригиналы не трогаются;
//  - перед началом проверяется свободное место на диске назначения;
//  - символьные ссылки и особые файлы не копируются (иначе через ссылку можно «вытащить» посторонние файлы), а если они были,
//    при перемещении оригинал НЕ удаляется;
//  - работающие приложения блокируют перемещение их папок; пути остальных приложений обновляются автоматически.
// Задачи видит и отменяет только тот, кто их создал (в 1.x их мог смотреть любой пользователь с доступом к файлам).

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Db } from '../db/database.ts';
import { UserError } from '../common/errors.ts';
import { assertValidName } from './file-manager.ts';
import { comparable, describeFsError, isInside, type PathGuard, type Scope, type UserLike } from './path-guard.ts';
import { findAffectedApps, relocatePaths, type AppRef } from './app-impact.ts';

type Actor = UserLike & { id: number; username: string };
type Mode = 'copy' | 'move';

export interface TransferRequest {
  mode: Mode;
  src: { scope?: Scope; paths: string[] };
  dst: { scope?: Scope; path?: string };
  overwrite?: boolean;
  /** Подтверждённые приложения, которые перестанут запускаться после перемещения (файл запуска, среда выполнения). */
  acknowledgedAppIds?: number[];
}

export interface TransferJob {
  id: string;
  userId: number;
  mode: Mode;
  name: string;
  status: 'running' | 'done' | 'error' | 'cancelled';
  phase: 'scan' | 'copy' | 'verify' | 'cleanup' | 'done';
  total: number;
  done: number;
  files: number;
  moved: number;
  skippedCount: number;
  skipped: string[];
  message: string;
  startedAt: number;
  finishedAt: number | null;
}

interface PlanItem { from: string; to: string; name: string; isDirectory: boolean; createdNew: boolean }
interface Internal { job: TransferJob; abort: AbortController; scanned: number; tempCounter: number }

export interface TransferDeps {
  db: Db;
  pathGuard: PathGuard;
  isAppRunning: (appId: number) => boolean;
  audit: (username: string, action: string, details: string, ip?: string) => void;
  minFreeBytes: number;
  maxRunning?: number;
  keepFinishedMs?: number;
  platform?: string;
  /** Подмены для тестов: свободное место, переименование (имитация другого диска), копирование одного файла. */
  freeSpace?: (dir: string) => Promise<number>;
  rename?: (from: string, to: string) => Promise<void>;
  copyFileImpl?: (from: string, to: string, stats: fs.Stats, signal: AbortSignal, onBytes: (n: number) => void) => Promise<void>;
}

const COPY_BUFFER_BYTES = 4 * 1024 * 1024;
const YIELD_EVERY = 300;
const MAX_ITEMS = 1000;
const yieldToEventLoop = () => new Promise<void>(resolve => setImmediate(resolve));
const formatBytes = (n: number) => (n < 1048576 ? (n / 1024).toFixed(0) + ' КБ' : n < 1073741824 ? (n / 1048576).toFixed(1) + ' МБ' : (n / 1073741824).toFixed(2) + ' ГБ');

export class TransferService {
  private deps: TransferDeps;
  private platform: string;
  private jobs = new Map<string, Internal>();

  constructor(deps: TransferDeps) {
    this.deps = deps;
    this.platform = deps.platform ?? process.platform;
  }

  private apps(): AppRef[] {
    const rows = this.deps.db.prepare('SELECT id, name, working_dir, runtime_path, command FROM apps').all() as unknown as AppRef[];
    return rows.map(row => ({ ...row, running: this.deps.isAppRunning(row.id) }));
  }

  /** Проверяет один элемент ДО начала работы. */
  private async plan(user: Actor, mode: Mode, srcScope: Scope | undefined, relative: string, destRoot: string, destDir: string, forcedName: string | undefined, overwrite: boolean): Promise<PlanItem> {
    const { pathGuard } = this.deps;
    const sourceRoot = path.resolve(pathGuard.resolveRoot(srcScope, user));
    const from = pathGuard.resolveInside(sourceRoot, relative);
    if (from === sourceRoot) throw new UserError('Нельзя копировать или перемещать корневую папку', 400, 'invalid_request');
    let sourceStats: fs.Stats;
    try { sourceStats = await fs.promises.lstat(from); } catch { throw new UserError(`Источник не найден: ${relative}`, 404, 'not_found'); }
    const name = assertValidName(forcedName ?? path.basename(from), this.platform);
    const to = pathGuard.resolveInside(destRoot, path.relative(destRoot, path.join(destDir, name)));
    const isDirectory = sourceStats.isDirectory();
    if (comparable(from, this.platform) === comparable(to, this.platform)) throw new UserError(`Источник и назначение совпадают: ${name}`, 400, 'same_path');
    if (isDirectory && isInside(from, to, this.platform)) throw new UserError(`Нельзя поместить папку внутрь самой себя: ${name}`, 400, 'into_itself');
    if (mode === 'move' && pathGuard.isPanelAncestor(from)) throw new UserError('Нельзя перемещать папку самой панели', 403, 'forbidden');

    let existing: fs.Stats | null = null;
    try { existing = await fs.promises.lstat(to); } catch { /* свободно */ }
    if (existing && (!overwrite || isDirectory || existing.isDirectory())) {
      throw new UserError(`В папке назначения уже есть «${name}»${isDirectory ? '' : ' (файл можно заменить, включив перезапись)'}`, 409, 'exists');
    }
    return { from, to, name, isDirectory, createdNew: !existing };
  }

  async start(user: Actor, request: TransferRequest, ip?: string): Promise<{ job: string }> {
    const { pathGuard } = this.deps;
    const mode: Mode = request.mode === 'move' ? 'move' : 'copy';
    const relatives = request.src.paths;
    if (!Array.isArray(relatives) || relatives.length === 0 || relatives.length > MAX_ITEMS) throw new UserError(`Выберите от 1 до ${MAX_ITEMS} элементов`, 400, 'invalid_request');

    const destRoot = path.resolve(pathGuard.resolveRoot(request.dst.scope, user));
    const destDir = pathGuard.resolveInside(destRoot, request.dst.path ?? '');
    let destStats: fs.Stats;
    try { destStats = await fs.promises.stat(destDir); } catch { throw new UserError('Папка назначения не найдена', 404, 'not_found'); }
    if (!destStats.isDirectory()) throw new UserError('Назначение — не папка', 400, 'not_a_directory');

    const items: PlanItem[] = [];
    for (const relative of relatives) items.push(await this.plan(user, mode, request.src.scope, String(relative), destRoot, destDir, undefined, !!request.overwrite));
    if (new Set(items.map(item => comparable(item.to, this.platform))).size !== items.length) throw new UserError('Среди выбранных элементов есть одинаковые имена', 400, 'duplicate_names');

    // Приложения (только для перемещения: копия ничего не ломает)
    if (mode === 'move') {
      const impacts = findAffectedApps(this.apps(), items.map(item => item.from), { platform: this.platform });
      const running = impacts.filter(impact => impact.running);
      if (running.length) throw new UserError(`Сначала остановите приложения: ${[...new Set(running.map(i => `«${i.appName}»`))].join(', ')}`, 409, 'apps_running', { apps: impacts });
      const acknowledged = new Set(request.acknowledgedAppIds ?? []);
      const breaking = impacts.filter(impact => impact.kind !== 'working_dir' && !acknowledged.has(impact.appId));
      if (breaking.length) throw new UserError('Перемещение сломает запуск приложений. Подтвердите, чтобы продолжить.', 409, 'apps_use_directory', { apps: breaking });
    }

    const running = [...this.jobs.values()].filter(entry => entry.job.status === 'running').length;
    if (running >= (this.deps.maxRunning ?? 3)) throw new UserError('Уже выполняется несколько операций — дождитесь завершения', 429, 'too_many_jobs');

    const job: TransferJob = {
      id: crypto.randomBytes(8).toString('hex'), userId: user.id, mode, name: items.length === 1 ? items[0].name : `${items.length} элем.`,
      status: 'running', phase: 'scan', total: 0, done: 0, files: 0, moved: 0, skippedCount: 0, skipped: [], message: '', startedAt: Date.now(), finishedAt: null,
    };
    const entry: Internal = { job, abort: new AbortController(), scanned: 0, tempCounter: 0 };
    this.jobs.set(job.id, entry);
    void this.run(entry, items, destDir, mode);
    this.deps.audit(user.username, mode === 'move' ? 'file_move' : 'file_copy', `${relatives.slice(0, 3).join(', ')}${relatives.length > 3 ? '…' : ''} → ${request.dst.path || '/'}`, ip);
    return { job: job.id };
  }

  get(user: Actor, id: unknown): TransferJob {
    const entry = typeof id === 'string' ? this.jobs.get(id) : undefined;
    if (!entry || entry.job.userId !== user.id) throw new UserError('Операция не найдена', 404, 'not_found'); // чужая выглядит как несуществующая
    return { ...entry.job, skipped: [...entry.job.skipped] };
  }

  list(user: Actor): TransferJob[] {
    return [...this.jobs.values()].filter(entry => entry.job.userId === user.id).map(entry => ({ ...entry.job, skipped: [...entry.job.skipped] }));
  }

  cancel(user: Actor, id: unknown): void {
    const entry = typeof id === 'string' ? this.jobs.get(id) : undefined;
    if (!entry || entry.job.userId !== user.id) throw new UserError('Операция не найдена', 404, 'not_found');
    entry.abort.abort();
  }

  /** При остановке панели: отменяет все выполняющиеся операции, чтобы не оставлять недокопированное. */
  cancelAll(): void { for (const entry of this.jobs.values()) if (entry.job.status === 'running') entry.abort.abort(); }

  /* ---------- выполнение ---------- */

  private async scan(target: string, entry: Internal): Promise<void> {
    const stats = await fs.promises.lstat(target);
    if (stats.isSymbolicLink() || (!stats.isDirectory() && !stats.isFile())) {
      entry.job.skippedCount++;
      if (entry.job.skipped.length < 30) entry.job.skipped.push(target);
      return;
    }
    if (stats.isDirectory()) {
      for (const name of await fs.promises.readdir(target)) {
        if (++entry.scanned % YIELD_EVERY === 0) await yieldToEventLoop();
        entry.abort.signal.throwIfAborted();
        await this.scan(path.join(target, name), entry);
      }
    } else { entry.job.total += stats.size; entry.job.files++; }
  }

  private async copyOne(from: string, to: string, stats: fs.Stats, entry: Internal): Promise<void> {
    const onBytes = (n: number) => { entry.job.done += n; };
    if (this.deps.copyFileImpl) return this.deps.copyFileImpl(from, to, stats, entry.abort.signal, onBytes);
    const temporary = path.join(path.dirname(to), `.sm-copy-${entry.job.id}-${entry.tempCounter++}.part`);
    const counter = new Transform({ transform(chunk, _encoding, callback) { onBytes(chunk.length); callback(null, chunk); } });
    try {
      await pipeline(fs.createReadStream(from, { highWaterMark: COPY_BUFFER_BYTES }), counter, fs.createWriteStream(temporary, { highWaterMark: COPY_BUFFER_BYTES }), { signal: entry.abort.signal });
      await fs.promises.rename(temporary, to);
      await fs.promises.utimes(to, stats.atime, stats.mtime).catch(() => {});
    } catch (error) {
      await fs.promises.rm(temporary, { force: true }).catch(() => {});
      throw error;
    }
  }

  private async copyTree(from: string, to: string, entry: Internal): Promise<void> {
    entry.abort.signal.throwIfAborted();
    const stats = await fs.promises.lstat(from);
    if (stats.isSymbolicLink() || (!stats.isDirectory() && !stats.isFile())) return;
    if (stats.isDirectory()) {
      await fs.promises.mkdir(to, { recursive: true });
      for (const name of await fs.promises.readdir(from)) await this.copyTree(path.join(from, name), path.join(to, name), entry);
      await fs.promises.utimes(to, stats.atime, stats.mtime).catch(() => {});
    } else {
      await this.copyOne(from, to, stats, entry);
    }
  }

  /** Сверка размеров: оригинал удаляется, только если каждая копия совпала. */
  private async verifyTree(from: string, to: string, entry: Internal): Promise<void> {
    const source = await fs.promises.lstat(from);
    if (source.isSymbolicLink() || (!source.isDirectory() && !source.isFile())) return;
    if (source.isDirectory()) {
      for (const name of await fs.promises.readdir(from)) {
        if (++entry.scanned % YIELD_EVERY === 0) await yieldToEventLoop();
        await this.verifyTree(path.join(from, name), path.join(to, name), entry);
      }
    } else {
      let copySize = -1;
      try { copySize = (await fs.promises.stat(to)).size; } catch { /* нет копии */ }
      if (copySize !== source.size) throw new UserError(`Проверка не пройдена: копия отличается от оригинала — ${path.basename(to)}`, 500, 'verify_failed');
    }
  }

  private async run(entry: Internal, items: PlanItem[], destDir: string, mode: Mode): Promise<void> {
    const { job } = entry;
    const created: string[] = [];
    const rename = this.deps.rename ?? ((a: string, b: string) => fs.promises.rename(a, b));
    try {
      // Быстрый путь: перемещение в пределах одного диска — это переименование (мгновенно даже для сотен гигабайт)
      const remaining: PlanItem[] = [];
      for (const item of items) {
        if (mode === 'move' && item.createdNew) {
          try { await rename(item.from, item.to); relocatePaths(this.deps.db, item.from, item.to, { platform: this.platform }); job.moved++; continue; }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error; } // другой диск — копируем и сверяем
        }
        remaining.push(item);
      }

      if (remaining.length) {
        job.phase = 'scan';
        for (const item of remaining) await this.scan(item.from, entry);
        let free: number;
        if (this.deps.freeSpace) free = await this.deps.freeSpace(destDir);
        else { const stats = await fs.promises.statfs(destDir); free = Number(stats.bavail) * Number(stats.bsize); }
        if (free < job.total + this.deps.minFreeBytes) throw new UserError(`Недостаточно места на диске назначения (нужно ${formatBytes(job.total)}, свободно ${formatBytes(free)})`, 507, 'insufficient_storage');

        job.phase = 'copy';
        for (const item of remaining) {
          if (item.createdNew) created.push(item.to);
          await this.copyTree(item.from, item.to, entry);
        }
        job.phase = 'verify';
        entry.scanned = 0;
        for (const item of remaining) await this.verifyTree(item.from, item.to, entry);

        if (mode === 'move') {
          if (job.skippedCount) {
            job.message = `Скопировано, но оригинал НЕ удалён: ${job.skippedCount} ссылок или особых файлов не копируются`;
          } else {
            job.phase = 'cleanup';
            for (const item of remaining) {
              await fs.promises.rm(item.from, { recursive: true, force: true });
              relocatePaths(this.deps.db, item.from, item.to, { platform: this.platform });
            }
            job.message = 'Перемещено (копия проверена, оригинал удалён)';
          }
        } else {
          job.message = job.skippedCount ? `Скопировано. Пропущено ссылок или особых файлов: ${job.skippedCount}` : 'Скопировано';
        }
      } else {
        job.message = 'Перемещено';
      }
      job.status = 'done';
      job.phase = 'done';
    } catch (error) {
      const cancelled = entry.abort.signal.aborted;
      // Сначала убираем недокопированное и только ПОТОМ объявляем итог: иначе интерфейс покажет «отменено», пока чистка ещё идёт
      for (const target of created) await fs.promises.rm(target, { recursive: true, force: true }).catch(() => {});
      job.message = cancelled ? 'Отменено. Оригиналы не изменены.' : error instanceof UserError ? error.message : describeFsError(error);
      job.status = cancelled ? 'cancelled' : 'error';
    } finally {
      job.finishedAt = Date.now();
      const timer = setTimeout(() => this.jobs.delete(job.id), this.deps.keepFinishedMs ?? 10 * 60_000);
      timer.unref();
    }
  }
}
