// Файловые операции, которые затрагивают приложения. Сейчас здесь удаление; перемещение и переименование
// будут использовать те же функции previewRemoval / finalizeAfterDeletion.
//
// Порядок удаления (важен именно такой):
//  1. Проверяем ВСЕ пути до того, как что-то будет удалено. Один плохой путь отменяет весь запрос — частично выполненное
//     удаление «пачки» файлов хуже, чем отказ с понятной причиной.
//  2. Ищем приложения, которые пострадают, и требуем подтверждения (см. app-impact.ts).
//  3. Удаляем. Ошибки файловой системы (файл занят и т.п.) собираем по каждому пути отдельно и не прерываемся.
//  4. Приводим в порядок записи приложений и пишем в журнал действий.

import fs from 'node:fs';
import path from 'node:path';
import type { Db } from '../db/database.ts';
import { UserError } from '../common/errors.ts';
import type { PathGuard, Scope, UserLike } from './path-guard.ts';
import { describeFsError } from './path-guard.ts';
import { assertDeletionAllowed, findAffectedApps, finalizeAfterDeletion, planDeletion, type AfterDeletionMode, type AppImpact, type AppRef } from './app-impact.ts';

const MAX_ITEMS_PER_REQUEST = 1000;

export interface FileServiceDeps {
  db: Db;
  pathGuard: PathGuard;
  /** Работает ли приложение прямо сейчас (знает только менеджер процессов). */
  isAppRunning: (appId: number) => boolean;
  audit: (username: string, action: string, details: string, ip?: string) => void;
}

export interface DeleteRequest {
  scope?: Scope;
  /** Пути относительно корня выбранной области. */
  paths: string[];
  /** Номера приложений, удаление файлов которых пользователь подтвердил в окне предупреждения. */
  acknowledgedAppIds?: number[];
  /** Что сделать с приложениями после удаления. По умолчанию они остаются с пометкой «папка отсутствует». */
  afterDelete?: AfterDeletionMode;
}

export interface DeleteResult {
  deleted: string[];
  failed: Array<{ path: string; error: string }>;
  affectedApps: AppImpact[];
  markedMissing: number[];
  removedApps: number[];
}

export class FileService {
  private deps: FileServiceDeps;

  constructor(deps: FileServiceDeps) {
    this.deps = deps;
  }

  private listApps(): AppRef[] {
    const rows = this.deps.db.prepare('SELECT id, name, working_dir, runtime_path, command FROM apps').all() as unknown as AppRef[];
    return rows.map(row => ({ ...row, running: this.deps.isAppRunning(row.id) }));
  }

  /** Проверяет пути и возвращает абсолютные. Любая проблема — ошибка для всего запроса. */
  private resolveTargets(user: UserLike, request: DeleteRequest): { root: string; targets: Array<{ relative: string; absolute: string }> } {
    const { pathGuard } = this.deps;
    if (!Array.isArray(request.paths) || request.paths.length === 0) throw new UserError('Ничего не выбрано');
    if (request.paths.length > MAX_ITEMS_PER_REQUEST) throw new UserError(`За один раз можно выбрать не больше ${MAX_ITEMS_PER_REQUEST} элементов`);

    const root = path.resolve(pathGuard.resolveRoot(request.scope, user)); // область (диск/приложение) проверяется один раз
    const targets = request.paths.map(relative => {
      const absolute = pathGuard.resolveInside(root, String(relative));
      if (absolute === root) throw new UserError('Нельзя удалить корневую папку');
      if (pathGuard.isPanelAncestor(absolute)) throw new UserError('Это папка самой панели (или её родитель) — удалять её нельзя');
      return { relative: String(relative), absolute };
    });
    return { root, targets };
  }

  /** Что произойдёт при удалении — для окна предупреждения. Ничего не удаляет. */
  previewDeletion(user: UserLike, request: DeleteRequest): { impacts: AppImpact[]; blockedByRunning: boolean } {
    const { targets } = this.resolveTargets(user, request);
    const impacts = findAffectedApps(this.listApps(), targets.map(t => t.absolute));
    return { impacts, blockedByRunning: impacts.some(impact => impact.running) };
  }

  async delete(user: UserLike & { username: string }, request: DeleteRequest, ip?: string): Promise<DeleteResult> {
    const { targets } = this.resolveTargets(user, request);
    const absolutePaths = targets.map(t => t.absolute);

    // Предупреждение и подтверждение. Здесь же проверка «приложение работает».
    const plan = planDeletion(this.listApps(), absolutePaths, request.acknowledgedAppIds ?? []);
    assertDeletionAllowed(plan);

    const result: DeleteResult = { deleted: [], failed: [], affectedApps: plan.impacts, markedMissing: [], removedApps: [] };
    for (const target of targets) {
      try {
        await fs.promises.rm(target.absolute, { recursive: true, force: true });
        result.deleted.push(target.relative);
      } catch (error) {
        result.failed.push({ path: target.relative, error: describeFsError(error) });
      }
    }

    if (plan.impacts.length) {
      const outcome = finalizeAfterDeletion(this.deps.db, plan.impacts, request.afterDelete ?? 'keep_marked');
      result.markedMissing = outcome.markedMissing;
      result.removedApps = outcome.removed;
    }

    const details = `${result.deleted.length} из ${targets.length}: ${request.paths.slice(0, 5).join(', ')}${request.paths.length > 5 ? '…' : ''}`
      + (result.removedApps.length ? `; удалены приложения: ${result.removedApps.join(', ')}` : '')
      + (result.markedMissing.length ? `; помечены «папка отсутствует»: ${result.markedMissing.join(', ')}` : '');
    this.deps.audit(user.username, 'file_delete', details, ip);
    return result;
  }
}
