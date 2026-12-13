// Запущено ли приложение без ведома панели (вручную или ещё до обновления панели). Надёжно это определяется для Minecraft:
// работающий сервер держит блокировку файла world/session.lock, а второй запуск в той же папке опасен для мира.

import fs from 'node:fs';
import path from 'node:path';

function isLocked(file: string): { pid?: number } | null {
  if (process.platform === 'linux') {
    const inode = String(fs.statSync(file).ino);
    for (const line of fs.readFileSync('/proc/locks', 'utf8').split('\n')) {
      const fields = line.trim().split(/\s+/); // «1: POSIX ADVISORY WRITE <pid> <maj:min:inode> …»
      if (fields[5]?.split(':')[2] === inode) return { pid: Number(fields[4]) };
    }
    return null;
  }
  if (process.platform !== 'win32') return null;
  // Windows: занятую Java часть файла прочитать нельзя
  let fd: number | null = null;
  try {
    fd = fs.openSync(file, 'r+');
    fs.readSync(fd, Buffer.alloc(1), 0, 1, 0);
    return null;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EBUSY' ? {} : null;
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

/** Причина, по которой запускать нельзя, или null. */
export function findExternalInstance(workingDir: string): string | null {
  try {
    const dir = path.resolve(workingDir);
    const properties = fs.readFileSync(path.join(dir, 'server.properties'), 'utf8');
    const level = /^level-name=(.*)$/m.exec(properties)?.[1].trim() || 'world';
    const lock = isLocked(path.join(dir, level, 'session.lock'));
    if (!lock) return null;
    return `Сервер из этой папки уже запущен${lock.pid ? ` (PID ${lock.pid})` : ''}: мир «${level}» занят другим процессом. Вторую копию панель не запускает. Закройте работающий сервер (или завершите java.exe в диспетчере задач) и повторите.`;
  } catch {
    return null; // не Minecraft или мира ещё нет
  }
}
