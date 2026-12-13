// Резервные копии приложений (ZIP): создание, восстановление, список, удаление, ограничение числа копий.
//
// Главные правила:
//  - Копия пишется во временный файл «.partial» и переименовывается в настоящее имя только при успехе: оборванная копия не выглядит готовой.
//  - Для Minecraft перед копированием мир сбрасывается на диск (save-off + save-all flush), а после — save-on. save-on отправляется
//    ВСЕГДА, даже при ошибке: иначе сервер остался бы с выключенным автосохранением мира.
//  - Файлы, занятые другим процессом, пропускаются и перечисляются, а не обрывают всю копию. Ссылки не копируются.
//  - Перед восстановлением автоматически делается страховочная копия текущего состояния (метка «pre»).
//  - При восстановлении имена из архива проверяются так же строго, как пути из интерфейса: запись «../x» или проход через ссылку
//    внутри рабочей папки не могут записать файл за её пределами; объём распаковки ограничен (защита от «архивной бомбы»).
//  - Имена файлов копий совместимы с версией 1.x (app-<номер>-<время>[-метка].zip): старые копии видны и восстанавливаются.

import fs from 'node:fs';
import path from 'node:path';
import type { ProcessManager, OutputEvent } from '../apps/process-manager.ts';
import type { AppRecord } from '../apps/app-types.ts';
import { UserError } from '../common/errors.ts';
import { ZipWriter } from '../archive/zip-writer.ts';
import { extractEntries } from '../archive/extract-entries.ts';
import { ZipError, readZipDirectory } from '../archive/zip-reader.ts';
import { describeFsError, isInside, type PathGuard } from '../files/path-guard.ts';
import type { JobControl } from '../common/jobs.ts';

export interface BackupInfo { name: string; appId: number | null; tag: string; size: number; modified: number }

export interface BackupServiceDeps {
  backupRoot: string;
  /** Папки, которые никогда не попадают в копию (даже если лежат внутри рабочей папки приложения). */
  excludeDirs: string[];
  pathGuard: PathGuard;
  manager: ProcessManager;
  findApp: (id: number) => AppRecord | undefined;
  audit: (username: string | null, action: string, details: string) => void;
  compressionLevel: number;
  maxRestoreBytes: number;
  maxRestoreFiles: number;
  /** Сколько ждать ответа сервера Minecraft на команды сохранения (миллисекунды). */
  flushTimeouts?: { saveOff: number; saveAll: number };
  now?: () => number;
}

export const BACKUP_NAME = /^app-(\d+)-(\d+)(?:-([a-z]+))?\.zip$/;
const MINECRAFT_PATTERN = /minecraft|paper|spigot|purpur|folia|fabric|forge|neoforge/i;
const YIELD_EVERY = 200;

const isMinecraft = (app: AppRecord): boolean => app.type === 'minecraft' || MINECRAFT_PATTERN.test(app.command + app.launch_json);

export interface CreateResult { name: string; size: number; modified: number; skipped: string[]; files: number }
export interface RestoreResult { safety: string; files: number; skipped: string[] }

export class BackupService {
  private deps: BackupServiceDeps;
  private busy = new Set<number>();
  private now: () => number;

  constructor(deps: BackupServiceDeps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
    fs.mkdirSync(deps.backupRoot, { recursive: true });
  }

  /* ---------- список и имена ---------- */

  list(appId?: number): BackupInfo[] {
    const result: BackupInfo[] = [];
    for (const name of fs.readdirSync(this.deps.backupRoot)) {
      if (!/\.zip$/i.test(name)) continue;
      const match = BACKUP_NAME.exec(name);
      if (appId && (!match || Number(match[1]) !== appId)) continue;
      let stats: fs.Stats;
      try { stats = fs.statSync(path.join(this.deps.backupRoot, name)); } catch { continue; }
      result.push({ name, appId: match ? Number(match[1]) : null, tag: (match && match[3]) || '', size: stats.size, modified: Math.floor(stats.mtimeMs) });
    }
    return result.sort((a, b) => b.modified - a.modified || (a.name < b.name ? 1 : -1));
  }

  /** Путь к файлу копии по имени. Имя проверяется шаблоном: «../» и посторонние файлы в папке копий недоступны. */
  fileOf(name: unknown): string {
    if (typeof name !== 'string' || !BACKUP_NAME.test(name)) throw new UserError('Недопустимое имя резервной копии', 400, 'invalid_name');
    const file = path.join(this.deps.backupRoot, name);
    if (!fs.existsSync(file)) throw new UserError('Резервная копия не найдена', 404, 'not_found');
    return file;
  }

