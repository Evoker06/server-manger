// Универсальные маршруты фоновых задач (резервные копии, распаковка…): список, состояние, отмена.
// Доступ — любому вошедшему, но видны только СВОИ задачи (чужая выглядит как несуществующая, даже для администратора).
import type { BackgroundJobs } from '../../common/jobs.ts';
import type { AuthUser } from '../../security/auth-service.ts';
import type { Router } from '../router.ts';

export function registerJobRoutes(deps: { router: Router; jobs: BackgroundJobs }): void {
  const { router, jobs } = deps;
  const me = (ctx: { user: unknown }) => (ctx.user as AuthUser).id;
  router.add({ method: 'GET', path: '/api/jobs', access: 'session', handler: ctx => ctx.json(200, jobs.list(me(ctx))) });
  router.add({ method: 'GET', path: '/api/jobs/:id', access: 'session', handler: ctx => ctx.json(200, jobs.get(me(ctx), ctx.params.id)) });
  router.add({ method: 'DELETE', path: '/api/jobs/:id', access: 'session', handler: ctx => { jobs.cancel(me(ctx), ctx.params.id); ctx.json(200, { ok: true }); } });
}
