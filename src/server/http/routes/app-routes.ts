// Маршруты приложений: список, создание, изменение, удаление, запуск, остановка, консоль, логи.
// Права указаны у каждого маршрута: просмотр и управление — разные права, а «создать/изменить» и «консоль» считаются опасными (⚠).

import fs from 'node:fs';
import { UserError } from '../../common/errors.ts';
import { describeApp, parseAppInput } from '../../apps/app-input.ts';
import type { AppOrchestrator } from '../../apps/orchestrator.ts';
import { parseProfileInput, type ProfileRecord, type ProfileRepository } from '../../apps/profile-repository.ts';
import type { AppRepository } from '../../apps/app-repository.ts';
import { parseDependencies, parseEnv, type AppRecord } from '../../apps/app-types.ts';
import type { LogStore } from '../../apps/log-store.ts';
import { buildLaunch, parseLaunch } from '../../launch/presets.ts';
import type { ProcessManager } from '../../apps/process-manager.ts';
import type { AuthUser } from '../../security/auth-service.ts';
import type { RouteContext, Router } from '../router.ts';
import { asObject, requiredString } from '../validate.ts';

export interface AppRoutesDeps {
  router: Router;
  repo: AppRepository;
  manager: ProcessManager;
  orchestrator: AppOrchestrator;
  profiles: ProfileRepository;
  logs: LogStore;
  audit: (username: string, action: string, details: string, ip?: string) => void;
}