  delete(name: unknown): void {
    fs.rmSync(this.fileOf(name), { force: true });
  }

  /**
   * Оставляет keep последних копий приложения С ТОЙ ЖЕ МЕТКОЙ (обычные — среди обычных, «auto» от расписания — среди «auto»).
   * Так копии по расписанию не стирают вручную сделанные, а страховочные («pre») и прочие метки не трогаются вообще.
   */
  prune(appId: number, keep: number, tag = ''): number {
    let removed = 0;
    for (const backup of this.list(appId).filter(b => b.tag === tag).slice(keep)) {
      try { fs.rmSync(path.join(this.deps.backupRoot, backup.name), { force: true }); removed++; } catch { /* занят — удалится в следующий раз */ }
    }
    return removed;
  }

  /* ---------- Minecraft: сохранение мира ---------- */

  private waitOutput(appId: number, pattern: RegExp, ms: number): Promise<boolean> {
    return new Promise(resolve => {
      const onOutput = (event: OutputEvent) => { if (event.appId === appId && pattern.test(event.data)) { clearTimeout(timer); this.deps.manager.off('output', onOutput); resolve(true); } };
      const timer = setTimeout(() => { this.deps.manager.off('output', onOutput); resolve(false); }, ms);
      this.deps.manager.on('output', onOutput);
    });
  }

  private async flushWorld(app: AppRecord): Promise<boolean> {
    // у найденного после перезапуска процесса нет консоли — выполнить save-off нечем
    if (!isMinecraft(app) || !this.deps.manager.isRunning(app.id) || this.deps.manager.status(app.id).adopted) return false;
    const timeouts = this.deps.flushTimeouts ?? { saveOff: 6000, saveAll: 40_000 };
    try {
      let reply = this.waitOutput(app.id, /Automatic saving is now disabled|Saving is already turned off/i, timeouts.saveOff);
      this.deps.manager.sendCommand(app.id, 'save-off');
      await reply;
      reply = this.waitOutput(app.id, /Saved the (game|world)/i, timeouts.saveAll);
      this.deps.manager.sendCommand(app.id, 'save-all flush');
      await reply;
      return true;
    } catch { return true; } // команду не удалось отправить: save-on всё равно будет отправлен в finally вызывающего
  }

  private resumeWorld(app: AppRecord): void {
    try { this.deps.manager.sendCommand(app.id, 'save-on'); } catch { /* процесс уже завершился */ }
  }

  /* ---------- создание ---------- */

  private shouldSkipDirectory(full: string): boolean {
    const base = path.basename(full);
    return this.deps.excludeDirs.some(dir => path.resolve(dir) === path.resolve(full)) || base === '.sm-old' || base.startsWith('.sm-extract-');
  }

  private shouldSkipFile(name: string): boolean {
    return name === 'session.lock' || /^\.sm-(upload|extract|edit|copy)-/.test(name); // session.lock Minecraft пересоздаёт; в Windows он заблокирован
  }

