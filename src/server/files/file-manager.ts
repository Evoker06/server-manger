// Файловый менеджер: просмотр папок, чтение и сохранение текстовых файлов, создание, переименование, подготовка скачивания.
// Все пути проходят через pathGuard (папка/приложение/диск, защита от выхода за пределы и от секретов панели).
// Операции, которые меняют расположение файлов, учитывают приложения (см. app-impact.ts): рабочие папки переименованных проектов
// обновляются автоматически, а то, что сломает приложение (файл запуска), требует подтверждения.

import { describeChanges, lineChanges } from './line-diff.ts';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type { Db } from '../db/database.ts';
import { UserError } from '../common/errors.ts';
import type { PathGuard, Scope, UserLike } from './path-guard.ts';
import { describeFsError } from './path-guard.ts';
import { findAffectedApps, relocatePaths, type AppRef } from './app-impact.ts';
import type { ArchivePlan } from './zip-download.ts';

export interface FileEntry { name: string; kind: 'dir' | 'file' | 'link' | 'other'; size: number; mtimeMs: number }
export interface Listing { path: string; parent: string | null; entries: FileEntry[]; total: number; offset: number; truncated: boolean }
export interface TextFile { content: string; size: number; etag: string; bom: boolean; lineEnding: 'crlf' | 'lf' }

export interface FileManagerDeps {
  db: Db;
  pathGuard: PathGuard;
  isAppRunning: (appId: number) => boolean;
  audit: (username: string, action: string, details: string, ip?: string) => void;
  textEditMaxBytes: number;
  platform?: string;
}

type Actor = UserLike & { username: string };

const BINARY_SNIFF_BYTES = 8192;
const STAT_BATCH = 64;
const MAX_LIST_LIMIT = 5000;

