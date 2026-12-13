// Сборка HTTP-приложения: порядок обработки каждого запроса.
//
//   1. защитные заголовки  →  2. разбор адреса  →  3. поиск маршрута (404/405)
//   4. проверка источника запроса (CSRF)  →  5. вход (401)  →  6. обязательная смена пароля  →  7. право (403)  →  8. обработчик
//
// Любая ошибка на любом шаге превращается в JSON-ответ. Необработанное исключение никогда не должно «ронять» процесс:
// непредвиденная ошибка записывается в журнал, а клиент получает общее сообщение.

import type { IncomingMessage, ServerResponse } from 'node:http';
import { UserError } from '../common/errors.ts';
import type { Config } from '../config/config-store.ts';
import type { AuthService } from '../security/auth-service.ts';
import type { PermissionRegistry } from '../security/permissions.ts';
import { checkRequestOrigin } from '../security/origin-check.ts';
import { isSecureConnection, sessionTokenFromCookies } from '../security/cookies.ts';
import { Router, type RouteContext } from './router.ts';
import { AgentAuth } from '../agents/agent-service.ts';
import { serveStatic } from './static.ts';
import { MAX_URL_LENGTH, applySecurityHeaders, clientIp, connectionIsHttps, readJsonBody, sendError, sendJson, type Logger } from './http-utils.ts';

export interface HttpAppDeps {
  config: Config;
  auth: AuthService;
  permissions: PermissionRegistry;
  logger: Logger;
  /** Проверка подписанных запросов главной панели (режим агента). */
  agentAuth?: AgentAuth | null;
  /** Только агент: интерфейса и входа по паролю нет. */
  agentOnly?: boolean;
  /** Папка с веб-интерфейсом; null — не раздавать. */
  staticDir?: string | null;
}

/** Адреса, которыми главная панель НЕ может управлять на агенте: свои пользователи, настройки и вход агента — дело самого агента. */
const AGENT_DENIED_PREFIXES = ['/api/auth', '/api/users', '/api/settings', '/api/nodes', '/api/panel-backups', '/api/system/restart', '/api/agent', '/api/permissions'];

export function createHttpApp(deps: HttpAppDeps) {
  const { config, auth, logger } = deps;
  const router = new Router(deps.permissions);
  const trustProxy: number = config.server.trustProxy;

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const secure = isSecureConnection(config.security.cookieSecure, connectionIsHttps(req, trustProxy));
    applySecurityHeaders(res, { secure });

    if ((req.url ?? '').length > MAX_URL_LENGTH) throw new UserError('Слишком длинный адрес запроса', 414, 'uri_too_long');
    let url: URL;
    try { url = new URL(req.url ?? '/', 'http://panel.local'); } catch { throw new UserError('Некорректный адрес запроса', 400, 'bad_url'); }

    const method = (req.method ?? 'GET').toUpperCase();
    const signed = AgentAuth.isSigned(req);
    // Агент без интерфейса: всё, кроме подписанных запросов и подключения (/agent/v2/…), — «не найдено»
    if (deps.agentOnly && !signed && !url.pathname.startsWith('/agent/v2/')) throw new UserError('Не найдено', 404, 'not_found');
    const match = router.match(method, url.pathname);
    if (match.kind === 'not_found') {
      if (!deps.agentOnly && deps.staticDir && !url.pathname.startsWith('/api/') && !url.pathname.startsWith('/agent/') && url.pathname !== '/ws' && serveStatic(deps.staticDir, req, res, url.pathname)) return;
      throw new UserError('Не найдено', 404, 'not_found');
    }
    if (match.kind === 'method_not_allowed') {
      res.setHeader('Allow', match.allowed.join(', '));
      throw new UserError('Метод не поддерживается для этого адреса', 405, 'method_not_allowed');
    }
    const { route, params } = match;
    const ip = clientIp(req, trustProxy);

    // Подключение агента и «код с самого компьютера» вызываются не браузером, а программой (curl, главная панель): у них нет Origin.
    // Если же заголовки браузера есть (Origin или Sec-Fetch-Site), проверка источника действует как обычно — страница чужого сайта этот адрес не вызовет.
    const serverToServer = (url.pathname === '/agent/v2/pair' || url.pathname === '/agent/v2/code') && !req.headers.origin && !req.headers['sec-fetch-site'];
    // CSRF: запросы, изменяющие данные, должны прийти с адреса самой панели
    const origin = checkRequestOrigin({
      method, headers: req.headers, publicUrl: config.server.publicUrl, allowedOrigins: config.server.allowedOrigins, usesCookieAuth: !signed && !serverToServer, secure,
    });
    if (!origin.ok) throw new UserError(origin.reason ?? 'Запрос отклонён', 403, 'bad_origin');

    // Вход и права
    const sessionToken = signed ? null : sessionTokenFromCookies(req.headers.cookie);
    let user = null;
    if (signed) {
      // Подписанный запрос главной панели: пользователь и его права берутся из подписи. Адреса управления самим агентом закрыты.
      if (!deps.agentAuth) throw new UserError('Запрос отклонён', 401, 'bad_signature');
      if (AGENT_DENIED_PREFIXES.some(prefix => url.pathname === prefix || url.pathname.startsWith(prefix + '/'))) throw new UserError('Этим адресом нельзя пользоваться через главную панель', 403, 'forbidden');
      user = await deps.agentAuth.authenticate(req, method, req.url ?? '/');
    }
    if (route.access !== 'public' || signed) {
      if (!signed) user = auth.authenticate(sessionToken);
      if (!user) throw new UserError('Требуется вход', 401, 'unauthenticated');
      if (user.mustChangePassword && !route.allowDuringPasswordChange) {
        throw new UserError('Сначала смените пароль', 403, 'password_change_required');
      }
      if (typeof route.access === 'object' && !user.permissions.has(route.access.permission)) {
        throw new UserError('Недостаточно прав для этого действия', 403, 'forbidden');
      }
    }

    const context: RouteContext = {
      req, res, url, params, ip, secure, user, sessionToken,
      readJson: limit => readJsonBody(req, limit),
      json: (status, payload, headers = {}) => {
        for (const [name, value] of Object.entries(headers)) res.setHeader(name, value);
        sendJson(res, status, payload);
      },
    };
    await route.handler(context);
  }

  /** Обработчик для http.createServer. Ни при каких обстоятельствах не бросает исключений наружу. */
  const handler = (req: IncomingMessage, res: ServerResponse): void => {
    handle(req, res).catch(error => {
      try { sendError(res, error, logger); } catch (secondary) { logger.error('Не удалось отправить ответ об ошибке', secondary); }
    });
  };

  return { router, handler };
}

export type HttpApp = ReturnType<typeof createHttpApp>;
