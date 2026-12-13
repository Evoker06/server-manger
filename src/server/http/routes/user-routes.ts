// Маршруты пользователей, каталога прав, журнала действий и истории входов. Вся логика прав — в security/user-service.ts.

import { UserError } from '../../common/errors.ts';
import type { Db } from '../../db/database.ts';
import type { AuthUser } from '../../security/auth-service.ts';
import type { PermissionRegistry } from '../../security/permissions.ts';
import type { UserService } from '../../security/user-service.ts';
import type { RouteContext, Router } from '../router.ts';
import { asObject } from '../validate.ts';

export function registerUserRoutes(deps: { router: Router; users: UserService; permissions: PermissionRegistry; db: Db }): void {
  const { router, users, permissions, db } = deps;
  const actor = (ctx: RouteContext) => ctx.user as AuthUser;
  const idOf = (ctx: RouteContext): number => {
    const id = Number(ctx.params.id);
    if (!Number.isInteger(id) || id <= 0) throw new UserError('Некорректный номер пользователя', 400, 'invalid_request');
    return id;
  };

  // Каталог прав нужен и формам выдачи прав, и всем, кто хочет понять, что значит «⚠»
  router.add({
    method: 'GET', path: '/api/permissions', access: 'session',
    handler: ctx => ctx.json(200, {
      groups: permissions.groups,
      roles: Object.fromEntries(Object.entries(permissions.roles).map(([id, role]) => [id, { title: role.title, permissions: [...permissions.withImplied(role.permissions)].sort() }])),
      implies: permissions.implies,
    }),
  });

  router.add({ method: 'GET', path: '/api/users', access: { permission: 'users.manage' }, handler: ctx => ctx.json(200, users.list()) });
  router.add({ method: 'GET', path: '/api/users/logins', access: { permission: 'users.manage' }, handler: ctx => ctx.json(200, users.loginEvents(Number(ctx.url.searchParams.get('limit')) || 50)) });

  router.add({
    method: 'POST', path: '/api/users', access: { permission: 'users.manage' },
    handler: async ctx => ctx.json(201, await users.create(actor(ctx), asObject(await ctx.readJson()), ctx.ip)),
  });
  router.add({
    method: 'PUT', path: '/api/users/:id', access: { permission: 'users.manage' },
    handler: async ctx => ctx.json(200, await users.update(actor(ctx), idOf(ctx), asObject(await ctx.readJson()), ctx.ip)),
  });
  router.add({
    method: 'DELETE', path: '/api/users/:id', access: { permission: 'users.manage' },
    handler: ctx => { users.delete(actor(ctx), idOf(ctx), ctx.ip); ctx.json(200, { ok: true }); },
  });
  router.add({
    method: 'POST', path: '/api/users/:id/logout', access: { permission: 'users.manage' },
    handler: ctx => ctx.json(200, { closed: users.logoutEverywhere(actor(ctx), idOf(ctx), ctx.ip) }),
  });

  // Журнал действий: фильтры и постраничный просмотр. Строки — только факты (кто, что, откуда), секретов в них нет.
  router.add({
    method: 'GET', path: '/api/audit', access: { permission: 'audit.view' },
    handler: ctx => {
      const q = ctx.url.searchParams;
      const limit = Math.min(500, Math.max(1, Number(q.get('limit')) || 100));
      const offset = Math.max(0, Number(q.get('offset')) || 0);
      const where: string[] = [];
      const args: Array<string | number> = [];
      const user = q.get('user'); if (user) { where.push('username = ?'); args.push(user.slice(0, 64)); }
      const action = q.get('action'); if (action) { where.push('action = ?'); args.push(action.slice(0, 64)); }
      const text = q.get('q'); if (text) { where.push("(details LIKE ? ESCAPE '\\' OR action LIKE ? ESCAPE '\\')"); const like = '%' + text.slice(0, 100).replace(/[\\%_]/g, m => '\\' + m) + '%'; args.push(like, like); }
      const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
      const total = (db.prepare(`SELECT COUNT(*) AS c FROM audit ${clause}`).get(...args) as { c: number }).c;
      const rows = db.prepare(`SELECT id, username, action, details, ip, created_at FROM audit ${clause} ORDER BY id DESC LIMIT ? OFFSET ?`).all(...args, limit, offset);
      ctx.json(200, { total, rows });
    },
  });
}
