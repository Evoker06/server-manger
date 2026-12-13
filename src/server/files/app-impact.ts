// Связь приложений с файлами и папками. Исправление ошибки «удалил папку проекта — приложение осталось в панели».
//
// В чём была причина: файловый менеджер вызывал rm и не знал, что у приложения есть рабочая папка, лежащая внутри удаляемой.
// Списки приложений и файлов жили независимо, поэтому в базе оставалась запись с путём, которого больше нет.
//
// Как работает теперь (три слоя):
//  1. ДО удаления: findAffectedApps() находит приложения, которые пострадают. Панель показывает предупреждение
//     и удаляет только после явного подтверждения (planDeletion). Работающие приложения удалять нельзя — файлы заняты.
//  2. ПОСЛЕ удаления: finalizeAfterDeletion() помечает приложения «папка отсутствует» (запись остаётся — пользователь может
//     указать новую папку) либо, если пользователь так выбрал, удаляет приложения.
//  3. ВСЕГДА: refreshDirectoryStates() при запуске и по таймеру замечает папки, удалённые вне панели (проводником, скриптом,
//     отключённым диском), и возвращает приложению статус «ок», если папка снова появилась.
// Ничего не удаляется автоматически и молча.

import fs from 'node:fs';
import path from 'node:path';
import type { Db } from '../db/database.ts';
import { inTransaction } from '../db/database.ts';
import { isInside } from './path-guard.ts';
import { UserError } from '../common/errors.ts';

export interface AppRef {
  id: number;
  name: string;
  working_dir: string;
  runtime_path?: string;
  command?: string;
  running?: boolean;
}

export type ImpactKind = 'working_dir' | 'launch_file' | 'runtime';

export interface AppImpact {
  appId: number;
  appName: string;
  running: boolean;
  kind: ImpactKind;
  /** Какой из удаляемых путей затрагивает приложение. */
  target: string;
  message: string;
}

const LAUNCH_FILE_PATTERN = /\.(jar|bat|cmd|sh|ps1|exe|js|mjs|py|dll)$/i;

/** Разбивает команду на слова с учётом кавычек: java -jar "my server.jar" → [java, -jar, my server.jar]. */
function splitCommand(command: string): string[] {
  const tokens: string[] = [];
  const pattern = /"([^"]*)"|'([^']*)'|(\S+)/g;
  for (const match of command.matchAll(pattern)) tokens.push(match[1] ?? match[2] ?? match[3]);
  return tokens;
}

/** Файлы запуска, на которые ссылается команда приложения (относительные пути считаются от рабочей папки). */
function launchFilesOf(app: AppRef): string[] {
  const base = path.resolve(app.working_dir);
  return splitCommand(app.command ?? '')
    .filter(token => LAUNCH_FILE_PATTERN.test(token))
    .map(token => path.resolve(base, token));
}

/**
 * Какие приложения пострадают, если удалить (переместить, переименовать) указанные пути.
 * targets — абсолютные пути. Для каждого приложения возвращается не более одной записи на вид последствий.
 */
export function findAffectedApps(apps: AppRef[], targets: string[], options: { platform?: string } = {}): AppImpact[] {
  const platform = options.platform ?? process.platform;
  const impacts: AppImpact[] = [];

  for (const app of apps) {
    const found = new Set<ImpactKind>();
    const add = (kind: ImpactKind, target: string, message: string) => {
      if (found.has(kind)) return;
      found.add(kind);
      impacts.push({ appId: app.id, appName: app.name, running: !!app.running, kind, target, message });
    };
    const workingDir = path.resolve(app.working_dir);

    for (const target of targets) {
      const absolute = path.resolve(target);
      // Рабочая папка удаляемой папки или сама удаляется (целиком или как часть более крупной папки)
      if (isInside(absolute, workingDir, platform)) {
        add('working_dir', absolute, `Рабочая папка приложения «${app.name}» будет удалена`);
        continue;
      }
      // Удаляется файл запуска (start.bat, server.jar…) внутри рабочей папки
      if (launchFilesOf(app).some(file => isInside(absolute, file, platform))) {
        add('launch_file', absolute, `Файл запуска приложения «${app.name}» будет удалён — оно перестанет запускаться`);
      }
      if (app.runtime_path && isInside(absolute, path.resolve(app.runtime_path), platform)) {
        add('runtime', absolute, `Среда выполнения приложения «${app.name}» (Java, Node.js…) будет удалена`);
      }
    }
  }
  return impacts;
}

export type DeletionPlan =
  | { ok: true; impacts: AppImpact[] }
  | { ok: false; code: 'apps_running' | 'apps_use_directory'; message: string; impacts: AppImpact[] };

/**
 * Решает, можно ли удалять прямо сейчас.
 *  - Работающие приложения блокируют удаление всегда: на Windows файлы заняты, на Linux приложение рухнет посреди работы.
 *  - Остальные последствия требуют, чтобы пользователь явно подтвердил КАЖДОЕ затронутое приложение (acknowledgedAppIds).
 */
