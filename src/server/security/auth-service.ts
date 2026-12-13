// Вход, выход и смена пароля. Здесь собраны вместе проверка пароля, защита от перебора, сессии и история входов.
// HTTP-слой (маршруты) только вызывает эти функции и не содержит логики безопасности — поэтому её можно проверять тестами
// без запуска сервера.

import type { Db } from '../db/database.ts';
import { UserError } from '../common/errors.ts';
import { checkPasswordPolicy, type PasswordService } from './passwords.ts';
import { LoginLimiter } from './login-limiter.ts';
import { SessionService } from './sessions.ts';
import { PermissionRegistry } from './permissions.ts';
import { USERNAME_RULE, normalizeUsername } from './username.ts';

export interface AuthUser {
  id: number;
  username: string;
  role: string;
  permissions: Set<string>;
  mustChangePassword: boolean;
  /** Идентификатор текущей сессии (если пользователь пришёл по сессии). */
  sessionId?: string;
}

interface UserRow {
  id: number;
  username: string;
  password_hash: string;
  role: string;
  perms_json: string;
  must_change_password: number;
}

export interface AuthServiceDeps {
  db: Db;
  passwords: PasswordService;
  limiter: LoginLimiter;
  sessions: SessionService;
  permissions: PermissionRegistry;
  minPasswordLength: number;
  now?: () => number;
}

const GENERIC_LOGIN_ERROR = 'Неверный логин или пароль'; // одинаковое сообщение для «нет такого пользователя» и «неверный пароль»

export class AuthService {
  private deps: AuthServiceDeps;
  private now: () => number;

  constructor(deps: AuthServiceDeps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
  }

  private toUser(row: UserRow, sessionId?: string): AuthUser {
    return {
      id: row.id,
      username: row.username,
      role: row.role,
      permissions: this.deps.permissions.effective(row),
      mustChangePassword: row.must_change_password === 1,
      sessionId,
    };
  }

