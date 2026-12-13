// Маршруты резервных копий. Создание и восстановление — фоновые задачи: запрос сразу возвращает номер задачи (202),
// ход работы виден по GET /api/jobs/<номер>. Так копия на сотни гигабайт не упирается в таймаут одного запроса.

import { UserError } from '../../common/errors.ts';
import type { BackgroundJobs } from '../../common/jobs.ts';
import type { AppRepository } from '../../apps/app-repository.ts';
import type { BackupService } from '../../backups/backup-service.ts';
import { sendFile } from '../../files/download.ts';
import type { AuthUser } from '../../security/auth-service.ts';
import type { Router, RouteContext } from '../router.ts';
import { asObject, requiredString } from '../validate.ts';

export function registerBackupRoutes(deps: { router: Router; backups: BackupService; apps: AppRepository; jobs: BackgroundJobs }): void {
  const { router, backups, apps, jobs } = deps;
  const actor = (ctx: RouteContext): AuthUser => ctx.user as AuthUser;
  const appOf = (ctx: RouteContext) => {
    const id = Number(ctx.params.id);
    const app = Number.isInteger(id) && id > 0 ? apps.get(id) : undefined;
    if (!app) throw new UserError('Приложение не найдено', 404, 'not_found');
    return app;
  };

  router.add({
    method: 'POST', path: '/api/apps/:id/backup', access: { permission: 'backups.create' },
    handler: async ctx => {
      const app = appOf(ctx);
      const body = asObject(await ctx.readJson());
      const keep = body.keep === undefined ? undefined : body.keep;
      if (keep !== undefined && (!Number.isInteger(keep) || (keep as number) < 0 || (keep as number) > 1000)) throw new UserError('Поле «keep»: целое число от 0 до 1000', 400, 'invalid_request');
      const user = actor(ctx);
      const job = jobs.start(user.id, 'backup', app.name, async control => {
        const result = await backups.create(app.id, { keep: (keep as number) || undefined, control, username: user.username });
        return { message: `Копия создана: ${result.name}` + (result.skipped.length ? `; пропущено файлов: ${result.skipped.length}` : ''), result };
      });
      ctx.json(202, { job });
    },
  });

  router.add({
    method: 'POST', path: '/api/apps/:id/restore', access: { permission: 'backups.restore' },
    handler: async ctx => {
      const app = appOf(ctx);
      const name = requiredString(asObject(await ctx.readJson()), 'name', { max: 200 });
      const user = actor(ctx);
      // Быстрые проверки — до постановки задачи, чтобы пользователь сразу увидел причину отказа
      backups.fileOf(name);
      const job = jobs.start(user.id, 'restore', app.name, async control => {
        const result = await backups.restore(app.id, name, { control, username: user.username });
        return { message: `Восстановлено файлов: ${result.files}. Страховочная копия: ${result.safety}`, result };
      });
      ctx.json(202, { job });
    },
  });

  router.add({
    method: 'GET', path: '/api/backups', access: { permission: 'backups.view' },
    handler: ctx => {
      const app = ctx.url.searchParams.get('app');
      if (app !== null && !/^\d+$/.test(app)) throw new UserError('Некорректный номер приложения', 400, 'invalid_request');
      ctx.json(200, backups.list(app ? Number(app) : undefined));
    },
  });

  router.add({
    method: 'DELETE', path: '/api/backups/:name', access: { permission: 'backups.delete' },
    handler: ctx => { backups.delete(ctx.params.name); ctx.json(200, { ok: true }); },
  });

  // Копия может содержать любые данные приложения (пароли, ключи), поэтому скачивание требует и права на файлы
  router.add({
    method: 'GET', path: '/api/backups/:name/download', access: { permission: 'backups.view' },
    handler: async ctx => {
      if (!actor(ctx).permissions.has('files.download')) throw new UserError('Недостаточно прав для этого действия', 403, 'forbidden');
      await sendFile(ctx.req, ctx.res, backups.fileOf(ctx.params.name), { downloadName: ctx.params.name });
    },
  });
}
