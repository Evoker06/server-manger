// Маршруты задач по расписанию. Просмотр и управление — разные права; создание и запуск помечены как опасные,
// потому что задача «команда в консоль» позволяет выполнять действия внутри приложения.

import { UserError } from '../../common/errors.ts';
import { parseCron, upcomingRuns } from '../../tasks/cron.ts';
import { parseTaskInput, type TaskScheduler } from '../../tasks/scheduler.ts';
import type { AppRepository } from '../../apps/app-repository.ts';
import type { AuthUser } from '../../security/auth-service.ts';
import type { RouteContext, Router } from '../router.ts';

export function registerTaskRoutes(deps: { router: Router; scheduler: TaskScheduler; apps: AppRepository; audit: (username: string, action: string, details: string, ip?: string) => void }): void {
  const { router, scheduler, apps, audit } = deps;
  const me = (ctx: RouteContext) => (ctx.user as AuthUser).username;
  const idOf = (ctx: RouteContext): number => {
    const id = Number(ctx.params.id);
    if (!Number.isInteger(id) || id <= 0) throw new UserError('Некорректный номер задачи', 400, 'invalid_request');
    return id;
  };
  const exists = (id: number) => !!apps.get(id);

  router.add({ method: 'GET', path: '/api/tasks', access: { permission: 'tasks.view' }, handler: ctx => ctx.json(200, scheduler.rows().map(task => scheduler.describe(task))) });

  // Подсказка при вводе расписания: когда это сработает. Статический путь «preview» важнее параметра :id.
  router.add({
    method: 'GET', path: '/api/tasks/preview', access: { permission: 'tasks.view' },
    handler: ctx => {
      const spec = parseCron(ctx.url.searchParams.get('cron') ?? '');
      ctx.json(200, { cron: spec.source, next: upcomingRuns(spec, new Date(), 5).map(date => date.toISOString()) });
    },
  });

  router.add({
    method: 'POST', path: '/api/tasks', access: { permission: 'tasks.manage' },
    handler: async ctx => {
      const task = scheduler.create(parseTaskInput(await ctx.readJson(), null, exists));
      audit(me(ctx), 'task_create', `${task.name} (${task.cron}, ${task.action})`, ctx.ip);
      ctx.json(201, scheduler.describe(task));
    },
  });

  router.add({
    method: 'PUT', path: '/api/tasks/:id', access: { permission: 'tasks.manage' },
    handler: async ctx => {
      const old = scheduler.get(idOf(ctx));
      const task = scheduler.update(old.id, parseTaskInput(await ctx.readJson(), old, exists));
      audit(me(ctx), 'task_update', task.name, ctx.ip);
      ctx.json(200, scheduler.describe(task));
    },
  });

  router.add({
    method: 'DELETE', path: '/api/tasks/:id', access: { permission: 'tasks.manage' },
    handler: ctx => {
      const task = scheduler.delete(idOf(ctx));
      audit(me(ctx), 'task_delete', task.name, ctx.ip); // в 1.x удаление задачи не попадало в журнал
      ctx.json(200, { ok: true });
    },
  });

  router.add({
    method: 'POST', path: '/api/tasks/:id/run', access: { permission: 'tasks.manage' },
    handler: async ctx => {
      const result = await scheduler.runNow(idOf(ctx), me(ctx));
      ctx.json(200, { ...result, task: scheduler.describe(scheduler.get(idOf(ctx))) });
    },
  });
}
