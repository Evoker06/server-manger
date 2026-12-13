// Управление пользователями: создание, изменение ролей и прав, сброс пароля, удаление.
//
// Главное правило — защита от повышения привилегий (в 1.x её можно было обойти: дефект S1 из AUDIT.md):
//  1. Нельзя выдать права, которых нет у вас самих (администратор может всё).
//  2. Нельзя менять пользователя, у которого есть права, которых нет у вас, — в том числе сбрасывать ему пароль.
//     Иначе обладатель «Управления пользователями» сбросил бы пароль администратора и вошёл под ним.
//  3. Нельзя менять и удалять самого себя (пароль меняется в профиле): так нельзя случайно лишить себя доступа.
//  4. Нельзя удалить или понизить последнего администратора.
// Сброс пароля и смена роли закрывают все сессии пользователя.

import { UserError } from '../common/errors.ts';
import type { Db } from '../db/database.ts';
import { inTransaction } from '../db/database.ts';
import type { AuthUser } from './auth-service.ts';
import { generatePassword } from './initial-admin.ts';
import { checkPasswordPolicy, type PasswordService } from './passwords.ts';
import type { PermissionRegistry } from './permissions.ts';
import type { SessionService } from './sessions.ts';
import { USERNAME_PATTERN, USERNAME_RULE } from './username.ts';

interface Row { id: number; username: string; password_hash: string; role: string; perms_json: string; must_change_password: number; created_at: string }

export interface UserView {
  id: number; username: string; role: string; roleTitle: string; mustChangePassword: boolean; createdAt: string;
  grant: string[]; revoke: string[]; permissions: string[]; nodes: string[]; sessions: number; lastLogin: number | null;
}

export interface UserInput {
  username?: unknown; password?: unknown; generatePassword?: unknown; role?: unknown; grant?: unknown; revoke?: unknown; nodes?: unknown; mustChangePassword?: unknown;
}

const fail = (message: string, status = 400, code = 'invalid_request'): never => { throw new UserError(message, status, code); };

export class UserService {
  private db: Db;
  private passwords: PasswordService;
  private permissions: PermissionRegistry;
  private sessions: SessionService;
  private audit: (username: string, action: string, details: string, ip?: string) => void;
  private minPasswordLength: number;

  constructor(deps: { db: Db; passwords: PasswordService; permissions: PermissionRegistry; sessions: SessionService; audit: (username: string, action: string, details: string, ip?: string) => void; minPasswordLength: number }) {
    this.db = deps.db; this.passwords = deps.passwords; this.permissions = deps.permissions; this.sessions = deps.sessions; this.audit = deps.audit; this.minPasswordLength = deps.minPasswordLength;
  }

  private row(id: number): Row {
    const row = this.db.prepare('SELECT * FROM users WHERE id = ?').get(id) as Row | undefined;
    if (!row) throw new UserError('Пользователь не найден', 404, 'not_found');
    return row;
  }

  private view(row: Row): UserView {
    const overrides = this.permissions.parseOverrides(row.perms_json);
    const nodes = (this.db.prepare('SELECT node FROM user_nodes WHERE user_id = ? ORDER BY node').all(row.id) as Array<{ node: string }>).map(item => item.node);
    const sessions = (this.db.prepare('SELECT COUNT(*) AS c FROM sessions WHERE user_id = ? AND expires_at > ?').get(row.id, Date.now()) as { c: number }).c;
    const last = this.db.prepare('SELECT MAX(created_at) AS t FROM login_events WHERE user_id = ? AND success = 1').get(row.id) as { t: number | null };
    return {
      id: row.id, username: row.username, role: row.role, roleTitle: this.permissions.roles[row.role]?.title ?? row.role,
      mustChangePassword: row.must_change_password === 1, createdAt: row.created_at, grant: overrides.grant, revoke: overrides.revoke,
      permissions: [...this.permissions.effective({ role: row.role, overrides })].sort(), nodes, sessions, lastLogin: last.t,
    };
  }

  list(): UserView[] { return (this.db.prepare('SELECT * FROM users ORDER BY id').all() as unknown as Row[]).map(row => this.view(row)); }
  get(id: number): UserView { return this.view(this.row(id)); }

  /** Правило 1: итоговые права цели должны входить в права исполнителя (администратор — исключение). */
  private assertCanGrant(actor: AuthUser, role: string, overrides: { grant: string[]; revoke: string[] }): void {
    if (actor.role === 'admin') return;
    if (role === 'admin') fail('Назначать администраторов может только администратор', 403, 'forbidden');
    const result = this.permissions.effective({ role, overrides });
    const excess = [...result].filter(id => !actor.permissions.has(id));
    if (excess.length) fail(`Нельзя выдать права, которых нет у вас: ${this.permissions.describe(excess.slice(0, 5))}${excess.length > 5 ? ' и другие' : ''}`, 403, 'forbidden');
  }

