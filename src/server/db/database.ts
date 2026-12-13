// Открытие базы данных (встроенный в Node.js SQLite) и применение миграций.
//
// Почему node:sqlite, а не better-sqlite3:
//  - better-sqlite3 — нативный модуль: его нужно собирать или скачивать под конкретную версию Node.js и систему.
//    При обновлении Node (например, до 24) он может перестать загружаться или падать при завершении процесса.
//    Для пользователя, который не программист, это худший вид проблем.
//  - node:sqlite встроен в Node.js: ничего не собирается, ничего не скачивается, версия всегда подходит.
//  Минус: модуль помечен в Node как «экспериментальный» (Node печатает предупреждение). API при этом
//  простой и стабильный; обращения к нему собраны в этот файл, чтобы при необходимости заменить реализацию в одном месте.

import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { MIGRATIONS } from './migrations.ts';

export type Db = DatabaseSync;

export interface OpenOptions {
  /** Перед применением миграций к существующей базе сделать её копию рядом (по умолчанию да). */
  backupBeforeMigrate?: boolean;
}

/** Выполняет fn внутри транзакции: либо всё, либо ничего. */
export function inTransaction<T>(db: Db, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function appliedVersions(db: Db): Set<number> {
  db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)');
  const rows = db.prepare('SELECT version FROM schema_migrations').all() as Array<{ version: number }>;
  return new Set(rows.map(row => row.version));
}

export function openDatabase(file: string, options: OpenOptions = {}): Db {
  const existed = file !== ':memory:' && fs.existsSync(file);
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');   // без этого связи «приложение → задачи» не проверяются
  db.exec('PRAGMA busy_timeout = 5000');

  const done = appliedVersions(db);
  const pending = MIGRATIONS.filter(migration => !done.has(migration.version));
  const newestKnown = Math.max(...MIGRATIONS.map(m => m.version));
  const newestApplied = done.size ? Math.max(...done) : 0;
  if (newestApplied > newestKnown) {
    db.close();
    throw new Error(`База данных создана более новой версией панели (схема ${newestApplied}, эта версия знает ${newestKnown}). Обновите панель.`);
  }

  if (pending.length && existed && done.size > 0 && options.backupBeforeMigrate !== false) {
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); // сбрасываем журнал в основной файл, чтобы копия была полной
    fs.copyFileSync(file, `${file}.before-migration-${newestApplied}`);
  }
  for (const migration of pending) {
    inTransaction(db, () => {
      db.exec(migration.sql);
      db.prepare('INSERT INTO schema_migrations(version, name) VALUES (?, ?)').run(migration.version, migration.name);
    });
  }
  return db;
}

/** Запись в журнал действий. user — имя пользователя или null (системное действие). */
export function createAuditWriter(db: Db) {
  const insert = db.prepare('INSERT INTO audit(username, action, details, ip) VALUES (?, ?, ?, ?)');
  return function audit(username: string | null, action: string, details = '', ip?: string): void {
    insert.run(username ?? 'system', action, String(details).slice(0, 2000), ip ?? null);
  };
}
