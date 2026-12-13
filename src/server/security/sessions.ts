// Сессии входа.
//
// Почему не JWT (как в старой версии):
//  - JWT нельзя отозвать до истечения срока. Чтобы «выйти из всех устройств» или отключить украденный вход, старая версия
//    придумала обходной путь — привязку токена к хешу пароля. Здесь отзыв — обычное удаление строки из таблицы.
//  - Токен JWT содержит данные, подписанные общим секретом; утечка секрета (jwtSecret в config.json) позволяет подделать вход
//    любого пользователя. Здесь секрета подписи нет вообще.
// Токен — это 32 случайных байта. В базе хранится только его SHA-256: даже полная утечка базы не даёт рабочих токенов.

import crypto from 'node:crypto';
import type { Db } from '../db/database.ts';

const MAX_SESSIONS_PER_USER = 20;
const LAST_SEEN_UPDATE_MS = 60_000; // не пишем в базу при каждом запросе, достаточно раз в минуту
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export const hashToken = (token: string): string => crypto.createHash('sha256').update(token).digest('hex');

export interface SessionInfo {
  sessionId: string;
  userId: number;
  expiresAt: number;
}

export class SessionService {
  private db: Db;
  private ttlMs: number;
  private now: () => number;

  constructor(db: Db, options: { sessionHours: number; now?: () => number }) {
    this.db = db;
    this.ttlMs = options.sessionHours * 3600 * 1000;
    this.now = options.now ?? Date.now;
  }

  create(userId: number, meta: { ip?: string; userAgent?: string } = {}): { token: string; sessionId: string; expiresAt: number } {
    const token = crypto.randomBytes(32).toString('base64url');
    const sessionId = hashToken(token);
    const now = this.now();
    const expiresAt = now + this.ttlMs;
    this.db.prepare('INSERT INTO sessions (id, user_id, created_at, expires_at, last_seen_at, ip, user_agent) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(sessionId, userId, now, expiresAt, now, meta.ip ?? null, (meta.userAgent ?? '').slice(0, 200));

    // Ограничиваем число сессий пользователя: самые старые закрываются. Так забытые входы не копятся бесконечно.
    this.db.prepare(`DELETE FROM sessions WHERE user_id = ? AND id NOT IN (
      SELECT id FROM sessions WHERE user_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?)`).run(userId, userId, MAX_SESSIONS_PER_USER);
    return { token, sessionId, expiresAt };
  }

  validate(token: unknown): SessionInfo | null {
    if (typeof token !== 'string' || !TOKEN_PATTERN.test(token)) return null; // мусор даже не хешируем
    const sessionId = hashToken(token);
    const row = this.db.prepare('SELECT user_id, expires_at, last_seen_at FROM sessions WHERE id = ?').get(sessionId) as
      { user_id: number; expires_at: number; last_seen_at: number } | undefined;
    if (!row) return null;
    const now = this.now();
    if (row.expires_at <= now) {
      this.db.prepare('DELETE FROM sessions WHERE id = ?').run(sessionId);
      return null;
    }
    if (now - row.last_seen_at > LAST_SEEN_UPDATE_MS) {
      this.db.prepare('UPDATE sessions SET last_seen_at = ? WHERE id = ?').run(now, sessionId);
    }
    return { sessionId, userId: row.user_id, expiresAt: row.expires_at };
  }

  /** Сессия по идентификатору (для WebSocket-билета: после выхода из системы билет должен переставать работать). */
  isActive(sessionId: string): boolean {
    const row = this.db.prepare('SELECT expires_at FROM sessions WHERE id = ?').get(sessionId) as { expires_at: number } | undefined;
    return !!row && row.expires_at > this.now();
  }

  /** Сессия по идентификатору (для WebSocket: после выхода из системы подключение должно закрываться). */
  lookup(sessionId: string): { userId: number; expiresAt: number } | null {
    const row = this.db.prepare('SELECT user_id, expires_at FROM sessions WHERE id = ?').get(sessionId) as { user_id: number; expires_at: number } | undefined;
    return row && row.expires_at > this.now() ? { userId: row.user_id, expiresAt: row.expires_at } : null;
  }

  revoke(token: unknown): void {
    if (typeof token === 'string' && TOKEN_PATTERN.test(token)) this.db.prepare('DELETE FROM sessions WHERE id = ?').run(hashToken(token));
  }

  /** Закрывает все сессии пользователя, кроме указанной (после смены пароля остальные устройства выходят). */
  revokeAllForUser(userId: number, exceptSessionId?: string): number {
    const result = this.db.prepare('DELETE FROM sessions WHERE user_id = ? AND id != ?').run(userId, exceptSessionId ?? '');
    return Number(result.changes);
  }

  purgeExpired(): number {
    return Number(this.db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(this.now()).changes);
  }
}