  /** Правила 2 и 3: можно ли вообще трогать этого пользователя. */
  private assertCanTouch(actor: AuthUser, target: Row): void {
    if (actor.id === target.id) fail('Свою учётную запись здесь менять нельзя: пароль меняется в профиле, а права вам должен изменить другой администратор', 403, 'forbidden');
    if (actor.role === 'admin') return;
    const targetPermissions = this.permissions.effective({ role: target.role, perms_json: target.perms_json });
    const excess = [...targetPermissions].filter(id => !actor.permissions.has(id));
    if (excess.length) fail('Этот пользователь обладает правами, которых нет у вас, — менять его учётную запись вы не можете', 403, 'forbidden');
  }

  private assertAnotherAdminRemains(target: Row): void {
    if (target.role !== 'admin') return;
    const others = (this.db.prepare("SELECT COUNT(*) AS c FROM users WHERE role = 'admin' AND id != ?").get(target.id) as { c: number }).c;
    if (others === 0) fail('Это последний администратор: сначала назначьте другого', 409, 'last_admin');
  }

  private parseRole(value: unknown, fallback: string): string {
    if (value === undefined) return fallback;
    if (typeof value !== 'string' || !this.permissions.roles[value]) return fail(`Роль: допустимо ${this.permissions.roleIds().join(', ')}`);
    return value;
  }

  private parseOverrides(input: UserInput, current: { grant: string[]; revoke: string[] }): { grant: string[]; revoke: string[] } {
    for (const key of ['grant', 'revoke'] as const) {
      const value = input[key];
      if (value === undefined) continue;
      if (!Array.isArray(value) || value.length > 200 || !value.every(item => typeof item === 'string')) fail(`Поле «${key}»: список идентификаторов прав`);
      const unknown = (value as string[]).filter(id => !this.permissions.has(id));
      if (unknown.length) fail(`Неизвестные права: ${unknown.slice(0, 5).join(', ')}`);
    }
    return this.permissions.sanitizeOverrides({ grant: input.grant ?? current.grant, revoke: input.revoke ?? current.revoke });
  }

  private storeNodes(userId: number, nodes: unknown): void {
    if (nodes === undefined) return;
    if (!Array.isArray(nodes) || nodes.length > 200 || !nodes.every(item => typeof item === 'string' || Number.isInteger(item))) fail('Поле «nodes»: список номеров серверов');
    const ids = [...new Set((nodes as Array<string | number>).map(String))];
    for (const id of ids) if (!this.db.prepare('SELECT 1 FROM nodes WHERE id = ?').get(Number(id))) fail(`Сервер № ${id} не найден`);
    this.db.prepare('DELETE FROM user_nodes WHERE user_id = ?').run(userId);
    for (const id of ids) this.db.prepare('INSERT INTO user_nodes (user_id, node) VALUES (?, ?)').run(userId, id);
  }

  private async passwordFrom(input: UserInput, username: string): Promise<{ hash: string; temporary?: string } | null> {
    if (input.generatePassword === true) { const temporary = generatePassword(); return { hash: await this.passwords.hash(temporary), temporary }; }
    if (input.password === undefined) return null;
    if (typeof input.password !== 'string') return fail('Пароль должен быть текстом');
    const problem = checkPasswordPolicy(input.password, { minLength: this.minPasswordLength, username });
    if (problem) return fail(problem, 400, 'weak_password');
    return { hash: await this.passwords.hash(input.password) };
  }

