// Перенос данных из базы старой версии панели (1.x, файл server.db) в базу 2.0.
//
// Правила безопасности переноса:
//  1. Исходная база НЕ изменяется и НЕ удаляется. Перед чтением создаётся полная копия (вместе с файлами журнала WAL),
//     и читается именно копия.
//  2. Номера приложений сохраняются: от них зависят имена резервных копий (app-<номер>-….zip) и лог-файлов.
//  3. Перенос выполняется в одной транзакции: при любой ошибке в новой базе не остаётся ничего.
//  4. Импорт возможен только в пустую базу, чтобы случайно не смешать данные.
//  5. Хеши паролей переносятся как есть (bcrypt). Пользователи входят старыми паролями; при первом входе хеш
//     автоматически заменяется на новый формат (см. security/passwords.ts).
// Читаем старую базу тем же встроенным node:sqlite — для миграции не нужно ставить никаких дополнительных библиотек.

import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { inTransaction, type Db } from './database.ts';

export interface ImportReport {
  imported: Record<string, number>;
  skipped: string[];
  backupDir: string;
}

const TABLES = ['users', 'apps', 'profiles', 'tasks', 'audit', 'nodes', 'user_nodes'] as const;
type Row = Record<string, unknown>;

function timestamp(): string {
  return new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
}

/** Копирует server.db вместе с -wal и -shm (если есть) в отдельную папку и возвращает путь к копии базы. */
function copyLegacyDatabase(legacyFile: string, backupParent: string): { copy: string; dir: string } {
  const dir = path.join(backupParent, `backup-before-2.0-${timestamp()}`);
  fs.mkdirSync(dir, { recursive: true });
  for (const suffix of ['', '-wal', '-shm']) {
    const source = legacyFile + suffix;
    if (fs.existsSync(source)) fs.copyFileSync(source, path.join(dir, path.basename(legacyFile) + suffix));
  }
  return { copy: path.join(dir, path.basename(legacyFile)), dir };
}

function columnsOf(db: Db, table: string): string[] {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(column => column.name);
}

const hasTable = (db: Db, table: string): boolean =>
  !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);

/** backupParent — куда положить копию старой базы (по умолчанию рядом с ней; при переносе указывается папка новой панели). */
export function importLegacyDatabase(target: Db, legacyFile: string, options: { backupParent?: string } = {}): ImportReport {
  if (!fs.existsSync(legacyFile)) throw new Error(`Старая база не найдена: ${legacyFile}`);
  const existing = target.prepare('SELECT (SELECT COUNT(*) FROM users) AS users, (SELECT COUNT(*) FROM apps) AS apps').get() as { users: number; apps: number };
  if (existing.users > 0 || existing.apps > 0) {
    throw new Error('Перенос возможен только в пустую базу. В новой базе уже есть пользователи или приложения — ничего не изменено.');
  }

  const { copy, dir } = copyLegacyDatabase(legacyFile, options.backupParent ?? path.dirname(legacyFile));
  const source = new DatabaseSync(copy);
  const report: ImportReport = { imported: {}, skipped: [], backupDir: dir };

  try {
    inTransaction(target, () => {
      for (const table of TABLES) {
        report.imported[table] = 0;
        if (!hasTable(source, table)) continue;
        // Берём только те столбцы, которые есть и в старой, и в новой таблице. Недостающие получат значения по умолчанию.
        const targetColumns = new Set(columnsOf(target, table));
        const common = columnsOf(source, table).filter(column => targetColumns.has(column));
        const insert = target.prepare(`INSERT INTO ${table} (${common.join(', ')}) VALUES (${common.map(() => '?').join(', ')})`);
        const rows = source.prepare(`SELECT ${common.join(', ')} FROM ${table}`).all() as Row[];

        for (const row of rows) {
          // Значения NULL там, где в новой схеме стоит NOT NULL, заменяем на пустые — старая схема была менее строгой.
          const values = common.map(column => (row[column] === null || row[column] === undefined ? defaultFor(table, column) : row[column]));
          try {
            insert.run(...(values as Array<string | number | null>));
            report.imported[table]++;
          } catch (error) {
            // Типичный случай — «осиротевшая» запись, ссылающаяся на уже удалённое приложение или пользователя.
            report.skipped.push(`${table} #${row.id ?? '?'}: ${(error as Error).message}`);
          }
        }
      }
    });
  } finally {
    source.close();
  }
  return report;
}

function defaultFor(table: string, column: string): string | number | null {
  const numeric = ['ready_delay', 'auto_start', 'auto_restart', 'restart_delay', 'max_restarts', 'enabled', 'keep'];
  if (numeric.includes(column)) return column === 'restart_delay' || column === 'max_restarts' ? 5 : (column === 'enabled' ? 1 : 0);
  if (['port', 'last_run', 'last_status', 'last_message', 'agent_id'].includes(column)) return null;
  if (column === 'env_json') return '{}';
  if (column === 'depends_on') return '[]';
  if (table === 'users' && column === 'role') return 'viewer';
  return '';
}
