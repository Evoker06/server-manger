// Диски (накопители) компьютера для файлового менеджера и выбора расположения проектов.
//
// Область «диск» ({disk: 'E:\\'} в Windows, {disk: '/mnt/data'} в Linux) делает корнем файлового менеджера весь накопитель.
// Это очень сильное право (files.disks, помечено опасным), поэтому здесь же заданы границы:
//  - диск должен быть настоящим накопителем из списка (Windows: буква диска, которой отвечает система; Linux: точка монтирования);
//  - системные каталоги закрыты, даже если диск открыт целиком: Windows, Program Files, «System Volume Information», корзина;
//    Linux — /proc, /sys, /dev, /boot, /run и файлы паролей. Служебные файлы самой панели закрывает path-guard независимо от этого;
//  - свободное имя диска от пользователя нормализуется (d: → D:\), произвольный путь вместо диска не принимается.
// Список дисков кэшируется; страница «Файлы» запрашивает его свежим. mountRoot() — синхронный, потому что его вызывает path-guard.

import fs from 'node:fs';
import path from 'node:path';
import type { DiskInfo } from '../monitoring/system-monitor.ts';

export interface DiskEntry extends DiskInfo {
  /** Значение для scope.disk. */
  id: string;
  /** На диске находится операционная система. */
  system: boolean;
}

export interface DiskRegistryOptions {
  load: (force: boolean) => Promise<DiskInfo[]>;
  platform?: string;
  env?: NodeJS.ProcessEnv;
  /** Проверка существования пути; подменяется в тестах. */
  exists?: (target: string) => boolean;
}

const WINDOWS_BLOCKED_TOP = new Set(['system volume information', '$recycle.bin', 'recovery', 'config.msi', '$windows.~bt', '$windows.~ws', 'pagefile.sys', 'hiberfil.sys', 'swapfile.sys']);
const LINUX_BLOCKED = ['/proc', '/sys', '/dev', '/boot', '/run', '/etc/shadow', '/etc/gshadow', '/etc/sudoers', '/etc/sudoers.d'];
const MAC_BLOCKED = ['/System', '/dev', '/private/var/db', '/Library/Keychains'];

export class DiskRegistry {
  private opts: DiskRegistryOptions;
  private cache: DiskEntry[] = [];
  private platform: string;
  private env: NodeJS.ProcessEnv;
  private exists: (target: string) => boolean;

  constructor(options: DiskRegistryOptions) {
    this.opts = options;
    this.platform = options.platform ?? process.platform;
    this.env = options.env ?? process.env;
    this.exists = options.exists ?? (target => { try { return fs.existsSync(target); } catch { return false; } });
  }

  private get windows(): boolean { return this.platform === 'win32'; }
  private same(a: string, b: string): boolean { return this.windows ? a.toLowerCase() === b.toLowerCase() : a === b; }

  /** Приводит запись диска к единому виду: «d:» → «D:\», «/mnt/data/» → «/mnt/data». null — это не диск. */
  normalize(input: unknown): string | null {
    if (typeof input !== 'string' || !input.trim() || input.includes('\0')) return null;
    const text = input.trim();
    if (this.windows) {
      const match = /^([A-Za-z]):[\\/]*$/.exec(text);
      return match ? `${match[1].toUpperCase()}:\\` : null;
    }
    if (!path.isAbsolute(text)) return null;
    const resolved = path.resolve(text);
    return resolved;
  }

  async refresh(force = true): Promise<DiskEntry[]> {
    const raw = await this.opts.load(force);
    const systemDrive = (this.env.SystemDrive || 'C:').toUpperCase();
    this.cache = raw.map(disk => {
      const id = this.normalize(disk.mount) ?? disk.mount;
      const system = this.windows ? id.toUpperCase().startsWith(systemDrive) : id === '/';
      return { ...disk, mount: id, id, system };
    });
    return this.cache;
  }

  list(): DiskEntry[] { return this.cache; }

  /** Корень диска по записи пользователя или null. Синхронный: вызывается из path-guard. */
  mountRoot(disk: string): string | null {
    const wanted = this.normalize(disk);
    if (!wanted) return null;
    const known = this.cache.find(entry => this.same(entry.id, wanted));
    if (known) return known.id;
    // Windows: буква диска, которой система отвечает, — это диск, даже если он подключён уже после последнего обновления списка
    if (this.windows && this.exists(wanted)) return wanted;
    return null;
  }

  /** Системные каталоги, закрытые даже при открытом диске. */
  blocked(realPath: string): boolean {
    if (this.windows) {
      const lower = realPath.toLowerCase().replace(/\//g, '\\');
      const protectedRoots = [this.env.SystemRoot, this.env.windir, this.env.ProgramFiles, this.env['ProgramFiles(x86)'], this.env.ProgramW6432].filter(Boolean).map(p => String(p).toLowerCase().replace(/[\\/]+$/, ''));
      if (protectedRoots.some(root => lower === root || lower.startsWith(root + '\\'))) return true;
      const top = lower.replace(/^[a-z]:\\?/, '').split('\\')[0];
      return WINDOWS_BLOCKED_TOP.has(top);
    }
    const list = this.platform === 'darwin' ? MAC_BLOCKED : LINUX_BLOCKED;
    return list.some(entry => realPath === entry || realPath.startsWith(entry + '/'));
  }
}