  async create(appId: number, options: { tag?: string; keep?: number; control?: JobControl; username?: string } = {}): Promise<CreateResult> {
    const app = this.deps.findApp(appId);
    if (!app) throw new UserError('Приложение не найдено', 404, 'not_found');
    const source = path.resolve(app.working_dir);
    let isDirectory = false;
    try { isDirectory = fs.statSync(source).isDirectory(); } catch { /* нет папки */ }
    if (!isDirectory) throw new UserError(`Рабочая папка не найдена: ${source}`, 409, 'working_dir_missing');
    if (this.busy.has(appId)) throw new UserError('Резервная копия этого приложения уже создаётся', 409, 'backup_in_progress');
    if (options.tag !== undefined && !/^[a-z]{1,12}$/.test(options.tag)) throw new UserError('Метка копии — до 12 латинских букв', 400, 'invalid_request');

    this.busy.add(appId);
    const control = options.control;
    const name = `app-${appId}-${this.now()}${options.tag ? '-' + options.tag : ''}.zip`;
    const finalPath = path.join(this.deps.backupRoot, name);
    const partial = finalPath + '.partial';
    const skipped: string[] = [];
    let flushed = false;
    let stream: fs.WriteStream | null = null;
    try {
      control?.setPhase('flush');
      flushed = await this.flushWorld(app);
      control?.setPhase('archive');

      stream = fs.createWriteStream(partial);
      const zip = new ZipWriter(stream, {
        level: this.deps.compressionLevel, signal: control?.signal,
        onProgress: bytes => control?.setBytes(bytes), onSkip: (entry, reason) => skipped.push(`${entry} (${reason})`),
      });
      let seen = 0;
      let files = 0;
      const walk = async (dir: string, relative: string): Promise<void> => {
        let entries: fs.Dirent[];
        try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { skipped.push(`${relative || '.'} (папка недоступна)`); return; }
        entries.sort((a, b) => (a.name < b.name ? -1 : 1));
        for (const entry of entries) {
          if (++seen % YIELD_EVERY === 0) await new Promise<void>(resolve => setImmediate(resolve)); // панель не «замирает» на больших папках
          control?.signal.throwIfAborted();
          const full = path.join(dir, entry.name);
          const rel = relative ? `${relative}/${entry.name}` : entry.name;
          if (entry.isSymbolicLink()) { skipped.push(`${rel} (ссылка)`); continue; }
          if (entry.isDirectory()) {
            if (this.shouldSkipDirectory(full)) continue;
            const stats = await fs.promises.stat(full).catch(() => null);
            await zip.addDirectory(rel, stats?.mtime);
            await walk(full, rel);
          } else if (entry.isFile()) {
            if (this.shouldSkipFile(entry.name)) continue;
            if (await zip.addFile(rel, full)) { files++; control?.setFiles(files); }
          }
        }
      };
      await walk(source, '');
      await zip.finish();
      await fs.promises.rename(partial, finalPath);

      const stats = fs.statSync(finalPath);
      if (options.keep) this.prune(appId, options.keep, options.tag ?? '');
      this.deps.audit(options.username ?? null, 'backup_create', `${app.name}: ${name}`);
      return { name, size: stats.size, modified: Math.floor(stats.mtimeMs), skipped, files };
    } catch (error) {
      stream?.destroy();
      await fs.promises.rm(partial, { force: true }).catch(() => {});
      if (error instanceof UserError) throw error;
      if ((error as Error).name === 'AbortError') throw error;
      throw new UserError(describeFsError(error), 500, 'backup_failed');
    } finally {
      this.busy.delete(appId);
      if (flushed) this.resumeWorld(app); // автосохранение мира включается обратно в любом случае
    }
  }

  /* ---------- восстановление ---------- */

  async restore(appId: number, name: unknown, options: { control?: JobControl; username?: string } = {}): Promise<RestoreResult> {
    const app = this.deps.findApp(appId);
    if (!app) throw new UserError('Приложение не найдено', 404, 'not_found');
    const file = this.fileOf(name);
    const match = BACKUP_NAME.exec(String(name)) as RegExpExecArray;
    if (Number(match[1]) !== appId) throw new UserError('Эта резервная копия создана для другого приложения', 400, 'wrong_app');
    if (this.deps.manager.isRunning(appId)) throw new UserError('Сначала остановите приложение', 409, 'app_running');

    const target = path.resolve(app.working_dir);
    await fs.promises.mkdir(target, { recursive: true });
    const control = options.control;

    // Страховка: текущее состояние сохраняется ДО любых изменений. Если восстановление пойдёт не так, к нему можно вернуться.
    control?.setPhase('safety');
    const safety = await this.create(appId, { tag: 'pre', username: options.username });

    control?.setPhase('restore');
    let entries;
    try { entries = await readZipDirectory(file, { maxEntries: this.deps.maxRestoreFiles }); } catch (error) {
      throw new UserError(`Копию нельзя прочитать: ${(error as Error).message}. Страховочная копия: ${safety.name}`, 400, 'bad_archive');
    }
    let outcome;
    try {
      outcome = await extractEntries({
        file, entries, budgetBytes: this.deps.maxRestoreBytes, signal: control?.signal, onFile: files => control?.setFiles(files),
        // Тот же охранник путей, что и в файловом менеджере: проход через ссылку внутри рабочей папки и служебные файлы панели закрыты
        resolve: relative => {
          const destination = this.deps.pathGuard.resolveInside(target, relative);
          if (!isInside(target, destination)) throw new ZipError(`Запись «${relative}» выходит за пределы папки приложения`);
          return destination;
        },
      });
    } catch (error) {
      if ((error as Error).name === 'AbortError') throw error;
      if (error instanceof ZipError) throw new UserError(`${error.message}. Восстановление остановлено, часть файлов могла быть заменена. Страховочная копия: ${safety.name}`, 400, 'bad_archive');
      if (error instanceof UserError) throw error;
      throw new UserError(`${describeFsError(error)}. Страховочная копия: ${safety.name}`, 500, 'restore_failed');
    }
    this.deps.audit(options.username ?? null, 'backup_restore', `${app.name}: ${name}`);
    return { safety: safety.name, files: outcome.files, skipped: outcome.skipped };
  }
}
