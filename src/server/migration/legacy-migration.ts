// Перенос установки версии 1.x (папка со старой панелью) в новую установку 2.0.
//
// Принципы:
//  - Старая папка НЕ изменяется: из неё только читаются config.json и server.db.
//  - Большие данные (серверы, резервные копии, логи) НЕ копируются. Относительные пути из старого config.json
//    (например ./servers) превращаются в абсолютные и указывают на прежнее место. Рабочие папки приложений
//    в базе и так хранятся полными путями, поэтому приложения продолжают видеть свои файлы.
//  - Перед переносом сохраняются исходные config.json и server.db в папку backup-before-2.0 новой установки.
//  - Перенос откажется работать, если в новой установке уже есть config.json или данные — чтобы ничего не смешать.

import fs from 'node:fs';
import path from 'node:path';
import { loadConfig, preparePaths, writeJsonAtomic } from '../config/config-store.ts';
import { openDatabase } from '../db/database.ts';
import { importLegacyDatabase, type ImportReport } from '../db/legacy-import.ts';

export interface MigrationReport {
  warnings: string[];
  keptInPlace: string[];
  import: ImportReport | null;
  backupDir: string;
}

const STORAGE_KEYS: Array<[key: string, fallback: string]> = [
  ['fileRoot', './servers'], ['backupRoot', './storage/backups'], ['logRoot', './storage/logs'], ['uploadRoot', './storage/uploads'],
];

/** Путь Windows (E:\...) или абсолютный путь системы остаётся как есть, относительный привязывается к старой папке. */
function absolutize(from: string, value: string): string {
  return /^[A-Za-z]:[\\/]/.test(value) || path.isAbsolute(value) ? value : path.resolve(from, value);
}

export function migrateFromLegacy(options: { from: string; to: string }): MigrationReport {
  const from = path.resolve(options.from);
  const to = path.resolve(options.to);
  const oldConfigFile = path.join(from, 'config.json');
  const oldDbFile = path.join(from, 'server.db');
  const newConfigFile = path.join(to, 'config.json');

  if (!fs.existsSync(oldConfigFile) && !fs.existsSync(oldDbFile)) {
    throw new Error(`В папке «${from}» не найдено ни config.json, ни server.db — это не установка Server Manager.`);
  }
  if (from === to) throw new Error('Новая установка должна находиться в другой папке, а не в старой.');
  if (fs.existsSync(newConfigFile)) throw new Error(`В «${to}» уже есть config.json. Перенос не выполняется, чтобы ничего не перезаписать. Уберите его или выберите пустую папку.`);
  if (fs.existsSync(path.join(to, 'data', 'panel.db'))) throw new Error(`В «${to}» уже есть база данных. Перенос возможен только в пустую установку.`);

  const backupDir = path.join(to, 'backup-before-2.0');
  fs.mkdirSync(backupDir, { recursive: true });

  // 1. Настройки: исходный файл — в копию, а в новую установку — его вариант с абсолютными путями.
  let oldRaw: Record<string, any> = {};
  if (fs.existsSync(oldConfigFile)) {
    fs.copyFileSync(oldConfigFile, path.join(backupDir, 'config.json.original'));
    let text = fs.readFileSync(oldConfigFile, 'utf8');
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    try { oldRaw = JSON.parse(text); } catch (error) {
      throw new Error(`Старый config.json не удалось прочитать (${(error as Error).message}). Исправьте его и повторите перенос. Ничего не изменено.`);
    }
  }
  const keptInPlace: string[] = [];
  for (const [key, fallback] of STORAGE_KEYS) {
    const value = typeof oldRaw[key] === 'string' && oldRaw[key] ? oldRaw[key] : fallback;
    const absolute = absolutize(from, value);
    if (typeof oldRaw[key] === 'string' || fs.existsSync(absolute)) {
      oldRaw[key] = absolute;
      keptInPlace.push(`${key}: ${absolute}`);
    }
  }
  // Если у старой установки не было ни одного из характерных ключей, loadConfig создал бы чистую конфигурацию вместо переноса.
  if (oldRaw.port === undefined && !Object.keys(oldRaw).some(key => key !== 'configVersion')) oldRaw.port = 80;
  const newDbFile = path.join(to, 'data', 'panel.db');
  // Если что-то пойдёт не так после записи нового config.json, откатываем созданное: иначе повторный запуск
  // отказался бы работать из-за «уже существующего» файла. Папка backup-before-2.0 остаётся — она ничему не мешает.
  const rollback = () => {
    for (const suffix of ['', '-wal', '-shm']) fs.rmSync(newDbFile + suffix, { force: true });
    fs.rmSync(newConfigFile, { force: true });
  };

  let loaded;
  let imported: ImportReport | null = null;
  try {
    writeJsonAtomic(newConfigFile, oldRaw);
    loaded = loadConfig(newConfigFile);
    const paths = preparePaths(loaded.config, to);

    // 2. База данных
    const db = openDatabase(path.join(paths.dataDir, 'panel.db'));
    try {
      if (fs.existsSync(oldDbFile)) imported = importLegacyDatabase(db, oldDbFile, { backupParent: backupDir });
    } finally {
      db.close();
    }
  } catch (error) {
    rollback();
    throw error;
  }
  return { warnings: loaded.warnings, keptInPlace, import: imported, backupDir };
}
