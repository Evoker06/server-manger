// Сведения о компьютере: сводка для главной страницы, детальная «Система», история, нагрузка приложений.

import type { AppRepository } from '../../apps/app-repository.ts';
import type { ProcessManager } from '../../apps/process-manager.ts';
import type { Db } from '../../db/database.ts';
import type { SystemMonitor } from '../../monitoring/system-monitor.ts';
import type { AuthUser } from '../../security/auth-service.ts';
import type { Router } from '../router.ts';

export function registerSystemRoutes(deps: { router: Router; monitor: SystemMonitor; apps: AppRepository; manager: ProcessManager; db: Db; version: string; startedAt: number }): void {
  const { router, monitor, apps, manager, db } = deps;

  // Главная страница: то, что видно с правом «Просмотр панели». Подробности добавляются только тем, у кого есть соответствующие права.
  router.add({
    method: 'GET', path: '/api/overview', access: { permission: 'panel.view' },
    handler: async ctx => {
      const user = ctx.user as AuthUser;
      const memory = monitor.memory();
      const all = user.permissions.has('apps.view') ? apps.list() : [];
      const body: Record<string, unknown> = {
        version: deps.version, uptimeSeconds: Math.round((Date.now() - deps.startedAt) / 1000),
        memory: { usedPercent: memory.usedPercent, totalBytes: memory.totalBytes },
        cpu: { usagePercent: (await monitor.snapshot()).cpu.usagePercent },
      };
      if (user.permissions.has('apps.view')) body.apps = { total: all.length, running: all.filter(app => manager.isRunning(app.id)).length, missingFolder: all.filter(app => app.working_dir_state === 'missing').length };
      if (user.permissions.has('system.view')) body.disks = await monitor.disks();
      if (user.permissions.has('tasks.view')) body.tasks = { total: (db.prepare('SELECT COUNT(*) AS c FROM tasks').get() as { c: number }).c, failing: (db.prepare("SELECT COUNT(*) AS c FROM tasks WHERE last_status = 'error'").get() as { c: number }).c };
      if (user.permissions.has('audit.view')) body.recent = db.prepare('SELECT username, action, details, created_at FROM audit ORDER BY id DESC LIMIT 8').all();
      ctx.json(200, body);
    },
  });

  router.add({ method: 'GET', path: '/api/system', access: { permission: 'system.view' }, handler: async ctx => ctx.json(200, await monitor.snapshot()) });
  router.add({ method: 'GET', path: '/api/system/history', access: { permission: 'system.view' }, handler: ctx => ctx.json(200, monitor.history()) });

  // Нагрузка запущенных приложений. Процент процессора считается между двумя запросами, поэтому при первом обращении он пуст.
  router.add({
    method: 'GET', path: '/api/system/apps', access: { permission: 'apps.view' },
    handler: async ctx => {
      const roots = apps.list().map(app => ({ appId: app.id, pid: manager.status(app.id).pid })).filter((item): item is { appId: number; pid: number } => item.pid !== null);
      const usage = await monitor.appUsage(roots);
      ctx.json(200, Object.fromEntries([...usage].map(([id, value]) => [id, value])));
    },
  });
}
