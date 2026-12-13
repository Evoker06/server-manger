// Маршрутизатор. Главная идея — «запрещено по умолчанию»:
//  - у каждого маршрута ОБЯЗАТЕЛЬНО указан доступ: 'public' (без входа), 'session' (любой вошедший) или { permission };
//  - маршрут без доступа или с несуществующим правом не регистрируется — программа остановится при запуске с понятной ошибкой,
//    а не окажется незащищённой в работе (в 1.x права жили в отдельной таблице, и про новый маршрут можно было забыть);
//  - совпадение путей — по частям (/api/apps/:id), без регулярных выражений из пользовательских данных;
//  - последняя часть вида «*rest» забирает весь остаток пути (нужна прокси-маршруту /api/nodes/:id/*rest); такой маршрут — самый нижний по приоритету.

import type { IncomingMessage, ServerResponse } from 'node:http';
import { UserError } from '../common/errors.ts';
import type { AuthUser } from '../security/auth-service.ts';
import type { PermissionRegistry } from '../security/permissions.ts';

export type Access = 'public' | 'session' | { permission: string };

export interface RouteContext {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  params: Record<string, string>;
  ip: string;
  secure: boolean;
  /** null только у публичных маршрутов, где вход не требуется. */
  user: AuthUser | null;
  sessionToken: string | null;
  readJson(limitBytes?: number): Promise<unknown>;
  json(status: number, payload: unknown, headers?: Record<string, string | string[]>): void;
}

export interface RouteDefinition {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  path: string;
  access: Access;
  /** Разрешить, пока пользователь не сменил обязательный пароль (вход, выход, смена пароля). */
  allowDuringPasswordChange?: boolean;
  handler: (context: RouteContext) => Promise<void> | void;
}

interface CompiledRoute {
  definition: RouteDefinition;
  segments: string[];
}

export type MatchResult =
  | { kind: 'found'; route: RouteDefinition; params: Record<string, string> }
  | { kind: 'method_not_allowed'; allowed: string[] }
  | { kind: 'not_found' };

const splitPath = (path: string): string[] => path.split('/').filter(Boolean);

export class Router {
  private routes: CompiledRoute[] = [];
  private permissions: PermissionRegistry;

  constructor(permissions: PermissionRegistry) {
    this.permissions = permissions;
  }

  add(definition: RouteDefinition): void {
    const label = `${definition.method} ${definition.path}`;
    const access = definition.access as Access | undefined;
    if (access === undefined) throw new Error(`Маршрут ${label}: не указан доступ ('public', 'session' или { permission })`);
    if (typeof access === 'object') {
      if (!this.permissions.has(access.permission)) throw new Error(`Маршрут ${label}: право «${access.permission}» не зарегистрировано (опечатка?)`);
    } else if (access !== 'public' && access !== 'session') {
      throw new Error(`Маршрут ${label}: неизвестный вид доступа «${String(access)}»`);
    }
    if (!definition.path.startsWith('/')) throw new Error(`Маршрут ${label}: путь должен начинаться с «/»`);

    const segments = splitPath(definition.path);
    const shapeOf = (list: string[]) => list.map(segment => (segment.startsWith(':') ? ':' : segment.startsWith('*') ? '*' : segment)).join('/');
    if (segments.slice(0, -1).some(segment => segment.startsWith('*'))) throw new Error(`Маршрут ${label}: «*» допустим только в последней части пути`);
    const shape = shapeOf(segments);
    const duplicate = this.routes.some(route => route.definition.method === definition.method && shapeOf(route.segments) === shape);
    if (duplicate) throw new Error(`Маршрут ${label} уже зарегистрирован`);
    this.routes.push({ definition, segments });
  }

  match(method: string, pathname: string): MatchResult {
    const parts = splitPath(pathname);
    const methodsSeen = new Set<string>();
    let best: { route: RouteDefinition; params: Record<string, string>; dynamic: number } | null = null;

    for (const { definition, segments } of this.routes) {
      const wildcard = segments.length > 0 && segments[segments.length - 1].startsWith('*');
      if (wildcard ? parts.length < segments.length : segments.length !== parts.length) continue;
      const params: Record<string, string> = {};
      let matches = true;
      let dynamic = wildcard ? 100 : 0; // «звёздочка» — самый общий маршрут
      for (let i = 0; i < segments.length; i++) {
        if (wildcard && i === segments.length - 1) {
          try { params[segments[i].slice(1)] = parts.slice(i).map(decodeURIComponent).join('/'); } catch { throw new UserError('Некорректный адрес запроса', 400, 'bad_url'); }
        } else if (segments[i].startsWith(':')) {
          dynamic++;
          try { params[segments[i].slice(1)] = decodeURIComponent(parts[i]); } catch { throw new UserError('Некорректный адрес запроса', 400, 'bad_url'); }
        } else if (segments[i] !== parts[i]) { matches = false; break; }
      }
      if (!matches) continue;
      methodsSeen.add(definition.method);
      // Если подходят несколько, побеждает самый «конкретный» — с наименьшим числом параметров
      if (definition.method === method && (!best || dynamic < best.dynamic)) best = { route: definition, params, dynamic };
    }
    if (best) return { kind: 'found', route: best.route, params: best.params };
    if (methodsSeen.size) return { kind: 'method_not_allowed', allowed: [...methodsSeen].sort() };
    return { kind: 'not_found' };
  }
}