export function registerAppRoutes(deps: AppRoutesDeps): void {
  const { router, repo, manager, orchestrator, profiles, logs, audit } = deps;

  const present = (app: AppRecord, includeEnv = false) => describeApp(app, manager.status(app.id), includeEnv);

  function findApp(ctx: RouteContext): AppRecord {
    const id = Number(ctx.params.id);
    if (!Number.isInteger(id) || id <= 0) throw new UserError('Некорректный номер приложения', 400, 'invalid_request');
    const app = repo.get(id);
    if (!app) throw new UserError('Приложение не найдено', 404, 'not_found');
    return app;
  }
  const user = (ctx: RouteContext): AuthUser => ctx.user as AuthUser;

  router.add({ method: 'GET', path: '/api/apps', access: { permission: 'apps.view' }, handler: ctx => ctx.json(200, repo.list().map(app => present(app))) });

  router.add({
    method: 'GET', path: '/api/apps/:id', access: { permission: 'apps.view' },
    handler: ctx => ctx.json(200, present(findApp(ctx), user(ctx).permissions.has('apps.edit'))),
  });

  router.add({
    method: 'POST', path: '/api/apps', access: { permission: 'apps.create' },
    handler: async ctx => {
      const fields = parseAppInput(await ctx.readJson(), null);
      orchestrator.validate(null, parseDependencies(fields.depends_on));
      const app = repo.create(fields);
      audit(user(ctx).username, 'app_create', app.name, ctx.ip);
      ctx.json(201, present(app, true));
    },
  });

  router.add({
    method: 'PUT', path: '/api/apps/:id', access: { permission: 'apps.edit' },
    handler: async ctx => {
      const old = findApp(ctx);
      // Пока приложение работает, менять его настройки нельзя: запущенный процесс уже использует старые
      if (manager.isRunning(old.id)) throw new UserError('Сначала остановите приложение', 409, 'app_running');
      const fields = parseAppInput(await ctx.readJson(), old);
      orchestrator.validate(old.id, parseDependencies(fields.depends_on));
      const exists = (() => { try { return fs.statSync(fields.working_dir).isDirectory(); } catch { return false; } })();
      const app = repo.update(old.id, fields, exists);
      audit(user(ctx).username, 'app_update', app.name, ctx.ip);
      ctx.json(200, present(app, true));
    },
  });

  router.add({
    method: 'DELETE', path: '/api/apps/:id', access: { permission: 'apps.delete' },
    handler: async ctx => {
      const app = findApp(ctx);
      manager.stop(app.id, true);
      await manager.waitForExit(app.id, 5000);
      repo.delete(app.id);
      repo.removeDependency(app.id); // другие приложения больше не ждут удалённое
      logs.clear(app.id);
      audit(user(ctx).username, 'app_delete', app.name, ctx.ip);
      ctx.json(200, { ok: true });
    },
  });

  router.add({
    method: 'POST', path: '/api/apps/:id/start', access: { permission: 'apps.control' },
    handler: async ctx => {
      const app = findApp(ctx);
      const report = await orchestrator.startWithDependencies(app);
      audit(user(ctx).username, 'app_start', report.started.length > 1 ? `${app.name} (вместе с зависимостями: ${report.started.join(', ')})` : app.name, ctx.ip);
      ctx.json(200, { ...present(app), startedApps: report.started, alreadyRunning: report.alreadyRunning });
    },
  });

  for (const [action, force] of [['stop', false], ['kill', true]] as const) {
    router.add({
      method: 'POST', path: `/api/apps/:id/${action}`, access: { permission: 'apps.control' },
      handler: ctx => {
        const app = findApp(ctx);
        const wasRunning = manager.stop(app.id, force);
        audit(user(ctx).username, `app_${action}`, app.name, ctx.ip);
        const dependentsRunning = orchestrator.dependents(app.id).filter(other => manager.isRunning(other.id)).map(other => other.name);
        ctx.json(200, dependentsRunning.length ? { ok: true, wasRunning, dependentsRunning } : { ok: true, wasRunning }); // предупреждение — только когда есть о чём предупреждать
      },
    });
  }

  router.add({
    method: 'POST', path: '/api/apps/:id/restart', access: { permission: 'apps.restart' },
    handler: async ctx => {
      const app = findApp(ctx);
      if (manager.isRunning(app.id)) await manager.restart(app); else await orchestrator.startWithDependencies(app);
      audit(user(ctx).username, 'app_restart', app.name, ctx.ip);
      ctx.json(200, present(app));
    },
  });

  router.add({
    method: 'POST', path: '/api/apps/:id/command', access: { permission: 'apps.console' },
    handler: async ctx => {
      const app = findApp(ctx);
      const command = requiredString(asObject(await ctx.readJson()), 'command', { max: 2000, label: 'command' });
      if (!command.trim()) throw new UserError('Введите команду', 400, 'invalid_request');
      manager.sendCommand(app.id, command);
      audit(user(ctx).username, 'app_command', `${app.name}: ${command.slice(0, 200)}`, ctx.ip);
      ctx.json(200, { ok: true });
    },
  });

  // ?after=<cursor> — только новые строки (так обновляется консоль удалённого сервера); без параметра — список, как раньше
  router.add({
    method: 'GET', path: '/api/apps/:id/output', access: { permission: 'logs.view' },
    handler: ctx => {
      const app = findApp(ctx);
      const after = ctx.url.searchParams.get('after');
      ctx.json(200, after === null ? manager.history(app.id) : logs.recent(app.id, after));
    },
  });

  router.add({
    method: 'GET', path: '/api/apps/:id/log', access: { permission: 'logs.view' },
    handler: ctx => {
      const app = findApp(ctx);
      const kb = Math.min(4096, Math.max(16, Number(ctx.url.searchParams.get('kb')) || 256));
      ctx.json(200, { text: logs.tail(app.id, kb * 1024) });
    },
  });

  router.add({
    method: 'DELETE', path: '/api/apps/:id/log', access: { permission: 'logs.clear' },
    handler: ctx => {
      const app = findApp(ctx);
      logs.clear(app.id);
      audit(user(ctx).username, 'log_clear', app.name, ctx.ip);
      ctx.json(200, { ok: true });
    },
  });
  // Профили запуска. Видеть названия и заметки может любой, кто видит приложения; значения переменных — только тот, кто может менять приложение.
  const presentProfile = (profile: ProfileRecord, includeEnv: boolean) => ({
    id: profile.id, name: profile.name, command: profile.command, runtime_path: profile.runtime_path, note: profile.note,
    launch: parseLaunch(profile.launch_json), stop_command: profile.stop_command,
    envKeys: Object.keys(parseEnv(profile.env_json)), ...(includeEnv ? { env: parseEnv(profile.env_json) } : {}),
  });
  const profileId = (ctx: RouteContext): number => {
    const id = Number(ctx.params.pid);
    if (!Number.isInteger(id) || id <= 0) throw new UserError('Некорректный номер профиля', 400, 'invalid_request');
    return id;
  };

  router.add({
    method: 'GET', path: '/api/apps/:id/profiles', access: { permission: 'apps.view' },
    handler: ctx => { const app = findApp(ctx); const edit = user(ctx).permissions.has('apps.edit'); ctx.json(200, profiles.list(app.id).map(profile => presentProfile(profile, edit))); },
  });
  router.add({
    method: 'POST', path: '/api/apps/:id/profiles', access: { permission: 'apps.edit' },
    handler: async ctx => {
      const app = findApp(ctx);
      const profile = profiles.create(app.id, parseProfileInput(await ctx.readJson(), null, { port: app.port }));
      audit(user(ctx).username, 'profile_create', `${app.name}: ${profile.name}`, ctx.ip);
      ctx.json(201, presentProfile(profile, true));
    },
  });
  router.add({
    method: 'PUT', path: '/api/apps/:id/profiles/:pid', access: { permission: 'apps.edit' },
    handler: async ctx => {
      const app = findApp(ctx);
      const old = profiles.get(app.id, profileId(ctx));
      const profile = profiles.update(app.id, old.id, parseProfileInput(await ctx.readJson(), old, { port: app.port }));
      audit(user(ctx).username, 'profile_update', `${app.name}: ${profile.name}`, ctx.ip);
      ctx.json(200, presentProfile(profile, true));
    },
  });
  router.add({
    method: 'DELETE', path: '/api/apps/:id/profiles/:pid', access: { permission: 'apps.edit' },
    handler: ctx => {
      const app = findApp(ctx);
      const profile = profiles.get(app.id, profileId(ctx));
      profiles.delete(app.id, profile.id);
      audit(user(ctx).username, 'profile_delete', `${app.name}: ${profile.name}`, ctx.ip);
      ctx.json(200, { ok: true });
    },
  });
  router.add({
    method: 'POST', path: '/api/apps/:id/profiles/:pid/apply', access: { permission: 'apps.edit' },
    handler: ctx => {
      const app = findApp(ctx);
      if (manager.isRunning(app.id)) throw new UserError('Сначала остановите приложение', 409, 'app_running');
      const profile = profiles.get(app.id, profileId(ctx));
      const exists = (() => { try { return fs.statSync(app.working_dir).isDirectory(); } catch { return false; } })();
      const { id: _id, working_dir_state: _state, ...fields } = app;
      // Профиль, настроенный конструктором: команду собираем заново под текущий порт приложения; тип и команда остановки берутся из профиля
      const config = parseLaunch(profile.launch_json);
      const built = config ? buildLaunch(config, { port: app.port }) : null;
      const usable = built && !built.problems.length && built.command ? built : null;
      const updated = repo.update(app.id, {
        ...fields,
        command: usable ? usable.command : profile.command,
        type: usable ? usable.type : fields.type,
        stop_command: profile.stop_command || (usable ? usable.stopCommand : fields.stop_command),
        runtime_path: profile.runtime_path, env_json: profile.env_json,
        launch_json: profile.launch_json || (profile.command === app.command ? app.launch_json : ''),
      }, exists);
      audit(user(ctx).username, 'profile_apply', `${app.name}: ${profile.name}`, ctx.ip);
      ctx.json(200, present(updated, true));
    },
  });
}
