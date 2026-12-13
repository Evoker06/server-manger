// Планировщик задач: запуск, остановка, перезапуск, команда в консоль и резервная копия — по расписанию или вручную.
//
// Устройство: раз в несколько секунд панель смотрит, не наступило ли время какой-либо задачи. Следующий запуск каждой задачи
// запоминается в памяти и считается от текущего момента. Поэтому:
//  - если панель была выключена в назначенное время, пропущенный запуск НЕ выполняется задним числом (резервная копия «в 4 утра»
//    не должна внезапно стартовать в 11 дня, когда панель включили); так же пропускается запуск, опоздавший больше чем на 2 минуты;
//  - задача, которая ещё выполняется (долгая копия), второй раз не запускается;
//  - ошибка одной задачи записывается в её статус и (если настроено) уходит в уведомления, на остальные не влияет.
// Результат последнего запуска хранится в самой задаче (last_run / last_status / last_message).

import { UserError } from '../common/errors.ts';
import type { Db } from '../db/database.ts';
import type { AppRepository } from '../apps/app-repository.ts';
import type { AppOrchestrator } from '../apps/orchestrator.ts';
import type { ProcessManager } from '../apps/process-manager.ts';
import type { BackupService } from '../backups/backup-service.ts';
import type { Logger } from '../http/http-utils.ts';
import { asObject } from '../http/validate.ts';
import { nextCronRun, parseCron, type CronSpec } from './cron.ts';

export const TASK_ACTIONS = ['start', 'stop', 'restart', 'command', 'backup'] as const;
export type TaskAction = (typeof TASK_ACTIONS)[number];

export interface TaskRecord {
  id: number; name: string; cron: string; app_id: number; action: string; enabled: number;
  payload: string; keep: number; last_run: string | null; last_status: string | null; last_message: string | null;
}
export type TaskFields = Omit<TaskRecord, 'id' | 'last_run' | 'last_status' | 'last_message'>;
export interface TaskResult { status: 'ok' | 'error' | 'skipped'; message: string }

const fail = (message: string): never => { throw new UserError(message, 400, 'invalid_request'); };

export function parseTaskInput(raw: unknown, old: TaskRecord | null, appExists: (id: number) => boolean): TaskFields {
  const body = asObject(raw);
  for (const key of Object.keys(body)) if (!['name', 'cron', 'app_id', 'action', 'enabled', 'payload', 'keep'].includes(key)) fail(`Неизвестное поле «${key}»`);
  const text = (key: string, label: string, max: number, fallback: string, required = false): string => {
    const value = body[key];
    if (value === undefined) { if (required && !fallback) fail(`Поле «${label}» обязательно`); return fallback; }
    if (typeof value !== 'string' || value.includes('\0') || value.length > max) return fail(`Поле «${label}» должно быть текстом не длиннее ${max} символов`);
    const trimmed = value.trim();
    if (required && !trimmed) fail(`Поле «${label}» обязательно`);
    return trimmed;
  };
  const name = text('name', 'Название', 100, old?.name ?? '', true);
  const cron = parseCron(body.cron ?? old?.cron ?? fail('Поле «Расписание» обязательно')).source;
  const appId = body.app_id ?? old?.app_id;
  if (!Number.isInteger(appId) || !appExists(appId as number)) fail('Приложение для задачи не найдено');
  const action = text('action', 'Действие', 20, old?.action ?? '', true);
  if (!(TASK_ACTIONS as readonly string[]).includes(action)) fail(`Действие: допустимо ${TASK_ACTIONS.join(', ')}`);
  const payload = text('payload', 'Команда', 2000, old?.payload ?? '');
  if (action === 'command' && !payload) fail('Для действия «command» укажите команду');
  const keepRaw = body.keep ?? old?.keep ?? 0;
  if (!Number.isInteger(keepRaw) || (keepRaw as number) < 0 || (keepRaw as number) > 1000) fail('Поле «Хранить копий»: целое число от 0 до 1000');
  const enabled = body.enabled ?? (old ? !!old.enabled : true);
  if (typeof enabled !== 'boolean') fail('Поле «enabled» должно быть true или false');
  return { name, cron, app_id: appId as number, action, enabled: enabled ? 1 : 0, payload: action === 'command' ? payload : '', keep: action === 'backup' ? keepRaw as number : 0 };
}

