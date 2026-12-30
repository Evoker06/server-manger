// Маршруты конструктора запуска (поиск сред, анализ папки) и Docker.

import os from 'node:os';
import { UserError } from '../../common/errors.ts';
import { DockerService } from '../../docker/docker-service.ts';
import { previewLaunch } from '../../launch/dependencies.ts';
import { findRuntimes, scanPath, type RuntimeInfo } from '../../launch/detect.ts';
import { PRESETS, defaultMemoryMb, normalizeLaunch } from '../../launch/presets.ts';
import type { AuthUser } from '../../security/auth-service.ts';
import type { RouteContext, Router } from '../router.ts';
import { asObject, requiredString } from '../validate.ts';

export function registerLaunchRoutes(deps: { router: Router }): void {
  const { router } = deps;
  let cache: { at: number; value: RuntimeInfo[] } | null = null;
  const runtimes = async (force = false): Promise<RuntimeInfo[]> => {
    if (!force && cache && Date.now() - cache.at < 60_000) return cache.value;
    const value = await findRuntimes();
    cache = { at: Date.now(), value };
    return value;
  };

  router.add({
    method: 'GET', path: '/api/runtimes', access: { permission: 'apps.create' },
    handler: async ctx => ctx.json(200, await runtimes(ctx.url.searchParams.get('refresh') === '1')),
  });

  // Конструктор запускается и при создании приложения (apps.create), и при изменении существующего (apps.edit)
  const requireAppWriter = (ctx: RouteContext): void => {
    const permissions = (ctx.user as AuthUser).permissions;
    if (!permissions.has('apps.create') && !permissions.has('apps.edit')) throw new UserError('Недостаточно прав для этого действия', 403, 'forbidden');
  };

  /** Всё, что нужно форме конструктора: описание пресетов и их полей, найденные среды (Java, Node, Python), сведения о компьютере. */
  router.add({
    method: 'GET', path: '/api/launch/presets', access: 'session',
    handler: async ctx => {
      requireAppWriter(ctx);
      const total = os.totalmem();
      ctx.json(200, {
        presets: PRESETS, runtimes: await runtimes(ctx.url.searchParams.get('refresh') === '1'),
        system: { platform: process.platform, totalMemoryMb: Math.round(total / 1024 ** 2), defaultMemoryMb: defaultMemoryMb(total) },
      });
    },
  });

  /** «Что получится»: команда из полей формы, найденные зависимости и замечания. Ничего не создаёт и не запускает. */
  router.add({
    method: 'POST', path: '/api/launch/preview', access: 'session',
    handler: async ctx => {
      requireAppWriter(ctx);
      const body = asObject(await ctx.readJson());
      const workingDir = body.workingDir === undefined || body.workingDir === null ? '' : requiredString(body, 'workingDir', { max: 1024, label: 'workingDir' });
      const port = body.port === undefined || body.port === null || body.port === '' ? null : Number(body.port);
      if (port !== null && (!Number.isInteger(port) || port < 1 || port > 65535)) throw new UserError('Порт: целое число от 1 до 65535', 400, 'invalid_request');
      ctx.json(200, await previewLaunch(normalizeLaunch(body.launch), { workingDir, port, runtimes: await runtimes(body.refresh === true), totalMemory: os.totalmem(), freeMemory: os.freemem() }));
    },
  });

  router.add({
    method: 'POST', path: '/api/launch/scan', access: { permission: 'apps.create' },
    handler: async ctx => ctx.json(200, await scanPath(requiredString(asObject(await ctx.readJson()), 'path', { max: 1024 }), { runtimes: await runtimes() })),
  });
}

export function registerDockerRoutes(deps: { router: Router; docker: DockerService; audit: (username: string, action: string, details: string, ip?: string) => void }): void {
  const { router, docker, audit } = deps;
  const me = (ctx: RouteContext) => (ctx.user as AuthUser).username;

  router.add({ method: 'GET', path: '/api/docker', access: { permission: 'docker.manage' }, handler: async ctx => ctx.json(200, await docker.status()) });
  router.add({ method: 'GET', path: '/api/docker/containers', access: { permission: 'docker.manage' }, handler: async ctx => ctx.json(200, await docker.list()) });
  router.add({
    method: 'POST', path: '/api/docker/containers/:name/:action', access: { permission: 'docker.manage' },
    handler: async ctx => {
      await docker.act(ctx.params.name, ctx.params.action);
      audit(me(ctx), 'docker_' + ctx.params.action, ctx.params.name, ctx.ip);
      ctx.json(200, { ok: true });
    },
  });
  router.add({
    method: 'GET', path: '/api/docker/containers/:name/logs', access: { permission: 'docker.manage' },
    handler: async ctx => {
      const tail = Number(ctx.url.searchParams.get('tail') ?? 200);
      if (!Number.isFinite(tail)) throw new UserError('Параметр tail — число', 400, 'invalid_request');
      ctx.json(200, { text: await docker.logs(ctx.params.name, tail) });
    },
  });
}
