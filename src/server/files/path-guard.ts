// Защита файловой системы. Любой путь, пришедший от пользователя, проходит через resolveInside():
//  - нельзя выйти за пределы выбранной корневой папки («../», абсолютные пути, символьные ссылки);
//  - закрыты секреты панели (config.json, база данных) и её служебные папки;
//  - в Windows запрещены недопустимые имена (CON, NUL, символы : * ? " < > |).
//
// Модуль не знает ни про HTTP, ни про базу данных: всё нужное ему передаётся при создании.
// Поэтому его можно проверять тестами на обычной временной папке.

import fs from 'node:fs';
import path from 'node:path';
import { UserError } from '../common/errors.ts';

const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;
const WINDOWS_FORBIDDEN_CHARS = /[:*?"<>|]/;
const PANEL_SECRET_FILES = /^(config\.json|server\.db|panel\.db)(-wal|-shm|-journal)?([.-](bak|legacy|tmp|before-migration).*)?$/i;
const PANEL_TEMP_NAME = /^\.sm-(upload|extract|edit|copy)-/; // временные файлы загрузки, распаковки, сохранения и копирования

/** Что нужно знать об оборудовании: какие каталоги системные и какие диски доступны. */
export interface HardwareInfo {
  blocked?(realPath: string): boolean;
  mountRoot?(disk: string): string | null;
}

export interface AppDirectoryInfo {
  working_dir: string;
}

export interface PathGuardOptions {
  /** Папка самой панели: в ней лежат config.json и база данных. */
  panelRoot: string;
  /** Хранилище проектов — корень раздела «Файлы» по умолчанию. */
  fileRoot: string;
  /** Служебные папки и файлы панели, закрытые целиком (данные, загрузки, журналы панели…). */
  protectedPaths?: string[];
  hardware?: HardwareInfo;
  /** Разрешить символические ссылки за пределы корня. Опасно, по умолчанию нет. */
  allowExternalLinks?: boolean;
  findApp?: (id: number) => AppDirectoryInfo | undefined;
  /** Подменяется только в тестах, чтобы проверить правила Windows на любой системе. */
  platform?: string;
}

export interface UserLike {
  permissions: Set<string>;
}

export interface Scope {
  app?: string | number;
  disk?: string;
}

const isWindows = (platform: string): boolean => platform === 'win32';

/** Сравнение путей: в Windows регистр не важен. */
export function comparable(value: string, platform: string = process.platform): string {
  return isWindows(platform) ? value.toLowerCase() : value;
}

/** target лежит внутри root или равен ему. Проверка по границе папки: /srv/mc2 НЕ внутри /srv/mc. */
export function isInside(root: string, target: string, platform: string = process.platform): boolean {
  const rootPath = comparable(path.resolve(root), platform);
  const targetPath = comparable(path.resolve(target), platform);
  const withSeparator = rootPath.endsWith(path.sep) ? rootPath : rootPath + path.sep;
  return targetPath === rootPath || targetPath.startsWith(withSeparator);
}

/** Настоящий путь ближайшей существующей папки: нужен, чтобы увидеть символьную ссылку ещё до создания файла. */
function realPathOfNearestExisting(target: string): string {
  let probe = target;
  while (!fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  return fs.realpathSync(probe);
}

/** Понятное сообщение вместо технического кода ошибки файловой системы. */
export function describeFsError(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  const messages: Record<string, string> = {
    ENOENT: 'Файл или папка не найдены',
    EACCES: 'Нет доступа (файл занят, защищён или не хватает прав)',
    EPERM: 'Нет доступа (файл занят, защищён или не хватает прав)',
    EBUSY: 'Файл занят другим процессом',
    ENOTEMPTY: 'Папка не пуста',
    EEXIST: 'Уже существует',
    ENOSPC: 'Недостаточно места на диске',
    EROFS: 'Диск доступен только для чтения',
    EFBIG: 'Файл слишком большой для файловой системы этого диска (FAT32 не принимает файлы больше 4 ГБ)',
    EISDIR: 'Это папка, а не файл',
    ENOTDIR: 'Это файл, а не папка',
    ENAMETOOLONG: 'Слишком длинное имя',
    EMFILE: 'Слишком много открытых файлов, попробуйте ещё раз',
  };
  if (code && messages[code]) return messages[code];
  if (error instanceof UserError) return error.message;
  return 'Ошибка файловой операции'; // подробности (пути, коды) уходят только в журнал сервера, а не в ответ браузеру
}

export function createPathGuard(options: PathGuardOptions) {
  const platform = options.platform ?? process.platform;
  const panelRoot = path.resolve(options.panelRoot);
  const protectedPaths = (options.protectedPaths ?? []).map(p => path.resolve(p));
  const isSystemBlocked = (real: string): boolean => !!options.hardware?.blocked?.(real);

  /** Секреты панели и служебные каталоги. */
  function isProtectedPath(absolutePath: string): boolean {
    const resolved = path.resolve(absolutePath);
    if (comparable(path.dirname(resolved), platform) === comparable(panelRoot, platform) && PANEL_SECRET_FILES.test(path.basename(resolved))) return true;
    return protectedPaths.some(protectedPath => isInside(protectedPath, resolved, platform));
  }

  /** Папка панели или её родитель: их нельзя удалять, переименовывать и перемещать. */
  const isPanelAncestor = (absolutePath: string): boolean => isInside(absolutePath, panelRoot, platform);

  /** Скрытые временные файлы панели не показываются в списках. */
  const isPanelTempName = (name: string): boolean => PANEL_TEMP_NAME.test(name);

  /** Главная проверка пути. Возвращает абсолютный путь или бросает UserError. */
  function resolveInside(root: string, relativePath: unknown): string {
    const rootPath = path.resolve(root);
    const relative = typeof relativePath === 'string' ? relativePath : relativePath == null ? '' : String(relativePath);
    if (relative.includes('\0')) throw new UserError('Недопустимый путь');

    if (isWindows(platform)) {
      for (const segment of relative.split(/[\\/]+/)) {
        if (segment && (WINDOWS_FORBIDDEN_CHARS.test(segment) || WINDOWS_RESERVED_NAME.test(segment))) {
          throw new UserError('Недопустимое имя: ' + segment);
        }
      }
    }

    const target = path.resolve(rootPath, relative);
    if (!isInside(rootPath, target, platform)) throw new UserError('Недопустимый путь');
    if (isProtectedPath(target)) throw new UserError('Доступ к служебным файлам панели закрыт', 403);

    // Символьные ссылки: сравниваем НАСТОЯЩИЕ пути, а не те, что написал пользователь
    const realTarget = realPathOfNearestExisting(target);
    let realRoot: string;
    try { realRoot = fs.realpathSync(rootPath); } catch { realRoot = rootPath; }

    if (isSystemBlocked(realTarget) && !isSystemBlocked(realRoot)) throw new UserError('Этот системный каталог недоступен', 403);
    if (!options.allowExternalLinks && !isInside(realRoot, realTarget, platform)) {
      throw new UserError('Символическая ссылка ведёт за пределы разрешённой папки', 403);
    }
    if (isProtectedPath(realTarget)) throw new UserError('Доступ к служебным файлам панели закрыт', 403);
    return target;
  }

  /**
   * Корневая папка для запроса. Область задаётся так: {} — хранилище проектов,
   * {app: 5} — рабочая папка приложения №5, {disk: 'D:\\'} — диск целиком (нужно право files.disks).
   */
  function resolveRoot(scope: Scope | undefined, user: UserLike | undefined): string {
    const disk = scope?.disk;
    const appId = scope?.app;
    if (disk) {
      if (appId) throw new UserError('Укажите либо приложение, либо диск');
      if (!user?.permissions.has('files.disks')) throw new UserError('Нет разрешения на работу с дисками компьютера', 403);
      const mountRoot = options.hardware?.mountRoot ? options.hardware.mountRoot(String(disk)) : null;
      if (!mountRoot) throw new UserError('Диск не найден или недоступен. Обновите список дисков.');
      if (!fs.existsSync(mountRoot)) throw new UserError('Диск недоступен: ' + mountRoot);
      return mountRoot;
    }
    const id = Number(appId);
    if (!appId || !id) return path.resolve(options.fileRoot);
    const app = options.findApp?.(id);
    if (!app) throw new UserError('Приложение не найдено', 404);
    const workingDir = path.resolve(app.working_dir);
    if (!fs.existsSync(workingDir) || !fs.statSync(workingDir).isDirectory()) {
      throw new UserError('Рабочая папка приложения не найдена. Возможно, она была удалена или диск отключён.', 404, 'working_dir_missing');
    }
    return workingDir;
  }

  const resolveScoped = (scope: Scope | undefined, relativePath: unknown, user: UserLike | undefined): string =>
    resolveInside(resolveRoot(scope, user), relativePath);

  return { resolveInside, resolveRoot, resolveScoped, isProtectedPath, isPanelAncestor, isPanelTempName };
}

export type PathGuard = ReturnType<typeof createPathGuard>;