export interface SchedulerDeps {
  db: Db;
  repo: AppRepository;
  manager: ProcessManager;
  orchestrator: AppOrchestrator;
  backups: BackupService;
  audit: (username: string | null, action: string, details: string) => void;
  /** Сообщить об ошибке задачи (уведомления). */
  /** Сообщение об ошибке задачи (уходит в Discord/Telegram карточкой: заголовок, описание, поля). */
  notify?: (message: { title: string; description?: string; fields?: Array<{ name: string; value: string; inline?: boolean }> }) => void;
  logger: Logger;
  now?: () => number;
  /** Насколько запуск может опоздать и всё равно выполниться. */
  maxLateMs?: number;
}

export class TaskScheduler {
  private deps: SchedulerDeps;
  private next = new Map<number, { source: string; at: number | null }>();
  private running = new Set<number>();
  private timer: NodeJS.Timeout | null = null;
  private now: () => number;

  constructor(deps: SchedulerDeps) { this.deps = deps; this.now = deps.now ?? Date.now; }

  /* ---------- хранение ---------- */

  rows(): TaskRecord[] { return this.deps.db.prepare('SELECT * FROM tasks ORDER BY id').all() as unknown as TaskRecord[]; }

  get(id: number): TaskRecord {
    const row = this.deps.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as TaskRecord | undefined;
    if (!row) throw new UserError('Задача не найдена', 404, 'not_found');
    return row;
  }