/** Имя одного файла или папки (не путь!). Разделители и служебные имена запрещены. */
export function assertValidName(name: unknown, platform: string = process.platform): string {
  if (typeof name !== 'string' || !name) throw new UserError('Введите имя', 400, 'invalid_name');
  if (name.length > 255) throw new UserError('Слишком длинное имя (максимум 255 символов)', 400, 'invalid_name');
  if (name === '.' || name === '..') throw new UserError('Недопустимое имя', 400, 'invalid_name');
  if (/[\\/\0]/.test(name) || /[\u0000-\u001f]/.test(name)) throw new UserError('Имя не может содержать «/», «\\» и управляющие символы', 400, 'invalid_name');
  if (platform === 'win32') {
    if (/[:*?"<>|]/.test(name)) throw new UserError('Имя не может содержать символы : * ? " < > |', 400, 'invalid_name');
    if (/^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i.test(name)) throw new UserError('Это имя зарезервировано Windows', 400, 'invalid_name');
    if (/[. ]$/.test(name)) throw new UserError('Имя не может заканчиваться точкой или пробелом', 400, 'invalid_name');
  }
  return name;
}

const etagFor = (stats: fs.Stats): string => `${stats.size}:${Math.floor(stats.mtimeMs)}`;

export class FileManager {
  private deps: FileManagerDeps;
  private platform: string;

  constructor(deps: FileManagerDeps) {
    this.deps = deps;
    this.platform = deps.platform ?? process.platform;
  }

  private root(user: UserLike, scope: Scope | undefined): string { return path.resolve(this.deps.pathGuard.resolveRoot(scope, user)); }

  private relative(root: string, absolute: string): string { return path.relative(root, absolute).split(path.sep).join('/'); }

  private apps(): AppRef[] {
    const rows = this.deps.db.prepare('SELECT id, name, working_dir, runtime_path, command FROM apps').all() as unknown as AppRef[];
    return rows.map(row => ({ ...row, running: this.deps.isAppRunning(row.id) }));
  }

  private async statOrThrow(absolute: string): Promise<fs.Stats> {
    try { return await fs.promises.stat(absolute); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new UserError('Файл или папка не найдены', 404, 'not_found');
      throw error;
    }
  }

  /** Содержимое папки. Крупные папки отдаются страницами (offset/limit), чтобы браузер не получал сотни тысяч строк сразу. */
  async list(user: UserLike, input: { scope?: Scope; path?: string; query?: string; offset?: number; limit?: number }): Promise<Listing> {
    const root = this.root(user, input.scope);
    const dir = this.deps.pathGuard.resolveInside(root, input.path ?? '');
    const stats = await this.statOrThrow(dir);
    if (!stats.isDirectory()) throw new UserError('Это файл, а не папка', 400, 'not_a_directory');

    const needle = (input.query ?? '').trim().toLowerCase();
    const names = (await fs.promises.readdir(dir))
      .filter(name => !this.deps.pathGuard.isPanelTempName(name))
      .filter(name => !this.deps.pathGuard.isProtectedPath(path.join(dir, name)))
      .filter(name => !needle || name.toLowerCase().includes(needle));

    const entries: FileEntry[] = [];
    for (let i = 0; i < names.length; i += STAT_BATCH) {
      const batch = await Promise.all(names.slice(i, i + STAT_BATCH).map(async (name): Promise<FileEntry | null> => {
        try {
          const info = await fs.promises.lstat(path.join(dir, name)); // lstat: ссылка показывается как ссылка, а не как её цель
          const kind = info.isSymbolicLink() ? 'link' : info.isDirectory() ? 'dir' : info.isFile() ? 'file' : 'other';
          return { name, kind, size: kind === 'file' ? info.size : 0, mtimeMs: Math.floor(info.mtimeMs) };
        } catch { return null; } // файл исчез между чтением списка и запросом сведений
      }));
      entries.push(...batch.filter((entry): entry is FileEntry => entry !== null));
    }
    // Папки вперёд, затем по имени с учётом чисел (файл2 раньше файл10)
    entries.sort((a, b) => (a.kind === 'dir' ? 0 : 1) - (b.kind === 'dir' ? 0 : 1) || a.name.localeCompare(b.name, 'ru', { numeric: true, sensitivity: 'base' }));

    const offset = Math.max(0, Math.floor(input.offset ?? 0));
    const limit = Math.min(MAX_LIST_LIMIT, Math.max(1, Math.floor(input.limit ?? 1000)));
    const rel = this.relative(root, dir);
    return {
      path: rel, parent: rel === '' ? null : rel.split('/').slice(0, -1).join('/'),
      entries: entries.slice(offset, offset + limit), total: entries.length, offset, truncated: offset + limit < entries.length,
    };
  }

  /** Читает текстовый файл для редактора. Бинарные файлы, не-UTF-8 и слишком большие отклоняются понятным сообщением. */
  async readText(user: UserLike, input: { scope?: Scope; path: string }): Promise<TextFile> {
    const file = this.deps.pathGuard.resolveInside(this.root(user, input.scope), input.path);
    const stats = await this.statOrThrow(file);
    if (!stats.isFile()) throw new UserError('Это папка, а не файл', 400, 'not_a_file');
    if (stats.size > this.deps.textEditMaxBytes) {
      throw new UserError(`Файл слишком большой для редактора (${Math.round(stats.size / 1048576)} МБ, предел ${Math.round(this.deps.textEditMaxBytes / 1048576)} МБ). Скачайте его.`, 413, 'too_large_to_edit');
    }
    const buffer = await fs.promises.readFile(file);
    if (buffer.subarray(0, BINARY_SNIFF_BYTES).includes(0)) throw new UserError('Это бинарный файл, его нельзя открыть как текст', 415, 'binary_file');
    const bom = buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf;
    let content: string;
    try { content = new TextDecoder('utf-8', { fatal: true }).decode(bom ? buffer.subarray(3) : buffer); } catch {
      throw new UserError('Файл не в кодировке UTF-8: открыть его как текст нельзя, чтобы не испортить содержимое', 415, 'not_utf8');
    }
    return { content, size: stats.size, etag: etagFor(stats), bom, lineEnding: content.includes('\r\n') ? 'crlf' : 'lf' };
  }

  /**
   * Сохраняет текст. expectedEtag — то, что редактор получил при открытии: если файл с тех пор изменили (другой человек,
   * сам сервер Minecraft), сохранение отклоняется (409), а не затирает чужие правки.
   * Запись атомарная: сначала во временный файл рядом, потом переименование — оборвавшееся сохранение не оставит половину файла.
   */
  async saveText(user: Actor, input: { scope?: Scope; path: string; content: string; expectedEtag: string; bom?: boolean }, ip?: string): Promise<{ etag: string; size: number }> {
    const file = this.deps.pathGuard.resolveInside(this.root(user, input.scope), input.path);
    const stats = await this.statOrThrow(file);
    if (!stats.isFile()) throw new UserError('Это папка, а не файл', 400, 'not_a_file');
    if (typeof input.content !== 'string') throw new UserError('Содержимое должно быть текстом', 400, 'invalid_request');
    const body = Buffer.concat([input.bom ? Buffer.from([0xef, 0xbb, 0xbf]) : Buffer.alloc(0), Buffer.from(input.content, 'utf8')]);
    if (body.length > this.deps.textEditMaxBytes) throw new UserError('Текст слишком большой для сохранения из редактора', 413, 'too_large_to_edit');
    if (etagFor(stats) !== input.expectedEtag) {
      throw new UserError('Файл был изменён после того, как вы его открыли. Перезагрузите его и повторите правку.', 409, 'conflict', { currentEtag: etagFor(stats) });
    }

    // Отчёт об изменении для журнала: сколько строк изменено/добавлено/удалено. Старый текст читаем только для файлов, которые редактор вообще открывает.
    let report = '';
    if (stats.size <= this.deps.textEditMaxBytes) {
      try { report = describeChanges(lineChanges((await fs.promises.readFile(file)).toString('utf8').replace(/^\uFEFF/, ''), input.content)); } catch { /* отчёт необязателен */ }
    }

    const temporary = path.join(path.dirname(file), `.sm-edit-${crypto.randomBytes(6).toString('hex')}.tmp`);
    try {
      await fs.promises.writeFile(temporary, body, { mode: stats.mode & 0o777 }); // права исходного файла сохраняются
      await fs.promises.rename(temporary, file);
    } catch (error) {
      await fs.promises.rm(temporary, { force: true }).catch(() => {});
      throw new UserError(describeFsError(error), 400, 'save_failed');
    }
    const fresh = await fs.promises.stat(file);
    this.deps.audit(user.username, 'file_edit', report ? `${input.path} (${report})` : input.path, ip);
    return { etag: etagFor(fresh), size: fresh.size };
  }

  async mkdir(user: Actor, input: { scope?: Scope; path?: string; name: string }, ip?: string): Promise<{ path: string }> {
    const target = await this.newChild(user, input, 'папка');
    try { await fs.promises.mkdir(target); } catch (error) { throw this.createError(error); }
    this.deps.audit(user.username, 'file_mkdir', this.relative(this.root(user, input.scope), target), ip);
    return { path: this.relative(this.root(user, input.scope), target) };
  }

  async createFile(user: Actor, input: { scope?: Scope; path?: string; name: string }, ip?: string): Promise<{ path: string }> {
    const target = await this.newChild(user, input, 'файл');
    try { await (await fs.promises.open(target, 'wx')).close(); } catch (error) { throw this.createError(error); }
    this.deps.audit(user.username, 'file_create', this.relative(this.root(user, input.scope), target), ip);
    return { path: this.relative(this.root(user, input.scope), target) };
  }

  private async newChild(user: Actor, input: { scope?: Scope; path?: string; name: string }, what: string): Promise<string> {
    const root = this.root(user, input.scope);
    const dir = this.deps.pathGuard.resolveInside(root, input.path ?? '');
    const stats = await this.statOrThrow(dir);
    if (!stats.isDirectory()) throw new UserError('Указанный путь — не папка', 400, 'not_a_directory');
    const name = assertValidName(input.name, this.platform);
    const target = this.deps.pathGuard.resolveInside(root, this.relative(root, path.join(dir, name)));
    if (fs.existsSync(target)) throw new UserError(`Такой ${what === 'папка' ? 'папка' : 'файл'} уже существует: ${name}`, 409, 'exists');
    return target;
  }

  private createError(error: unknown): UserError {
    return (error as NodeJS.ErrnoException).code === 'EEXIST' ? new UserError('Уже существует', 409, 'exists') : new UserError(describeFsError(error), 400, 'create_failed');
  }

  /**
   * Переименование. Для приложений:
   *  - работающие блокируют операцию (файлы заняты);
   *  - рабочие папки и среды выполнения внутри переименованной папки получают новые пути автоматически;
   *  - если переименовывается файл запуска (start.bat, server.jar), приложение перестанет запускаться — нужно подтверждение.
   */
  async rename(user: Actor, input: { scope?: Scope; path: string; newName: string; acknowledgedAppIds?: number[] }, ip?: string): Promise<{ path: string; updatedApps: Array<{ id: number; name: string }>; warnings: string[] }> {
    const root = this.root(user, input.scope);
    const from = this.deps.pathGuard.resolveInside(root, input.path);
    if (from === root) throw new UserError('Нельзя переименовать корневую папку', 400, 'invalid_request');
    if (this.deps.pathGuard.isPanelAncestor(from)) throw new UserError('Это папка самой панели (или её родитель) — переименовывать её нельзя', 403, 'forbidden');
    await this.statOrThrow(from);
    const name = assertValidName(input.newName, this.platform);
    const to = this.deps.pathGuard.resolveInside(root, this.relative(root, path.join(path.dirname(from), name)));
    if (to === from) throw new UserError('Новое имя совпадает со старым', 400, 'invalid_name');
    const caseOnly = this.platform === 'win32' && to.toLowerCase() === from.toLowerCase(); // «a» → «A» на Windows — это то же самое место
    if (fs.existsSync(to) && !caseOnly) throw new UserError(`Уже существует: ${name}`, 409, 'exists');

    const impacts = findAffectedApps(this.apps(), [from], { platform: this.platform });
    const running = impacts.filter(impact => impact.running);
    if (running.length) throw new UserError(`Сначала остановите приложения: ${[...new Set(running.map(i => `«${i.appName}»`))].join(', ')}`, 409, 'apps_running', { apps: impacts });
    const breaking = impacts.filter(impact => impact.kind !== 'working_dir');
    const acknowledged = new Set(input.acknowledgedAppIds ?? []);
    if (breaking.some(impact => !acknowledged.has(impact.appId))) {
      throw new UserError('Переименование сломает запуск приложений. Подтвердите, чтобы продолжить.', 409, 'apps_use_directory', { apps: breaking });
    }

    try { await fs.promises.rename(from, to); } catch (error) { throw new UserError(describeFsError(error), 400, 'rename_failed'); }
    const updatedApps = relocatePaths(this.deps.db, from, to, { platform: this.platform });
    const warnings = breaking.map(impact => impact.message);
    // Приложения, у которых команда запуска содержит старый полный путь текстом, панель исправить не может
    for (const app of this.apps()) if (app.command && app.command.includes(from)) warnings.push(`В команде запуска «${app.name}» указан прежний путь — проверьте её`);
    this.deps.audit(user.username, 'file_rename', `${input.path} → ${name}${updatedApps.length ? `; обновлены пути приложений: ${updatedApps.map(a => a.name).join(', ')}` : ''}`, ip);
    return { path: this.relative(root, to), updatedApps, warnings };
  }

  /**
   * Подготовка скачивания папки (или нескольких элементов) архивом. maxItems — предел числа ВЫБРАННЫХ элементов (настройка limits.maxZipItems);
   * сам архив строится потоком и размером не ограничен.
   */
  async prepareArchive(user: UserLike, input: { scope?: Scope; paths: string[] }, maxItems: number): Promise<ArchivePlan> {
    if (!Array.isArray(input.paths) || input.paths.length === 0) throw new UserError('Выберите, что скачать', 400, 'invalid_request');
    if (input.paths.length > maxItems) throw new UserError(`За один раз можно скачать не больше ${maxItems} элементов (настройка limits.maxZipItems)`, 400, 'too_many_items');
    const root = this.root(user, input.scope);
    const roots: ArchivePlan['roots'] = [];
    const names = new Set<string>();
    for (const relative of input.paths) {
      const absolute = this.deps.pathGuard.resolveInside(root, relative);
      const stats = await this.statOrThrow(absolute);
      const name = path.basename(absolute) || 'files';
      if (names.has(name)) throw new UserError(`Среди выбранных элементов есть одинаковые имена: ${name}`, 400, 'duplicate_names');
      names.add(name);
      roots.push({ absolute, name, isDirectory: stats.isDirectory() });
    }
    const single = roots.length === 1 ? roots[0].name : (path.basename(root) || 'files');
    return {
      name: `${single}.zip`, roots,
      skip: (absolute, name) => this.deps.pathGuard.isPanelTempName(name) || this.deps.pathGuard.isProtectedPath(absolute),
    };
  }

  /** Проверяет файл перед скачиванием и возвращает его реальный путь. */
  async prepareDownload(user: UserLike, input: { scope?: Scope; path: string }): Promise<{ absolute: string; name: string }> {
    const absolute = this.deps.pathGuard.resolveInside(this.root(user, input.scope), input.path);
    const stats = await this.statOrThrow(absolute);
    if (!stats.isFile()) throw new UserError('Скачать можно только файл (папку — через /api/files/archive)', 400, 'not_a_file');
    return { absolute, name: path.basename(absolute) };
  }
}
