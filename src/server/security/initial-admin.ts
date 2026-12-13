// Первый администратор.
//
// Старая версия при первом запуске создавала admin / admin и просила сменить пароль «потом». На сервере с публичным IP
// такой пароль подбирают за секунды. Теперь пароль случайный: он показывается ОДИН раз в консоли при первом запуске,
// а при первом входе панель требует его заменить.

import crypto from 'node:crypto';
import type { Db } from '../db/database.ts';
import type { PasswordService } from './passwords.ts';

// Алфавит без похожих символов (0/O, 1/l/I), чтобы пароль можно было переписать с экрана без ошибок.
const ALPHABET = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export function generatePassword(length = 16): string {
  // randomInt выбирает символ равномерно (без перекоса, который даёт остаток от деления)
  return Array.from({ length }, () => ALPHABET[crypto.randomInt(ALPHABET.length)]).join('');
}

export interface InitialAdminResult {
  created: boolean;
  username?: string;
  /** Пароль в открытом виде — только для однократного показа в консоли. Больше нигде не сохраняется. */
  password?: string;
}

export async function ensureInitialAdmin(db: Db, passwords: PasswordService): Promise<InitialAdminResult> {
  const { count } = db.prepare('SELECT COUNT(*) AS count FROM users').get() as { count: number };
  if (count > 0) return { created: false };
  const password = generatePassword();
  const hash = await passwords.hash(password);
  db.prepare("INSERT INTO users (username, password_hash, role, must_change_password) VALUES ('admin', ?, 'admin', 1)").run(hash);
  return { created: true, username: 'admin', password };
}