  create(fields: TaskFields): TaskRecord {
    const count = (this.deps.db.prepare('SELECT COUNT(*) AS c FROM tasks').get() as { c: number }).c;
    if (count >= 500) throw new UserError('Задач не больше 500', 409, 'too_many_tasks');
    const result = this.deps.db.prepare('INSERT INTO tasks (name, cron, app_id, action, enabled, payload, keep) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(fields.name, fields.cron, fields.app_id, fields.action, fields.enabled, fields.payload, fields.keep);
    return this.get(Number(result.lastInsertRowid));
  }

  update(id: number, fields: TaskFields): TaskRecord {
    this.get(id);
    this.deps.db.prepare('UPDATE tasks SET name = ?, cron = ?, app_id = ?, action = ?, enabled = ?, payload = ?, keep = ? WHERE id = ?')
      .run(fields.name, fields.cron, fields.app_id, fields.action, fields.enabled, fields.payload, fields.keep, id);
    this.next.delete(id);
    return this.get(id);
  }

  delete(id: number): TaskRecord {
    const task = this.get(id);
    this.deps.db.prepare('DELETE FROM tasks WHERE id = ?').run(id);
    this.next.delete(id);
    return task;
  }

  /** Описание для интерфейса: задача, название приложения, ближайший запуск, идёт ли выполнение. */
  describe(task: TaskRecord) {
    let nextRun: string | null = null;
    if (task.enabled) { try { const at = nextCronRun(parseCron(task.cron), new Date(this.now())); nextRun = at ? at.toISOString() : null; } catch { /* повреждённое расписание */ } }
    return {
      id: task.id, name: task.name, cron: task.cron, app_id: task.app_id, app_name: this.deps.repo.get(task.app_id)?.name ?? null,
      action: task.action, enabled: !!task.enabled, payload: task.payload, keep: task.keep,
      last_run: task.last_run, last_status: task.last_status, last_message: task.last_message, next_run: nextRun, running: this.running.has(task.id),
    };
  }

  /* ---------- выполнение ---------- */

  /** Выполнить задачу сейчас. Ошибка выполнения возвращается как результат со статусом «error», а не бросается. */
  async runNow(id: number, username: string | null = null): Promise<TaskResult> {
    const task = this.get(id);
    return this.execute(task, username ? `вручную (${username})` : 'по расписанию');
  }

  private async execute(task: TaskRecord, trigger: string): Promise<TaskResult> {
    if (this.running.has(task.id)) return { status: 'skipped', message: 'Предыдущий запуск ещё выполняется' };
    this.running.add(task.id);
    let result: TaskResult;
    try {
      result = { status: 'ok', message: await this.perform(task) };
    } catch (error) {
      const message = error instanceof UserError ? error.message : `Непредвиденная ошибка: ${(error as Error).message}`;
      result = { status: 'error', message };
      this.deps.notify?.({ title: 'Задача не выполнена', description: message, fields: [{ name: 'Задача', value: task.name, inline: true }] });
    } finally {
      this.running.delete(task.id);
    }
    this.record(task.id, result);
    this.deps.audit(null, 'task_run', `${task.name} [${trigger}]: ${result.status}${result.message ? ' — ' + result.message : ''}`);
    return result;
  }

  private record(id: number, result: TaskResult): void {
    // Задачу могли удалить, пока она выполнялась — тогда записывать некуда, и это не ошибка
    this.deps.db.prepare('UPDATE tasks SET last_run = ?, last_status = ?, last_message = ? WHERE id = ?').run(new Date(this.now()).toISOString(), result.status, result.message.slice(0, 500), id);
  }

  private async perform(task: TaskRecord): Promise<string> {
    const app = this.deps.repo.get(task.app_id);
    if (!app) throw new UserError('Приложение этой задачи удалено', 404, 'not_found');
    const { manager, orchestrator, backups } = this.deps;
    switch (task.action) {
      case 'start': {
        if (manager.isRunning(app.id)) return 'Уже запущено';
        const report = await orchestrator.startWithDependencies(app);
        return `Запущено: ${report.started.join(', ')}`;
      }
      case 'stop':
        return manager.stop(app.id) ? 'Остановка запрошена' : 'Уже остановлено';
      case 'restart':
        if (manager.isRunning(app.id)) await manager.restart(app); else await orchestrator.startWithDependencies(app);
        return 'Перезапущено';
      case 'command':
        manager.sendCommand(app.id, task.payload); // если приложение не запущено, это понятная ошибка 409
        return `Команда отправлена: ${task.payload.slice(0, 100)}`;
      case 'backup': {
        const result = await backups.create(app.id, { tag: 'auto', keep: task.keep || undefined });
        return `Копия создана: ${result.name}`;
      }
      default:
        throw new UserError(`Неизвестное действие «${task.action}»`, 400, 'invalid_request');
    }
  }

  /* ---------- расписание ---------- */

  /** Одна проверка. Публичная, чтобы тесты могли управлять временем. */
  async tick(now = this.now()): Promise<void> {
    const due: TaskRecord[] = [];
    for (const task of this.rows()) {
      if (!task.enabled) { this.next.delete(task.id); continue; }
      let spec: CronSpec;
      try { spec = parseCron(task.cron); } catch { continue; } // испорченное расписание не должно ломать остальные задачи
      const known = this.next.get(task.id);
      if (!known || known.source !== task.cron) {
        this.next.set(task.id, { source: task.cron, at: nextCronRun(spec, new Date(now))?.getTime() ?? null });
        continue;
      }
      if (known.at === null || now < known.at) continue;
      const late = now - known.at;
      this.next.set(task.id, { source: task.cron, at: nextCronRun(spec, new Date(now))?.getTime() ?? null });
      if (late > (this.deps.maxLateMs ?? 120_000)) {
        this.record(task.id, { status: 'skipped', message: 'Пропущено: панель была недоступна в назначенное время' });
        continue;
      }
      due.push(task);
    }
    await Promise.all(due.map(task => this.execute(task, 'по расписанию')));
  }

  start(tickMs = 10_000): void {
    if (this.timer) return;
    this.timer = setInterval(() => { this.tick().catch(error => this.deps.logger.error('Ошибка планировщика', error)); }, tickMs);
    this.timer.unref();
  }

  stop(): void { if (this.timer) clearInterval(this.timer); this.timer = null; }
}
