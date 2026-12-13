// Память о запущенных приложениях. Если панель упала или её окно закрыли, процессы приложений часто продолжают работать.
// Здесь они записываются в базу и потом находятся снова — чтобы панель не запустила вторую копию.

import type { Db } from '../db/database.ts';
import type { ProcessInfo } from './process-table.ts';

export interface Member { pid: number; startedMs: number; name: string }
export interface RunRecord { appId: number; rootPid: number; startedAt: number; members: Member[] }
export interface RunRegistry {
  all(): RunRecord[];
  get(appId: number): RunRecord | undefined;
  save(record: RunRecord): void;
  remove(appId: number): void;
}

const SLACK_MS = 2000;
/** Если корневой процесс уже умер, его прямыми потомками считаются только запущенные вскоре после него. */
const ORPHAN_WINDOW_MS = 10 * 60_000;
/** Служебное окно консоли Windows само по себе не означает, что приложение работает. */
const SERVICE = /^conhost(\.exe)?$/i;

export const isMeaningful = (tree: ReadonlyArray<{ name: string }>): boolean => tree.some(item => !SERVICE.test(item.name));

/** Какие из процессов компьютера принадлежат записанному запуску. */
export function findTree(record: RunRecord, table: ProcessInfo[]): ProcessInfo[] {
  const byPid = new Map(table.map(item => [item.pid, item]));
  const found = new Map<number, ProcessInfo>();
  const root = byPid.get(record.rootPid);
  const rootAlive = !!root && Math.abs(root.startedMs - record.startedAt) <= 5000;
  const reused = !!root && !rootAlive; // номер достался постороннему процессу
  if (root && rootAlive) found.set(root.pid, root);
  for (const member of record.members) {
    const item = byPid.get(member.pid);
    if (item && Math.abs(item.startedMs - member.startedMs) <= SLACK_MS) found.set(item.pid, item);
  }
  if (!reused) {
    for (const item of table) if (item.group === record.rootPid && item.startedMs >= record.startedAt - SLACK_MS) found.set(item.pid, item);
  }
  let added = true;
  while (added) {
    added = false;
    for (const item of table) {
      if (found.has(item.pid) || item.pid === item.ppid) continue;
      const parent = found.get(item.ppid);
      const orphanOfRoot = !parent && !rootAlive && !reused && item.ppid === record.rootPid && item.startedMs <= record.startedAt + ORPHAN_WINDOW_MS;
      if (!parent && !orphanOfRoot) continue;
      if (item.startedMs < (parent ? parent.startedMs : record.startedAt) - SLACK_MS) continue;
      found.set(item.pid, item);
      added = true;
    }
  }
  return [...found.values()];
}

export function createRunRegistry(db: Db): RunRegistry {
  const toRecord = (row: { app_id: number; root_pid: number; started_at: number; members: string }): RunRecord => {
    let members: Member[] = [];
    try { members = JSON.parse(row.members) as Member[]; } catch { /* повреждённая запись — только корневой процесс */ }
    return { appId: row.app_id, rootPid: row.root_pid, startedAt: row.started_at, members };
  };
  type Row = Parameters<typeof toRecord>[0];
  return {
    all: () => (db.prepare('SELECT * FROM running_apps').all() as unknown as Row[]).map(toRecord),
    get: appId => { const row = db.prepare('SELECT * FROM running_apps WHERE app_id = ?').get(appId) as unknown as Row | undefined; return row ? toRecord(row) : undefined; },
    save: record => { db.prepare('INSERT OR REPLACE INTO running_apps (app_id, root_pid, started_at, members) VALUES (?, ?, ?, ?)').run(record.appId, record.rootPid, record.startedAt, JSON.stringify(record.members)); },
    remove: appId => { db.prepare('DELETE FROM running_apps WHERE app_id = ?').run(appId); },
  };
}