  async create(actor: AuthUser, input: UserInput, ip?: string): Promise<{ user: UserView; temporaryPassword?: string }> {
    if (typeof input.username !== 'string' || !USERNAME_PATTERN.test(input.username.trim())) return fail(USERNAME_RULE);
    const username = input.username.trim();
    if (this.db.prepare('SELECT 1 FROM users WHERE username = ?').get(username)) return fail('Пользователь с таким логином уже есть', 409, 'conflict');
    const role = this.parseRole(input.role, 'viewer');
    const overrides = this.parseOverrides(input, { grant: [], revoke: [] });
    const customised = role !== 'viewer' || overrides.grant.length > 0 || overrides.revoke.length > 0;
    if (customised && !actor.permissions.has('users.permissions')) fail('Назначать роли и права может только обладатель права «Создание и изменение прав пользователей»', 403, 'forbidden');
    this.assertCanGrant(actor, role, overrides);
    // Пароль не задан и генерация не запрошена — создаём со случайным паролем и показываем его один раз
    const provided = await this.passwordFrom(input, username);
    const generated = provided === null || provided.temporary !== undefined;
    const finalPassword = provided ?? await (async () => { const temporary = generatePassword(); return { hash: await this.passwords.hash(temporary), temporary }; })();
    const mustChange = input.mustChangePassword === undefined ? true : input.mustChangePassword === true;

    const id = inTransaction(this.db, () => {
      const result = this.db.prepare('INSERT INTO users (username, password_hash, role, perms_json, must_change_password) VALUES (?, ?, ?, ?, ?)')
        .run(username, finalPassword.hash, role, overrides.grant.length || overrides.revoke.length ? JSON.stringify(overrides) : '', mustChange || generated ? 1 : 0);
      this.storeNodes(Number(result.lastInsertRowid), input.nodes);
      return Number(result.lastInsertRowid);
    });
    this.audit(actor.username, 'user_create', `${username} (${role})`, ip);
    return { user: this.get(id), temporaryPassword: finalPassword.temporary };
  }

  async update(actor: AuthUser, id: number, input: UserInput, ip?: string): Promise<{ user: UserView; temporaryPassword?: string }> {
    const target = this.row(id);
    this.assertCanTouch(actor, target);
    const current = this.permissions.parseOverrides(target.perms_json);
    const touchesRights = input.role !== undefined || input.grant !== undefined || input.revoke !== undefined || input.nodes !== undefined;
    if (touchesRights && !actor.permissions.has('users.permissions')) fail('Менять роли и права может только обладатель права «Создание и изменение прав пользователей»', 403, 'forbidden');

    const role = this.parseRole(input.role, target.role);
    const overrides = this.parseOverrides(input, current);
    if (role !== target.role && target.role === 'admin') this.assertAnotherAdminRemains(target);
    if (touchesRights) this.assertCanGrant(actor, role, overrides);

    const password = await this.passwordFrom(input, target.username);
    const mustChange = input.mustChangePassword === undefined ? undefined : input.mustChangePassword === true;

    inTransaction(this.db, () => {
      this.db.prepare('UPDATE users SET role = ?, perms_json = ? WHERE id = ?').run(role, overrides.grant.length || overrides.revoke.length ? JSON.stringify(overrides) : '', id);
      if (password) this.db.prepare('UPDATE users SET password_hash = ?, must_change_password = ? WHERE id = ?').run(password.hash, mustChange === false ? 0 : 1, id);
      else if (mustChange !== undefined) this.db.prepare('UPDATE users SET must_change_password = ? WHERE id = ?').run(mustChange ? 1 : 0, id);
      this.storeNodes(id, input.nodes);
    });
    // Сброс пароля и смена роли: старые входы больше недействительны
    if (password || role !== target.role) this.sessions.revokeAllForUser(id);
    const details = [role !== target.role ? `роль ${target.role} → ${role}` : '', password ? 'пароль сброшен' : '', input.grant !== undefined || input.revoke !== undefined ? 'индивидуальные права изменены' : '', input.nodes !== undefined ? 'доступ к серверам изменён' : ''].filter(Boolean).join(', ');
    this.audit(actor.username, 'user_update', `${target.username}${details ? ': ' + details : ''}`, ip);
    return { user: this.get(id), temporaryPassword: password?.temporary };
  }

  delete(actor: AuthUser, id: number, ip?: string): void {
    const target = this.row(id);
    this.assertCanTouch(actor, target);
    this.assertAnotherAdminRemains(target);
    this.db.prepare('DELETE FROM users WHERE id = ?').run(id); // сессии удаляются каскадом
    this.audit(actor.username, 'user_delete', target.username, ip);
  }

  logoutEverywhere(actor: AuthUser, id: number, ip?: string): number {
    const target = this.row(id);
    if (actor.id !== target.id) this.assertCanTouch(actor, target);
    const closed = this.sessions.revokeAllForUser(id);
    this.audit(actor.username, 'user_logout', `${target.username}: закрыто сессий ${closed}`, ip);
    return closed;
  }

  loginEvents(limit: number): Array<{ username: string; ip: string | null; success: boolean; time: number }> {
    const rows = this.db.prepare('SELECT username, ip, success, created_at FROM login_events ORDER BY id DESC LIMIT ?').all(Math.min(500, Math.max(1, limit))) as Array<{ username: string; ip: string | null; success: number; created_at: number }>;
    return rows.map(row => ({ username: row.username, ip: row.ip, success: row.success === 1, time: row.created_at }));
  }
}
