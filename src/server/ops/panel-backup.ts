// Резервные копии самой панели: база данных и config.json. Без них потеряются пользователи, права, приложения и задачи.
//
// Копия базы делается командой SQLite «VACUUM INTO»: она согласованна, даже если панель в этот момент пишет в базу
// (простое копирование файла работающей базы в режиме WAL могло бы дать повреждённую копию).
// Каждая копия — отдельная папка panel-ГГГГММДД-ЧЧММСС с файлами panel.db и config.json. Папка и файлы доступны только владельцу:
// в config.json лежат секреты (ключ агента, токены уведомлений). Восстановление — скриптом (npm run restore-panel), пока панель остановлена.

import fs from 'node:fs';
import path from 'node:path';
import type { Db } from '../db/database.ts';
import type { Logger } from '../http/http-utils.ts';

export interface PanelBackupInfo { name: string; createdAt: number; sizeBytes: number }

export interface PanelBackupOptions {
  db: Db;
  configFile: string;
  dir: string;
  settings: () => { enabled: boolean; intervalHours: number; keep: number };
  logger: Logger;
  audit: (username: string | null, action: string, details: string) => void;
  now?: () => number;
}

const NAME = /^panel-(\d{8})-(\d{6})$/;
const pad = (n: number) => String(n).padStart(2, '0');

export class PanelBackup {
  private opts: PanelBackupOptions;
  private timer: NodeJS.Timeout | null = null;
  private firstTimer: NodeJS.Timeout | null = null;
  private busy = false;
  private now: () => number;

  constructor(options: PanelBackupOptions) { this.opts = options; this.now = options.now ?? Date.now; fs.mkdirSync(options.dir, { recursive: true, mode: 0o700 }); }

  list(): PanelBackupInfo[] {
    const result: PanelBackupInfo[] = [];
    for (const name of fs.readdirSync(this.opts.dir)) {
      if (!NAME.test(name)) continue;
      try {
        const folder = path.join(this.opts.dir, name);
        const size = fs.readdirSync(folder).reduce((sum, file) => sum + fs.statSync(path.join(folder, file)).size, 0);
        result.push({ name, createdAt: fs.statSync(folder).mtimeMs, sizeBytes: size });
      } catch { /* папку удалили во время просмотра */ }
    }
    return result.sort((a, b) => b.name.localeCompare(a.name));
  }

  async create(): Promise<PanelBackupInfo> {
    if (this.busy) throw new Error('Копия панели уже создаётся');
    this.busy = true;
    const date = new Date(this.now());
    const name = `panel-${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
    const folder = path.join(this.opts.dir, name);
    const temporary = `${folder}.part`;
    try {
      fs.rmSync(temporary, { recursive: true, force: true });
      fs.mkdirSync(temporary, { recursive: true, mode: 0o700 });
      const database = path.join(temporary, 'panel.db');
      this.opts.db.exec(`VACUUM INTO '${database.replace(/'/g, "''")}'`);
      fs.chmodSync(database, 0o600);
      if (fs.existsSync(this.opts.configFile)) { fs.copyFileSync(this.opts.configFile, path.join(temporary, 'config.json')); fs.chmodSync(path.join(temporary, 'config.json'), 0o600); }
      fs.rmSync(folder, { recursive: true, force: true }); // две копии в одну секунду: новая заменяет
      fs.renameSync(temporary, folder);
      this.prune();
      this.opts.audit(null, 'panel_backup', name);
      return this.list().find(item => item.name === name) as PanelBackupInfo;
    } catch (error) {
      fs.rmSync(temporary, { recursive: true, force: true });
      throw error;
    } finally {
      this.busy = false;
    }
  }

  /** Удаляет лишние старые копии: остаётся не больше keep последних. */
  prune(): number {
    const keep = Math.max(1, this.opts.settings().keep);
    const old = this.list().slice(keep);
    for (const item of old) fs.rmSync(path.join(this.opts.dir, item.name), { recursive: true, force: true });
    return old.length;
  }

  /** Копия нужна, если включена и последней ещё нет или она старше интервала. */
  isDue(): boolean {
    const settings = this.opts.settings();
    if (!settings.enabled) return false;
    const latest = this.list()[0];
    return !latest || this.now() - latest.createdAt >= settings.intervalHours * 3_600_000;
  }

  start(checkEveryMs = 10 * 60_000, firstCheckMs = 30_000): void {
    if (this.timer) return;
    const check = () => { if (this.isDue()) this.create().catch(error => this.opts.logger.warn(`Копия панели не создана: ${error.message}`)); };
    this.firstTimer = setTimeout(check, firstCheckMs); this.firstTimer.unref();
    this.timer = setInterval(check, checkEveryMs); this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    if (this.firstTimer) clearTimeout(this.firstTimer);
    this.timer = null; this.firstTimer = null;
  }
}