export function planDeletion(apps: AppRef[], targets: string[], acknowledgedAppIds: number[] = [], options: { platform?: string } = {}): DeletionPlan {
  const impacts = findAffectedApps(apps, targets, options);
  if (!impacts.length) return { ok: true, impacts };

  const running = impacts.filter(impact => impact.running);
  if (running.length) {
    const names = [...new Set(running.map(impact => `«${impact.appName}»`))].join(', ');
    return { ok: false, code: 'apps_running', impacts, message: `Сначала остановите приложения: ${names}. Пока они работают, удалять их файлы нельзя.` };
  }
  const acknowledged = new Set(acknowledgedAppIds);
  const unconfirmed = impacts.filter(impact => !acknowledged.has(impact.appId));
  if (unconfirmed.length) {
    const names = [...new Set(unconfirmed.map(impact => `«${impact.appName}»`))].join(', ');
    return { ok: false, code: 'apps_use_directory', impacts, message: `Эти файлы используют приложения: ${names}. Подтвердите удаление, чтобы продолжить.` };
  }
  return { ok: true, impacts };
}

/** Превращает неудачный план в ошибку для HTTP-ответа (статус 409 — «конфликт»), сохраняя список приложений для интерфейса. */
export function assertDeletionAllowed(plan: DeletionPlan): void {
  if (plan.ok) return;
  throw new UserError(plan.message, 409, plan.code, { apps: plan.impacts });
}

export type AfterDeletionMode = 'keep_marked' | 'remove_apps';

export interface FinalizeResult {
  markedMissing: number[];
  removed: number[];
}

/**
 * После удаления файлов приводит записи приложений в порядок.
 *  keep_marked — приложение остаётся, но помечается «папка отсутствует» (его можно перенастроить или удалить позже);
 *  remove_apps — приложение удаляется вместе с задачами и профилями (внешние ключи в базе).
 */
export function finalizeAfterDeletion(db: Db, impacts: AppImpact[], mode: AfterDeletionMode, now: () => number = Date.now): FinalizeResult {
  const result: FinalizeResult = { markedMissing: [], removed: [] };
  const appIds = [...new Set(impacts.map(impact => impact.appId))];
  inTransaction(db, () => {
    for (const id of appIds) {
      const row = db.prepare('SELECT working_dir FROM apps WHERE id = ?').get(id) as { working_dir: string } | undefined;
      if (!row) continue;
      if (mode === 'remove_apps') {
        db.prepare('DELETE FROM apps WHERE id = ?').run(id);
        result.removed.push(id);
      } else if (!fs.existsSync(row.working_dir)) {
        db.prepare("UPDATE apps SET working_dir_state = 'missing', working_dir_checked_at = ? WHERE id = ?").run(now(), id);
        result.markedMissing.push(id);
      }
    }
  });
  return result;
}

export interface StateChange {
  appId: number;
  appName: string;
  from: string;
  to: 'ok' | 'missing';
}

/**
 * Проверяет рабочие папки ВСЕХ приложений и обновляет их состояние. Вызывается при запуске панели и периодически.
 * Ловит удаления, сделанные не через панель, и возвращение отключённого диска.
 */
export function refreshDirectoryStates(db: Db, options: { exists?: (dir: string) => boolean; now?: () => number } = {}): StateChange[] {
  const exists = options.exists ?? ((dir: string) => { try { return fs.statSync(dir).isDirectory(); } catch { return false; } });
  const now = (options.now ?? Date.now)();
  const changes: StateChange[] = [];
  const rows = db.prepare('SELECT id, name, working_dir, working_dir_state FROM apps').all() as Array<{ id: number; name: string; working_dir: string; working_dir_state: string }>;
  for (const row of rows) {
    const next: 'ok' | 'missing' = exists(row.working_dir) ? 'ok' : 'missing';
    db.prepare('UPDATE apps SET working_dir_state = ?, working_dir_checked_at = ? WHERE id = ?').run(next, now, row.id);
    if (next !== row.working_dir_state) changes.push({ appId: row.id, appName: row.name, from: row.working_dir_state, to: next });
  }
  return changes;
}

export interface RelocatedApp { id: number; name: string }

/**
 * Папку переименовали или переместили: все приложения, чья рабочая папка (или среда выполнения) лежала внутри неё,
 * получают новые пути — они продолжают работать и не остаются с мёртвой ссылкой.
 * Команда запуска с абсолютными путями внутри текста НЕ переписывается (это текст, а не путь) — для таких приложений
 * вызывающий код сообщает предупреждение.
 */
export function relocatePaths(db: Db, from: string, to: string, options: { platform?: string } = {}): RelocatedApp[] {
  const platform = options.platform ?? process.platform;
  const moved = (value: string): string | null => (value && isInside(from, value, platform) ? path.join(to, path.relative(path.resolve(from), path.resolve(value))) : null);
  const result: RelocatedApp[] = [];
  const rows = db.prepare('SELECT id, name, working_dir, runtime_path FROM apps').all() as Array<{ id: number; name: string; working_dir: string; runtime_path: string }>;
  inTransaction(db, () => {
    for (const row of rows) {
      const newDir = moved(row.working_dir);
      const newRuntime = moved(row.runtime_path);
      if (newDir === null && newRuntime === null) continue;
      db.prepare("UPDATE apps SET working_dir = ?, runtime_path = ?, working_dir_state = 'ok' WHERE id = ?").run(newDir ?? row.working_dir, newRuntime ?? row.runtime_path, row.id);
      result.push({ id: row.id, name: row.name });
    }
  });
  return result;
}
