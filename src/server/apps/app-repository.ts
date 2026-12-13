// Хранение приложений в базе данных. Только чтение и запись строк — никаких правил запуска.
import type { Db } from '../db/database.ts';
import type { AppRecord } from './app-types.ts';
import type { AppFields } from './app-input.ts';

const COLUMNS = ['name', 'type', 'command', 'working_dir', 'runtime', 'runtime_path', 'stop_command', 'env_json', 'launch_json', 'depends_on',
  'ready_delay', 'auto_start', 'auto_restart', 'restart_delay', 'max_restarts', 'port'] as const;

export class AppRepository {
  private db: Db;

  constructor(db: Db) { this.db = db; }

  list(): AppRecord[] { return this.db.prepare('SELECT * FROM apps ORDER BY id DESC').all() as unknown as AppRecord[]; }

  get(id: number): AppRecord | undefined { return this.db.prepare('SELECT * FROM apps WHERE id = ?').get(id) as AppRecord | undefined; }

  create(fields: AppFields): AppRecord {
    const result = this.db.prepare(`INSERT INTO apps (${COLUMNS.join(', ')}) VALUES (${COLUMNS.map(() => '?').join(', ')})`)
      .run(...COLUMNS.map(column => fields[column] as string | number | null));
    return this.get(Number(result.lastInsertRowid)) as AppRecord;
  }

  /** Сохраняет изменения. Если рабочая папка существует, состояние «папка отсутствует» снимается — так приложение «чинится» указанием нового пути. */
  update(id: number, fields: AppFields, workingDirExists: boolean): AppRecord {
    this.db.prepare(`UPDATE apps SET ${COLUMNS.map(column => `${column} = ?`).join(', ')}, working_dir_state = ? WHERE id = ?`)
      .run(...COLUMNS.map(column => fields[column] as string | number | null), workingDirExists ? 'ok' : 'missing', id);
    return this.get(id) as AppRecord;
  }

  /** Меняет только команду запуска (обновление команд, собранных конструктором). */
  setCommand(id: number, command: string): void { this.db.prepare('UPDATE apps SET command = ? WHERE id = ?').run(command, id); }

  /** Убирает приложение из списков зависимостей остальных (после его удаления). */
  removeDependency(removedId: number): void {
    for (const app of this.list()) {
      let list: unknown;
      try { list = JSON.parse(app.depends_on || '[]'); } catch { continue; }
      if (Array.isArray(list) && list.includes(removedId)) {
        this.db.prepare('UPDATE apps SET depends_on = ? WHERE id = ?').run(JSON.stringify(list.filter(id => id !== removedId)), app.id);
      }
    }
  }

  /** Профили и задачи удаляются вместе с приложением (внешние ключи базы). */
  delete(id: number): void { this.db.prepare('DELETE FROM apps WHERE id = ?').run(id); }
}