  private recordLoginEvent(userId: number | null, username: string, ip: string | undefined, success: boolean): void {
    this.deps.db.prepare('INSERT INTO login_events (user_id, username, ip, success, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(userId, username.slice(0, 64), ip ?? null, success ? 1 : 0, this.now());
  }

  async login(input: { username: unknown; password: unknown; ip?: string; userAgent?: string }): Promise<{ token: string; expiresAt: number; user: AuthUser }> {
    const username = typeof input.username === 'string' ? input.username.trim().slice(0, 64) : '';
    const password = typeof input.password === 'string' ? input.password : '';
    const { db, limiter, passwords, sessions } = this.deps;

    // 1. Блокировка проверяется ДО сравнения пароля: заблокированный не получает даже подсказки «верный/неверный».
    const limit = limiter.check(input.ip, username);
    if (limit.blocked) {
      const minutes = Math.ceil(limit.retryAfterSeconds / 60);
      throw new UserError(`Слишком много неудачных попыток входа. Подождите ${minutes} мин.`, 429, 'too_many_attempts', { retryAfterSeconds: limit.retryAfterSeconds });
    }

    // 2. Проверка пароля. Для несуществующего пользователя выполняется такая же по времени проверка (см. passwords.ts).
    const row = (username ? db.prepare('SELECT * FROM users WHERE username = ?').get(username) : undefined) as UserRow | undefined;
    const check = await passwords.check(password, row ? row.password_hash : null);
    if (!row || !check.ok) {
      limiter.recordFailure(input.ip, username);
      this.recordLoginEvent(row?.id ?? null, username, input.ip, false);
      throw new UserError(GENERIC_LOGIN_ERROR, 401, 'invalid_credentials');
    }

    // 3. Успех. Старый хеш (bcrypt из версии 1.x или устаревшие параметры) заменяется на актуальный.
    if (check.upgradeTo) db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(check.upgradeTo, row.id);
    // Пароль, не проходящий современные требования (например, прежний «admin»), нужно сменить при первом входе.
    if (checkPasswordPolicy(password, { minLength: this.deps.minPasswordLength, username: row.username })) {
      db.prepare('UPDATE users SET must_change_password = 1 WHERE id = ?').run(row.id);
      row.must_change_password = 1;
    }
    limiter.recordSuccess(input.ip, username);
    this.recordLoginEvent(row.id, row.username, input.ip, true);
    const session = sessions.create(row.id, { ip: input.ip, userAgent: input.userAgent });
    return { token: session.token, expiresAt: session.expiresAt, user: this.toUser(row, session.sessionId) };
  }

  /** Пользователь по токену сессии. Права вычисляются при каждом запросе заново — изменения вступают в силу сразу. */
  authenticate(token: unknown): AuthUser | null {
    const session = this.deps.sessions.validate(token);
    if (!session) return null;
    const row = this.deps.db.prepare('SELECT * FROM users WHERE id = ?').get(session.userId) as UserRow | undefined;
    return row ? this.toUser(row, session.sessionId) : null;
  }

  /** Пользователь по идентификатору сессии (не по токену) — для долгоживущих соединений, которые перепроверяют вход. */
  authenticateSessionId(sessionId: string): AuthUser | null {
    const session = this.deps.sessions.lookup(sessionId);
    if (!session) return null;
    const row = this.deps.db.prepare('SELECT * FROM users WHERE id = ?').get(session.userId) as UserRow | undefined;
    return row ? this.toUser(row, sessionId) : null;
  }

  logout(token: unknown): void {
    this.deps.sessions.revoke(token);
  }

  async changePassword(user: AuthUser, currentPassword: unknown, newPassword: unknown): Promise<void> {
    const { db, passwords, sessions } = this.deps;
    const row = db.prepare('SELECT * FROM users WHERE id = ?').get(user.id) as UserRow | undefined;
    if (!row) throw new UserError('Пользователь не найден', 404);
    const check = await passwords.check(typeof currentPassword === 'string' ? currentPassword : '', row.password_hash);
    if (!check.ok) throw new UserError('Текущий пароль неверен', 400, 'wrong_current_password');

    const next = typeof newPassword === 'string' ? newPassword : '';
    const problem = checkPasswordPolicy(next, { minLength: this.deps.minPasswordLength, username: row.username });
    if (problem) throw new UserError(problem, 400, 'weak_password');
    if (next === currentPassword) throw new UserError('Новый пароль должен отличаться от текущего', 400, 'same_password');

    db.prepare('UPDATE users SET password_hash = ?, must_change_password = 0 WHERE id = ?').run(await passwords.hash(next), row.id);
    // Если пароль украли и сменили, остальные устройства должны потерять доступ. Текущее остаётся.
    sessions.revokeAllForUser(row.id, user.sessionId);
  }

  /**
   * Смена собственного логина (например, «admin» на своё имя). Нужен текущий пароль: иначе забытая открытой вкладка позволила бы переименовать учётную запись.
   * Входы (сессии) остаются: они привязаны к номеру пользователя, а не к имени. Прежние записи журнала сохраняют старое имя — это история.
   */
  async changeUsername(user: AuthUser, currentPassword: unknown, newUsername: unknown): Promise<{ oldUsername: string; username: string }> {
    const { db, passwords } = this.deps;
    const row = db.prepare('SELECT * FROM users WHERE id = ?').get(user.id) as UserRow | undefined;
    if (!row) throw new UserError('Пользователь не найден', 404);
    const check = await passwords.check(typeof currentPassword === 'string' ? currentPassword : '', row.password_hash);
    if (!check.ok) throw new UserError('Текущий пароль неверен', 400, 'wrong_current_password');

    const username = normalizeUsername(newUsername);
    if (!username) throw new UserError(USERNAME_RULE, 400, 'invalid_request');
    if (username === row.username) throw new UserError('Это уже ваш логин', 400, 'same_username');
    // Пароль не должен совпадать с логином (то же правило, что при смене пароля)
    if (typeof currentPassword === 'string' && currentPassword.toLowerCase() === username.toLowerCase()) throw new UserError('Логин не должен совпадать с паролем: сначала смените пароль', 400, 'weak_password');
    const taken = db.prepare('SELECT 1 FROM users WHERE username = ? AND id != ?').get(username, row.id); // сравнение без учёта регистра задано в самой таблице
    if (taken) throw new UserError('Пользователь с таким логином уже есть', 409, 'conflict');

    db.prepare('UPDATE users SET username = ? WHERE id = ?').run(username, row.id);
    return { oldUsername: row.username, username };
  }
}
