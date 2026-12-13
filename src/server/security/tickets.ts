// Одноразовые и короткоживущие «билеты».
//
// Зачем: браузер не умеет передавать заголовок Authorization при подключении WebSocket и при скачивании файла по ссылке.
// Старая версия клала для этого настоящий токен входа в адрес (?token=…): адрес остаётся в истории браузера, в журналах
// nginx и в заголовке Referer. Теперь в адрес попадает только случайный билет, который:
//  - живёт секунды (WebSocket) или минуты (скачивание);
//  - для WebSocket срабатывает ОДИН раз, после использования сразу сгорает;
//  - сам по себе ничего не раскрывает: это случайная строка, а данные хранятся на сервере.
// Права пользователя проверяются в момент использования билета, а не выдачи.

import crypto from 'node:crypto';
import { UserError } from '../common/errors.ts';

interface Entry<T> {
  payload: T;
  expiresAt: number;
  singleUse: boolean;
}

export class TicketStore<T> {
  private entries = new Map<string, Entry<T>>();
  private now: () => number;
  private maxTickets: number;

  constructor(options: { now?: () => number; maxTickets?: number } = {}) {
    this.now = options.now ?? Date.now;
    this.maxTickets = options.maxTickets ?? 5000;
  }

  issue(payload: T, ttlMs: number, options: { singleUse?: boolean } = {}): string {
    if (this.entries.size >= this.maxTickets) this.purgeExpired();
    if (this.entries.size >= this.maxTickets) throw new UserError('Слишком много активных ссылок. Попробуйте через минуту.', 503, 'too_many_tickets');
    const id = crypto.randomBytes(24).toString('base64url');
    this.entries.set(id, { payload, expiresAt: this.now() + ttlMs, singleUse: options.singleUse ?? true });
    return id;
  }

  /** Возвращает данные билета или null. Одноразовый билет при этом сгорает — даже если дальше что-то пойдёт не так. */
  redeem(id: unknown): T | null {
    if (typeof id !== 'string') return null;
    const entry = this.entries.get(id);
    if (!entry) return null;
    if (entry.expiresAt <= this.now()) {
      this.entries.delete(id);
      return null;
    }
    if (entry.singleUse) this.entries.delete(id);
    return entry.payload;
  }

  purgeExpired(): number {
    const now = this.now();
    let removed = 0;
    for (const [id, entry] of this.entries) {
      if (entry.expiresAt <= now) { this.entries.delete(id); removed++; }
    }
    return removed;
  }

  get size(): number { return this.entries.size; }
}
