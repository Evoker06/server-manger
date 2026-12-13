// Проверка паролей, сохранённых версией 1.x (хеши bcrypt).
//
// bcryptjs — чистый JavaScript, без нативной части, поэтому он безопасен для сборки и запуска на любой системе.
// Он нужен ТОЛЬКО на время перехода: пока пользователь не вошёл в первый раз, его пароль проверяется через bcrypt,
// а сразу после входа хеш заменяется на scrypt (см. passwords.ts) и bcryptjs для этого пользователя больше не используется.
// Если пакет не установлен, возвращается null — и панель честно сообщает об этом, а не «молча» не пускает людей.

import type { LegacyVerifier } from './passwords.ts';

export async function loadLegacyBcryptVerifier(importer: (name: string) => Promise<any> = name => import(name)): Promise<LegacyVerifier | null> {
  let bcrypt: any;
  try {
    const loaded = await importer('bcryptjs');
    bcrypt = loaded.default ?? loaded;
  } catch {
    return null;
  }
  if (typeof bcrypt?.compare !== 'function') return null;
  return (password, hash) => new Promise<boolean>(resolve => {
    // Любая ошибка проверки (например, повреждённый хеш) означает «пароль не подошёл», а не падение
    try { bcrypt.compare(password, hash, (error: unknown, matches: boolean) => resolve(!error && matches === true)); } catch { resolve(false); }
  });
}
