// Маршруты подключения агентов (на агенте) и управления серверами (на главной панели), включая передачу запросов агенту.

import { UserError } from '../../common/errors.ts';
import type { AgentService } from '../../agents/agent-service.ts';
import type { DiscoveryListener } from '../../agents/discovery.ts';
import type { NodeManager } from '../../agents/node-manager.ts';
import type { AuthUser } from '../../security/auth-service.ts';
import type { RouteContext, Router } from '../router.ts';
import { asObject } from '../validate.ts';
import { isDirectLoopback } from '../http-utils.ts';

type Audit = (username: string, action: string, details: string, ip?: string) => void;

export function registerAgentRoutes(deps: { router: Router; agent: AgentService; audit: Audit; publicIp?: () => Promise<string | null>; onEnabled?: () => void }): void {
  const { router, agent, audit } = deps;

  router.add({ method: 'GET', path: '/agent/v2/hello', access: 'public', handler: ctx => ctx.json(200, agent.hello()) });
  router.add({
    method: 'POST', path: '/api/agent/enable', access: { permission: 'settings.manage' },
    handler: ctx => {
      const result = agent.enable();
      deps.onEnabled?.();
      audit((ctx.user as AuthUser).username, 'agent_enable', result.restartRequired ? 'нужен перезапуск (server.host = 0.0.0.0)' : '', ctx.ip);
      ctx.json(200, result);
    },
  });
  router.add({ method: 'GET', path: '/api/agent/public-ip', access: { permission: 'settings.manage' }, handler: async ctx => ctx.json(200, { ip: (await deps.publicIp?.()) ?? null }) });

  router.add({ method: 'POST', path: '/agent/v2/pair', access: 'public', handler: async ctx => ctx.json(200, agent.pair(asObject(await ctx.readJson()).code, ctx.ip)) });
  router.add({ method: 'GET', path: '/agent/v2/info', access: 'session', handler: ctx => ctx.json(200, agent.info()) });
  router.add({
    method: 'POST', path: '/agent/v2/unpair', access: 'session',
    handler: ctx => {
      if ((ctx.user as AuthUser).role !== 'agent') throw new UserError('Только главная панель может отключить агента', 403, 'forbidden');
      agent.unpair();
      audit((ctx.user as AuthUser).username, 'agent_unpair', '', ctx.ip);
      ctx.json(200, { ok: true });
    },
  });
  // Код «с самого компьютера»: для агента без интерфейса, куда войти нельзя. Работает только при прямом обращении с 127.0.0.1.
  router.add({
    method: 'POST', path: '/agent/v2/code', access: 'public',
    handler: ctx => {
      if (!isDirectLoopback(ctx.req)) throw new UserError('Не найдено', 404, 'not_found');
      ctx.json(200, { ...agent.createCode(), addresses: agent.status().addresses });
    },
  });
  router.add({ method: 'GET', path: '/api/agent', access: { permission: 'settings.manage' }, handler: ctx => ctx.json(200, agent.status()) });
  router.add({
    method: 'POST', path: '/api/agent/code', access: { permission: 'settings.manage' },
    handler: ctx => { const result = agent.createCode(); audit((ctx.user as AuthUser).username, 'agent_code', 'создан код подключения', ctx.ip); ctx.json(200, result); },
  });
}

const DENIED = ['/api/auth', '/api/users', '/api/settings', '/api/nodes', '/api/panel-backups', '/api/system/restart', '/api/agent', '/api/permissions'];

export function registerNodeRoutes(deps: { router: Router; nodes: NodeManager; discovery: DiscoveryListener | null; audit: Audit }): void {
  const { router, nodes, discovery, audit } = deps;
  const me = (ctx: RouteContext) => (ctx.user as AuthUser).username;
  const idOf = (ctx: RouteContext): number => {
    const id = Number(ctx.params.id);
    if (!Number.isInteger(id) || id <= 0) throw new UserError('Некорректный номер сервера', 400, 'invalid_request');
    return id;
  };

  router.add({ method: 'GET', path: '/api/nodes', access: 'session', handler: ctx => ctx.json(200, nodes.listFor(ctx.user as AuthUser)) });
  router.add({
    method: 'GET', path: '/api/nodes/discovered', access: { permission: 'settings.manage' },
    handler: ctx => ctx.json(200, (discovery?.list(nodes.rows().map(node => node.agent_id ?? '')) ?? []).map(item => ({ id: item.id, name: item.name, url: `${item.tls ? 'https' : 'http'}://${item.address}:${item.port}` }))),
  });
  router.add({
    method: 'POST', path: '/api/nodes', access: { permission: 'settings.manage' },
    handler: async ctx => {
      const body = asObject(await ctx.readJson());
      const node = await nodes.add({ url: body.url, code: body.code, name: body.name });
      audit(me(ctx), 'node_add', `${node.name} (${node.url})`, ctx.ip);
      ctx.json(201, nodes.view(node));
    },
  });
  router.add({
    method: 'PUT', path: '/api/nodes/:id', access: { permission: 'settings.manage' },
    handler: async ctx => { const node = nodes.rename(idOf(ctx), asObject(await ctx.readJson()).name); audit(me(ctx), 'node_rename', node.name, ctx.ip); ctx.json(200, nodes.view(node)); },
  });
  router.add({
    method: 'DELETE', path: '/api/nodes/:id', access: { permission: 'settings.manage' },
    handler: async ctx => { const node = nodes.get(idOf(ctx)); await nodes.remove(node.id); audit(me(ctx), 'node_remove', `${node.name} (${node.url})`, ctx.ip); ctx.json(200, { ok: true }); },
  });
  router.add({
    method: 'POST', path: '/api/nodes/probe', access: { permission: 'settings.manage' },
    handler: async ctx => ctx.json(200, await nodes.probe(asObject(await ctx.readJson()).url)),
  });
  router.add({
    method: 'POST', path: '/api/nodes/:id/check', access: { permission: 'settings.manage' },
    handler: async ctx => { const id = idOf(ctx); nodes.get(id); ctx.json(200, await nodes.check(id)); },
  });
  router.add({
    method: 'POST', path: '/api/nodes/:id/repair', access: { permission: 'settings.manage' },
    handler: async ctx => { const body = asObject(await ctx.readJson()); const node = await nodes.repair(idOf(ctx), body.code, body.url); audit(me(ctx), 'node_repair', node.name, ctx.ip); ctx.json(200, nodes.view(node)); },
  });

  // Любой запрос к серверу: /api/nodes/<номер>/api/… передаётся агенту от имени пользователя и с его правами
  const forward = async (ctx: RouteContext): Promise<void> => {
    const id = idOf(ctx);
    const node = nodes.get(id);
    if (!nodes.canAccess(ctx.user as AuthUser, id)) throw new UserError('У вас нет доступа к этому серверу', 403, 'forbidden');
    const prefix = `/api/nodes/${id}`;
    const target = ctx.url.pathname.slice(prefix.length) + ctx.url.search;
    if (!target.startsWith('/api/') || DENIED.some(item => target === item || target.startsWith(item + '/') || target.startsWith(item + '?'))) throw new UserError('Этот адрес нельзя вызвать через главную панель', 403, 'forbidden');
    await nodes.proxy(node, ctx, target);
  };
  for (const method of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const) router.add({ method, path: '/api/nodes/:id/*rest', access: 'session', handler: forward });
}
