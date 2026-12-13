// Маршруты входа: вход, выход, текущий пользователь, смена пароля, билет для WebSocket.
// Логика проверок находится в security/auth-service.ts — здесь только разбор запроса и формирование ответа.

import type { Config } from '../../config/config-store.ts';
import type { AuthService, AuthUser } from '../../security/auth-service.ts';
import type { TicketStore } from '../../security/tickets.ts';
import { buildLogoutCookie, buildSessionCookie } from '../../security/cookies.ts';
import { UserError } from '../../common/errors.ts';
import type { Router } from '../router.ts';
import { asObject } from '../validate.ts';

export interface WsTicketPayload {
  userId: number;
  sessionId: string;
}

/** Что браузер знает о пользователе. Права нужны интерфейсу, чтобы скрывать недоступные кнопки (сервер проверяет их сам). */
export function describeUser(user: AuthUser) {
  return {
    id: user.id,
    username: user.username,
    role: user.role,
    permissions: [...user.permissions].sort(),
    mustChangePassword: user.mustChangePassword,
  };
}

export function registerAuthRoutes(deps: { router: Router; auth: AuthService; tickets: TicketStore<WsTicketPayload>; config: Config; audit?: (username: string, action: string, details: string, ip?: string) => void }): void {
  const { router, auth, tickets, config } = deps;

  router.add({ method: 'GET', path: '/api/health', access: 'public', handler: ctx => ctx.json(200, { status: 'ok' }) });

  router.add({
    method: 'POST', path: '/api/auth/login', access: 'public',
    handler: async ctx => {
      const body = asObject(await ctx.readJson());
      if (typeof body.username !== 'string' || typeof body.password !== 'string') throw new UserError('Укажите логин и пароль', 400, 'invalid_request');
      const result = await auth.login({ username: body.username, password: body.password, ip: ctx.ip, userAgent: String(ctx.req.headers['user-agent'] ?? '') });
      const maxAgeSeconds = Math.max(1, Math.floor((result.expiresAt - Date.now()) / 1000));
      // Токен уходит ТОЛЬКО в cookie HttpOnly и в тело ответа не попадает: JavaScript страницы (а значит и XSS) его не увидит
      ctx.json(200, { user: describeUser(result.user) }, { 'set-cookie': buildSessionCookie(result.token, { secure: ctx.secure, maxAgeSeconds }) });
    },
  });

  router.add({
    method: 'POST', path: '/api/auth/logout', access: 'session', allowDuringPasswordChange: true,
    handler: ctx => {
      auth.logout(ctx.sessionToken);
      ctx.json(200, { ok: true }, { 'set-cookie': buildLogoutCookie(ctx.secure) });
    },
  });

  router.add({
    method: 'GET', path: '/api/auth/me', access: 'session', allowDuringPasswordChange: true,
    handler: ctx => ctx.json(200, describeUser(ctx.user as AuthUser)),
  });

  router.add({
    method: 'POST', path: '/api/auth/password', access: 'session', allowDuringPasswordChange: true,
    handler: async ctx => {
      const body = asObject(await ctx.readJson());
      await auth.changePassword(ctx.user as AuthUser, body.currentPassword, body.newPassword);
      ctx.json(200, { ok: true });
    },
  });

  router.add({
    method: 'POST', path: '/api/auth/username', access: 'session',
    handler: async ctx => {
      const body = asObject(await ctx.readJson());
      const result = await auth.changeUsername(ctx.user as AuthUser, body.currentPassword, body.username);
      deps.audit?.(result.username, 'username_change', `${result.oldUsername} → ${result.username}`, ctx.ip);
      ctx.json(200, { ok: true, username: result.username });
    },
  });

  // Браузер не умеет передавать заголовки при подключении WebSocket, а токен в адрес класть нельзя (он осядет в журналах и истории).
  // Поэтому выдаётся одноразовый билет на несколько секунд; права проверяются при подключении по сессии, к которой он привязан.
  router.add({
    method: 'POST', path: '/api/auth/ws-ticket', access: 'session',
    handler: ctx => {
      const user = ctx.user as AuthUser;
      const ticket = tickets.issue({ userId: user.id, sessionId: user.sessionId as string }, config.security.wsTicketSeconds * 1000, { singleUse: true });
      ctx.json(200, { ticket, expiresInSeconds: config.security.wsTicketSeconds });
    },
  });
}
